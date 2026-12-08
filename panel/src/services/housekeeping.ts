// @docs backups/delete-old, backups/offsite, security/privacy, servers/resources, sites/move
import dns from 'node:dns/promises';
import { and, eq, inArray, lt, sql } from 'drizzle-orm';
import { batches, jobs, moveCleanups, serverStats, sessions, siteStats, type MoveCleanupRow } from '../db/schema.js';
import type { JobWorker } from '../jobs/worker.js';
import { ApiActivityService } from './apiActivity.js';
import { countsForBackup } from './backupPolicy.js';
import { cleanDocker } from './dockerCleanup.js';
import { pruneOAuth } from './oauth.js';
import { queueDueHandovers } from '../jobs/handlers/recover.js';
import type { CoreServices } from './index.js';
import type { MoveHostCheckDto } from '../../shared/types.js';

/**
 * The nightly pruning run, as the `system.housekeeping` job (queued at 04:00 by the
 * `housekeeping` schedule, or by "Run now"). It used to run inline in the scheduler, where
 * all anyone ever saw of it was a few lines in `docker logs`; as a job its steps are in the
 * Jobs list, with a log and an outcome.
 */

export type Resolver = (host: string) => Promise<string[]>;

export interface HousekeepingLog {
  info(message: string): void;
  warn(message: string): void;
}

export interface HousekeepingResolvers {
  resolve4?: Resolver;
  resolve6?: Resolver;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export async function runHousekeeping(
  s: CoreServices,
  log: HousekeepingLog,
  checkCanceled: () => void = () => undefined,
  resolvers: HousekeepingResolvers = {},
): Promise<Record<string, number>> {
  const result: Record<string, number> = {};

  // First, so retention below reads each backup as it is on disk: a reinstalled server, or a
  // panel database restored onto a new machine, lists backups whose files went with the old disk.
  result.backupFilesGone = 0;
  for (const server of s.servers.listRows()) {
    if (server.status === 'unreachable') continue;
    try {
      const checked = await s.backup.checkFiles(server.id);
      result.backupFilesGone += checked.gone;
      if (checked.gone > 0) log.warn(`Backups on "${server.name}": ${checked.gone} no longer have their files there`);
      if (checked.back > 0) log.info(`Backups on "${server.name}": ${checked.back} have their files there again`);
    } catch (err) {
      log.warn(`Backups on "${server.name}" not checked: ${errorText(err)}`);
    }
  }
  checkCanceled();

  // Each site's own counts, or Settings'. None kept on the server (0): what cannot leave it is kept
  // as its copies would be, by the remote count.
  const retention = s.settings.backupCountOnServer();
  const { deleted, offsiteOnly } = await s.backup.prune((site) => countsForBackup(s.db, s.settings, site), 0, { checkCanceled });
  result.backupsPruned = deleted;
  const keeping = retention > 0 ? `keeping ${retention} per site by default` : 'none kept on the server once copied, by default';
  log.info(
    deleted > 0
      ? `Backup retention: removed ${deleted} old scheduled backups (${keeping})`
      : `Backup retention: nothing to remove (${keeping})`,
  );
  if (offsiteOnly > 0) {
    log.info(
      `Backup retention: ${offsiteOnly} backup(s) past local retention kept as offsite-only ` +
        `(their files were removed, the offsite copies remain)`,
    );
  }
  checkCanceled();

  // Then by age, the kinds the count does not keep: what is older than its keep period, Settings'
  // or its site's own. A getter: a keep period changed while the run is going counts from the next
  // backup on.
  const keepDays = {
    get sites() {
      return s.settings.get('backupKeepDays') || 0;
    },
  };
  // A site that keeps none on the server: a copied backup leaves through the compare, not here.
  const aged = await s.backup.expire(keepDays, {
    checkCanceled,
    uncopiedOnly: (row) => countsForBackup(s.db, s.settings, row).server === 0,
  });
  result.oldBackupsDeleted = aged.deleted;
  if (aged.deleted > 0) log.info(`Backup age: deleted ${aged.deleted} backup(s) older than their keep period`);
  else if (keepDays.sites > 0) log.info('Backup age: nothing older than its keep period');
  if (aged.offsiteOnly > 0) {
    log.info(
      `Backup age: ${aged.offsiteOnly} backup(s) past their keep period kept as offsite-only ` +
        `(their files were removed, the offsite copies remain)`,
    );
  }
  checkCanceled();

  // After the local prune, never before: a copy goes only once its backup has left the server, so
  // the server's retention goes first. As on the server unless Settings -> Backups says otherwise.
  // A copy that cannot be removed stays, and says why here.
  const copyLog = { info: () => undefined, warn: (m: string) => log.warn(m), error: (m: string) => log.warn(m) };
  const purged = await s.offsite.applyRetention(s.offsite.retention(), copyLog).catch((err: unknown) => {
    log.warn(`Offsite retention failed: ${errorText(err)}`);
    return 0;
  });
  result.offsiteCopiesPurged = purged;
  if (purged > 0) log.info(`Offsite retention: removed ${purged} old copies`);
  await s.offsite.alertOnFailures().catch(() => undefined);
  await s.backup.gcSafetyCopies();
  checkCanceled();

  // Imports that waited for the old site too long, and failed ones nobody continued.
  const importsCleared = await s.imports.prune().catch((err: unknown) => {
    log.warn(`Import clear-up failed: ${errorText(err)}`);
    return 0;
  });
  result.importsCleared = importsCleared;
  if (importsCleared > 0) log.info(`Imports: cleared ${importsCleared} that waited or failed too long`);
  checkCanceled();

  // Sites hosted elsewhere: connections that waited for their plugin too long, and the copies of
  // sites that were removed since.
  const connectionsCleared = s.connections.prune();
  result.connectionsCleared = connectionsCleared;
  if (connectionsCleared > 0) log.info(`Connections: cleared ${connectionsCleared} that waited too long`);
  result.copiesRemoved = await s.externalBackups.pruneOrphans((line) => log.info(line)).catch((err: unknown) => {
    log.warn(`Clearing away the copies of removed sites failed: ${errorText(err)}`);
    return 0;
  });
  checkCanceled();

  // A recovered site's old server that answers again and was not handed over yet (the server
  // check that saw it come back queues it too; this catches one that was missed).
  result.handoversQueued = await queueDueHandovers(s);
  if (result.handoversQueued > 0) log.info(`Recovered sites: stopping ${result.handoversQueued} old copies on servers that answer again`);
  result.movesFinalized = await autoFinalizeMoves(s, s.worker, log, resolvers);
  checkCanceled();

  // Dumps uploaded for an import that never ran, or one that failed and was not run again.
  result.databaseUploadsRemoved = await s.databases.pruneUploads().catch((err: unknown) => {
    log.warn(`Clearing old database uploads failed: ${errorText(err)}`);
    return 0;
  });
  if (result.databaseUploadsRemoved > 0) log.info(`Database uploads: removed ${result.databaseUploadsRemoved} older than a day`);
  // Duplicator packages nobody made a site from within a day of the last chunk.
  result.packageUploadsRemoved = await s.packages.removeStale().catch((err: unknown) => {
    log.warn(`Clearing old package uploads failed: ${errorText(err)}`);
    return 0;
  });
  if (result.packageUploadsRemoved > 0) log.info(`Package uploads: removed ${result.packageUploadsRemoved} older than a day`);
  checkCanceled();

  // Docker on every server: images nothing runs or needs any more, and the build cache.
  const docker = await cleanDocker(s, log, checkCanceled);
  result.dockerImagesRemoved = docker.imagesRemoved;
  result.buildCacheFreedBytes = docker.buildCacheFreedBytes;

  const statsCutoff = Date.now() - (s.settings.get('monitorRetentionDays') || 7) * 24 * 3600_000;
  s.db.delete(siteStats).where(lt(siteStats.ts, statsCutoff)).run();
  s.db.delete(serverStats).where(lt(serverStats.ts, statsCutoff)).run();

  const mailRemoved = s.mail.prune(s.settings.get('mailRetentionDays') || 30);
  result.mailRowsPruned = mailRemoved;
  if (mailRemoved > 0) log.info(`Mail retention: removed ${mailRemoved} old traffic rows`);

  // Retention plus the row cap, which is what stops one client polling every second
  // from turning "keep 90 days" into a multi-million-row table inside the nightly
  // panel snapshot.
  const apiRemoved = new ApiActivityService(s.db).prune(s.settings.get('apiActivityRetentionDays') || 30);
  result.apiRequestsPruned = apiRemoved;
  if (apiRemoved > 0) log.info(`API activity retention: removed ${apiRemoved} old request rows`);

  // Blocked requests follow the statistics' retention, and their addresses the statistics'
  // address retention; ended blocks go after `security.historyDays`.
  const securityRemoved = s.securityEvents.prune() + s.blocklist.prune();
  result.securityRowsPruned = securityRemoved;
  if (securityRemoved > 0) log.info(`Security retention: removed or blanked ${securityRemoved} old rows`);

  // Malware scans: each site keeps its last hundred scans and a year of resolved findings;
  // quarantined copies go after `scan.quarantineKeepDays`, and 0 keeps them until deleted.
  const scansRemoved = s.malwareScan.prune();
  const quarantineRemoved = await s.quarantine.prune(s.settings.get('scanQuarantineKeepDays') || 0);
  result.scanRowsPruned = scansRemoved;
  result.quarantineDeleted = quarantineRemoved;
  if (scansRemoved > 0) log.info(`Malware scan history: removed ${scansRemoved} old rows`);
  if (quarantineRemoved > 0) log.info(`Quarantine: deleted ${quarantineRemoved} copies past their keep period`);
  checkCanceled();

  // MCP sign-in: expired tokens, connections left with none, apps nobody approved or used.
  const oauthRemoved = pruneOAuth(s.db);
  result.oauthRowsPruned = oauthRemoved;
  if (oauthRemoved > 0) log.info(`MCP sign-in: removed ${oauthRemoved} expired tokens, idle connections and unused apps`);

  const trafficRemoved = s.traffic.prune(
    s.settings.get('trafficRetentionDays') || 90,
    s.settings.get('trafficIpRetentionDays') || 7,
  );
  result.trafficRowsPruned = trafficRemoved;
  if (trafficRemoved > 0) log.info(`Visitor statistics retention: removed ${trafficRemoved} old rows`);
  checkCanceled();

  // Weekly, off the back of the nightly run rather than on a timer of its own: a
  // registry having a bad day just means tomorrow night tries again.
  if (await s.geoip.isStale()) {
    log.info('Refreshing the GeoIP database…');
    await s.geoip.refresh();
  }
  // The published ranges - Cloudflare's, Jetpack's, the AI assistants' - on the same weekly
  // footing. A failed fetch keeps the last good copy - or the one this version shipped with -
  // so nothing stops working.
  if (s.proxyRanges.isStale()) {
    const ranges = await s.proxyRanges.refresh();
    if (ranges.refreshed.length > 0) log.info(`Published address ranges refreshed: ${ranges.refreshed.join(', ')}`);
    if (ranges.failed.length > 0) log.warn(`Published address ranges not refreshed: ${ranges.failed.join(', ')} (the previous copy stays in use)`);
  }

  // Keep the vulnerability verdicts current even if today's scans were cancelled: a new
  // advisory against a version nobody upgraded still has to show up. Then forget the
  // slugs no site has installed any more.
  if (s.vulnerabilities.enabled) {
    const feed = await s.vulnerabilities.refreshReferenced();
    if (feed.fetched > 0 || feed.failed > 0) {
      log.info(`Vulnerability feed: ${feed.fetched} slug(s) refreshed${feed.failed > 0 ? `, ${feed.failed} failed` : ''}`);
    }
    if (feed.fetched > 0) {
      s.wpInventory.recount();
      // A new advisory against a version a site already runs is news.
      await s.alerts.vulnerabilities().catch((err: unknown) => log.warn(`Vulnerability alerts failed: ${errorText(err)}`));
    }
  }
  const forgotten = s.vulnerabilities.pruneUnreferenced();
  if (forgotten > 0) log.info(`Vulnerability feed: dropped ${forgotten} unreferenced slug(s)`);
  checkCanceled();

  const retentionDays = s.settings.get('jobsRetentionDays') || 90;
  const jobsCutoff = Date.now() - retentionDays * 24 * 3600_000;
  const jobsRemoved = s.db
    .delete(jobs)
    .where(and(inArray(jobs.status, ['succeeded', 'failed', 'canceled']), lt(jobs.finishedAt, jobsCutoff)))
    .run().changes;
  result.jobsPruned = jobsRemoved;
  if (jobsRemoved > 0) log.info(`Job retention: removed ${jobsRemoved} finished job(s) older than ${retentionDays} days`);
  // A bulk run is only its jobs; once retention has taken those, the batch row is an empty
  // shell that would sit in "Recent bulk runs" forever showing nothing.
  s.db
    .delete(batches)
    .where(sql`not exists (select 1 from jobs where jobs.batch_id = ${batches.id})`)
    .run();

  s.db.delete(sessions).where(lt(sessions.expiresAt, Date.now())).run();
  log.info('Housekeeping done.');
  return result;
}

/**
 * When a move's old copy may go: a day after the cutover, as resolvers can hand out the old address
 * until then. For a recovered site, a day after its old server answered again and stopped that copy
 * (jobs/handlers/recover.ts handover): until then it may still have been serving.
 */
export function moveCleanupDueAt(cleanup: MoveCleanupRow): number {
  return (cleanup.handedOverAt ?? cleanup.createdAt) + 24 * 3600_000;
}

/** What the daily check of a moved site found. */
export interface MoveCheck {
  hosts: MoveHostCheckDto[];
  dueAt: number;
  /** Every hostname passed, and the move is a day old: the old copy can go. */
  ready: boolean;
}

/**
 * The daily check of one moved site, which "Check now" on its page runs too. It asks the machine's
 * resolver, as a visitor's would be asked, not the zone's own nameservers: what matters is what
 * visitors are handed.
 */
export async function checkMove(cleanup: MoveCleanupRow, resolvers: HousekeepingResolvers = {}): Promise<MoveCheck> {
  const resolve4 = resolvers.resolve4 ?? ((h: string) => dns.resolve4(h));
  const resolve6 = resolvers.resolve6 ?? ((h: string) => dns.resolve6(h));
  const hosts = await Promise.all(
    (JSON.parse(cleanup.verifyHosts) as string[]).map(async (host): Promise<MoveHostCheckDto> => {
      const [ipv4, ipv6] = await Promise.all([
        resolve4(host).catch(() => [] as string[]),
        resolve6(host).catch(() => [] as string[]),
      ]);
      // "Includes the target" was not enough: an answer that still lists the old address
      // as well keeps sending some clients to the copy about to be destroyed. And a host
      // with AAAA records is served over IPv6 by whatever they point at, which the panel
      // cannot verify (servers are registered by IPv4 only) - leave it to "Finalize now".
      const ok = ipv4.length > 0 && ipv4.every((ip) => ip === cleanup.targetIp) && ipv6.length === 0;
      return { host, ipv4, ipv6, ok };
    }),
  );
  const dueAt = moveCleanupDueAt(cleanup);
  // A recovered site's old copy that is not stopped yet never goes this way (the handover first).
  return { hosts, dueAt, ready: cleanup.handover !== 'pending' && Date.now() >= dueAt && hosts.every((h) => h.ok) };
}

/**
 * Tear down the parked source copy of moved sites once every hostname resolves ONLY to
 * the target IP and the move is at least 24h old (resolver caches) - or, for a recovered
 * site, 24h since its old server answered again and handed over. Returns how many
 * finalize jobs it queued.
 */
export async function autoFinalizeMoves(
  s: CoreServices,
  worker: JobWorker,
  log: HousekeepingLog,
  resolvers: HousekeepingResolvers = {},
): Promise<number> {
  const pending = s.db.select().from(moveCleanups).where(eq(moveCleanups.status, 'pending')).all();
  let queued = 0;
  for (const cleanup of pending) {
    // A recovered site's old server has not answered since: its copy there is not even stopped
    // yet (jobs/handlers/recover.ts). Once it is, the day counts from then (moveCleanupDueAt).
    if (cleanup.handover === 'pending') continue;
    if (Date.now() < moveCleanupDueAt(cleanup)) continue;
    // move_cleanups deliberately has no FK on source_server_id. Registering a job for a
    // server row that is gone would just fail every night, so say so once per run and
    // leave the record for a human.
    if (!s.servers.rowById(cleanup.sourceServerId)) {
      log.warn(
        `Move cleanup #${cleanup.id} for "${cleanup.siteSlug}" points at server ` +
          `#${cleanup.sourceServerId}, which no longer exists - clean that machine up by hand ` +
          `(docs/multi-server.md) and delete the cleanup record.`,
      );
      continue;
    }
    if (!(await checkMove(cleanup, resolvers)).ready) continue;
    try {
      worker.enqueue(
        'site.moveFinalize',
        { cleanupId: cleanup.id },
        { id: cleanup.siteId, slug: cleanup.siteSlug, serverId: cleanup.sourceServerId },
        { serverId: cleanup.sourceServerId },
      );
      queued++;
      log.info(`Move cleanup for "${cleanup.siteSlug}" queued (DNS verified on target)`);
    } catch {
      /* site busy with another job; the next run retries */
    }
  }
  return queued;
}
