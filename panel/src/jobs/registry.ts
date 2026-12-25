import type { z } from 'zod';
import { z as zod } from 'zod';
import type { JobType } from '../../shared/schemas.js';
import type { CoreServices } from '../services/index.js';
import type { JobContext } from './context.js';
import {
  siteChangePhp,
  siteReconcile,
  siteReconcilePayload,
  siteChangePhpPayload,
  siteCreate,
  siteCreatePayload,
  siteCreateQueuedCancel,
  siteDelete,
  siteDeletePayload,
  siteIdPayload,
  siteRestart,
  siteStart,
  siteStop,
  siteUpdateDomains,
  siteUpdateDomainsPayload,
} from './handlers/sites.js';
import { siteObjectCache, siteObjectCachePayload } from './handlers/caches.js';
import {
  backupCreate,
  backupCreatePayload,
  backupDelete,
  backupDeletePayload,
  backupRestore,
  backupRestorePayload,
} from './handlers/backups.js';
import {
  backupFetch,
  backupFetchPayload,
  backupOffsite,
  backupOffsitePayload,
  backupOffsitePurge,
  backupOffsitePurgePayload,
  panelSnapshot,
  panelSnapshotPayload,
} from './handlers/offsite.js';
import { serverRelocateBackups, serverRelocateBackupsPayload } from './handlers/storage.js';
import {
  wpBulkTask,
  wpBulkTaskPayload,
  wpCoreUpdate,
  wpCoreUpdatePayload,
  wpRecipes,
  wpRecipesPayload,
  wpPluginTask,
  wpPluginTaskPayload,
  wpScanAll,
  wpScanAllPayload,
  wpThemeTask,
  wpThemeTaskPayload,
} from './handlers/wp.js';
import {
  serverApplySiteLimits,
  serverApplySiteLimitsPayload,
  serverRefreshSiteImages,
  serverRefreshSiteImagesPayload,
  serverProvision,
  serverProvisionPayload,
  serverProvisionQueuedCancel,
  serverSyncPlugins,
  serverSyncPluginsPayload,
} from './handlers/servers.js';
import { siteMove, siteMoveFinalize, siteMoveFinalizePayload, siteMovePayload } from './handlers/move.js';
import { siteRecover, siteRecoverHandover, siteRecoverHandoverPayload, siteRecoverPayload } from './handlers/recover.js';
import { siteImport, siteImportFinish, siteImportFinishPayload, siteImportPayload, siteImportQueuedCancel } from './handlers/import.js';
import { siteImportRefresh, siteImportRefreshPayload } from './handlers/importRefresh.js';
import { systemPostUpdate, systemPostUpdatePayload } from './handlers/systemUpdate.js';
import { filesCompress, filesCompressPayload, filesExtract, filesExtractPayload } from './handlers/files.js';
import {
  databaseAlter,
  databaseAlterPayload,
  databaseCreate,
  databaseCreatePayload,
  databaseDelete,
  databaseDeletePayload,
  databaseDeleteUnused,
  databaseDeleteUnusedPayload,
  databaseImport,
  databaseImportPayload,
  databasePassword,
  databasePasswordPayload,
} from './handlers/databases.js';
import { siteShell, siteShellPayload, wpCli, wpCliPayload, wpRest, wpRestPayload } from './handlers/exec.js';
import { housekeepingPayload, systemHousekeeping } from './handlers/housekeeping.js';
import { pluginZipCheck, pluginZipCheckPayload, siteMalwareScan, siteMalwareScanPayload, wpReinstall, wpReinstallPayload } from './handlers/security.js';
import { appDeploy, appDeployPayload, appDeployQueuedCancel, appMountUpload, appMountUploadPayload, appMountUploadQueuedCancel } from './handlers/apps.js';

import { JobCanceledError, ModuleOffError } from '../lib/errors.js';
import { notRun } from '../modules/host.js';
import { INSTALLED_MODULES } from '../modules/installed.js';

export interface RegistryEntry<TSchema extends z.ZodType = z.ZodType> {
  payloadSchema: TSchema;
  handler: (ctx: JobContext<z.infer<TSchema>>, services: CoreServices) => Promise<void>;
  /**
   * How long one job may run (jobDeadline): 30 minutes when left out. A function works it out from
   * the job's payload, for a job that is asked to do more than its usual work - a backup first.
   */
  timeoutMs?: number | ((payload: z.infer<TSchema>) => number);
  /** Synchronous undo of state the enqueueing request reserved, when the job is canceled before it ran. */
  onQueuedCancel?: (payload: z.infer<TSchema>, services: CoreServices) => void;
  /**
   * The sites a job changes besides its own (`jobs.site_id`), from its payload. While one of them is
   * held for a change made outside the queue (JobWorker.holdSite), the job waits, as for its own.
   */
  alsoSites?: (payload: z.infer<TSchema>) => number[];
  /**
   * The job that runs this one as part of its own, from its payload: they are canceled together
   * (JobWorker.cancel). While that job runs, a cancel of this one is a cancel of that one: canceled
   * alone, its site would look free while that job still builds it, and undoes it later. While none of
   * them has started, all of them are canceled at once, which frees their sites.
   */
  runBy?: (payload: z.infer<TSchema>) => number | null;
}

const entry = <TSchema extends z.ZodType>(
  payloadSchema: TSchema,
  handler: (ctx: JobContext<z.infer<TSchema>>, services: CoreServices) => Promise<void>,
  timeoutMs?: RegistryEntry<TSchema>['timeoutMs'],
  onQueuedCancel?: (payload: z.infer<TSchema>, services: CoreServices) => void,
): RegistryEntry<TSchema> => ({ payloadSchema, handler, timeoutMs, onQueuedCancel });

/** The longest delay a timer takes (about 24.8 days): Node fires a longer one at once. */
const MAX_DEADLINE_MS = 2 ** 31 - 1;

/**
 * One job's deadline: its type's, worked out from its payload where the type says how, and 30
 * minutes for a type that sets none, and never more than a timer takes.
 */
export function jobDeadline(entry: Pick<RegistryEntry, 'timeoutMs'> | undefined, payload: unknown): number {
  const ms = typeof entry?.timeoutMs === 'function' ? entry.timeoutMs(payload) : entry?.timeoutMs;
  return Math.min(ms ?? 30 * 60_000, MAX_DEADLINE_MS);
}

/**
 * How long a backup may take: a backup job's deadline, and what an update that backs the site up
 * first (`backupFirst`) gets on top of its own. Archiving a big site's files can take most of it,
 * and an update whose deadline ran out during the backup would fail without updating anything.
 */
const BACKUP_TIME_MS = 60 * 60_000;
const plusBackup =
  (ms: number) =>
  (payload: { backupFirst?: boolean }): number =>
    ms + (payload.backupFirst ? BACKUP_TIME_MS : 0);

/**
 * A recovery (jobs/handlers/recover.ts) fetches a backup and restores it, for each site it brings back
 * in turn: the sites that share routes with the first come back in its job. A fetch from a destination
 * may take as long as backup.fetch's 12 hours, and the restore comes after it.
 */
const RECOVER_SITE_MS = 15 * 3600_000;
const recoverDeadline = (payload: { together?: number[] }): number => RECOVER_SITE_MS * (1 + (payload.together?.length ?? 0));
const recoveredTogether = (payload: { together?: number[] }): number[] => payload.together ?? [];
const recoveredBy = (payload: { recoveredBy?: number }): number | null => payload.recoveredBy ?? null;

// Only tests queue it. `stepMs` lets one that just needs a job to have run skip the wait.
const demoPayload = zod.object({
  steps: zod.number().int().min(1).max(20).default(3),
  stepMs: zod.number().int().min(0).max(1000).default(200),
});

// Partial: entries land with their milestone; the worker rejects unknown types at run time.
const registry: Partial<Record<JobType, RegistryEntry>> = {
  demo: entry(demoPayload, async (ctx) => {
    for (let i = 1; i <= ctx.payload.steps; i++) {
      ctx.checkCanceled();
      ctx.info(`Demo step ${i}/${ctx.payload.steps}`);
      await new Promise((r) => setTimeout(r, ctx.payload.stepMs));
    }
    ctx.setResult({ steps: ctx.payload.steps });
  }, 60_000) as RegistryEntry,
  // A package's site comes with all its files and database: unpacked, loaded and backed up in the job.
  'site.create': entry(siteCreatePayload, siteCreate, (p) => (p.package ? 4 * 3600_000 : 30 * 60_000), siteCreateQueuedCancel) as RegistryEntry,
  'site.delete': entry(siteDeletePayload, siteDelete, 60 * 60_000) as RegistryEntry,
  'site.start': entry(siteIdPayload, siteStart, 5 * 60_000) as RegistryEntry,
  'site.stop': entry(siteIdPayload, siteStop, 5 * 60_000) as RegistryEntry,
  'site.restart': entry(siteIdPayload, siteRestart, 5 * 60_000) as RegistryEntry,
  'site.changePhp': entry(siteChangePhpPayload, siteChangePhp, 20 * 60_000) as RegistryEntry,
  'site.reconcile': entry(siteReconcilePayload, siteReconcile, 20 * 60_000) as RegistryEntry,
  'site.objectCache': entry(siteObjectCachePayload, siteObjectCache, 10 * 60_000) as RegistryEntry,
  'site.updateDomains': entry(siteUpdateDomainsPayload, siteUpdateDomains, 20 * 60_000) as RegistryEntry,
  'backup.create': entry(backupCreatePayload, backupCreate, BACKUP_TIME_MS) as RegistryEntry,
  'backup.restore': entry(backupRestorePayload, backupRestore, 60 * 60_000) as RegistryEntry,
  // Twelve hours: a first backfill of a year of backups over a domestic uplink is a real
  // thing to ask for, and the lane means nothing else is waiting on it.
  // An upload of up to 12 hours, then - where the files leave the server - a read-back of as long.
  'backup.offsite': entry(backupOffsitePayload, backupOffsite, 24 * 3600_000) as RegistryEntry,
  'backup.fetch': entry(backupFetchPayload, backupFetch, 12 * 3600_000) as RegistryEntry,
  'backup.offsitePurge': entry(backupOffsitePurgePayload, backupOffsitePurge, 6 * 3600_000) as RegistryEntry,
  // Each backup at a destination is one rclone purge; hundreds of them, at several
  // destinations, is hours rather than minutes.
  'backup.delete': entry(backupDeletePayload, backupDelete, 6 * 3600_000) as RegistryEntry,
  'panel.snapshot': entry(panelSnapshotPayload, panelSnapshot, 10 * 60_000) as RegistryEntry,
  // An update that backs the site up first gets the backup's time on top of its own.
  'wp.coreUpdate': entry(wpCoreUpdatePayload, wpCoreUpdate, plusBackup(20 * 60_000)) as RegistryEntry,
  'wp.pluginTask': entry(wpPluginTaskPayload, wpPluginTask, plusBackup(10 * 60_000)) as RegistryEntry,
  'wp.themeTask': entry(wpThemeTaskPayload, wpThemeTask, plusBackup(10 * 60_000)) as RegistryEntry,
  // Long: a bulk run can update thirty plugins and probe the site afterwards, all inside this
  // one job - after a backup, when it takes one.
  'wp.bulkTask': entry(wpBulkTaskPayload, wpBulkTask, plusBackup(30 * 60_000)) as RegistryEntry,
  // A fleet pass touches every running site on every server; the per-site work is small
  // but the sum of it on a big install is not.
  'wp.scanAll': entry(wpScanAllPayload, wpScanAll, 60 * 60_000) as RegistryEntry,
  // A few wp-cli calls per plugin, each a round trip to a vendor's licensing server.
  'wp.recipes': entry(wpRecipesPayload, wpRecipes, 15 * 60_000) as RegistryEntry,
  // A big archive is minutes of work; the exec inside has its own 30-minute deadline.
  'files.extract': entry(filesExtractPayload, filesExtract, 35 * 60_000) as RegistryEntry,
  'files.compress': entry(filesCompressPayload, filesCompress, 35 * 60_000) as RegistryEntry,
  'database.create': entry(databaseCreatePayload, databaseCreate),
  'database.delete': entry(databaseDeletePayload, databaseDelete),
  'database.password': entry(databasePasswordPayload, databasePassword),
  // Two hours for the dump itself (a gigabyte loads in minutes, not hours), and a backup's time when one goes first.
  'database.import': entry(databaseImportPayload, databaseImport, plusBackup(2 * 3600_000)),
  // An ALTER copies a big table row by row: it can take a while, and MariaDB is not hurried.
  'database.alter': entry(databaseAlterPayload, databaseAlter, 2 * 3600_000),
  'database.deleteUnused': entry(databaseDeleteUnusedPayload, databaseDeleteUnused),
  'server.syncPlugins': entry(serverSyncPluginsPayload, serverSyncPlugins, 10 * 60_000) as RegistryEntry,
  'server.provision': entry(serverProvisionPayload, serverProvision, 30 * 60_000, serverProvisionQueuedCancel) as RegistryEntry,
  'server.relocateBackups': entry(serverRelocateBackupsPayload, serverRelocateBackups, 12 * 3600_000) as RegistryEntry,
  'server.applySiteLimits': entry(serverApplySiteLimitsPayload, serverApplySiteLimits, 10 * 60_000) as RegistryEntry,
  // A build of every PHP version on a small server is minutes each; a pull is less.
  'server.refreshSiteImages': entry(serverRefreshSiteImagesPayload, serverRefreshSiteImages, 90 * 60_000) as RegistryEntry,
  'site.move': entry(siteMovePayload, siteMove, 180 * 60_000) as RegistryEntry,
  'site.recover': { ...entry(siteRecoverPayload, siteRecover, recoverDeadline), alsoSites: recoveredTogether, runBy: recoveredBy } as RegistryEntry,
  'site.recoverHandover': entry(siteRecoverHandoverPayload, siteRecoverHandover) as RegistryEntry,
  'site.moveFinalize': entry(siteMoveFinalizePayload, siteMoveFinalize, 15 * 60_000) as RegistryEntry,
  // A whole day: a big site over a slow old host is hours of requests, in a lane of its own.
  'site.import': entry(siteImportPayload, siteImport, 24 * 3600_000, siteImportQueuedCancel) as RegistryEntry,
  // Bounded like a restore: everything it reads is on the server already.
  'site.importFinish': entry(siteImportFinishPayload, siteImportFinish, 60 * 60_000) as RegistryEntry,
  // A whole database again, and what changed since: hours for a big site, holding its server.
  'site.importRefresh': entry(siteImportRefreshPayload, siteImportRefresh, 6 * 3600_000) as RegistryEntry,
  // Lane-less: it queues per-server work rather than doing any, so holding a server's lane
  // would only stop the jobs it just created from starting.
  'system.postUpdate': entry(systemPostUpdatePayload, systemPostUpdate, 30 * 60_000) as RegistryEntry,
  // A command carries its own 1-60 minute limit, enforced by `timeout` inside the container;
  // this is only the backstop behind it.
  'wp.cli': entry(wpCliPayload, wpCli, 65 * 60_000) as RegistryEntry,
  'site.shell': entry(siteShellPayload, siteShell, 65 * 60_000) as RegistryEntry,
  // The same 1-60 minutes, as curl's own --max-time.
  'wp.rest': entry(wpRestPayload, wpRest, 65 * 60_000) as RegistryEntry,
  // Its own `housekeeping` lane: pruning must neither wait behind an hour-long fleet scan in
  // the lane-less queue nor hold that queue up.
  'system.housekeeping': entry(housekeepingPayload, systemHousekeeping, 60 * 60_000) as RegistryEntry,
  // The scan keeps to `scan.timeoutMin` (at most four hours) itself; this is the backstop.
  'site.malwareScan': entry(siteMalwareScanPayload, siteMalwareScan, 5 * 3600_000) as RegistryEntry,
  // One zip, unpacked and scanned once; the scan's own time limit applies inside.
  'plugin.zipCheck': entry(pluginZipCheckPayload, pluginZipCheck, 2 * 3600_000) as RegistryEntry,
  // A download of WordPress or one plugin; WP-CLI's own call has a ten-minute deadline.
  'wp.reinstall': entry(wpReinstallPayload, wpReinstall, 15 * 60_000) as RegistryEntry,
  // A pull of a big image over a slow link, or an 8 GB upload streamed to a worker; its health
  // gate has its own limit (ten minutes at most). A backup first gets its time on top.
  // A deploy canceled while it waits lets go of its upload, which is used up all the same.
  'app.deploy': entry(appDeployPayload, appDeploy, plusBackup(60 * 60_000), appDeployQueuedCancel) as RegistryEntry,
  // Two runs of half an hour at most each (list, unpack), and a restart.
  'app.mountUpload': entry(appMountUploadPayload, appMountUpload, 65 * 60_000, appMountUploadQueuedCancel) as RegistryEntry,
};

// The modules' job types (src/modules/host.ts): the same for every panel, so they are here once. Each
// run counts as its module's work until it is over, also one that ran out of time and still unwinds.
// A switch-off cancels them: one that a request queued just after it does nothing, and one it stopped
// at work, at a request or between two steps, ends canceled too. Nothing of it failed.
for (const m of INSTALLED_MODULES) {
  for (const [type, job] of Object.entries(m.jobs ?? {})) {
    const run: RegistryEntry['handler'] = async (ctx, s) => {
      if (!s.modules.enabled(m.id)) {
        ctx.warn(notRun(m));
        throw new JobCanceledError();
      }
      const before = s.modules.switchCount(m.id);
      try {
        await job.handler(ctx, s);
      } catch (err) {
        const stopped = err instanceof JobCanceledError && s.modules.switchCount(m.id) !== before;
        if (!stopped && !(err instanceof ModuleOffError)) throw err;
        ctx.warn(`${m.name} was switched off: the rest was not done.`);
        throw new JobCanceledError();
      }
    };
    registry[type as JobType] = { ...job, handler: (ctx, s) => s.modules.track(m.id, run(ctx, s)) };
  }
}

export function getRegistry(): Partial<Record<JobType, RegistryEntry>> {
  return registry;
}

/**
 * Payload fields a job needs while it runs and nobody needs after: what a command was handed on
 * stdin (a password for `--prompt`, a prompt for WP Godmode) and a REST request's application
 * password. The worker drops them from the stored payload once the job has ended - succeeded,
 * failed, canceled or cut short by a restart - so they do not sit in panel.db, and in every panel
 * snapshot copied offsite, for as long as finished jobs are kept.
 */
export const SECRET_PAYLOAD_KEYS: Partial<Record<JobType, readonly string[]>> = {
  'wp.cli': ['stdin'],
  'wp.rest': ['auth'],
};

/**
 * Jobs that start, stop or replace their site's container, or change its WordPress code (an
 * update holds the site in maintenance mode while it runs). While one runs, the uptime check
 * leaves the site alone, and the site is checked as the job ends (MonitorService.holdChecks).
 * Without it, a check that landed in a container swap read Traefik's 404, and the site page
 * said Offline - offering a repair - for a site that was only going live, until the next check
 * a minute later.
 */
export const SITE_INTERRUPTING_JOBS: ReadonlySet<JobType> = new Set<JobType>([
  'site.create',
  'site.start',
  'site.stop',
  'site.restart',
  'site.changePhp',
  'site.reconcile',
  'site.updateDomains',
  'site.move',
  'site.recover',
  'site.importFinish',
  'site.importRefresh',
  'backup.restore',
  // The container is recreated with the new password.
  'database.password',
  // The site is stopped while a dump goes into its own database.
  'database.import',
  'wp.coreUpdate',
  'wp.pluginTask',
  'wp.themeTask',
  'wp.bulkTask',
  // Its routes are held, then its container replaced.
  'app.deploy',
  // The app restarts onto its new files.
  'app.mountUpload',
]);
