// @docs sites/move
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { appEnv, type SiteRow } from '../../db/schema.js';
import { appRows, buildAppContainerSpec } from '../../services/appSpec.js';
import { chownAppFiles, gateMovedApp } from './apps.js';
import type { CoreServices } from '../../services/index.js';
import type { ServerHandle } from '../../servers/registry.js';
import type { JobContext } from '../context.js';
import { migrateArrivedFiles } from '../../services/siteMigration.js';
import { siteContainerSpec, sitePaths, siteRuntimeFrom } from '../../services/siteSpec.js';
import { ensureSiteNetwork, removeSiteNetwork } from '../../services/siteNetwork.js';
import { ensureSiteMountSources, probeOptsFor, probeSite, startSiteContainer, syncRelayAuth } from './shared.js';
import { hasDatabase, isContainerApp } from '../../lib/siteKind.js';
import { rmOn } from './moveHelpers.js';

/**
 * Where a site that does not exist on a server yet comes from:
 * - `archive`: a backup's two files (the move's staged snapshot). The archive holds the site's
 *   whole folder, so it is unpacked into the site's root; the dump is the panel's own, imported
 *   as root.
 * - `tree`: a WordPress folder already laid out on that server (an import's pull), moved into
 *   place in one rename - the staging folder is on the same filesystem. The dump came from
 *   another host, so it is imported as the site's own database user.
 */
export type StagedSiteSource =
  | {
      kind: 'archive';
      filesTarGz: string;
      /** Null for a site with no database of its own (a PHP site's is optional). */
      dbSqlGz: string | null;
      /** The site's other databases (site_databases), each with its dump in the archive. */
      extraDbs?: { name: string; sqlGz: string }[];
      /** It ran on PHP-FPM where it comes from, so its .user.ini files are what it ran with. */
      ranOnFpm: boolean;
    }
  | { kind: 'tree'; wordpressDir: string; dbSqlGz: string };

/**
 * The site's protection pin (SecurityService.pin), held from just before its container is created.
 * A holder rather than a return value: when a later step fails, the caller still has to release
 * it - after its rollback has removed the container, which is the order the move has always kept.
 */
export interface ProtectionHold {
  release: (() => void) | null;
}

/** MariaDB's answer to a database made under a name that is taken (1007), as the panel's and the CLI's errors carry it. */
const NAME_TAKEN = /Can't create database '[^']*'; database exists/;

/**
 * Bring a site up on a server it does not exist on yet, from staged files and a dump: files in
 * place, database, network, mail login, container, start - and a probe when asked. Every step
 * arms its compensation, so a caller that fails later rolls all of it back with
 * `ctx.runCompensations()`. Used by the move (`archive`) and by an import (`tree`).
 *
 * `routing: false` creates the container without a router, for a site that must not answer
 * before the caller has finished with it. `requireWpConfig` refuses a tree without
 * wp-config.php - a WordPress site's backup always has one; an import's never does (the image
 * writes it at start), and a PHP site has none.
 */
export async function restoreSiteOnServer(
  ctx: JobContext<unknown>,
  s: CoreServices,
  target: ServerHandle,
  site: SiteRow,
  domains: string[],
  source: StagedSiteSource,
  opts: {
    routing: boolean;
    requireWpConfig: boolean;
    protection: ProtectionHold;
    /** Runs once the files are in place, before they are handed to the site's user and before the database. */
    afterFiles?: () => Promise<void>;
    /** Runs once the container has started, before the probe. */
    afterStart?: () => Promise<void>;
    /** The probe that gates the caller's next step, and the line logged before it; null = none. */
    probe: { host: string; timeoutMs: number; message: string } | null;
    /** A container app's: the image its container is made from on the target. */
    appImage?: string;
    /**
     * Gets the name of each other database it made on the target, or may have made, when its create
     * failed part-way: the ones whose drop it arms, as against a name found taken there, which is
     * someone else's.
     */
    madeExtras?: Set<string>;
  },
): Promise<void> {
  const app = isContainerApp(site);
  if (app && !opts.appImage) throw new Error(`"${site.slug}" is a container app: its image has to be on "${target.name}" first.`);
  const paths = sitePaths(s.config, site.slug);

  ctx.info('Restoring files on the target…');
  await target.files.mkdirp(paths.root);
  if (source.kind === 'archive') {
    ctx.pushCompensation(`remove ${site.slug}'s files on "${target.name}"`, async () => {
      await rmOn(target, s.config.paths.sites, site.slug);
    });
    const untar = await target.exec.run('tar', ['-xzf', source.filesTarGz, '-C', paths.root], {
      timeoutMs: 60 * 60_000,
    });
    if (untar.exitCode !== 0) throw new Error(`File extraction failed: ${untar.stderr.slice(0, 300)}`);
    // The panel writes this folder from the site's row before every start (just below), so an
    // archive's copy is worth nothing, and none of it may stay: a file the panel doesn't write now
    // would still be there for the image to read.
    await target.files.rm(paths.runtimeDir);
  } else {
    // Back where they came from on a rollback, so a retry does not have to pull them again.
    ctx.pushCompensation(`move ${site.slug}'s files back to staging on "${target.name}"`, async () => {
      if (await target.files.exists(paths.wordpress)) await target.files.rename(paths.wordpress, source.wordpressDir);
      await rmOn(target, s.config.paths.sites, site.slug);
    });
    await target.files.rename(source.wordpressDir, paths.wordpress);
  }
  if (opts.requireWpConfig && !(await target.files.exists(path.join(paths.wordpress, 'wp-config.php')))) {
    throw new Error('Extracted tree has no wordpress/wp-config.php');
  }
  // The archive carries the site's config directory, but one taken before these mounts
  // existed does not - and a bind mount with no source on the target costs the site its
  // container there (see ensureSiteMountSources).
  await ensureSiteMountSources(target, s, site, ctx);
  await opts.afterFiles?.();
  // An app's folders are its user's, whoever that is; a site's are www-data's.
  if (app) await chownAppFiles(ctx, s, target, site);
  else await s.backup.chownWordpress(target, site.slug, (l, m) => ctx.log(l, m));

  // Compensations from here on are armed before the step they undo, and each tolerates the
  // resource not existing: a step can fail half-way (the database created, its user not) and
  // must not leave what it did make behind (see site.create). A PHP site may have no database.
  if (hasDatabase(site)) {
    ctx.info(`Creating database ${site.dbName} on the target…`);
    ctx.pushCompensation(`drop database ${site.dbName} on "${target.name}"`, async () => {
      await target.dbAdmin.dropSiteDb(site.dbName, site.dbUser);
    });
    await target.dbAdmin.createSiteDb(site.dbName, site.dbUser, site.dbPassword);
    ctx.info('Importing the database…');
    if (!source.dbSqlGz) throw new Error(`The site has a database, ${site.dbName}, and the copy holds no dump of it`);
    if (source.kind === 'archive') await target.dbAdmin.importFrom(source.dbSqlGz, site.dbName);
    else await target.dbAdmin.importFromAs(source.dbSqlGz, site.dbName, site.dbUser, site.dbPassword);
  }
  for (const extra of source.kind === 'archive' ? (source.extraDbs ?? []) : []) {
    ctx.info(`Creating and importing database ${extra.name} on the target…`);
    // Armed once the create is past the name, unlike the rest: a create that failed because the name
    // is taken there must not drop what it found. One that failed later may have made the database
    // and not dropped it again, its connection gone: that is dropped with the rest, or said to be left.
    const armDrop = () => {
      opts.madeExtras?.add(extra.name);
      ctx.pushCompensation(`drop database ${extra.name} on "${target.name}"`, async () => {
        await target.dbAdmin.dropDb(extra.name);
      });
    };
    try {
      await target.dbAdmin.createExtraDb(extra.name, site.dbUser);
    } catch (err) {
      if (!NAME_TAKEN.test(err instanceof Error ? err.message : String(err))) armDrop();
      throw err;
    }
    armDrop();
    await target.dbAdmin.importFrom(extra.sqlGz, extra.name);
  }
  ctx.checkCanceled();

  ctx.info('Creating the site network on the target…');
  ctx.pushCompensation(`remove ${site.slug}'s network on "${target.name}"`, () => removeSiteNetwork(target.docker, site.slug));
  const attached = await ensureSiteNetwork(target.docker, site.slug);
  if (attached.missing.length > 0) {
    ctx.warn(`Not attached to the site network on "${target.name}": ${attached.missing.join(', ')}.`);
  }
  // A site the target has never seen has no SASL login there yet - without this, wp_mail()
  // authenticates against nothing.
  await syncRelayAuth(ctx, s, site.slug);

  ctx.info('Starting the site on the target…');
  const releaseSecurity = s.security.pin(target.id, site.id);
  // A container app's routes, on the target from its start there: the source forwards to them once it has moved.
  const releaseRoutes = app ? s.appRoutes.pin(target.id, site.id) : () => undefined;
  opts.protection.release = () => {
    releaseSecurity();
    releaseRoutes();
  };
  await s.security.kick(target.id);
  ctx.pushCompensation(`remove container ${site.containerName} on "${target.name}"`, async () => {
    await target.docker.removeContainer(site.containerName, app ? { volumes: true } : undefined);
  });
  if (app) {
    const rows = appRows(s.db, site.id)!;
    const env = s.db.select().from(appEnv).where(eq(appEnv.siteId, site.id)).orderBy(appEnv.position).all();
    await target.docker.createSiteContainer(
      buildAppContainerSpec(s.config, { site, settings: rows.settings, env, mounts: rows.mounts, runtime: siteRuntimeFrom(s.settings, site), image: opts.appImage! }),
    );
  } else {
    await target.docker.createSiteContainer(
      await siteContainerSpec(s, target, site, domains, siteRuntimeFrom(s.settings, site), { routing: opts.routing }),
    );
    await migrateArrivedFiles(ctx, target, s, site, { inForce: source.kind === 'archive' && source.ranOnFpm });
  }
  await startSiteContainer(target, s, site, ctx);
  await opts.afterStart?.();

  if (app) {
    // Its own health path, asked on its network through Docker (a test's world answers it too): its
    // routes may answer nothing at / at all. A staged port first, then the app's: its routes there
    // are written after, onto the one it answered on.
    if (opts.probe) {
      ctx.info(opts.probe.message);
      await gateMovedApp(ctx, s, target, site);
    }
    await s.appRoutes.kick(target.id);
  } else if (opts.probe) {
    ctx.info(opts.probe.message);
    if (s.config.nodeEnv === 'test') {
      // No live HTTP in unit tests; the container state is the gate there.
      const state = await target.docker.containerState(site.containerName);
      if (state !== 'running') throw new Error('Site container is not running on the target - rolling back');
    } else {
      const up = await probeSite(target, site.containerName, opts.probe.host, opts.probe.timeoutMs, probeOptsFor(site));
      if (!up) throw new Error('Site did not answer on the target - rolling back (source untouched)');
    }
  }
  ctx.checkCanceled();
}
