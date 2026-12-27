// @docs automations/jobs, get-started/how-it-works, help/troubleshooting, sites/caching
import { EventEmitter } from 'node:events';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { backups, jobs, servers, settings, sites, type JobRow } from '../db/schema.js';
import { RESTORED_FROM_SNAPSHOT } from '../db/restored.js';
import type { JobType } from '../../shared/schemas.js';
import { jobConflict } from '../lib/errors.js';
import { JobCanceledError } from '../lib/errors.js';
import { Turns } from '../lib/turns.js';
import type { CoreServices } from '../services/index.js';
import { readSitePhp } from '../services/phpReleases.js';
import { currentActor, withoutActor } from './actor.js';
import { JobContext } from './context.js';
import { SECRET_PAYLOAD_KEYS, SITE_INTERRUPTING_JOBS, getRegistry, jobDeadline } from './registry.js';
import { clearAfterChange, wpCliOnlyReads } from '../services/siteCaches.js';
import { migrateArrivedFiles } from '../services/siteMigration.js';
import { isContainerApp, isExternal, isPhpSite } from '../lib/siteKind.js';
import { summarizeJob } from './summaries.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const MAX_PARALLEL_JOBS = 8;
const STOP_GRACE_MS = 20_000;
/**
 * A site hold (holdSite) older than this is let go. Every change that takes one ends well
 * inside it - its commands have deadlines - so an older hold can only have leaked, and a
 * leaked one would keep the site's backups and updates from ever starting.
 */
const MAX_SITE_HOLD_MS = 15 * 60_000;

/**
 * What holdSite returns: called, it lets the site go. `renew()` restarts the clock
 * MAX_SITE_HOLD_MS counts against, for a change that is still under way when it nears.
 */
export type SiteHold = (() => void) & { renew(): void };

/**
 * Jobs that make, drop or replace a database: their servers are read again when they end, failed
 * or not, since one that failed half-way may have changed one all the same.
 */
const DATABASE_CHANGING_JOBS: ReadonlySet<JobType> = new Set<JobType>([
  'database.create',
  'database.delete',
  'database.import',
  'database.deleteUnused',
  'database.alter',
  'site.create',
  'site.delete',
  'site.move',
  'site.moveFinalize',
  'site.importFinish',
  'site.importRefresh',
  'backup.restore',
]);

/**
 * Jobs that can change what a site's visitors see, so its caches are emptied when they end. Whether
 * they failed or not: one that failed half-way may have changed plenty. Commands are in the list
 * because they can do anything: changedSiteContent lets the ones through that only read.
 */
const SITE_CONTENT_JOBS: ReadonlySet<JobType> = new Set<JobType>([
  'backup.restore',
  'site.importFinish',
  'site.importRefresh',
  'site.updateDomains',
  'site.move',
  'database.import',
  'database.alter',
  'wp.coreUpdate',
  'wp.pluginTask',
  'wp.themeTask',
  'wp.bulkTask',
  'wp.recipes',
  'wp.reinstall',
  'wp.cli',
  'site.shell',
  'wp.rest',
  'files.extract',
  'site.malwareScan',
]);

/**
 * Jobs that put a package's own files back: an update or a reinstall can bring a bare php_flag in a
 * plugin's .htaccess, which is a 500 for that folder until it is moved.
 */
const PACKAGE_JOBS: ReadonlySet<JobType> = new Set<JobType>(['wp.coreUpdate', 'wp.pluginTask', 'wp.themeTask', 'wp.bulkTask', 'wp.reinstall']);

/** Whether this job, as it went, changed anything of its site's. */
function changedSiteContent(type: JobType, payload: Record<string, unknown>, result: unknown): boolean {
  if (!SITE_CONTENT_JOBS.has(type)) return false;
  const outcome = (result ?? {}) as { nothingToDo?: unknown; quarantined?: unknown };
  if (type === 'wp.cli') return !wpCliOnlyReads(Array.isArray(payload.args) ? (payload.args as string[]) : []);
  if (type === 'wp.rest') return payload.method !== 'GET';
  if (type === 'wp.bulkTask') return outcome.nothingToDo !== true;
  // A scan reads. What it moves out of the site afterwards is another matter.
  if (type === 'site.malwareScan') return typeof outcome.quarantined === 'number' && outcome.quarantined > 0;
  return true;
}

export { execLane, laneServerId } from './lanes.js';
import { externalLane } from './lanes.js';

/**
 * Single in-process worker with per-SERVER lanes: at most one running job per server,
 * so all Docker/MariaDB mutations on one machine stay sequential (the original
 * correctness argument), while servers no longer block each other. Jobs without a
 * lane (e.g. demo) serialize among themselves. Two-server jobs (site.move) occupy
 * both their lanes via auxServerId.
 *
 * A job may instead take a NAMED lane (`jobs.lane`), which is orthogonal to the server
 * lanes: offsite uploads run in `offsite:<serverId>`, so at most one upload per server is
 * in flight, while that server's Docker and MariaDB work carries on beside it. An upload
 * can take hours; making it hold the server lane would mean no site on that machine could
 * be restarted until the bucket had caught up.
 */
export class JobWorker {
  private emitter = new EventEmitter();
  private stopping = false;
  private loopPromise: Promise<void> | null = null;
  private running = new Map<number, { ctx: JobContext; promise: Promise<void> }>();
  /**
   * Handlers whose job row already went `failed` (timeout) but that are still executing.
   * Their rows no longer say 'running', so the SQL lane check cannot see them - they are
   * tracked here and excluded in claimNext() until the handler actually settles.
   */
  private zombieLanes = new Map<number, { serverId: number | null; auxServerId: number | null; lane: string | null }>();
  /** Changes to a site made outside the queue that are still under way, per site (see holdSite). */
  private siteHolds = new Map<number, Set<{ since: number }>>();
  /** Changes to a site's runtime files under way, per site, each ended before the next (see inRuntimeTurn). */
  private readonly runtimeTurns = new Turns<number>();

  constructor(
    private readonly db: Db,
    private readonly services: CoreServices,
  ) {
    // See CoreServices.worker: handlers get `services`, and some of them (system.postUpdate)
    // need to queue follow-up jobs.
    this.services.worker = this;
  }

  /**
   * Run `change` once every change to the same site's runtime files asked for before it has ended. A
   * save of a site's caches reads its row, writes its files and reloads what reads them: two side by
   * side could end in the other order, and leave the files saying what the row no longer does. So
   * whatever reads the row for such a change reads it in here, after the one before it.
   */
  inRuntimeTurn<T>(siteId: number, change: () => Promise<T>): Promise<T> {
    return this.runtimeTurns.take(siteId, change);
  }

  /** The site's queued or running job, if it has one (there is never more than one). */
  activeSiteJob(siteId: number): { id: number; type: string } | null {
    return (
      this.db
        .select({ id: jobs.id, type: jobs.type })
        .from(jobs)
        .where(and(eq(jobs.siteId, siteId), inArray(jobs.status, ['queued', 'running'])))
        .limit(1)
        .get() ?? null
    );
  }

  /**
   * The site's backup that is queued or running, which its page offers to stop: the running one,
   * else the next to run. `stopping`: a stop was asked of it while it runs.
   */
  siteBackupJob(siteId: number): { id: number; status: 'queued' | 'running'; stopping: boolean } | null {
    const rows = this.db
      .select({ id: jobs.id, status: jobs.status })
      .from(jobs)
      .where(and(eq(jobs.siteId, siteId), eq(jobs.type, 'backup.create'), inArray(jobs.status, ['queued', 'running'])))
      .orderBy(asc(jobs.id))
      .all();
    const job = rows.find((row) => row.status === 'running') ?? rows[0];
    if (!job) return null;
    const status = job.status === 'running' ? 'running' : 'queued';
    return { id: job.id, status, stopping: status === 'running' && this.cancelRequested(job.id) };
  }

  /**
   * Hold a site for a change made outside the queue - a Web FTP save, move or delete - until
   * the returned function is called. Refused (job_conflict) while the site has a queued or
   * running job whose type `beside` does not name; and while the hold lasts, no job for the
   * site starts, nor one that changes it besides its own (RegistryEntry.alsoSites). One queued
   * meanwhile waits for the change rather than running beside it: a restore would otherwise
   * replace the folder under a save that then reports success.
   * Synchronous, like enqueue() and claimNext(), so nothing can come between the check and
   * the hold. A change that may outlast MAX_SITE_HOLD_MS renews the hold while it runs.
   */
  holdSite(site: { id: number; slug: string }, beside: ReadonlySet<string> = new Set()): SiteHold {
    const job = this.activeSiteJob(site.id);
    if (job && !beside.has(job.type)) {
      throw jobConflict(`Site "${site.slug}" is busy with job #${job.id} (${job.type}); try again once it has finished`);
    }
    const hold = { since: Date.now() };
    const holds = this.siteHolds.get(site.id) ?? new Set();
    holds.add(hold);
    this.siteHolds.set(site.id, holds);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      holds.delete(hold);
      if (holds.size === 0 && this.siteHolds.get(site.id) === holds) this.siteHolds.delete(site.id);
      // A job that waited for this site may start now rather than at the next idle poll.
      this.emitter.emit('job');
    };
    return Object.assign(release, {
      renew: () => {
        if (!released) hold.since = Date.now();
      },
    });
  }

  /** Sites with a change under way. A hold past MAX_SITE_HOLD_MS is let go, loudly. */
  private heldSites(): number[] {
    const now = Date.now();
    const held: number[] = [];
    for (const [siteId, holds] of this.siteHolds) {
      for (const hold of holds) {
        if (now - hold.since <= MAX_SITE_HOLD_MS) continue;
        holds.delete(hold);
        this.services.log.warn(
          `Site #${siteId} was held for a change for over ${MAX_SITE_HOLD_MS / 60_000} minutes; letting its jobs start`,
        );
      }
      if (holds.size > 0) held.push(siteId);
      else this.siteHolds.delete(siteId);
    }
    return held;
  }

  /**
   * Queued jobs that change one of these held sites besides their own (RegistryEntry.alsoSites), such
   * as a recovery that brings sites back together: they wait for the hold as a job of that site does.
   * No hold can start on such a site once the job is queued, since the site has a job of its own then
   * (services/recovery.ts queues one for each): holds that came first are the ones to wait for.
   */
  private changingHeld(held: number[]): number[] {
    const registry = getRegistry();
    const types = (Object.keys(registry) as JobType[]).filter((type) => registry[type]?.alsoSites);
    if (types.length === 0) return [];
    const heldIds = new Set(held);
    return this.db
      .select({ id: jobs.id, type: jobs.type, payload: jobs.payload })
      .from(jobs)
      .where(and(eq(jobs.status, 'queued'), inArray(jobs.type, types)))
      .all()
      .filter((job) => {
        const entry = registry[job.type as JobType]!;
        let payload: unknown;
        try {
          payload = JSON.parse(job.payload);
        } catch {
          return false; // it fails as it starts
        }
        const parsed = entry.payloadSchema.safeParse(payload);
        return parsed.success && entry.alsoSites!(parsed.data).some((id) => heldIds.has(id));
      })
      .map((job) => job.id);
  }

  /**
   * Insert a queued job. Enforces at most one queued/running job per site.
   * Callers may wrap this in a db.transaction together with related row inserts.
   * The lane defaults to the site's server; `opts` overrides for server-scoped jobs.
   * `opts.batchId` ties the job to a bulk run (see services/wpBulk.ts).
   */
  enqueue(
    type: JobType,
    payload: unknown,
    site?: { id: number; slug: string; serverId?: number },
    opts?: {
      serverId?: number;
      auxServerId?: number;
      /**
       * A named lane instead of the server lanes. Jobs in one named lane serialize with
       * each other and with nothing else - which is what lets a twelve-hour upload run
       * without holding up every site operation on that machine.
       */
      lane?: string;
      /** Shown on the Jobs page for lane jobs, which deliberately carry no siteId. */
      siteSlug?: string;
      /** Ties this job to a bulk WordPress run (see services/wpBulk.ts). */
      batchId?: number;
    },
  ): JobRow {
    if (site) {
      const existing = this.activeSiteJob(site.id);
      if (existing) {
        throw jobConflict(
          `Site "${site.slug}" already has an active job (#${existing.id} ${existing.type}); wait for it to finish`,
        );
      }
    }
    let serverId = opts?.serverId ?? site?.serverId ?? null;
    let lane = opts?.lane ?? null;
    if (site) {
      const row = this.db.select({ serverId: sites.serverId, kind: sites.kind }).from(sites).where(eq(sites.id, site.id)).get();
      // A site hosted elsewhere runs on none of the servers: every job of its own shares the
      // external lanes, whatever lane its type takes on a hosted site - so no call site has to say so.
      if (row?.kind === 'external') lane = externalLane(site.id);
      else if (lane === null && serverId === null) serverId = row?.serverId ?? null;
    }
    // A job occupies either the server lanes or a named one, never both: a laned job that
    // also held a server lane would be exactly the blocking the lane exists to avoid.
    if (lane !== null) serverId = null;
    // Who asked (src/jobs/actor.ts): the request, the schedule, or - with neither - the panel.
    const actor = currentActor();
    const row = this.db
      .insert(jobs)
      .values({
        type,
        siteId: site?.id ?? null,
        siteSlug: site?.slug ?? opts?.siteSlug ?? null,
        serverId,
        auxServerId: lane !== null ? null : (opts?.auxServerId ?? null),
        lane,
        batchId: opts?.batchId ?? null,
        payload: JSON.stringify(payload ?? {}),
        status: 'queued',
        createdAt: Date.now(),
        origin: actor?.origin ?? 'system',
        createdBy: actor?.createdBy ?? null,
        scheduleId: actor?.scheduleId ?? null,
        summary: this.summaryOf(type, payload),
      })
      .returning()
      .get();
    actor?.jobs?.push(row);
    queueMicrotask(() => this.emitter.emit('job'));
    return row;
  }

  /** Never lets a summary that cannot be written stop the job it describes from being queued. */
  private summaryOf(type: JobType, payload: unknown): string | null {
    try {
      return summarizeJob(type, payload, {
        server: (id) => this.db.select({ name: servers.name }).from(servers).where(eq(servers.id, id)).get()?.name ?? null,
      });
    } catch (err) {
      this.services.log.warn(`Could not summarize a ${type} job: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /**
   * A running job that was asked to stop and has not reached its next checkpoint yet. One that
   * another job runs as part of its own (RegistryEntry.runBy) stops with it: asked when that one was.
   */
  cancelRequested(jobId: number): boolean {
    const own = this.running.get(jobId);
    if (own) return own.ctx.cancelRequested;
    if (this.running.size === 0 && this.zombieLanes.size === 0) return false;
    const runner = this.runnerOf(jobId);
    if (runner === null) return false;
    // One still unwinding past its deadline was asked to stop then.
    return this.running.get(runner)?.ctx.cancelRequested ?? true;
  }

  /**
   * queued -> canceled. Running jobs get a best-effort flag checked between steps.
   *
   * A queued job's handler never ran, so neither did its compensations - but the request
   * that queued it may already have reserved state (a `provisioning` site row, a
   * `provisioning` server row). Registry entries undo that via `onQueuedCancel`, in the same
   * transaction as the status flip.
   *
   * Jobs that run together (RegistryEntry.runBy) are canceled together: one that a running job runs
   * as part of its own is that job's to stop, and its site stays that job's until it has; while none
   * of them has started, every one of them is canceled at once (cancelsWith).
   */
  cancel(jobId: number): 'canceled' | 'requested' | 'not_cancelable' {
    const runner = this.runnerOf(jobId);
    if (runner !== null) {
      // One timed out and still unwinding was asked to stop then. One past the point where it could
      // stop is refused (JobContext.closeCancel).
      const entry = this.running.get(runner);
      if (entry?.ctx.cancelClosed) return 'not_cancelable';
      entry?.ctx.askCancel();
      return 'requested';
    }
    const others: number[] = [];
    const canceled = this.db.transaction(() => {
      if (!this.cancelQueued(jobId)) return false;
      for (const other of this.cancelsWith(jobId)) if (this.cancelQueued(other.id)) others.push(other.id);
      return true;
    });
    if (canceled) {
      for (const id of others) new JobContext(id, {}, this.db).warn(`Canceled with job #${jobId}, which it runs together with.`);
      return 'canceled';
    }
    const entry = this.running.get(jobId);
    if (entry) {
      if (entry.ctx.cancelClosed) return 'not_cancelable';
      entry.ctx.askCancel();
      return 'requested';
    }
    return this.endLeftBehind(jobId) ? 'canceled' : 'not_cancelable';
  }

  /**
   * End every unfinished job of these types: one that waits is canceled now, with `why` in its log, and
   * one that runs is asked to stop at its next checkpoint.
   */
  endAll(types: readonly string[], why: string): void {
    const unfinished = this.db
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(inArray(jobs.type, [...types]), inArray(jobs.status, ['queued', 'running'])))
      .orderBy(asc(jobs.id))
      .all();
    for (const { id } of unfinished) if (this.cancel(id) === 'canceled') new JobContext(id, {}, this.db).warn(why);
  }

  /**
   * What a cancel of this running job does now, and why it would do nothing once it is past that point
   * (JobContext): the job's own, or for one that another job runs as part of its own, that job's.
   */
  cancelInfo(jobId: number): { note: string | null; closed: string | null } {
    let ctx = this.running.get(jobId)?.ctx;
    if (!ctx && this.running.size > 0) {
      const runner = this.runnerOf(jobId);
      ctx = runner === null ? undefined : this.running.get(runner)?.ctx;
    }
    return { note: ctx?.cancelNote ?? null, closed: ctx?.cancelClosed ?? null };
  }

  /**
   * A job that another runs as part of its own (RegistryEntry.runBy), whose row still says running
   * when neither runs any more - left behind - would keep its site busy until the panel restarts. A
   * cancel ends it: whether it did.
   */
  private endLeftBehind(jobId: number): boolean {
    const job = this.db.select({ type: jobs.type, status: jobs.status, siteId: jobs.siteId }).from(jobs).where(eq(jobs.id, jobId)).get();
    if (!job || job.status !== 'running' || !getRegistry()[job.type as JobType]?.runBy) return false;
    if (this.running.has(jobId) || this.zombieLanes.has(jobId)) return false;
    const ended = this.db
      .update(jobs)
      .set({ status: 'canceled', finishedAt: Date.now() })
      .where(and(eq(jobs.id, jobId), eq(jobs.status, 'running')))
      .run().changes;
    if (ended > 0) {
      new JobContext(jobId, {}, this.db).warn('Canceled: nothing ran it any more.');
      this.services.hooks.emit('job.finished', { id: jobId, type: job.type, siteId: job.siteId, status: 'canceled' });
    }
    return ended > 0;
  }

  /** queued -> canceled for one job, with what its request reserved undone: whether it was queued. */
  private cancelQueued(jobId: number): boolean {
    const job = this.db
      .update(jobs)
      .set({ status: 'canceled', finishedAt: Date.now() })
      .where(and(eq(jobs.id, jobId), eq(jobs.status, 'queued')))
      .returning({ id: jobs.id, type: jobs.type, payload: jobs.payload, siteId: jobs.siteId })
      .get();
    if (!job) return false;
    const entry = getRegistry()[job.type as JobType];
    if (entry?.onQueuedCancel) {
      const parsed = entry.payloadSchema.safeParse(JSON.parse(job.payload));
      if (parsed.success) entry.onQueuedCancel(parsed.data, this.services);
    }
    this.forgetSecrets(job);
    this.services.hooks.emit('job.finished', { id: job.id, type: job.type, siteId: job.siteId, status: 'canceled' });
    return true;
  }

  /**
   * The other unfinished jobs that run together with this one (RegistryEntry.runBy): the job that runs
   * the others as part of its own, first, and those. A cancel of one is a cancel of all of them. None
   * for a job that runs alone.
   */
  cancelsWith(jobId: number): { id: number; siteSlug: string | null; status: string }[] {
    const job = this.db.select({ type: jobs.type, payload: jobs.payload }).from(jobs).where(eq(jobs.id, jobId)).get();
    const entry = job ? getRegistry()[job.type as JobType] : undefined;
    if (!job || !entry?.runBy) return [];
    const runBy = entry.runBy;
    const runnerOf = (payload: string): number | null => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(payload);
      } catch {
        return null;
      }
      const ok = entry.payloadSchema.safeParse(parsed);
      return ok.success ? runBy(ok.data) : null;
    };
    const lead = runnerOf(job.payload) ?? jobId;
    return this.db
      .select({ id: jobs.id, payload: jobs.payload, siteSlug: jobs.siteSlug, status: jobs.status })
      .from(jobs)
      .where(and(eq(jobs.type, job.type), inArray(jobs.status, ['queued', 'running'])))
      .orderBy(jobs.id)
      .all()
      .filter((row) => row.id !== jobId && (row.id === lead || runnerOf(row.payload) === lead))
      .map(({ id, siteSlug, status }) => ({ id, siteSlug, status }));
  }

  /** The job, running or still unwinding, that runs this unfinished one as part of its own (RegistryEntry.runBy). */
  private runnerOf(jobId: number): number | null {
    const job = this.db.select({ type: jobs.type, payload: jobs.payload, status: jobs.status }).from(jobs).where(eq(jobs.id, jobId)).get();
    const entry = job ? getRegistry()[job.type as JobType] : undefined;
    if (!job || (job.status !== 'queued' && job.status !== 'running') || !entry?.runBy) return null;
    let payload: unknown;
    try {
      payload = JSON.parse(job.payload);
    } catch {
      return null;
    }
    const parsed = entry.payloadSchema.safeParse(payload);
    const runner = parsed.success ? entry.runBy(parsed.data) : null;
    return runner !== null && runner !== jobId && (this.running.has(runner) || this.zombieLanes.has(runner)) ? runner : null;
  }

  /**
   * Crash recovery: interrupted jobs -> failed, and the secrets of every ended job dropped;
   * orphaned transitional sites -> error; backups cut off half-written -> failed.
   */
  reconcileOnBoot(): void {
    const interrupted = this.db
      .update(jobs)
      .set({ status: 'failed', error: 'Interrupted by panel restart', finishedAt: Date.now() })
      .where(eq(jobs.status, 'running'))
      .returning({ id: jobs.id, type: jobs.type, siteId: jobs.siteId })
      .all();
    this.forgetOldSecrets();
    for (const job of interrupted) {
      this.services.log.warn(`Job #${job.id} was running at shutdown; marked failed`);
      this.services.hooks.emit('job.finished', { id: job.id, type: job.type, siteId: job.siteId, status: 'failed' });
      if (job.type === 'site.move') {
        this.services.log.warn(
          `Job #${job.id} was a site move - re-run the move; leftovers on the target are cleaned automatically by its preflight`,
        );
      }
    }
    this.retireRestoredQueue();
    const orphaned = this.db
      .update(sites)
      .set({ status: 'error', updatedAt: Date.now() })
      .where(inArray(sites.status, ['provisioning', 'deleting']))
      .returning({ slug: sites.slug })
      .all();
    for (const site of orphaned) {
      this.services.log.warn(`Site "${site.slug}" was mid-transition at shutdown; marked error`);
    }
    // A backup is only ever written inside a job, so one still "creating" now went down with
    // it. Left as it was, it could never be deleted (a backup being written is refused); failed,
    // it can - and deleting it removes whatever it had written.
    const halfWritten = this.db
      .update(backups)
      .set({ status: 'failed' })
      .where(eq(backups.status, 'creating'))
      .returning({ id: backups.id, siteSlug: backups.siteSlug })
      .all();
    for (const backup of halfWritten) {
      this.services.log.warn(`Backup #${backup.id} of "${backup.siteSlug}" was being written at shutdown; marked failed`);
    }
  }

  /**
   * The first start on a database restored from a snapshot (db/restored.ts): every job queued in it
   * is canceled as Cancel does it, what its request reserved undone, rather than run a second time.
   */
  private retireRestoredQueue(): void {
    const mark = this.db.select().from(settings).where(eq(settings.key, RESTORED_FROM_SNAPSHOT)).get();
    if (!mark) return;
    let snapshot = 'a snapshot';
    try {
      const ts = (JSON.parse(mark.value) as { ts?: unknown }).ts;
      if (typeof ts === 'string') snapshot = `the snapshot ${ts}`;
    } catch {
      // the value only names the snapshot in the log
    }
    const queued = this.db.select({ id: jobs.id }).from(jobs).where(eq(jobs.status, 'queued')).all();
    let canceled = 0;
    for (const { id } of queued) {
      if (this.cancel(id) !== 'canceled') continue;
      this.db.update(jobs).set({ error: `Not run: queued in ${snapshot}, which the panel's database was restored from.` }).where(eq(jobs.id, id)).run();
      canceled++;
    }
    this.db.delete(settings).where(eq(settings.key, RESTORED_FROM_SNAPSHOT)).run();
    if (canceled > 0) {
      this.services.log.warn(`The panel's database was restored from ${snapshot}: ${canceled} job(s) queued in it were canceled, not run.`);
    }
  }

  start(): void {
    if (this.loopPromise) return;
    this.loopPromise = this.loop();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.emitter.emit('job');
    // Give running jobs a grace window; compose stop_grace_period exceeds this. Every job that
    // ends signals 'job', so this returns as soon as the last one is done rather than on a tick.
    const deadline = Date.now() + STOP_GRACE_MS;
    while (this.running.size > 0 && Date.now() < deadline) await this.waitForWork(deadline - Date.now());
    // The loop's own final drain has no deadline, so awaiting it unconditionally made
    // the grace window above meaningless - shutdown just waited for every job, then got
    // SIGKILLed. Race it against whatever is left of the window instead.
    await Promise.race([
      this.loopPromise?.catch(() => undefined) ?? Promise.resolve(),
      sleep(Math.max(0, deadline - Date.now())),
    ]);
    if (this.running.size > 0) {
      this.services.log.warn(
        `Shutdown grace elapsed with ${this.running.size} job(s) still running ` +
          `(#${[...this.running.keys()].join(', #')}); they are marked failed on the next boot`,
      );
    }
    // Restartable (tests start/stop repeatedly; production exits after stop anyway).
    this.loopPromise = null;
    this.stopping = false;
  }

  /**
   * Claim the oldest runnable queued job. A job is runnable when every server lane it
   * occupies (serverId, auxServerId) is free of running jobs; lane-less jobs form their
   * own single lane. better-sqlite3 is synchronous, so claims can't race each other.
   *
   * Lanes held by a timed-out-but-still-unwinding handler live in `zombieLanes` (their
   * rows no longer say 'running'), so they are excluded here as an extra SQL predicate.
   * So are the jobs of sites with a change under way outside the queue (holdSite), and the jobs that
   * change such a site besides their own (changingHeld).
   */
  private claimNext(maintenance = false): JobRow | null {
    const zombies = [...this.zombieLanes.values()];
    const blockedServers = [
      ...new Set(zombies.flatMap((z) => [z.serverId, z.auxServerId]).filter((id): id is number => id !== null)),
    ];
    const blockedNamed = [...new Set(zombies.map((z) => z.lane).filter((l): l is string => l !== null))];
    const blockedLaneless = zombies.some((z) => z.serverId === null && z.auxServerId === null && z.lane === null);

    let extra = '';
    const params: unknown[] = [Date.now()];
    if (blockedServers.length > 0) {
      const ph = blockedServers.map(() => '?').join(',');
      extra += ` AND (j.server_id IS NULL OR j.server_id NOT IN (${ph}))`;
      extra += ` AND (j.aux_server_id IS NULL OR j.aux_server_id NOT IN (${ph}))`;
      params.push(...blockedServers, ...blockedServers);
    }
    if (blockedNamed.length > 0) {
      extra += ` AND (j.lane IS NULL OR j.lane NOT IN (${blockedNamed.map(() => '?').join(',')}))`;
      params.push(...blockedNamed);
    }
    if (blockedLaneless) {
      extra += ' AND NOT (j.server_id IS NULL AND j.aux_server_id IS NULL AND j.lane IS NULL)';
    }
    // Mid-update, one job type is still allowed: the one that finishes the update and turns
    // maintenance back off. Everything else would be started only to be killed part-way
    // through the panel's own container recreate.
    if (maintenance) extra += " AND j.type = 'system.postUpdate'";
    const held = this.heldSites();
    if (held.length > 0) {
      extra += ` AND (j.site_id IS NULL OR j.site_id NOT IN (${held.map(() => '?').join(',')}))`;
      params.push(...held);
      const alsoHeld = this.changingHeld(held);
      if (alsoHeld.length > 0) {
        extra += ` AND j.id NOT IN (${alsoHeld.map(() => '?').join(',')})`;
        params.push(...alsoHeld);
      }
    }

    const claimed = this.db.$client
      .prepare(
        `UPDATE jobs SET status='running', started_at=?, attempts=attempts+1
         WHERE id = (
           SELECT j.id FROM jobs j
           WHERE j.status='queued' AND NOT EXISTS (
             SELECT 1 FROM jobs r WHERE r.status='running' AND (
               (j.lane IS NOT NULL AND r.lane = j.lane) OR
               (j.lane IS NULL AND (
                 (j.server_id IS NOT NULL AND (r.server_id = j.server_id OR r.aux_server_id = j.server_id)) OR
                 (j.aux_server_id IS NOT NULL AND (r.server_id = j.aux_server_id OR r.aux_server_id = j.aux_server_id)) OR
                 (j.server_id IS NULL AND j.aux_server_id IS NULL
                  AND r.lane IS NULL AND r.server_id IS NULL AND r.aux_server_id IS NULL)
               ))
             )
           )${extra}
           ORDER BY j.id LIMIT 1
         ) RETURNING id`,
      )
      .get(...params) as { id: number } | undefined;
    if (!claimed) return null;
    return this.db.select().from(jobs).where(eq(jobs.id, claimed.id)).get() ?? null;
  }

  private async loop(): Promise<void> {
    while (!this.stopping) {
      let claimedAny = false;
      // Mid-update the panel is about to be replaced. Jobs already running are left to
      // finish (they hold a lane and a rollback), but starting another one that would be
      // killed halfway through its own container recreate helps nobody - except
      // system.postUpdate, which is what ends the update and clears this flag.
      const maintenance = this.services.settings.getRaw('system.maintenance') != null;
      while (this.running.size < MAX_PARALLEL_JOBS) {
        const job = this.claimNext(maintenance);
        if (!job) break;
        claimedAny = true;
        const ctx = new JobContext(job.id, {}, this.db);
        // Outside any actor: what a handler queues is the panel's own doing (src/jobs/actor.ts).
        const promise = withoutActor(() => this.execute(job, ctx)).finally(() => {
          this.running.delete(job.id);
          this.emitter.emit('job');
        });
        this.running.set(job.id, { ctx, promise });
      }
      if (!claimedAny || this.running.size >= MAX_PARALLEL_JOBS) {
        await this.waitForWork(1000);
      }
    }
    await Promise.all([...this.running.values()].map((e) => e.promise.catch(() => undefined)));
  }

  /**
   * Resolve on the next 'job' signal or after `ms`, always removing the listener:
   * `emitter.once()` inside a Promise.race leaks its listener every time the timer wins,
   * which on an idle worker is once per second.
   */
  private waitForWork(ms: number): Promise<void> {
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout;
      const onJob = () => {
        clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(() => {
        this.emitter.off('job', onJob);
        resolve();
      }, ms);
      this.emitter.once('job', onJob);
    });
  }

  /**
   * A timed-out handler keeps running (it only stops at its next checkpoint) and keeps
   * touching that server's Docker/MariaDB while it unwinds. Its job row is already
   * 'failed', so the SQL lane check would let a retry - or any other job for the same
   * server - start alongside it. Reserve the lane in memory until the handler settles
   * (`handler` includes the uptime check that ends its site's hold, when it has one).
   */
  private holdLaneUntilSettled(job: JobRow, handler: Promise<unknown>): void {
    this.zombieLanes.set(job.id, { serverId: job.serverId, auxServerId: job.auxServerId, lane: job.lane });
    this.services.log.warn(
      `Job #${job.id} (${job.type}) timed out but is still unwinding; ` +
        `holding its ${job.lane ?? 'server'} lane until it stops`,
    );
    const release = () => {
      this.zombieLanes.delete(job.id);
      this.services.log.info(`Job #${job.id} finished unwinding; ${job.lane ?? 'server'} lane released`);
      this.emitter.emit('job');
    };
    handler.then(release, release);
  }

  /** Drop the payload fields an ended job no longer needs (SECRET_PAYLOAD_KEYS, registry.ts). */
  private forgetSecrets(job: { id: number; type: string; payload: string }): void {
    const keys = SECRET_PAYLOAD_KEYS[job.type as JobType];
    if (!keys) return;
    let payload: unknown;
    try {
      payload = JSON.parse(job.payload);
    } catch {
      return;
    }
    if (!payload || typeof payload !== 'object' || !keys.some((key) => key in payload)) return;
    const kept = { ...(payload as Record<string, unknown>) };
    for (const key of keys) delete kept[key];
    this.db.update(jobs).set({ payload: JSON.stringify(kept) }).where(eq(jobs.id, job.id)).run();
  }

  /**
   * The secrets of every job that has ended: those a restart cut short, and - LEGACY(job-secrets) -
   * those that ended before the worker dropped them, a REST job's application password among them,
   * kept for as long as finished jobs are. Once per boot; a no-op once they are gone.
   */
  private forgetOldSecrets(): void {
    for (const [type, keys] of Object.entries(SECRET_PAYLOAD_KEYS)) {
      for (const key of keys ?? []) {
        const path = `$.${key}`;
        this.db
          .update(jobs)
          .set({ payload: sql`json_remove(${jobs.payload}, ${path})` })
          .where(
            and(
              eq(jobs.type, type),
              inArray(jobs.status, ['succeeded', 'failed', 'canceled']),
              sql`json_type(${jobs.payload}, ${path}) IS NOT NULL`,
            ),
          )
          .run();
      }
    }
  }

  /**
   * End a job's hold on its site's uptime check (holdChecks), which checks the site first. The
   * check is the monitor's business: it never decides how the job went.
   */
  private async releaseChecks(job: JobRow, release: (() => Promise<void>) | null): Promise<void> {
    await release?.().catch((err: unknown) => {
      this.services.log.warn(
        `Job #${job.id}: could not check site #${job.siteId} afterwards: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  /**
   * Read the PHP release of the container a job left its site with (services/phpReleases.ts), so
   * the pages show the new one as the job ends. The job's deadline is over by now, so the reading
   * has one of its own: one that fails or does not come keeps the old release until the hourly
   * sweep, and the job ends either way.
   */
  private async rereadPhp(job: JobRow): Promise<void> {
    if (job.siteId === null || !SITE_INTERRUPTING_JOBS.has(job.type as JobType)) return;
    await readSitePhp(this.services, job.siteId).catch((err: unknown) => {
      this.services.log.warn(
        `Job #${job.id}: could not read site #${job.siteId}'s PHP release: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  /**
   * Empty the caches of the site a job changed. After the handler, which is what makes this right
   * for the jobs that change a site's content once its container is back up (a restore, an import
   * refresh, new domains), and before the check of the site. A site's row is read here: a move has
   * changed its server by now, and a scan's job row doesn't name its site.
   */
  private async clearCaches(job: JobRow, ctx: JobContext): Promise<void> {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(job.payload) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!changedSiteContent(job.type as JobType, payload, ctx.getResult())) return;
    const siteId = job.siteId ?? (typeof payload.siteId === 'number' ? payload.siteId : null);
    if (siteId === null) return;
    const site = this.db.select().from(sites).where(eq(sites.id, siteId)).get();
    // A container app has no page cache, no object cache, and no PHP settings in files to move.
    if (!site || isContainerApp(site)) return;
    // So does a zip unpacked into a PHP site: an old site's files often bring php_value lines.
    const arrived = PACKAGE_JOBS.has(job.type as JobType) || (job.type === 'files.extract' && isPhpSite(site));
    if (arrived && !isExternal(site)) {
      await migrateArrivedFiles(ctx, this.services.servers.handleFor(site.serverId), this.services, site, { inForce: true });
    }
    await clearAfterChange(this.services, site);
  }

  /**
   * Have the servers a job made, dropped or replaced databases on read again (Database sizes), so the
   * Databases page and the site's Database tab show what it left rather than what was there an hour ago.
   * The database jobs of their own kick it themselves.
   */
  private rereadDatabases(job: JobRow): void {
    if (!DATABASE_CHANGING_JOBS.has(job.type as JobType)) return;
    const ids = new Set<number>();
    if (job.serverId !== null) ids.add(job.serverId);
    if (job.siteId !== null) {
      const site = this.db.select({ serverId: sites.serverId }).from(sites).where(eq(sites.id, job.siteId)).get();
      if (site) ids.add(site.serverId);
    }
    try {
      const payload = JSON.parse(job.payload) as { sourceServerId?: unknown; targetServerId?: unknown };
      for (const id of [payload.sourceServerId, payload.targetServerId]) if (typeof id === 'number') ids.add(id);
    } catch {
      // A payload that does not parse names no server.
    }
    for (const id of ids) this.services.databases.kick(id);
  }

  private async execute(job: JobRow, ctx: JobContext): Promise<void> {
    const registry = getRegistry();
    const entry = registry[job.type as JobType];
    // A job that takes its site down on purpose (SITE_INTERRUPTING_JOBS) holds the uptime check
    // off it. The hold ends with a check of the site, after the handler and outside its
    // deadline, and before the status is written: a page that reloads as the job ends then
    // shows what the job left.
    let release: (() => Promise<void>) | null = null;
    // A handler that ran out of time is still at work: its caches are cleared once it has stopped.
    let clearsLater = false;
    try {
      if (!entry) throw new Error(`Unknown job type: ${job.type}`);
      const parsed = entry.payloadSchema.safeParse(JSON.parse(job.payload));
      if (!parsed.success) throw new Error(`Invalid job payload: ${parsed.error.message}`);
      (ctx as { payload: unknown }).payload = parsed.data;

      const timeoutMs = jobDeadline(entry, parsed.data);
      if (job.siteId !== null && SITE_INTERRUPTING_JOBS.has(job.type as JobType)) {
        release = this.services.monitor.holdChecks(job.siteId);
      }
      const handlerPromise = entry.handler(ctx as never, this.services);
      let timer!: NodeJS.Timeout;
      let timedOut = false;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          ctx.timedOut = `Job timed out after ${Math.round(timeoutMs / 60_000)} minutes`;
          reject(new Error(ctx.timedOut));
        }, timeoutMs);
      });
      try {
        await Promise.race([handlerPromise, timeout]);
      } catch (err) {
        // If the handler is still running (timeout won), ask it to stop at the next
        // checkpoint and swallow its eventual rejection to avoid an unhandled rejection.
        ctx.cancelRequested = true;
        handlerPromise.catch(() => undefined);
        if (timedOut) {
          // Still at work on the site: it stays held until the handler stops, and is checked
          // then. The lane waits for that check too - a retry that started beside it would
          // overtake it, and neither job's reading would stand.
          const late = release;
          release = null;
          clearsLater = true;
          this.holdLaneUntilSettled(
            job,
            handlerPromise
              .catch(() => undefined)
              .then(() => this.clearCaches(job, ctx))
              .then(() => this.releaseChecks(job, late))
              .then(() => this.rereadPhp(job)),
          );
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }

      await this.clearCaches(job, ctx);
      await this.releaseChecks(job, release);
      await this.rereadPhp(job);
      this.rereadDatabases(job);
      this.db
        .update(jobs)
        .set({
          status: 'succeeded',
          finishedAt: Date.now(),
          result: ctx.getResult() ? JSON.stringify(ctx.getResult()) : null,
        })
        .where(eq(jobs.id, job.id))
        .run();
      this.forgetSecrets(job);
      this.services.hooks.emit('job.finished', { id: job.id, type: job.type, siteId: job.siteId, status: 'succeeded' });
    } catch (err) {
      if (!clearsLater) await this.clearCaches(job, ctx);
      await this.releaseChecks(job, release);
      // A rollback puts the old container back, and a half-done job may have left a new one.
      await this.rereadPhp(job);
      // A job that failed half-way may have made or dropped a database all the same.
      this.rereadDatabases(job);
      const canceled = err instanceof JobCanceledError;
      const message = err instanceof Error ? err.message : String(err);
      if (!canceled) {
        ctx.error(`Job failed: ${message}`);
        this.services.log.error(`Job #${job.id} (${job.type}) failed: ${message}`);
      } else {
        ctx.warn('Job canceled');
      }
      this.db
        .update(jobs)
        .set({
          status: canceled ? 'canceled' : 'failed',
          error: canceled ? null : message,
          finishedAt: Date.now(),
          result: ctx.getResult() ? JSON.stringify(ctx.getResult()) : null,
        })
        .where(eq(jobs.id, job.id))
        .run();
      this.forgetSecrets(job);
      this.services.hooks.emit('job.finished', { id: job.id, type: job.type, siteId: job.siteId, status: canceled ? 'canceled' : 'failed' });
    }
  }
}
