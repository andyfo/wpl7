// @docs servers/recover, backups/restore
import path from 'node:path';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { appRoutes, appSettings, backups, jobs, moveCleanups, siteDatabases, sites, type BackupRow, type MoveCleanupRow, type SiteRow } from '../../db/schema.js';
import type { CoreServices } from '../../services/index.js';
import type { ServerHandle } from '../../servers/registry.js';
import { JobContext } from '../context.js';
import { JobCanceledError } from '../../lib/errors.js';
import { assertPhpImage, siteImage, sitePaths } from '../../services/siteSpec.js';
import { hasDatabase, isContainerApp, isExternal, isPhpSite } from '../../lib/siteKind.js';
import { loadSite, probeOptsFor, probeSite, removeSiteContainers, rewriteWordPressUrls, siteDomains, siteUrl, stopGraceOf, updateSiteRow, writeSiteJson } from './shared.js';
import { ensureSiteImage } from './sites.js';
import { proxyConfigPathFor, rmOn } from './moveHelpers.js';
import { extraDbFile, manifestDatabases, otherAppRefusal, tsStamp } from '../../services/backup.js';
import { restoreSiteOnServer, type ProtectionHold } from './restoreSite.js';
import { backupImage, type PlacedImage } from './apps.js';
import { appRows, runningReference } from '../../services/appSpec.js';
import { pinned, pullAuthFor, pullPinned } from '../../services/appImages.js';
import { repointSiteDns, writeForwarding, type DnsRepoint } from './siteHandover.js';
import { finalizeCleanup } from './move.js';
import { tellDomains } from '../../modules/hooks.js';
import { checkRecoverRequest, routesRefusal, serverAnswers, serverReach, siteRecoveryState, siteRowFromManifest, type BackupManifest } from '../../services/recovery.js';
import { TABLE_PREFIX_RE } from '../../../shared/schemas.js';
import type { RecoveryState } from '../../../shared/types.js';

export const siteRecoverPayload = z.object({
  siteId: z.number().int(),
  backupId: z.number().int(),
  /** A destination with a complete copy, or null for the backup's own files on the target. */
  destinationId: z.number().int().nullable(),
  targetServerId: z.number().int(),
  /** A deleted site made again from this backup (services/recovery.ts): its row is new, and goes again on a failure. */
  asNew: z.boolean().default(false),
  /**
   * Sites that share routes with this one - a container app's path on another site's hostname -,
   * which come back in this job with it, all of them or none (recoverSites). Each has a job of its
   * own that waits on this one (`recoveredBy`) and holds its site meanwhile. On such a job, the
   * other sites of the group. A job of the group starts only once none of them is held for a change
   * made outside the queue (the registry's alsoSites), so the others' never start before this one.
   */
  together: z.array(z.number().int()).default([]),
  /**
   * This site comes back in that job, with the sites it shares routes with. That job runs this site's
   * steps after the cutover in this one's name, and ends it; run on its own, it only says how that went.
   */
  recoveredBy: z.number().int().optional(),
});

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

async function readManifestOn(h: ServerHandle, dir: string): Promise<BackupManifest | null> {
  try {
    return JSON.parse(await h.files.readFile(path.join(dir, 'manifest.json'))) as BackupManifest;
  } catch {
    return null;
  }
}

/**
 * Bring a site back from one of its backups: onto another server when its own does not answer,
 * or onto its own once it is gone from there (services/recovery.ts decides which may go). The
 * backup is fetched from its offsite copy onto the target first, unless its files are there
 * already, and the site is then built there as a move builds it (restoreSiteOnServer). Until the
 * site row points at the target, every step is undone on a failure, and running it again is the
 * way to retry. After that the site lives on the target.
 *
 * The old server is not touched while it does not answer. Its copy of the site is parked there as
 * a move parks one, with the handover still owed: when the server answers again,
 * `site.recoverHandover` stops that copy and forwards its visitors here, and the copy is removed a
 * day later. On its own server, what is left of the site is set aside rather than deleted.
 */
export async function siteRecover(ctx: JobContext<z.infer<typeof siteRecoverPayload>>, s: CoreServices): Promise<void> {
  const p = ctx.payload;
  if (p.recoveredBy !== undefined) return recoveredWith(ctx, s, p.recoveredBy);
  if (p.asNew) {
    const made = await makeDeletedSite(ctx, s);
    return recoverSites(ctx, s, [{ siteId: made.siteId, backupId: made.backup.id, destinationId: null, prepared: made }], []);
  }
  const followers = takeFollowers(s, ctx.jobId, p.together, loadSite(s.db, p.siteId).slug);
  const members: Member[] = [{ siteId: p.siteId, backupId: p.backupId, destinationId: p.destinationId, prepared: null }, ...followers.map((f) => f.member)];
  return recoverSites(ctx, s, members, followers.map((f) => f.jobId));
}

/**
 * The jobs of the sites that come back in this one (`together`), each waiting on it, taken over: from
 * now on they run, in this job, which ends them (recoverSites). Running, they show their sites under
 * way, and a cancel of one is a cancel of this job (JobWorker.cancel). One that no longer waits -
 * canceled, or run before this one - means none of them may come back now: the others fail with it.
 */
function takeFollowers(s: CoreServices, jobId: number, together: number[], lead: string): { jobId: number; member: Member }[] {
  if (together.length === 0) return [];
  const taken = s.db.transaction(() => {
    const waiting = s.db
      .select({ id: jobs.id, payload: jobs.payload })
      .from(jobs)
      .where(and(eq(jobs.type, 'site.recover'), eq(jobs.status, 'queued')))
      .all()
      .flatMap((job) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(job.payload);
        } catch {
          return [];
        }
        const payload = siteRecoverPayload.safeParse(parsed);
        return payload.success && payload.data.recoveredBy === jobId ? [{ jobId: job.id, payload: payload.data }] : [];
      });
    const missing = together.find((siteId) => !waiting.some((w) => w.payload.siteId === siteId));
    const now = Date.now();
    for (const w of waiting) {
      s.db
        .update(jobs)
        .set(missing === undefined ? { status: 'running', startedAt: now } : { status: 'failed', startedAt: now, finishedAt: now, error: notWaiting(missing) })
        .where(eq(jobs.id, w.jobId))
        .run();
    }
    return { waiting, missing };
  });
  function notWaiting(siteId: number): string {
    let name = `site #${siteId}`;
    try {
      name = `"${loadSite(s.db, siteId).slug}"`;
    } catch {
      // deleted meanwhile: its number names it
    }
    return `${name} comes back only with "${lead}", and its job no longer waits for job #${jobId}: it was canceled, or ran. Nothing was changed.`;
  }
  if (taken.missing !== undefined) {
    const error = notWaiting(taken.missing);
    for (const w of taken.waiting) new JobContext(w.jobId, {}, s.db).error(error);
    throw new Error(error);
  }
  for (const w of taken.waiting) {
    new JobContext(w.jobId, {}, s.db).info(`It comes back in job #${jobId}, with "${lead}", whose routes it shares. Until the sites are cut over, the steps are in that job's log.`);
  }
  return together.map((siteId) => {
    const found = taken.waiting.find((w) => w.payload.siteId === siteId)!;
    return {
      jobId: found.jobId,
      member: { siteId, backupId: found.payload.backupId, destinationId: found.payload.destinationId, prepared: null },
    };
  });
}

/**
 * The job of a site that comes back in another one (`recoveredBy`), with the sites it shares routes
 * with. That job takes this one over as it starts, and ends it (recoverSites): this runs only when it
 * never did, as when that job ended before it started.
 */
async function recoveredWith(ctx: JobContext<z.infer<typeof siteRecoverPayload>>, s: CoreServices, leaderId: number): Promise<void> {
  const leader = s.db.select({ status: jobs.status }).from(jobs).where(eq(jobs.id, leaderId)).get();
  if (leader?.status === 'succeeded') {
    ctx.info(`It came back in job #${leaderId}, with the sites it shares routes with.`);
    return;
  }
  throw new Error(
    leader?.status === 'queued' || leader?.status === 'running'
      ? `It comes back in job #${leaderId}, with the sites it shares routes with, and that job has not started. Nothing was changed, and that job now brings none of them back: recover them again.`
      : `It comes back only with the sites it shares routes with, in job #${leaderId}, which did not bring them back. Nothing was changed.`,
  );
}

/**
 * A backup's files where they are listed, on the target, checked. A reinstalled disk can take a
 * backup that has no copy without the panel knowing, until someone asks (BackupService.checkFiles).
 */
async function checkFilesOn(ctx: JobContext<unknown>, s: CoreServices, target: ServerHandle, backup: BackupRow): Promise<void> {
  if (!(await target.files.exists(path.join(backup.path, 'sha256sums')))) {
    throw new Error(`Backup #${backup.id}'s files are not on "${target.name}" any more: pick another backup, or its offsite copy. Nothing was changed.`);
  }
  ctx.info(`Backup #${backup.id}'s files are on "${target.name}"; checking them…`);
  await s.backup.verifyChecksums(backup);
}

/** The backup a deleted site was made again from, already on the target and checked (makeDeletedSite). */
interface Prepared {
  backup: BackupRow;
  manifest: BackupManifest | null;
}

/**
 * A deleted site's row, made again from its backup's manifest (services/recovery.ts
 * siteRowFromManifest): the backup comes onto the target first, because that is where the manifest
 * is when the backup is kept only offsite. The job takes the new site as its own.
 */
async function makeDeletedSite(
  ctx: JobContext<z.infer<typeof siteRecoverPayload>>,
  s: CoreServices,
): Promise<Prepared & { siteId: number }> {
  const p = ctx.payload;
  let backup = s.db.select().from(backups).where(eq(backups.id, p.backupId)).get();
  if (!backup || backup.status !== 'complete') throw new Error(`Backup #${p.backupId} is not a complete backup any more. Nothing was changed.`);
  const slug = backup.siteSlug;
  if (s.db.select({ id: sites.id }).from(sites).where(eq(sites.slug, slug)).get()) {
    throw new Error(`"${slug}" is a site already. Nothing was changed.`);
  }
  const target = s.servers.handleFor(p.targetServerId);
  ctx.info(`Making "${slug}" again from backup #${backup.id} on "${target.name}"…`);
  const alive = await target.exec.run('true', [], { timeoutMs: 30_000 });
  if (alive.exitCode !== 0) throw new Error(`"${target.name}" does not answer: ${alive.stderr.trim().slice(0, 200)}`);
  if (p.destinationId === null) {
    await checkFilesOn(ctx, s, target, backup);
  } else {
    backup = await s.offsite.fetchBackup(backup.id, p.destinationId, ctx, { targetServerId: target.id });
  }
  const manifest = await readManifestOn(target, backup.path);
  if (!manifest) {
    throw new Error(`Backup #${backup.id} has no manifest.json that can be read, so it can't be told what the site was. Nothing was changed.`);
  }
  const values = siteRowFromManifest(s, slug, manifest, target.row, (message) => ctx.warn(message));
  let siteId: number;
  try {
    siteId = s.db.insert(sites).values(values).returning({ id: sites.id }).get().id;
  } catch (err) {
    if (err instanceof Error && /UNIQUE constraint failed: sites\.slug/.test(err.message)) {
      throw new Error(`"${slug}" is a site again already. Nothing was changed.`);
    }
    throw err;
  }
  // Its job from here on: the site's page shows it, and no other job of the site starts beside it.
  s.db.update(jobs).set({ siteId }).where(eq(jobs.id, ctx.jobId)).run();
  // And the backup it comes from is its own (services/recovery.ts picks only a site's own unasked). A
  // recovery that fails deletes the row, which sets this back.
  s.db.update(backups).set({ siteId }).where(eq(backups.id, backup.id)).run();
  ctx.info(`"${slug}" is back in the panel; bringing back its files and databases…`);
  return { siteId, backup, manifest };
}

/** A site a recovery job brings back, and the backup it comes from. */
interface Member {
  siteId: number;
  backupId: number;
  /** A destination with a complete copy, or null for the backup's own files on the target. */
  destinationId: number | null;
  /** A deleted site made again: its row is new, and its backup is on the target already. */
  prepared: Prepared | null;
}

/** A site of a recovery, built on the target and not cut over yet (stageRecovery). */
interface Staged {
  site: SiteRow;
  prepared: Prepared | null;
  fromServerId: number;
  fromName: string;
  sameServer: boolean;
  paths: ReturnType<typeof sitePaths>;
  primary: string;
  domains: string[];
  wasStopped: boolean;
  extrasBefore: string[];
  backup: BackupRow;
  destinationId: number | null;
  recovering: SiteRow;
  appImage: PlacedImage | null;
  inBackup: string[];
  onTarget: Set<string>;
  aside: string | null;
  protection: ProtectionHold;
}

const probeTimeoutOf = (s: CoreServices) => Math.max(s.config.probeTimeoutMs, 60_000);

/**
 * Bring sites back from their backups, all of them or none: one, or several that share routes - a
 * container app's path on another site's hostname -, which have to land on one server together. Each
 * is built on the target in turn (stageRecovery), every step undone on a failure; then they are cut
 * over in one transaction, and the steps after it run for each (finishRecovery). `followers` are the
 * jobs of the sites after the first, which run in this one from its start (takeFollowers): each ends
 * with it before the cutover, and after it with its own site's steps, logged in its own job
 * (finishFollower).
 */
async function recoverSites(
  ctx: JobContext<z.infer<typeof siteRecoverPayload>>,
  s: CoreServices,
  members: Member[],
  followers: number[],
): Promise<void> {
  // Read without failing, and the target looked up inside the try: a site or the server gone meanwhile
  // ends this job in its first step, and the others' jobs with it.
  const slugs = members.map((member) => s.db.select({ slug: sites.slug }).from(sites).where(eq(sites.id, member.siteId)).get()?.slug ?? `site #${member.siteId}`);
  const names = slugs.map((slug) => `"${slug}"`).join(', ');
  const except = [ctx.jobId, ...followers];
  const together = new Set(slugs);
  const releases: (() => Promise<void>)[] = [];
  const staged: Staged[] = [];
  let committed = false;
  let found: ServerHandle | null = null;
  try {
    const target = s.servers.handleFor(ctx.payload.targetServerId);
    found = target;
    // What a cancel does until the cutover, as the job's page says it (JobWorker.cancelInfo).
    ctx.cancelNote = `It stops at its next safe step, and removes what it built on "${target.name}".`;
    for (const member of members) staged.push(await stageRecovery(ctx, s, member, { target, except, together, releases }));

    // ------------------------------------------------------------ 5: cutover, of every site at once
    ctx.checkCanceled(); // the last step that can be undone: a cancel of one of the sites' jobs lands here at the latest
    const cleanupIds: (number | null)[] = [];
    s.db.transaction(() => {
      // One whose job ended while the others were built: none of them comes back.
      for (const [i, id] of followers.entries()) {
        if (s.db.select({ status: jobs.status }).from(jobs).where(eq(jobs.id, id)).get()?.status !== 'running') {
          throw new Error(`Job #${id} of "${slugs[i + 1]}", which comes back only with ${names}, ended meanwhile.`);
        }
      }
      for (const st of staged) cleanupIds.push(commitRecovery(s, st, target));
    });
    ctx.clearCompensations(); // the target is authoritative now - never tear it down below
    committed = true;
    // A deleted site made again is a new one to the modules, live from the start when it was.
    for (const st of staged) if (st.prepared) tellDomains(s.hooks, st.site, null, { live: st.site.isLive === 1, domains: st.domains }, { restored: true });
    // Nothing is left that a cancel could stop: refused from now on, saying why.
    ctx.closeCancel(`${slugs.length === 1 ? `"${slugs[0]}" is` : 'The sites are'} on "${target.name}" now: the rest of the recovery finishes on its own.`);

    // The steps after the cutover, for each site in its own job.
    const [first, ...others] = staged;
    let failed: unknown = null;
    let result: Record<string, unknown> = {};
    try {
      result = await finishRecovery(ctx, s, first!, target, cleanupIds[0] ?? null);
    } catch (err) {
      failed = err;
    }
    const theirs: Record<string, unknown>[] = [];
    for (const [i, st] of others.entries()) theirs.push(await finishFollower(ctx, s, st, target, cleanupIds[i + 1] ?? null, followers[i]!, slugs[0]!));
    if (failed !== null) throw failed;
    ctx.setResult(theirs.length === 0 ? result : { ...result, together: theirs });
    ctx.info('Recovery complete.');
  } catch (err) {
    const ending = endingOf(s, ctx.jobId, err);
    ctx.log(ending.canceled ? 'warn' : 'error', ending.canceled ? 'Recovery canceled.' : `Recovery failed: ${ending.reason}`);
    const target = found;
    if (committed) {
      ctx.error(cutOverOnly(slugs[0]!, target!));
      throw err;
    }
    const left = await ctx.undo();
    const how = ending.canceled ? 'was canceled' : 'failed';
    const there = target ? ` on "${target.name}"` : '';
    if (left.length === 0) {
      for (const [i, member] of members.entries()) {
        if (member.prepared) {
          // The site was made for this recovery: without it, its backups read as a deleted site's again.
          s.db.delete(sites).where(eq(sites.id, member.siteId)).run();
          ctx.info(`Nothing of "${slugs[i]}" is left${there}; its backups are as they were.`);
        } else {
          ctx.info(`Nothing of "${slugs[i]}" is left${there}; the site is as it was. Running the recovery again is safe.`);
        }
      }
      // Their jobs end with this one, now that what it built is undone, and say why.
      const why = `It comes back only with "${slugs[0]}", in job #${ctx.jobId}, which ${how}. Nothing was changed.`;
      for (const id of followers) {
        if (endFollowers(s, [id], ending.canceled ? { status: 'canceled' } : { status: 'failed', error: why }) > 0) {
          new JobContext(id, {}, s.db).log(ending.canceled ? 'warn' : 'error', why);
        }
      }
      throw err;
    }
    // Some of it is still on the target: however it ended, it failed, and says what is left.
    const prepared = members.find((member) => member.prepared);
    if (prepared) {
      // Kept, as a site whose making failed half-way is: Delete removes what is left of it.
      updateSiteRow(s.db, prepared.siteId, { status: 'error' });
    }
    const steps = left.map((step) => step.name).join('; ');
    const message =
      `${ending.canceled ? 'Canceled' : ending.reason}. Undoing it did not finish: ${steps}. ` +
      (prepared
        ? `"${slugs[0]}" stays, marked as failed: delete it, which removes what is left of it, then restore its backup again.`
        : `Recover again onto "${target!.name}", which clears what is left there first, or remove it by hand.`);
    const why = `It comes back only with "${slugs[0]}", in job #${ctx.jobId}, which ${how}, and undoing what that job built${there} did not finish: its log says what is left.`;
    for (const id of followers) {
      if (endFollowers(s, [id], { status: 'failed', error: why }) > 0) new JobContext(id, {}, s.db).error(why);
    }
    throw new Error(message);
  } finally {
    // A job of the others that still runs here ends with this one: running, it would hold its lane.
    endFollowers(s, followers, { status: 'failed', error: `Job #${ctx.jobId}, which brought it back, ended before this site's part of it did.` });
    for (const release of releases.reverse()) await release();
  }
}

/**
 * How the job ended, for what it says and for the jobs of the sites that came back with it. Past its
 * deadline the worker has failed it already and asked it to stop, which is no cancel.
 */
function endingOf(s: CoreServices, jobId: number, err: unknown): { canceled: boolean; reason: string } {
  const row = s.db.select({ status: jobs.status, error: jobs.error }).from(jobs).where(eq(jobs.id, jobId)).get();
  if (row?.status === 'failed' && row.error) return { canceled: false, reason: row.error };
  return err instanceof JobCanceledError ? { canceled: true, reason: 'Canceled' } : { canceled: false, reason: errMsg(err) };
}

/** A site's steps after its cutover failed: it lives on the target all the same. */
const cutOverOnly = (slug: string, target: ServerHandle): string =>
  `The recovery itself SUCCEEDED - "${slug}" lives on "${target.name}" - but a follow-up step (DNS, or the old server) failed. ` +
  'Nothing was rolled back. Check the DNS records above.';

/** End the jobs of these sites that come back with another (`recoveredBy`), where they still run: how many it ended. */
function endFollowers(s: CoreServices, ids: number[], end: { status: 'succeeded' | 'failed' | 'canceled'; result?: string; error?: string }): number {
  if (ids.length === 0) return 0;
  return s.db
    .update(jobs)
    .set({ ...end, finishedAt: Date.now() })
    .where(and(inArray(jobs.id, ids), eq(jobs.status, 'running')))
    .run().changes;
}

/**
 * The steps after the cutover of a site that came back in this job with another, logged in its own
 * job (`jobId`): that job ends with how they went, as the site's own recovery would have.
 */
async function finishFollower(
  ctx: JobContext<unknown>,
  s: CoreServices,
  st: Staged,
  target: ServerHandle,
  cleanupId: number | null,
  jobId: number,
  lead: string,
): Promise<Record<string, unknown>> {
  const own = new JobContext(jobId, {}, s.db);
  own.info(`"${st.site.slug}" came back on "${target.name}" in job #${ctx.jobId}, with "${lead}", whose routes it shares.`);
  try {
    const result = await finishRecovery(own, s, st, target, cleanupId);
    own.info('Recovery complete.');
    endFollowers(s, [jobId], { status: 'succeeded', result: JSON.stringify({ ...result, recoveredBy: ctx.jobId }) });
    ctx.info(`"${st.site.slug}" lives on "${target.name}" too: its job #${jobId} has the steps after its cutover.`);
    return result;
  } catch (err) {
    own.error(`Recovery failed: ${errMsg(err)}`);
    own.error(cutOverOnly(st.site.slug, target));
    endFollowers(s, [jobId], { status: 'failed', error: errMsg(err) });
    ctx.warn(`"${st.site.slug}" lives on "${target.name}", but a step after its cutover failed, as its job #${jobId} says: ${errMsg(err)}`);
    return { slug: st.site.slug, toServerId: target.id, error: errMsg(err) };
  }
}

/**
 * One site of a recovery, built on the target: checked, its backup brought there, the way cleared,
 * the site made from the backup. Every step pushes its undoing onto the job (`ctx`), and `releases`
 * gets what to let go of once the job ends, either way. Nothing points at the target yet.
 */
async function stageRecovery(
  ctx: JobContext<z.infer<typeof siteRecoverPayload>>,
  s: CoreServices,
  member: Member,
  opts: { target: ServerHandle; except: number[]; together: ReadonlySet<string>; releases: (() => Promise<void>)[] },
): Promise<Staged> {
  const { target } = opts;
  const prepared = member.prepared;
  const site = loadSite(s.db, member.siteId);
  const fromServerId = site.serverId;
  const fromName = s.servers.rowById(fromServerId)?.name ?? `server #${fromServerId}`;
  const sameServer = target.id === fromServerId;
  const paths = sitePaths(s.config, site.slug);
  const domains = siteDomains(site);
  const primary = domains[0]!;
  // A stopped site comes back stopped: it runs on the target only for the probe.
  const wasStopped = site.status === 'stopped';
  const extrasBefore = s.databases.extraNames(site.id);
  const protection: ProtectionHold = { release: null };
  let resumeFtp: (() => void) | null = null;
  let aside: string | null = null;

  s.monitor.busySlugs.add(site.slug);
  opts.releases.push(async () => {
    s.monitor.busySlugs.delete(site.slug);
    resumeFtp?.();
    if (protection.release) {
      protection.release();
      await s.security.kick(target.id);
      if (isContainerApp(site)) await s.appRoutes.kick(target.id);
    }
  });

  // ------------------------------------------------------------ 0: preflight
  ctx.info(`Recovering "${site.slug}" from backup #${member.backupId} onto "${target.name}"…`);
  let state: RecoveryState = 'missing';
  if (!prepared) {
    const reach = sameServer ? { answers: true, shutOut: null } : await serverReach(s, fromServerId);
    const now = await siteRecoveryState(s, site, { ...reach, exceptJobIds: opts.except });
    if (now.refusal) throw new Error(`${now.refusal} Nothing was changed.`);
    state = now.state;
  }
  const checked = checkRecoverRequest(s, site, state, {
    backupId: prepared?.backup.id ?? member.backupId,
    // A deleted site's backup is on the target by now (makeDeletedSite).
    destinationId: prepared ? null : member.destinationId,
    targetServerId: target.id,
  });
  // The sites it shares routes with come back in this job too, or are on the target already.
  const routes = routesRefusal(s, site, target.row, opts.together);
  if (routes) throw new Error(`${routes} Nothing was changed.`);
  const blocker = s.backup.deletionBlocker(checked.backup.row, opts.except);
  if (blocker) throw new Error(`${blocker}. Nothing was changed.`);

  const alive = await target.exec.run('true', [], { timeoutMs: 30_000 });
  if (alive.exitCode !== 0) throw new Error(`"${target.name}" does not answer: ${alive.stderr.trim().slice(0, 200)}`);
  if ((await target.docker.containerState('wpl7-mariadb')) !== 'running') {
    throw new Error(`MariaDB is not running on "${target.name}". Nothing was changed.`);
  }
  const targetBackupRoot = s.backup.rootFor(target);
  const need = Math.max((site.diskBytes ?? 0) * 2.5, (checked.backup.row.sizeBytes ?? 0) * 4);
  const disk = await target.files.statvfs(targetBackupRoot).catch(() => null);
  if (disk && need > 0 && disk.freeBytes < need) {
    throw new Error(
      `Not enough free disk on "${target.name}": ${Math.round(disk.freeBytes / 1e6)}MB free, ~${Math.round(need / 1e6)}MB needed. Nothing was changed.`,
    );
  }
  if (!disk) ctx.warn(`Could not read the free disk space on "${target.name}"; continuing.`);
  await target.files.mkdirp(s.config.paths.plugins);
  ctx.checkCanceled();

  // ------------------------------------------------------------ 1: the backup, on the target
  let backup: BackupRow = checked.backup.row;
  if (prepared) {
    // Fetched and checked already, to read the manifest the site was made from.
  } else if (checked.destinationId === null) {
    await checkFilesOn(ctx, s, target, backup);
  } else {
    backup = await s.offsite.fetchBackup(backup.id, checked.destinationId, ctx, { targetServerId: target.id });
  }
  const manifest = prepared ? prepared.manifest : await readManifestOn(target, backup.path);
  // It lists the site's other databases, which no checksum covers: read as none, they would be
  // left out and forgotten at the cutover.
  if (!manifest) {
    throw new Error(`Backup #${backup.id}'s manifest.json can't be read, so what the backup holds can't be told: pick another backup. Nothing was changed.`);
  }
  if (manifest.kind === 'external') {
    throw new Error('This is a backup of a site hosted elsewhere: it is restored by hand, from its download. Nothing was changed.');
  }
  const otherApp = otherAppRefusal(site, manifest);
  if (otherApp) throw new Error(otherApp);
  ctx.checkCanceled();

  // ------------------------------------------------------------ 2: what the backup says
  // Kept on a copy of the row until the cutover: a recovery that fails leaves the row as it was.
  const recovering: SiteRow = { ...site, serverId: target.id };
  const offered = s.settings.get('phpVersions') ?? [];
  if (!isContainerApp(site) && manifest?.phpVersion && manifest.phpVersion !== site.phpVersion) {
    if (offered.includes(manifest.phpVersion)) {
      ctx.info(`The backup was taken on PHP ${manifest.phpVersion}; the site comes back on it.`);
      recovering.phpVersion = manifest.phpVersion;
    } else {
      ctx.warn(`The backup was taken on PHP ${manifest.phpVersion}, which is no longer offered; the site comes back on PHP ${site.phpVersion}.`);
    }
  }
  const prefix = manifest?.tablePrefix;
  if (site.app === 'wordpress' && prefix && TABLE_PREFIX_RE.test(prefix) && prefix !== site.tablePrefix) {
    ctx.info(`The backup's tables start with ${prefix}, not ${site.tablePrefix}; the site comes back with ${prefix}.`);
    recovering.tablePrefix = prefix;
  }
  if (isPhpSite(site) && typeof manifest?.webRoot === 'string' && manifest.webRoot !== site.webRoot) {
    const where = (root: string) => (root === '' ? "the site's folder" : root);
    ctx.warn(`The backup was taken with the web root ${where(manifest.webRoot)}; the site keeps ${where(site.webRoot)}. Change it in Settings if the files need the other.`);
  }
  if (hasDatabase(site) && backup.hasDatabase !== 1) {
    throw new Error(`Backup #${backup.id} holds no database, and "${site.slug}" has one: pick a backup that holds it. Nothing was changed.`);
  }
  if (!hasDatabase(site) && backup.hasDatabase === 1) {
    ctx.warn('The backup holds a database, and the site has none now: it comes back without it. Its dump stays in the backup.');
  }

  // The backup's other databases must land on names that are free there and belong to no other site.
  const inBackup = manifestDatabases(manifest);
  const onTarget = new Set(inBackup.length > 0 || sameServer ? (await target.dbAdmin.inventory()).map((r) => r.name) : []);
  if (inBackup.length > 0) {
    const taken = inBackup.filter((n) => onTarget.has(n));
    if (taken.length > 0) {
      throw new Error(
        `"${target.name}" already has a database called ${taken.join(', ')}. ` +
          (sameServer ? 'Restore the site instead, or delete it under Databases.' : 'Delete it under Databases if no site needs it, then recover again.') +
          ' Nothing was changed.',
      );
    }
    for (const name of inBackup) {
      const owner = s.db.select().from(siteDatabases).where(eq(siteDatabases.name, name)).get();
      if (owner && owner.siteId !== site.id) throw new Error(`The backup's database ${name} is another site's now. Nothing was changed.`);
    }
  }

  if (!isContainerApp(site)) {
    await ensureSiteImage(ctx, target, s.config, recovering.phpVersion);
    if (isPhpSite(site)) await assertPhpImage(target, siteImage(recovering.phpVersion));
    // Its drop-in would stay behind with no Redis to talk to.
    if (site.objectCache === 1 && (await target.docker.imageStack(siteImage(recovering.phpVersion))) === 1) {
      throw new Error(`"${target.name}" has no object cache yet, because it still has the old site image. Update that server first, or switch this site's object cache off. Nothing was changed.`);
    }
  }
  if (isContainerApp(site) && !sameServer) {
    // Its plain http routes need a Traefik there that can answer them, as a move checks.
    const enabled = s.db.select({ scheme: appRoutes.scheme }).from(appRoutes).where(and(eq(appRoutes.siteId, site.id), eq(appRoutes.enabled, 1))).all();
    await s.apps.assertHttpRoutesOn(target.id, enabled);
  }
  const appImage = isContainerApp(site) ? await recoveryImage(ctx, s, target, site, manifest) : null;
  ctx.checkCanceled();

  // ------------------------------------------------------------ 3: clear the way on the target
  if (sameServer) {
    // A deleted site's name may still have a database there that no site uses: someone's data,
    // which is not this recovery's to drop. Or a database user: someone's login, whose password and
    // grants dropping and making it again would take.
    if (prepared && hasDatabase(site) && (await target.dbAdmin.inventory()).some((r) => r.name === site.dbName)) {
      throw new Error(`A database called ${site.dbName} is on "${target.name}" and no site uses it. Delete it under Databases, then try again. Nothing was changed.`);
    }
    if (prepared && hasDatabase(site) && (await target.dbAdmin.userExists(site.dbUser))) {
      throw new Error(`A database user called ${site.dbUser} is on "${target.name}" and no site uses it. Remove it there, then try again. Nothing was changed.`);
    }
    // What is left of the site there is not a working site, but it is not ours to delete either:
    // set aside, then kept for a day as the restore keeps the files it replaces.
    resumeFtp = await s.ftp.suspendSite(site);
    await removeSiteContainers(target.docker, site.containerName, isContainerApp(site) ? { volumes: true } : undefined);
    if (hasDatabase(site)) await target.dbAdmin.dropSiteDb(site.dbName, site.dbUser);
    if (await target.files.exists(paths.root)) {
      const setAside = `${paths.root}.pre-recover-${tsStamp(new Date())}`;
      await target.files.rename(paths.root, setAside);
      aside = setAside;
      ctx.info(`What was left in the site's folder is set aside in ${setAside}.`);
      ctx.pushCompensation(`put ${site.slug}'s folder back on "${target.name}"`, async () => {
        await rmOn(target, s.config.paths.sites, site.slug);
        await target.files.rename(setAside, paths.root);
      });
    }
  } else {
    // Leftovers of the slug there are garbage: an earlier attempt, or the copy a move away from
    // that server parked, which this recovery supersedes.
    for (const parked of pendingCleanupsOn(s, site.id, target.id)) {
      // Removed as a finalize removes it, its forwarding file with it: this recovery takes its place.
      ctx.info(`Removing the copy an earlier move parked on "${target.name}": this recovery takes its place.`);
      await finalizeCleanup(ctx, s, parked);
    }
    if ((await target.docker.containerState(site.containerName)) !== 'missing') {
      ctx.warn(`Removing leftover container ${site.containerName} on "${target.name}"`);
    }
    await removeSiteContainers(target.docker, site.containerName, isContainerApp(site) ? { volumes: true } : undefined);
    if (await target.files.exists(paths.root)) {
      ctx.warn(`Removing leftover files on "${target.name}"`);
      await rmOn(target, s.config.paths.sites, site.slug);
    }
    if (hasDatabase(site)) await target.dbAdmin.dropSiteDb(site.dbName, site.dbUser);
  }

  // Databases the backup holds that the site no longer lists come back as the site's: every name taken
  // in the panel at once, or none, so that one taken by another site meanwhile leaves no other behind.
  const reserved = s.db.transaction(() =>
    inBackup
      .filter((n) => !extrasBefore.includes(n))
      .map((name) => {
        const id = s.databases.reserve(site.id, name, null);
        if (id === null) throw new Error(`The backup's database ${name} is another site's now. Nothing was changed.`);
        return { id, name };
      }),
  );
  // Those this recovery made, or may have made, on the target (restoreSiteOnServer).
  const madeExtras = new Set<string>();
  if (reserved.length > 0) {
    ctx.pushCompensation('forget the databases reserved for the recovery', async () => {
      // Names it did not make go first, before anything here can fail: what is under them on the
      // target is someone else's, and never becomes the site's.
      const unmade = reserved.filter((r) => !madeExtras.has(r.name)).map((r) => r.id);
      if (unmade.length > 0) s.db.delete(siteDatabases).where(inArray(siteDatabases.id, unmade)).run();
      // A deleted site made again stays when its undoing does not finish (recoverSites): a database it
      // made that is still on the target stays its own, so that deleting the site removes it too.
      const made = reserved.filter((r) => madeExtras.has(r.name));
      const there = prepared && made.length > 0 ? new Set((await target.dbAdmin.inventory()).map((row) => row.name)) : new Set<string>();
      const gone = made.filter((r) => !there.has(r.name)).map((r) => r.id);
      if (gone.length > 0) s.db.delete(siteDatabases).where(inArray(siteDatabases.id, gone)).run();
    });
  }

  // ------------------------------------------------------------ 4: the site, built on the target
  await restoreSiteOnServer(
    ctx,
    s,
    target,
    recovering,
    domains,
    {
      kind: 'archive',
      filesTarGz: path.join(backup.path, 'files.tar.gz'),
      dbSqlGz: hasDatabase(site) ? path.join(backup.path, 'db.sql.gz') : null,
      extraDbs: inBackup.map((name) => ({ name, sqlGz: path.join(backup.path, extraDbFile(name)) })),
      ranOnFpm: manifest?.stack === 2,
    },
    {
      routing: true,
      requireWpConfig: site.app === 'wordpress',
      protection,
      madeExtras,
      // A deleted site made again has no other copy for a rollback to leave in place, and the
      // same backup would fail the same way again: it stays, to be repaired, and is checked once
      // it is in (finishRecovery). A PHP site's own config still names its database user's old password.
      probe: prepared
        ? null
        : {
            host: primary,
            timeoutMs: probeTimeoutOf(s),
            message: wasStopped ? `Probing the site on "${target.name}" (it is started briefly for this)…` : `Probing the site on "${target.name}"…`,
          },
      ...(appImage ? { appImage: appImage.ref } : {}),
    },
  );

  // On its own server its user was made again, without the grants it had on the databases it keeps there.
  if (sameServer && hasDatabase(site)) {
    for (const name of extrasBefore.filter((n) => !inBackup.includes(n) && onTarget.has(n))) {
      await target.dbAdmin.grantDb(name, site.dbUser);
      ctx.info(`Database ${name} is not in this backup and stays as it is there, the site's as before.`);
    }
  }

  // Its address may have changed since the backup: WordPress follows the site's current one.
  const listed = Array.isArray(manifest?.domains) ? (manifest.domains as unknown[]) : [];
  const backupPrimary = typeof listed[0] === 'string' ? listed[0] : undefined;
  if (backupPrimary && backupPrimary !== primary) {
    if (site.app === 'wordpress') {
      const rewrite = rewriteWordPressUrls(ctx, s, target, recovering, siteUrl(s.config, backupPrimary), siteUrl(s.config, primary), true);
      // A WordPress that does not run can't be rewritten either: a deleted site stays regardless.
      await (prepared
        ? rewrite.catch((err: unknown) => {
            ctx.warn(`WordPress's URLs still say ${backupPrimary}, as they could not be rewritten to ${primary}: ${errMsg(err)}`);
          })
        : rewrite);
    } else if (!isContainerApp(site)) {
      ctx.info(`The backup used ${backupPrimary}. If the site's own config names its address, change it there to ${primary}.`);
    }
  }
  ctx.checkCanceled();
  if (wasStopped) {
    ctx.info('The site was stopped; stopping it again.');
    await target.docker.stopContainer(site.containerName, stopGraceOf(s.db, site));
  }

  return {
    site,
    prepared,
    fromServerId,
    fromName,
    sameServer,
    paths,
    primary,
    domains,
    wasStopped,
    extrasBefore,
    backup,
    destinationId: checked.destinationId,
    recovering,
    appImage,
    inBackup,
    onTarget,
    aside,
    protection,
  };
}

/** Its other databases added after its backup: gone with the lost server, unless it came back on its own server, where such a one is still there and stays its. */
const droppedDatabases = (st: Staged) => st.extrasBefore.filter((n) => !st.inBackup.includes(n) && !(st.sameServer && st.onTarget.has(n)));

/**
 * The site's row and records as a recovery leaves them, inside the transaction that cuts over every
 * site of the job. The parked copy's cleanup on the old server, when it came from another one.
 */
function commitRecovery(s: CoreServices, st: Staged, target: ServerHandle): number | null {
  const { site } = st;
  updateSiteRow(s.db, site.id, {
    serverId: target.id,
    phpVersion: st.recovering.phpVersion,
    tablePrefix: st.recovering.tablePrefix,
    status: st.wasStopped ? 'stopped' : 'running',
  });
  if (st.appImage) {
    s.db
      .update(appSettings)
      .set({ imageId: st.appImage.imageId, ...(st.appImage.digest ? { digest: st.appImage.digest } : {}), updatedAt: Date.now() })
      .where(eq(appSettings.siteId, site.id))
      .run();
  }
  // Added after this backup: they were on the old server only, and they did not come back.
  const dropped = droppedDatabases(st);
  if (dropped.length > 0) {
    s.db.delete(siteDatabases).where(and(eq(siteDatabases.siteId, site.id), inArray(siteDatabases.name, dropped))).run();
  }
  if (st.sameServer) return null;
  return s.db
    .insert(moveCleanups)
    .values({
      siteId: site.id,
      siteSlug: site.slug,
      sourceServerId: st.fromServerId,
      targetServerId: target.id,
      containerName: site.containerName,
      dbName: site.dbName,
      dbUser: site.dbUser,
      extraDbs: st.extrasBefore.length > 0 ? JSON.stringify(st.extrasBefore) : null,
      filesPath: st.paths.root,
      verifyHosts: JSON.stringify(st.domains),
      targetIp: target.row.publicIp,
      proxyConfigPath: proxyConfigPathFor(s.config.srvRoot, site.slug),
      status: 'pending',
      handover: 'pending',
      createdAt: Date.now(),
    })
    .returning({ id: moveCleanups.id })
    .get().id;
}

/**
 * What follows a site's cutover: its files and protection there, a deleted site's own check, its DNS
 * records, and the old server's part. What the job's result says of it.
 */
async function finishRecovery(
  ctx: JobContext<unknown>,
  s: CoreServices,
  st: Staged,
  target: ServerHandle,
  cleanupId: number | null,
): Promise<Record<string, unknown>> {
  ctx.info(`"${st.site.slug}" now lives on "${target.name}", as it was in backup #${st.backup.id}.`);
  for (const name of droppedDatabases(st)) ctx.warn(`Database ${name} was added after this backup, so it is not in it. It was on "${st.fromName}" only.`);

  const site = loadSite(s.db, st.site.id);
  await writeSiteJson(target, s, site);
  st.protection.release?.();
  st.protection.release = null;
  await s.security.kick(target.id);
  if (!st.sameServer) void s.security.kick(st.fromServerId);
  if (isContainerApp(site)) await s.appRoutes.kick(target.id);
  void s.ftp.kick(target.id);
  s.databases.kick(target.id);

  if (st.aside) {
    // Whole - files, mounts kept out of backups, quarantine - and removed a day from now by
    // BackupService.gcSafetyCopies, which reads the time in its name.
    ctx.info(`What was left of the site there is kept for a day in ${st.aside}.`);
  }

  if (st.prepared) {
    ctx.info(`Checking that the site answers on "${target.name}"…`);
    // No live HTTP in unit tests; the container state is the check there, as in restoreSiteOnServer.
    const answers =
      s.config.nodeEnv === 'test'
        ? (await target.docker.containerState(site.containerName)) === 'running'
        : await probeSite(target, site.containerName, st.primary, probeTimeoutOf(s), probeOptsFor(site)).catch(() => false);
    if (!answers) {
      ctx.warn(
        isPhpSite(site) && hasDatabase(site)
          ? "The site does not answer yet. Its database user has a new password: put it in the site's own config, from the Database tab."
          : 'The site does not answer yet. It stays as the backup brought it back: check its logs, or restore another backup.',
      );
    }
  }

  const dns: DnsRepoint = await repointSiteDns(ctx, s, site, target, { fromName: st.fromName, sameServer: st.sameServer, madeAgain: st.prepared !== null });

  // ------------------------------------------------------------ 6: the old server
  if (cleanupId !== null) {
    // One way to the old server, a job of its own in its lane: the server answering again queues
    // the same job, and two of them must not stop the same copy at once.
    if (await serverAnswers(s, st.fromServerId)) {
      queueHandovers(s, st.fromServerId);
      ctx.info(`"${st.fromName}" answers: a job of its own stops the old copy there and forwards its visitors here.`);
    } else {
      ctx.warn(
        `"${st.fromName}" does not answer. If it answers again, the panel stops the old copy there, ` +
          'forwards its visitors here, and removes it a day later.',
      );
    }
  }

  return {
    slug: site.slug,
    fromServerId: st.fromServerId,
    toServerId: target.id,
    backupId: st.backup.id,
    destinationId: st.destinationId,
    backupCreatedAt: st.backup.createdAt,
    url: siteUrl(s.config, st.primary),
    cleanupId,
    dns,
  };
}

/** The pending cleanups of a site whose parked copy is on `serverId`. */
function pendingCleanupsOn(s: CoreServices, siteId: number, serverId: number): MoveCleanupRow[] {
  return s.db
    .select()
    .from(moveCleanups)
    .where(and(eq(moveCleanups.siteId, siteId), eq(moveCleanups.sourceServerId, serverId), eq(moveCleanups.status, 'pending')))
    .all();
}

// ---------------------------------------------------------------------------

export const siteRecoverHandoverPayload = z.object({
  cleanupId: z.number().int(),
});

/** What a server that answers again is owed for one site that left it while it did not. */
export async function siteRecoverHandover(
  ctx: JobContext<z.infer<typeof siteRecoverHandoverPayload>>,
  s: CoreServices,
): Promise<void> {
  const cleanup = s.db.select().from(moveCleanups).where(eq(moveCleanups.id, ctx.payload.cleanupId)).get();
  if (!cleanup) throw new Error(`Cleanup #${ctx.payload.cleanupId} not found`);
  if (cleanup.handover === 'done' || cleanup.status === 'done') {
    ctx.info('The old copy was handed over already; nothing to do.');
    return;
  }
  await handOver(ctx, s, cleanup);
  ctx.setResult({ cleanupId: cleanup.id, slug: cleanup.siteSlug });
}

/** Cleanups being handed over right now: a server that answers again can queue one twice. */
const handingOver = new Set<number>();

/**
 * Stop the old copy on a server that answers again, so it can't serve beside the recovered site or
 * run its cron a second time, and forward its visitors to the server the site lives on now. Its
 * files and databases stay parked until the move's finalize removes them, a day after this at the
 * earliest. A site deleted meanwhile has nothing to forward to: its copy goes at once.
 */
export async function handOver(ctx: JobContext<unknown>, s: CoreServices, cleanup: MoveCleanupRow): Promise<void> {
  if (handingOver.has(cleanup.id)) {
    ctx.info('Another job is handing this copy over already.');
    return;
  }
  handingOver.add(cleanup.id);
  try {
    await handOverOnce(ctx, s, cleanup);
  } finally {
    handingOver.delete(cleanup.id);
  }
}

async function handOverOnce(ctx: JobContext<unknown>, s: CoreServices, cleanup: MoveCleanupRow): Promise<void> {
  const old = s.servers.handleFor(cleanup.sourceServerId);
  // Names are reused when a slug is: never touch what a site living on that server owns now.
  const byName = s.db.select().from(sites).where(eq(sites.slug, cleanup.siteSlug)).get();
  if (byName && !isExternal(byName) && byName.serverId === cleanup.sourceServerId) {
    s.db
      .update(moveCleanups)
      .set({ status: 'done', handover: 'done', handedOverAt: Date.now(), finalizedAt: Date.now() })
      .where(eq(moveCleanups.id, cleanup.id))
      .run();
    ctx.warn(`"${cleanup.siteSlug}" lives on "${old.name}" itself now, so the container, database and files there are its own.`);
    return;
  }
  // The site that left, by its id: one of the same name made since is another site.
  const owner = s.db.select().from(sites).where(eq(sites.id, cleanup.siteId)).get();
  ctx.info(`Stopping the old copy of "${cleanup.siteSlug}" on "${old.name}"…`);
  await removeSiteContainers(old.docker, cleanup.containerName, owner && isContainerApp(owner) ? { volumes: true } : undefined);
  const forwardTo = owner && !isExternal(owner) && cleanup.targetServerId !== 0 ? owner : null;
  if (!forwardTo) {
    // Teardown first: a handover is only done once nothing of the copy is left, so one that fails
    // part-way is tried again the next time.
    await finalizeCleanup(ctx, s, cleanup);
    s.db.update(moveCleanups).set({ handover: 'done', handedOverAt: Date.now() }).where(eq(moveCleanups.id, cleanup.id)).run();
    ctx.info(`The site was deleted meanwhile, so its old copy on "${old.name}" is removed now.`);
    return;
  }
  // Where the site lives now, which a later move or recovery may have changed since this copy was parked.
  const ip = s.servers.rowById(forwardTo.serverId)?.publicIp || cleanup.targetIp;
  // Not done until its visitors are forwarded: a write that fails leaves the handover pending, and it
  // is queued again at the next start and every night (queueDueHandovers).
  await writeForwarding(ctx, s, forwardTo, old, ip, { required: true });
  s.db
    .update(moveCleanups)
    .set({
      handover: 'done',
      handedOverAt: Date.now(),
      targetServerId: forwardTo.serverId,
      targetIp: ip,
      verifyHosts: JSON.stringify(siteDomains(forwardTo)),
    })
    .where(eq(moveCleanups.id, cleanup.id))
    .run();
  void s.security.kick(old.id);
  if (isContainerApp(forwardTo)) void s.appRoutes.kick(old.id);
  void s.ftp.kick(old.id);
  ctx.info(
    `The old copy on "${old.name}" is stopped, and its visitors go to the site's server. Its files and ` +
      'database are kept a day: anything written there after the backup is still in them until then.',
  );
}

/**
 * The image a container app comes back on, on the target. The backup's, when it is the one the app
 * runs: its settings fit it, its port and its user. Another one would need them read from the
 * image as a deploy reads them, so the app comes back on the image it runs, with the backup's files
 * and databases, and a restore of that backup afterwards brings its image back as restores do.
 */
async function recoveryImage(ctx: JobContext<unknown>, s: CoreServices, target: ServerHandle, site: SiteRow, manifest: unknown): Promise<PlacedImage> {
  const rows = appRows(s.db, site.id);
  if (!rows) throw new Error(`"${site.slug}" has no settings: delete it and create it again.`);
  const now = rows.settings;
  const c = (manifest as { container?: { digest?: string; imageId?: string } } | null)?.container;
  const same = c ? (c.digest ? c.digest === now.digest : Boolean(c.imageId) && c.imageId === now.imageId) : false;
  if (same) return backupImage(ctx, s, target, site, manifest);
  ctx.warn(
    c
      ? 'The backup was taken on another image than the app runs now. It comes back on the one it runs, with the backup\'s files and databases. Restore the backup afterwards to go back to its image.'
      : 'The backup names no image: the app comes back on the one it runs.',
  );
  if (now.source === 'registry' && now.digest) {
    // By the reference it came by, as a move pulls it (apps.ts carryAppImage): the app's own may name
    // another repository since, where that digest is not.
    const reference = runningReference(s.db, now);
    const ref = pinned(reference, now.digest);
    if (await target.docker.imageExists(ref)) return { ref, reference, digest: now.digest, imageId: now.imageId, port: now.port };
    ctx.info(`Pulling the app's image, ${now.digest.slice(0, 19)}…, onto "${target.name}" by its digest…`);
    const pulled = await pullPinned(target, reference, now.digest, pullAuthFor(now, reference), (line) => ctx.info(line));
    return { ref: pulled.ref, reference, digest: pulled.digest, imageId: pulled.imageId, port: now.port };
  }
  if (now.imageId && (await target.docker.imageExists(now.imageId))) return { ref: now.imageId, reference: '', digest: '', imageId: now.imageId, port: now.port };
  throw new Error(`The app's image was uploaded, and it is not on "${target.name}". Upload it again, then recover. Nothing was changed.`);
}

/**
 * Queue the handover of every recovered site whose old server answers again, once each. Called when
 * a server answers after it did not, at boot, and by the nightly housekeeping. Returns how many it queued.
 */
export function queueHandovers(s: CoreServices, serverId?: number, opts: { answered?: boolean } = {}): number {
  const pending = s.db
    .select()
    .from(moveCleanups)
    .where(
      and(
        eq(moveCleanups.status, 'pending'),
        eq(moveCleanups.handover, 'pending'),
        serverId === undefined ? undefined : eq(moveCleanups.sourceServerId, serverId),
      ),
    )
    .all();
  let queued = 0;
  for (const cleanup of pending) {
    const server = s.servers.rowById(cleanup.sourceServerId);
    if (!server || (server.status !== 'ok' && !opts.answered)) continue;
    const waiting = s.db
      .select({ id: jobs.id, payload: jobs.payload })
      .from(jobs)
      .where(and(eq(jobs.type, 'site.recoverHandover'), inArray(jobs.status, ['queued', 'running'])))
      .all()
      .some((job) => (JSON.parse(job.payload) as { cleanupId?: number }).cleanupId === cleanup.id);
    if (waiting) continue;
    s.worker.enqueue('site.recoverHandover', { cleanupId: cleanup.id }, undefined, {
      serverId: cleanup.sourceServerId,
      siteSlug: cleanup.siteSlug,
    });
    queued++;
  }
  return queued;
}

/**
 * At boot and every night: ask each server that is still owed a handover whether it answers,
 * whatever its row says, and queue what it is owed. Its row can say unreachable while the server
 * stats schedule is paused, or error after a failed update, and then nothing else asks it.
 */
export async function queueDueHandovers(s: CoreServices): Promise<number> {
  const owing = new Set(
    s.db
      .select({ serverId: moveCleanups.sourceServerId })
      .from(moveCleanups)
      .where(and(eq(moveCleanups.status, 'pending'), eq(moveCleanups.handover, 'pending')))
      .all()
      .map((row) => row.serverId),
  );
  let queued = 0;
  for (const serverId of owing) {
    const row = s.servers.rowById(serverId);
    if (!row) continue;
    if (row.status !== 'ok' && !(await serverAnswers(s, serverId))) continue;
    queued += queueHandovers(s, serverId, { answered: true });
  }
  return queued;
}
