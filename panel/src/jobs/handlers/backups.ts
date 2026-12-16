// @docs backups/delete, backups/delete-old, backups/overview, backups/restore
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { backups, siteDatabases, type BackupRow, type SiteRow } from '../../db/schema.js';
import { manifestDatabases, otherAppRefusal } from '../../services/backup.js';
import { migrateArrivedFiles } from '../../services/siteMigration.js';
import { JobCanceledError } from '../../lib/errors.js';
import { PullCanceledError } from '../../services/pluginClient.js';
import { TABLE_PREFIX_RE, backupTypes } from '../../../shared/schemas.js';
import type { CoreServices } from '../../services/index.js';
import type { JobContext } from '../context.js';
import {
  attachSiteNetwork,
  ensureSiteMountSources,
  loadSite,
  probeOptsFor,
  probeSite,
  runLicenseHook,
  siteDomains,
  siteUrl,
  startSiteContainer,
  updateSiteRow,
  stopGraceOf,
} from './shared.js';
import { sites } from '../../db/schema.js';
import { hasDatabase, isContainerApp, isExternal, isPhpSite } from '../../lib/siteKind.js';
import { imageRunsPhp, siteImage } from '../../services/siteSpec.js';
import { assertOwnDatabaseFree, createOwnDatabase } from './databases.js';

export const backupCreatePayload = z.object({
  siteId: z.number().int(),
  type: z.enum(backupTypes),
  note: z.string().optional(),
});

export async function backupCreate(ctx: JobContext<z.infer<typeof backupCreatePayload>>, s: CoreServices): Promise<void> {
  const site = loadSite(s.db, ctx.payload.siteId, { kinds: 'any' });
  // What a stop does, on the job's page.
  ctx.cancelNote = 'The unfinished backup is deleted.';
  // Stopped when a cancel was asked for, whether the deadline passed before or after it. The deadline
  // alone is not a stop: a hosted backup past it carries on to the end, as it always has.
  const stopped = () => ctx.cancelAsked;
  try {
    const row = await createBackup(ctx, s, site, stopped);
    ctx.setResult({ backupId: row.id, sizeBytes: row.sizeBytes });
    // Offsite copies are reconciled on a one-minute tick; kicking it here is only so a
    // fresh backup starts uploading immediately rather than up to a minute later.
    s.offsite.kick();
  } catch (err) {
    // A failed backup is worth an email (services/alerts.ts); one a person stopped is not. One
    // stopped by its deadline says so, rather than how it was stopped.
    const halted = err instanceof JobCanceledError || err instanceof PullCanceledError;
    if (!(halted && stopped())) {
      const why = halted && ctx.timedOut !== null ? ctx.timedOut : err instanceof Error ? err.message : String(err);
      await s.alerts.backupFailed(site, why).catch(() => undefined);
    }
    throw err;
  }
}

/** The backup itself: pulled through WPL7 Connect for a site hosted elsewhere (services/externalBackup.ts). */
async function createBackup(
  ctx: JobContext<z.infer<typeof backupCreatePayload>>,
  s: CoreServices,
  site: SiteRow,
  stopped: () => boolean,
): Promise<BackupRow> {
  if (isExternal(site)) return s.externalBackups.create(ctx, site, ctx.payload.type, { note: ctx.payload.note, stopped });
  s.monitor.busySlugs.add(site.slug);
  try {
    return await s.backup.create(site, ctx.payload.type, {
      note: ctx.payload.note,
      jobId: ctx.jobId,
      log: (l, m) => ctx.log(l, m),
      stopped,
    });
  } finally {
    s.monitor.busySlugs.delete(site.slug);
  }
}

export const backupRestorePayload = z.object({
  backupId: z.number().int(),
  skipPreRestoreBackup: z.boolean(),
});

export async function backupRestore(ctx: JobContext<z.infer<typeof backupRestorePayload>>, s: CoreServices): Promise<void> {
  const backup = s.db.select().from(backups).where(eq(backups.id, ctx.payload.backupId)).get();
  if (!backup) throw new Error(`Backup #${ctx.payload.backupId} not found`);
  if (backup.status !== 'complete') throw new Error('Only complete backups can be restored');
  const site = s.db.select().from(sites).where(eq(sites.slug, backup.siteSlug)).get();
  if (!site) throw new Error(`Site "${backup.siteSlug}" no longer exists (restore-as-new-site is not supported yet)`);
  if (isExternal(site)) throw new Error('Restore a site hosted elsewhere by hand: download its files and database.');
  const firstLook = await readManifest(s, backup.serverId, backup.path);
  if (firstLook?.kind === 'external') {
    throw new Error('This is a backup of a site hosted elsewhere: restore it by hand from its download.');
  }
  const otherApp = otherAppRefusal(site, firstLook);
  if (otherApp) throw new Error(otherApp);
  if (backup.serverId !== site.serverId) {
    throw new Error(
      `Backup #${backup.id} lives on server #${backup.serverId} but the site now runs on server #${site.serverId}; ` +
        `move the site back first (cross-server restore is not supported yet)`,
    );
  }
  const server = s.servers.handleFor(site.serverId);

  s.monitor.busySlugs.add(site.slug);
  let safetyCopy: string | null = null;
  // The site is only "damaged" once we start changing it. Failing the checksum verify or
  // the pre-restore safety backup leaves it running and untouched, so flagging it `error`
  // there was pure collateral damage - it stops wp-cron and scheduled backups for a site
  // that is perfectly healthy.
  let touched = false;
  let resumeFtp: (() => void) | null = null;
  try {
    ctx.info('Verifying backup checksums…');
    await s.backup.verifyChecksums(backup);
    const extras = await planExtraDatabases(ctx, s, site, backup);
    // The site's own database is made below when the backup has one and the site has none: a name
    // taken on the server stops the restore here, with nothing changed.
    if (backup.hasDatabase === 1 && !hasDatabase(site)) await assertOwnDatabaseFree(server, site);
    // A container app's image, as the backup names it: on the server, or pulled now, before anything changes.
    const appImage = isContainerApp(site) ? await (await import('./apps.js')).backupImage(ctx, s, server, site, firstLook) : null;

    if (!ctx.payload.skipPreRestoreBackup) {
      ctx.info('Taking pre-restore safety backup…');
      await s.backup.create(site, 'pre_restore', { jobId: ctx.jobId, log: (l, m) => ctx.log(l, m) });
    }
    ctx.checkCanceled();

    // FTP first: restoreFiles renames the whole folder away, and a file server left running
    // would go on serving - and taking uploads into - the copy set aside (services/ftp.ts).
    // Before `touched`: pausing changes nothing about the site if it fails.
    resumeFtp = await s.ftp.suspendSite(site);
    if (s.ftp.hasLogins(site.id)) ctx.info('FTP/SFTP paused until the restore is over.');

    ctx.info('Stopping site…');
    touched = true;
    await server.docker.stopContainer(site.containerName, stopGraceOf(s.db, site));

    // A PHP site's database is optional, on either side. The database's owner is the row as it is
    // once that is settled: a site made without one has it from here on.
    let owner = site;
    if (backup.hasDatabase === 1) {
      if (!hasDatabase(site)) {
        ctx.info('The backup has a database and the site has none: making it first…');
        owner = await createOwnDatabase(ctx, s, server, site);
        ctx.warn(`${owner.dbUser} has a new password, which the site's own config can't know: put it there from the Database tab.`);
      } else if (isPhpSite(site)) {
        // WordPress reads its password from the container; a PHP site from its own config, which
        // comes back as it was in the backup.
        ctx.info("The site's own config is as it was in the backup: if the database password has changed since, put the current one there from the Database tab.");
      }
      ctx.info(`Restoring database ${owner.dbName}…`);
      await server.dbAdmin.recreateDb(owner.dbName);
      await s.backup.importDatabase(backup, owner.dbName);
    } else if (hasDatabase(site)) {
      ctx.info(`The backup has no database: ${site.dbName} is left as it is.`);
    }
    for (const { name, linked } of extras) {
      ctx.info(`Restoring database ${name}…`);
      if (linked) {
        await server.dbAdmin.recreateDb(name);
      } else {
        // Deleted since the backup: made again, for the site, before its dump goes in. The name is
        // taken in the panel first, so a site that took it meanwhile keeps it; that, or a server
        // that refuses it, leaves this one database out rather than the restore half done.
        const row = s.databases.reserve(site.id, name, null);
        if (!row) {
          ctx.warn(`Database ${name} was not made again: another site has taken the name since. Its dump stays in this backup.`);
          continue;
        }
        try {
          await server.dbAdmin.createExtraDb(name, owner.dbUser);
        } catch (err) {
          s.db.delete(siteDatabases).where(eq(siteDatabases.id, row)).run();
          ctx.warn(`Database ${name} could not be made again (${errMsg(err)}). Its dump stays in this backup.`);
          continue;
        }
      }
      await s.backup.importExtraDatabase(backup, name);
    }
    if (extras.length > 0) s.databases.kick(site.serverId);

    ctx.info('Restoring files…');
    safetyCopy = await s.backup.restoreFiles(backup, site, (l, m) => ctx.log(l, m));
    // The archive carries the site's config directory. Rewriting the bind-mounted files from
    // the registry keeps a restore from reinstating a stale relay credential - or none at
    // all, for an archive taken before per-site mail authentication existed, which would
    // then cost the site its container the next time one is created.
    await ensureSiteMountSources(server, s, loadSite(s.db, site.id), ctx);
    await attachSiteNetwork(ctx, server, site.slug);
    // Its image, its routes and its health path: nothing of a PHP version, a table prefix or URLs.
    if (appImage) {
      await (await import('./apps.js')).restoreAppContainer(ctx, s, server, loadSite(s.db, site.id), appImage);
      ctx.info('Restore complete.');
      ctx.setResult({ backupId: backup.id });
      return;
    }

    // Optionally move back to the PHP version the backup was taken with.
    const manifest = await readManifest(s, backup.serverId, backup.path);
    // The web root is a setting of the site's, as it is now; the files may expect another.
    if (isPhpSite(site) && typeof manifest?.webRoot === 'string' && manifest.webRoot !== site.webRoot) {
      const where = (root: string) => (root === '' ? "the site's folder" : root);
      ctx.warn(`The backup was taken with the web root ${where(manifest.webRoot)}; the site keeps ${where(site.webRoot)}. Change it in Settings if the restored files need the other.`);
    }
    const offered = s.settings.get('phpVersions') ?? [];
    const recreate: { phpVersion?: string; tablePrefix?: string } = {};
    if (!isContainerApp(site) && manifest?.phpVersion && manifest.phpVersion !== site.phpVersion) {
      if (!offered.includes(manifest.phpVersion)) {
        ctx.warn(
          `Backup was taken on PHP ${manifest.phpVersion}, which is no longer offered; keeping PHP ${site.phpVersion}.`,
        );
      } else if (isPhpSite(site) && !(await phpImageFor(ctx, s, server, manifest.phpVersion))) {
        ctx.warn(
          `Backup was taken on PHP ${manifest.phpVersion}, but the site image for it on "${server.name}" is from before PHP sites; keeping PHP ${site.phpVersion}.`,
        );
      } else {
        ctx.info(`Backup was taken on PHP ${manifest.phpVersion}; recreating container to match…`);
        recreate.phpVersion = manifest.phpVersion;
      }
    }
    // The database just restored names its tables the way the backup's site did. That is this
    // site's prefix, unless the slug once belonged to a deleted site whose backups it now restores.
    // WordPress's tables only: a PHP site's app names its own.
    const backupPrefix = manifest?.tablePrefix;
    if (site.app === 'wordpress' && backupPrefix && TABLE_PREFIX_RE.test(backupPrefix) && backupPrefix !== site.tablePrefix) {
      ctx.info(`The backup's tables start with ${backupPrefix}, not ${site.tablePrefix}; recreating the container to match…`);
      recreate.tablePrefix = backupPrefix;
    }
    if (recreate.phpVersion || recreate.tablePrefix) {
      if (recreate.phpVersion) {
        const { ensureSiteImage } = await import('./sites.js');
        await ensureSiteImage(ctx, server, s.config, recreate.phpVersion);
      }
      const { failedSwitchToKeep } = await import('./sites.js');
      // A site that could not move to the new PHP setup stays where it is, unless it is changing PHP.
      const stayOn = recreate.phpVersion ? null : await failedSwitchToKeep(server, s, site);
      await server.docker.removeContainer(site.containerName);
      updateSiteRow(s.db, site.id, recreate);
      const { siteContainerSpec, siteRuntimeFrom } = await import('../../services/siteSpec.js');
      const restored = loadSite(s.db, site.id);
      await server.docker.createSiteContainer(await siteContainerSpec(s, server, restored, siteDomains(site), siteRuntimeFrom(s.settings, restored), stayOn ? { from: stayOn } : {}));
    }

    // After that recreate: it can be what takes the site to stack 2. A backup can be older than that,
    // and then its .user.ini files never ran.
    if (!isContainerApp(site)) await migrateArrivedFiles(ctx, server, s, loadSite(s.db, site.id), { inForce: manifest?.stack === 2 });

    ctx.info('Starting site…');
    await startSiteContainer(server, s, site, ctx);
    updateSiteRow(s.db, site.id, { status: 'running' });

    // If domains changed since the backup, point WordPress at the current primary. A PHP site's
    // own config is its own to change.
    const currentPrimary = siteDomains(site)[0]!;
    const backupPrimary = manifest?.domains?.[0];
    if (site.app !== 'wordpress' && backupPrimary && backupPrimary !== currentPrimary) {
      ctx.info(`The backup used ${backupPrimary}. If the site's own config names its address, change it there to ${currentPrimary}.`);
    } else if (backupPrimary && backupPrimary !== currentPrimary) {
      const oldUrl = siteUrl(s.config, backupPrimary);
      const newUrl = siteUrl(s.config, currentPrimary);
      ctx.info(`Backup used ${backupPrimary}; rewriting URLs to ${currentPrimary}…`);
      await server.wp.optionUpdate(site.containerName, 'home', newUrl);
      await server.wp.optionUpdate(site.containerName, 'siteurl', newUrl);
      await server.wp.searchReplace(site.containerName, oldUrl, newUrl);
      // The backup's plugins were activated for the old URL; let their recipes follow the move.
      await runLicenseHook(ctx, s, server, site, 'afterUrlChange', { url: newUrl, oldUrl, newUrl });
    }

    const up = await probeSite(server, site.containerName, currentPrimary, s.config.probeTimeoutMs, probeOptsFor(site));
    if (!up) ctx.warn('Site did not answer the post-restore smoke check - check container logs.');
    ctx.info('Restore complete.');
    ctx.setResult({ backupId: backup.id });
  } catch (err) {
    if (touched) {
      updateSiteRow(s.db, site.id, { status: 'error' });
    } else {
      ctx.warn('Nothing was changed - the site is still running from its current files.');
    }
    if (safetyCopy) {
      ctx.error(`Restore failed AFTER the file swap. Previous files are preserved at: ${safetyCopy}`);
    }
    throw err;
  } finally {
    s.monitor.busySlugs.delete(site.slug);
    resumeFtp?.();
  }
}

/**
 * What the backup's other databases need before anything is changed: each one the site still has
 * is replaced, one deleted since is made again - unless its name has gone to another site, or a
 * database of that name sits on the server unclaimed, and then the restore stops untouched.
 * Ones the site has that the backup lacks stay as they are.
 */
async function planExtraDatabases(
  ctx: JobContext<unknown>,
  s: CoreServices,
  site: SiteRow,
  backup: BackupRow,
): Promise<{ name: string; linked: boolean }[]> {
  const inBackup = manifestDatabases(await readManifest(s, backup.serverId, backup.path));
  const current = new Set(s.databases.extraNames(site.id));
  for (const name of current) {
    if (!inBackup.includes(name)) ctx.warn(`Database ${name} is not in this backup; it stays as it is.`);
  }
  const missing = inBackup.filter((n) => !current.has(n));
  if (missing.length > 0) {
    const onServer = new Set((await s.servers.handleFor(site.serverId).dbAdmin.inventory()).map((r) => r.name));
    for (const name of missing) {
      const owner = s.db.select().from(siteDatabases).where(eq(siteDatabases.name, name)).get();
      if (owner) throw new Error(`The backup's database ${name} is another site's now; nothing was changed`);
      if (onServer.has(name)) {
        throw new Error(
          `A database called ${name} is on the server and no site uses it; delete it under Databases, then restore again. Nothing was changed.`,
        );
      }
    }
  }
  return inBackup.map((name) => ({ name, linked: current.has(name) }));
}

/**
 * Whether the server's image for `phpVersion` can run a PHP site, building or pulling it first when
 * the server doesn't have it: the panel's own can.
 */
async function phpImageFor(ctx: JobContext<unknown>, s: CoreServices, server: ReturnType<CoreServices['servers']['handleFor']>, phpVersion: string): Promise<boolean> {
  const { ensureSiteImage } = await import('./sites.js');
  await ensureSiteImage(ctx, server, s.config, phpVersion);
  return imageRunsPhp(server.docker, siteImage(phpVersion));
}

async function readManifest(
  s: CoreServices,
  serverId: number,
  dir: string,
): Promise<{ phpVersion?: string; domains?: string[]; tablePrefix?: string; kind?: string; app?: string; webRoot?: unknown; databases?: unknown; stack?: unknown } | null> {
  try {
    const files = s.servers.handleFor(serverId).files;
    return JSON.parse(await files.readFile(path.join(dir, 'manifest.json')));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// backup.delete — several backups, everywhere

export const backupDeletePayload = z.object({
  // No upper bound here: the API caps what a request may name (MAX_BULK_BACKUP_DELETE), and a
  // site deletion names that site's backups, all of them, however many there are.
  backupIds: z.array(z.number().int().positive()).min(1),
  /**
   * The site deletion that queued this one. It is still finishing up when this starts, and is
   * done with the backups by then - without this, every one of them would read as in use.
   */
  parentJobId: z.number().int().positive().optional(),
  /**
   * Keep each site's newest complete backup (BackupService.isNewestOfItsSite), as it stands when
   * the deletion reaches it: the one left out when the ids were read may have been deleted since.
   */
  keepNewest: z.boolean().optional(),
});

/** Reasons a failed deletion's error spells out before it says "and N more". */
const REASONS_IN_ERROR = 3;

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** `#12 (shop, scheduled, 2026-10-01 03:00 UTC)` - enough to find it again in a list. */
function describeBackup(row: BackupRow): string {
  const when = new Date(row.createdAt).toISOString().slice(0, 16).replace('T', ' ');
  return `#${row.id} (${row.siteSlug}, ${row.type}, ${when} UTC)`;
}

/**
 * Delete each backup the way the Delete button does - remote copies first, then the files and
 * the row - one after the other, in the `backup-delete` lane. A backup that is in use (being
 * written, restored, copied) is skipped rather than waited for, and one whose remote copy
 * cannot be removed is kept; either way the job ends failed and names it, because something
 * it was asked to delete is still there. One that is already gone counts as done.
 */
export async function backupDelete(ctx: JobContext<z.infer<typeof backupDeletePayload>>, s: CoreServices): Promise<void> {
  const { backupIds, parentJobId, keepNewest } = ctx.payload;
  const except = parentJobId === undefined ? [ctx.jobId] : [ctx.jobId, parentJobId];
  const log = { info: (m: string) => ctx.info(m), warn: (m: string) => ctx.warn(m), error: (m: string) => ctx.error(m) };
  let deleted = 0;
  let alreadyGone = 0;
  let keptByPolicy = 0;
  let keptNewest = 0;
  let freedBytes = 0;
  const notDeleted: string[] = [];
  const report = () =>
    ctx.setResult({
      requested: backupIds.length,
      deleted,
      alreadyGone,
      notDeleted: notDeleted.length,
      freedBytes,
      ...(keptByPolicy > 0 ? { keptByPolicy } : {}),
      ...(keptNewest > 0 ? { keptNewest } : {}),
    });

  ctx.info(`Deleting ${backupIds.length} backup${backupIds.length === 1 ? '' : 's'}…`);
  report();
  for (const id of backupIds) {
    ctx.checkCanceled();
    const row = s.db.select().from(backups).where(eq(backups.id, id)).get();
    if (!row) {
      alreadyGone++;
      report();
      continue;
    }
    const what = describeBackup(row);
    // The newest a site keeps is one nothing else is taking either - as things stand at this
    // backup: deleting the ones before it took a while, and other deletions may have come since.
    if (keepNewest && s.backup.isNewestOfItsSite(row, s.backup.goingAway(ctx.jobId))) {
      keptNewest++;
      ctx.info(`Kept ${what}: it is the newest backup ${row.type === 'panel' ? 'of the panel' : `${row.siteSlug} has`}`);
      report();
      continue;
    }
    const blocker = s.backup.deletionBlocker(row, except);
    if (blocker) {
      notDeleted.push(blocker);
      ctx.warn(`Kept ${what}: ${blocker}`);
      report();
      continue;
    }
    try {
      const out = await s.offsite.deleteEverywhere(row, log);
      keptByPolicy += out.keptByPolicy;
      if (out.purgeFailed > 0) {
        const reason = `${what}: ${out.purgeFailed} remote copy/copies could not be removed, so the backup was kept`;
        notDeleted.push(reason);
        ctx.error(`Kept ${reason}`);
      } else {
        deleted++;
        freedBytes += row.sizeBytes ?? 0;
        ctx.info(`Deleted ${what}`);
      }
    } catch (err) {
      // Its server unreachable, most likely: the row stays, so the files are not orphaned silently.
      notDeleted.push(`${what}: ${errMsg(err)}`);
      ctx.error(`Could not delete ${what}: ${errMsg(err)}`);
    }
    report();
  }

  if (keptByPolicy > 0) {
    ctx.warn(
      `${keptByPolicy} remote copy/copies were left in place because their destination manages its own retention. ` +
        `Remove them with your provider's tools if you want them gone.`,
    );
  }
  if (alreadyGone > 0) ctx.info(`${alreadyGone} had already been deleted.`);
  if (keptNewest > 0) ctx.info(`${keptNewest} kept as their site's newest backup.`);
  if (notDeleted.length > 0) {
    const more = notDeleted.length > REASONS_IN_ERROR ? `; and ${notDeleted.length - REASONS_IN_ERROR} more, see the log` : '';
    throw new Error(
      `${notDeleted.length} of ${backupIds.length} backups were not deleted: ` +
        `${notDeleted.slice(0, REASONS_IN_ERROR).join('; ')}${more}`,
    );
  }
  ctx.info(`Done: ${deleted} deleted.`);
}
