// @docs servers/recover, backups/restore
import path from 'node:path';
import { and, asc, desc, eq, gt, inArray, ne } from 'drizzle-orm';
import { backupCopies, backupDestinations, backups, jobs, sites, type BackupRow, type JobRow, type ServerRow, type SiteRow } from '../db/schema.js';
import type { CoreServices } from './index.js';
import { externalSites, hasDatabase, hostedSites, isContainerApp, isExternal } from '../lib/siteKind.js';
import { sitePaths } from './siteSpec.js';
import { appsRoutingOn } from './appRoutes.js';
import { assertDomainsFree } from './domainGuard.js';
import { AppError, badRequest, conflict, notFound } from '../lib/errors.js';
import { generateSecret } from '../lib/crypto.js';
import { containerName, dbIdentifier } from '../lib/slug.js';
import { jobLabel } from '../../shared/jobTypes.js';
import {
  MAX_BACKUP_KEEP_DAYS,
  MAX_BACKUP_RETENTION,
  MAX_REMOTE_BACKUP_RETENTION,
  TABLE_PREFIX_RE,
  backupBeforeUpdatesValues,
  cpuLimitSchema,
  domainSchema,
  localeSchema,
  memoryLimitMbSchema,
  pidsLimitSchema,
  uploadMaxMbSchema,
  webRootSchema,
} from '../../shared/schemas.js';
import { parseSiteCacheRules } from '../../shared/cacheRules.js';
import { shutOut } from '../../shared/servers.js';
import { changeProblem, countsOf } from './backupPolicy.js';
import { customCronProblem } from './schedules.js';
import type {
  RecoveryBackupDto,
  RecoveryState,
  RecoveryTargetDto,
  ServerRecoveryDto,
  SiteRecoveryDto,
} from '../../shared/types.js';

/**
 * Recovery: a site comes back from one of its backups on a server it is not on, because its own
 * server does not answer, or on its own server once it is gone from there. The job is
 * `site.recover` (jobs/handlers/recover.ts); this is what decides whether a site may go, from
 * which backup, and onto which servers, for the dialogs and for the job's own preflight.
 *
 * A site that is still where it was never qualifies. Move takes a fresh copy of it and Restore
 * puts one of its backups back in place, and both keep what it has now. A recovery starts from a
 * backup, so anything written since is not in it.
 */

/** How long a server gets to answer before it counts as gone. A connect that hangs gets 5 s more. */
const ANSWER_TIMEOUT_MS = 15_000;
/** The backups the server dialog lists per site: it only offers each site's newest. */
const SERVER_REPORT_BACKUPS = 5;
/** The backups the site dialog lists. */
const SITE_REPORT_BACKUPS = 50;

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * What asking a server found: it answers, or it does not - or it answered and kept the panel out, by
 * refusing its key or with another host key than the one pinned (shared/servers.ts shutOut).
 */
export interface ServerReach {
  answers: boolean;
  shutOut: 'key' | 'hostKey' | null;
}

const ANSWERS: ServerReach = { answers: true, shutOut: null };

/**
 * Whether the server answers now, whatever its row says, which it then says too. Server 1 is the
 * panel's own machine: it always answers.
 */
export async function serverAnswers(s: Pick<CoreServices, 'servers'>, serverId: number): Promise<boolean> {
  return (await serverReach(s, serverId)).answers;
}

/** serverAnswers, and when the server does not, whether it kept the panel out (shared/servers.ts). */
export async function serverReach(s: Pick<CoreServices, 'servers'>, serverId: number): Promise<ServerReach> {
  const row = s.servers.rowById(serverId);
  if (!row) return { answers: false, shutOut: null };
  if (row.kind === 'local') return ANSWERS;
  // A session that is up answers: its keepalives would have closed it within a minute otherwise.
  // A command would queue behind the server's busy channels, and a busy server is not a lost one.
  if (s.servers.sessionUp(serverId)) {
    s.servers.markReachable(serverId);
    return ANSWERS;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    const res = await Promise.race([
      s.servers.handleFor(serverId).exec.run('true', [], { timeoutMs: ANSWER_TIMEOUT_MS }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${ANSWER_TIMEOUT_MS / 1000} s`)), ANSWER_TIMEOUT_MS + 5_000);
      }),
    ]);
    if (res.exitCode !== 0) throw new Error(`exit ${res.exitCode}: ${res.stderr.trim().slice(0, 200)}`);
    s.servers.markReachable(serverId);
    return ANSWERS;
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    s.servers.markUnreachable(serverId, error);
    return { answers: false, shutOut: shutOut(error.message) };
  } finally {
    clearTimeout(timer);
  }
}

/** The database names on a server that answers; null when MariaDB there cannot be asked. */
async function databasesOn(s: CoreServices, serverId: number): Promise<{ names: Set<string> } | { error: string }> {
  try {
    const rows = await s.servers.handleFor(serverId).dbAdmin.inventory();
    return { names: new Set(rows.map((r) => r.name)) };
  } catch (err) {
    return { error: errMsg(err) };
  }
}

/**
 * Whether a site is gone from its server, which answers. With a database of its own: that
 * database is not there, whatever else is (a container made again by hand runs an empty
 * WordPress). Without one: its container and its folder are both gone.
 */
async function missingOn(s: CoreServices, site: SiteRow, dbs: { names: Set<string> } | { error: string }): Promise<boolean | string> {
  if (hasDatabase(site)) {
    if ('error' in dbs) return dbs.error;
    return !dbs.names.has(site.dbName);
  }
  const h = s.servers.handleFor(site.serverId);
  try {
    if ((await h.docker.containerState(site.containerName)) !== 'missing') return false;
    const p = sitePaths(s.config, site.slug);
    return !(await h.files.exists(isContainerApp(site) ? path.join(p.root, 'data') : p.wordpress));
  } catch (err) {
    return errMsg(err);
  }
}

interface StateInput {
  /** Whether the site's server answers, asked once per server by the caller. */
  answers: boolean;
  /** It does not, because it kept the panel out (serverReach). */
  shutOut?: 'key' | 'hostKey' | null;
  /** Its server's databases, asked once per server; only when it answers. */
  dbs?: { names: Set<string> } | { error: string };
  /**
   * The jobs asking, which are the site's active job themselves (jobs/handlers/recover.ts): the
   * recovery's own, and the jobs of the sites that come back in it.
   */
  exceptJobIds?: readonly number[];
}

/** Where a site stands, and why it can't be recovered when it can't. */
export async function siteRecoveryState(
  s: CoreServices,
  site: SiteRow,
  input: StateInput,
): Promise<{ state: RecoveryState; refusal: string | null }> {
  if (isExternal(site)) {
    return { state: 'external', refusal: 'It is hosted elsewhere: only where its backups are kept can change.' };
  }
  if (site.status === 'provisioning' || site.status === 'deleting') {
    return { state: 'busy', refusal: site.status === 'provisioning' ? 'It is being made.' : 'It is being deleted.' };
  }
  const job = s.worker.activeSiteJob(site.id);
  if (job && !input.exceptJobIds?.includes(job.id)) {
    return {
      state: 'busy',
      refusal: `Job #${job.id} (${jobLabel(job.type)}) is ${job.type === 'site.recover' ? 'bringing it back' : 'on it'}. Wait for it, or cancel it under Jobs.`,
    };
  }
  const serverName = s.servers.rowById(site.serverId)?.name ?? `server #${site.serverId}`;
  if (!input.answers) return { state: 'unreachable', refusal: input.shutOut ? shutOutRefusal(serverName, input.shutOut) : null };
  const missing = await missingOn(s, site, input.dbs ?? (await databasesOn(s, site.serverId)));
  if (typeof missing === 'string') {
    return { state: 'present', refusal: `"${serverName}" answers, but the panel could not check the site there: ${missing}` };
  }
  if (missing) return { state: 'missing', refusal: null };
  return { state: 'present', refusal: `It is still on "${serverName}". Use Change server, or Restore.` };
}

/** A server that keeps the panel out is up: its sites may still run there (shared/servers.ts). */
const shutOutRefusal = (serverName: string, why: 'key' | 'hostKey') =>
  why === 'key'
    ? `"${serverName}" answers, but refuses the panel's SSH key, so its sites most likely still run there. Add the panel's key there instead, as its page shows.`
    : `"${serverName}" answers with another SSH host key than the panel pinned, so its sites may still run there. Check it is the same machine, reinstalled, then forget the pinned key under Edit settings on its page.`;

/** A complete backup the site can come back from, with where it can come from. */
export interface UsableBackup {
  row: BackupRow;
  copies: { destinationId: number; name: string }[];
  /** The server its files are on, or null when they are on none. */
  localServerId: number | null;
}

const NONE: ReadonlySet<number> = new Set();

/**
 * The site's complete backups that a recovery can use, newest first: each has an offsite copy, or
 * its files on a server. A panel snapshot is not a site's, and one being deleted is left out.
 * `gone` are backups listed with their files on a server that has no folder for them (filesGone).
 */
export function usableBackups(s: CoreServices, slug: string, limit = SITE_REPORT_BACKUPS, gone: ReadonlySet<number> = NONE): UsableBackup[] {
  const rows = s.db
    .select()
    .from(backups)
    .where(and(eq(backups.siteSlug, slug), eq(backups.status, 'complete'), ne(backups.type, 'panel')))
    .orderBy(desc(backups.createdAt), desc(backups.id))
    .all();
  if (rows.length === 0) return [];
  const copyRows = s.db
    .select({ backupId: backupCopies.backupId, destinationId: backupCopies.destinationId, name: backupDestinations.name })
    .from(backupCopies)
    .innerJoin(backupDestinations, eq(backupDestinations.id, backupCopies.destinationId))
    .where(and(inArray(backupCopies.backupId, rows.map((r) => r.id)), eq(backupCopies.status, 'complete')))
    .orderBy(asc(backupCopies.destinationId))
    .all();
  const out: UsableBackup[] = [];
  for (const row of rows) {
    try {
      s.backup.assertNotBeingDeleted(row);
    } catch {
      continue;
    }
    const copies = copyRows.filter((c) => c.backupId === row.id).map(({ destinationId, name }) => ({ destinationId, name }));
    const localServerId = row.filesPresent === 1 && !gone.has(row.id) ? row.serverId : null;
    if (copies.length === 0 && localServerId === null) continue;
    out.push({ row, copies, localServerId });
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Where a backup comes from for a recovery onto `targetServerId`: null for its own files there,
 * a destination id for a copy, undefined when it can't reach that server at all.
 */
export function sourceFor(backup: UsableBackup, targetServerId: number): number | null | undefined {
  if (backup.localServerId === targetServerId) return null;
  return backup.copies[0]?.destinationId;
}

/**
 * Which of these sites' backups are listed with their files on one of `serverIds` that has no
 * folder for them: a reinstalled disk took them, and only a copy can bring them back. Each server
 * that is ok is asked once (BackupService.checkFiles), which also lists the backups there that
 * have a copy as remote only, or present again. One that can't be asked keeps its backups as listed.
 */
export async function filesGone(s: CoreServices, slugs: string[], serverIds: Iterable<number>): Promise<Set<number>> {
  const gone = new Set<number>();
  for (const id of new Set(serverIds)) {
    if (s.servers.rowById(id)?.status !== 'ok') continue;
    const checked = await s.backup.checkFiles(id, { slugs }).catch(() => null);
    for (const backupId of checked?.missing ?? []) gone.add(backupId);
  }
  return gone;
}

/** A newer backup a site waits for: its offsite copy is still being settled (settlingBackup). */
interface Settling {
  backup: BackupRow;
  destination: string;
}

/**
 * The site's newest backup taken after `than` whose files are gone from its server, which answers,
 * and whose offsite copy is still being made or checked there (OffsiteService.settleFromDestination):
 * a panel installed from its snapshot meets the night's uploads this way, finished by the old panel
 * after the snapshot or not. Recovered from an older one unasked, the site would come back older than
 * it can. `gone` holds what filesGone found on the servers that answer.
 */
function settlingBackup(s: CoreServices, site: SiteRow, than: number, gone: ReadonlySet<number>): Settling | null {
  const rows = s.db
    .select()
    .from(backups)
    .where(and(eq(backups.siteId, site.id), eq(backups.status, 'complete'), eq(backups.filesPresent, 1), gt(backups.createdAt, than)))
    .orderBy(desc(backups.createdAt), desc(backups.id))
    .all()
    .filter((row) => gone.has(row.id));
  for (const row of rows) {
    const copy = s.db
      .select({ status: backupCopies.status, nextAttemptAt: backupCopies.nextAttemptAt, name: backupDestinations.name })
      .from(backupCopies)
      .innerJoin(backupDestinations, eq(backupDestinations.id, backupCopies.destinationId))
      // Only what the uploader settles: it passes over a switched-off destination.
      .where(and(eq(backupCopies.backupId, row.id), eq(backupDestinations.enabled, 1)))
      .all()
      .find((c) => c.status === 'pending' || c.status === 'uploading' || (c.status === 'failed' && c.nextAttemptAt !== null));
    if (copy) return { backup: row, destination: copy.name };
  }
  return null;
}

const settlingReason = (wait: Settling) =>
  `Its newer backup #${wait.backup.id} still has its copy at "${wait.destination}" being made or checked. Recover it once that is done, or pick a backup on its page.`;

/** The servers that hold files of these sites' complete backups, as listed. */
function serversHolding(s: CoreServices, slugs: string[]): number[] {
  if (slugs.length === 0) return [];
  return s.db
    .selectDistinct({ serverId: backups.serverId })
    .from(backups)
    .where(and(inArray(backups.siteSlug, slugs), eq(backups.status, 'complete'), eq(backups.filesPresent, 1)))
    .all()
    .map((r) => r.serverId);
}

function targetDto(row: ServerRow): RecoveryTargetDto {
  return { id: row.id, name: row.name, publicIp: row.publicIp };
}

/** The servers a site in `state` can come back on: ok ones, and its own only while it is gone from it. */
function targetsFor(s: CoreServices, siteServerId: number, state: RecoveryState): ServerRow[] {
  return s.servers
    .listRows()
    .filter((row) => row.status === 'ok' && (row.id !== siteServerId || state === 'missing'))
    .sort((a, b) => (a.id === siteServerId ? -1 : b.id === siteServerId ? 1 : a.id - b.id));
}

function backupDto(u: UsableBackup, siteId: number): RecoveryBackupDto {
  return {
    id: u.row.id,
    createdAt: u.row.createdAt,
    type: u.row.type as RecoveryBackupDto['type'],
    sizeBytes: u.row.sizeBytes,
    phpVersion: u.row.phpVersion,
    note: u.row.note,
    copies: u.copies,
    localServerId: u.localServerId,
    formerSite: u.row.siteId !== siteId,
  };
}

/**
 * The newest `limit`, and besides them the backup each target would get: the newest with a copy,
 * and each server's newest with its files there. The dialog picks among them as the server does
 * (lib/recovery.ts newestFor, sourceFor here), so it says what the button will do.
 */
function reportBackups(s: CoreServices, site: SiteRow, limit: number, gone: ReadonlySet<number>): UsableBackup[] {
  const all = usableBackups(s, site.slug, Number.MAX_SAFE_INTEGER, gone);
  const picked = new Set(all.slice(0, limit));
  // What a target would get is the site's own: another site's of this name is only ever picked by hand.
  const own = all.filter((u) => u.row.siteId === site.id);
  const copied = own.find((u) => u.copies.length > 0);
  if (copied) picked.add(copied);
  const localOn = new Set<number>();
  for (const u of own) {
    if (u.localServerId === null || localOn.has(u.localServerId)) continue;
    localOn.add(u.localServerId);
    picked.add(u);
  }
  return all.filter((u) => picked.has(u));
}

async function siteReport(
  s: CoreServices,
  site: SiteRow,
  input: StateInput,
  backupLimit: number,
  gone: ReadonlySet<number>,
): Promise<SiteRecoveryDto> {
  const { state, refusal } = await siteRecoveryState(s, site, input);
  const usable = reportBackups(s, site, backupLimit, gone);
  const targets = targetsFor(s, site.serverId, state);
  const newestOwn = usable.find((u) => u.row.siteId === site.id);
  const wait = settlingBackup(s, site, newestOwn?.row.createdAt ?? 0, gone);
  return {
    slug: site.slug,
    title: site.title,
    app: site.app as SiteRecoveryDto['app'],
    serverId: site.serverId,
    serverName: s.servers.rowById(site.serverId)?.name ?? `server #${site.serverId}`,
    state,
    refusal: refusal ?? (usable.length === 0 ? 'It has no complete backup with an offsite copy.' : null),
    backups: usable.map((u) => backupDto(u, site.id)),
    targets: targets.map(targetDto),
    waiting: wait ? { backupId: wait.backup.id, createdAt: wait.backup.createdAt, destination: wait.destination } : null,
  };
}

/** `GET /api/sites/:slug/recovery`. */
export async function siteRecoveryReport(s: CoreServices, site: SiteRow): Promise<SiteRecoveryDto> {
  const { answers, shutOut: out } = isExternal(site) ? { answers: false, shutOut: null } : await serverReach(s, site.serverId);
  // Backups that left with a reinstalled disk must not be offered as there: asked of the servers
  // holding its backups' files, its own only when it answers.
  const servers = [site.serverId, ...serversHolding(s, [site.slug])].filter((id) => answers || id !== site.serverId);
  const gone = await filesGone(s, [site.slug], servers);
  return siteReport(s, site, { answers, shutOut: out }, SITE_REPORT_BACKUPS, gone);
}

/** `GET /api/servers/:id/recovery`. */
export async function serverRecoveryReport(s: CoreServices, serverId: number): Promise<ServerRecoveryDto> {
  const server = s.servers.rowById(serverId);
  if (!server) throw notFound(`Server #${serverId} not found`);
  const { answers, shutOut: out } = await serverReach(s, serverId);
  const dbs = answers ? await databasesOn(s, serverId) : undefined;
  const hosted = s.db.select().from(sites).where(and(eq(sites.serverId, serverId), hostedSites())).orderBy(asc(sites.slug)).all();
  // Backups that left with a reinstalled disk must not be offered as there, as for one site.
  const slugs = hosted.map((site) => site.slug);
  const gone = await filesGone(s, slugs, [serverId, ...serversHolding(s, slugs)].filter((id) => answers || id !== serverId));
  const reports: SiteRecoveryDto[] = [];
  for (const site of hosted) reports.push(await siteReport(s, site, { answers, shutOut: out, dbs }, SERVER_REPORT_BACKUPS, gone));
  const external = s.db
    .select({ slug: sites.slug, title: sites.title })
    .from(sites)
    .where(and(eq(sites.serverId, serverId), externalSites()))
    .orderBy(asc(sites.slug))
    .all();
  const fresh = s.servers.rowById(serverId) ?? server;
  return {
    server: { id: fresh.id, name: fresh.name, status: fresh.status as ServerRecoveryDto['server']['status'], answers },
    sites: reports,
    external,
    targets: targetsFor(s, serverId, answers ? 'missing' : 'unreachable').map(targetDto),
  };
}

/** What `site.recover` is asked to do. */
export interface RecoverRequest {
  backupId: number;
  /** Omitted: chosen as `sourceFor` chooses. */
  destinationId?: number | null;
  targetServerId: number;
}

/**
 * The target, the backup and where it comes from, checked: what the routes queue and what the job
 * checks again before it changes anything. Throws the 4xx the request deserves.
 */
export function checkRecoverRequest(
  s: CoreServices,
  site: SiteRow,
  state: RecoveryState,
  req: RecoverRequest,
  gone: ReadonlySet<number> = NONE,
): { target: ServerRow; backup: UsableBackup; destinationId: number | null } {
  const target = s.servers.rowById(req.targetServerId);
  if (!target) throw notFound(`Server #${req.targetServerId} not found`);
  if (target.status !== 'ok') throw conflict(`"${target.name}" is ${target.status}: pick a server that is ok.`);
  if (target.id === site.serverId && state !== 'missing') {
    throw conflict(`"${target.name}" does not answer, so "${site.slug}" can't come back there. Pick another server.`);
  }
  const backup = usableBackups(s, site.slug, Number.MAX_SAFE_INTEGER, gone).find((u) => u.row.id === req.backupId);
  if (!backup) throw badRequest(`Backup #${req.backupId} is not a complete backup of "${site.slug}" with an offsite copy or its files on a server.`);
  let destinationId: number | null | undefined;
  if (req.destinationId === undefined) {
    destinationId = sourceFor(backup, target.id);
  } else if (req.destinationId === null) {
    destinationId = backup.localServerId === target.id ? null : undefined;
  } else {
    destinationId = backup.copies.some((c) => c.destinationId === req.destinationId) ? req.destinationId : undefined;
  }
  if (destinationId === undefined) {
    throw conflict(
      req.destinationId === undefined || req.destinationId === null
        ? `Backup #${backup.row.id} has no complete offsite copy, and its files are not on "${target.name}".`
        : `Backup #${backup.row.id} has no complete copy at that destination.`,
    );
  }
  return { target, backup, destinationId };
}

/**
 * Why a site can't come back on `target` without leaving its routes behind: a container app routes
 * a path on another site's hostname only while both are on one server, both ways (as a move checks,
 * services/sites.ts). Fine when the other is on the target already, or comes back there in the same
 * request (`together`). Null when nothing is in the way.
 */
export function routesRefusal(s: CoreServices, site: SiteRow, target: ServerRow, together: ReadonlySet<string>): string | null {
  const away = (slug: string) => !together.has(slug) && s.db.select({ serverId: sites.serverId }).from(sites).where(eq(sites.slug, slug)).get()?.serverId !== target.id;
  const onIt = appsRoutingOn(s.db, site).filter((r) => away(r.slug));
  if (onIt.length > 0) {
    const apps = [...new Set(onIt.map((r) => `"${r.slug}"`))].join(', ');
    return `The container app ${apps} has routes on ${[...new Set(onIt.map((r) => r.host))].join(', ')}, which belongs to it, and is not on "${target.name}": recover them together with Recover sites, or change those routes first.`;
  }
  if (isContainerApp(site)) {
    const borrowed = s.apps.detail(site).routes.filter((r) => r.borrowedFrom !== null && away(r.borrowedFrom));
    if (borrowed.length > 0) {
      const owners = [...new Set(borrowed.map((r) => `"${r.borrowedFrom}"`))].join(', ');
      return `It has routes on ${[...new Set(borrowed.map((r) => r.host))].join(', ')}, which ${owners} holds, and that is not on "${target.name}": recover them together with Recover sites, or take those routes off first.`;
    }
  }
  return null;
}

/** The sites this one shares routes with: the apps with a path on its hostnames, and, for an app, the sites whose hostnames it has paths on. */
function routeLinks(s: CoreServices, site: SiteRow): string[] {
  const linked = appsRoutingOn(s.db, site).map((r) => r.slug);
  if (isContainerApp(site)) {
    for (const route of s.apps.detail(site).routes) if (route.borrowedFrom !== null) linked.push(route.borrowedFrom);
  }
  return linked;
}

/** These sites grouped by the routes they share, each group in the order given: one recovery job each (recoverSites). */
function routeGroups<T extends { site: SiteRow }>(s: CoreServices, plans: T[]): T[][] {
  const bySlug = new Map(plans.map((plan) => [plan.site.slug, plan]));
  const placed = new Set<string>();
  const groups: T[][] = [];
  for (const plan of plans) {
    if (placed.has(plan.site.slug)) continue;
    const group: T[] = [];
    const next = [plan];
    placed.add(plan.site.slug);
    while (next.length > 0) {
      const current = next.shift()!;
      group.push(current);
      for (const slug of routeLinks(s, current.site)) {
        const linked = bySlug.get(slug);
        if (!linked || placed.has(slug)) continue;
        placed.add(slug);
        next.push(linked);
      }
    }
    groups.push(group.sort((a, b) => plans.indexOf(a) - plans.indexOf(b)));
  }
  return groups;
}

/** `POST /api/sites/:slug/recover`: one site, from the backup asked for. */
export async function queueSiteRecovery(s: CoreServices, site: SiteRow, req: RecoverRequest): Promise<JobRow> {
  const reach = isExternal(site) ? { answers: false, shutOut: null } : await serverReach(s, site.serverId);
  const { state, refusal } = await siteRecoveryState(s, site, reach);
  if (refusal) throw conflict(refusal);
  // A backup whose files left with a reinstalled disk must not be picked as one that is there.
  const gone = await filesGone(s, [site.slug], [req.targetServerId]);
  const { target, backup, destinationId } = checkRecoverRequest(s, site, state, req, gone);
  const routes = routesRefusal(s, site, target, new Set());
  if (routes) throw conflict(routes);
  return s.worker.enqueue(
    'site.recover',
    { siteId: site.id, backupId: backup.row.id, destinationId, targetServerId: target.id, asNew: false },
    { id: site.id, slug: site.slug },
    { serverId: target.id },
  );
}

/**
 * `POST /api/servers/:id/recover`: every site of the server that can come back on the target, each
 * from its newest backup that reaches it, one job each in the target's lane. The sites hosted
 * elsewhere whose backups the server kept keep them on the target from now on, when the target is
 * another server. What can't go is listed with its reason, and nothing about it changes.
 */
export async function queueServerRecovery(
  s: CoreServices,
  serverId: number,
  body: { targetServerId: number; slugs?: string[] },
): Promise<{ jobs: JobRow[]; skipped: { slug: string; reason: string }[]; external: string[] }> {
  const server = s.servers.rowById(serverId);
  if (!server) throw notFound(`Server #${serverId} not found`);
  const target = s.servers.rowById(body.targetServerId);
  if (!target) throw notFound(`Server #${body.targetServerId} not found`);
  if (target.status !== 'ok') throw conflict(`"${target.name}" is ${target.status}: pick a server that is ok.`);
  const { answers, shutOut: out } = await serverReach(s, serverId);
  // Nor what it keeps for sites hosted elsewhere: it is up.
  if (out) throw conflict(shutOutRefusal(server.name, out));
  if (target.id === serverId && !answers) {
    throw conflict(`"${server.name}" does not answer, so its sites can't come back there. Pick another server.`);
  }
  const dbs = answers ? await databasesOn(s, serverId) : undefined;

  let hosted = s.db.select().from(sites).where(and(eq(sites.serverId, serverId), hostedSites())).orderBy(asc(sites.slug)).all();
  if (body.slugs) {
    const wanted = new Set(body.slugs);
    const keptHere = s.db.select({ slug: sites.slug }).from(sites).where(and(eq(sites.serverId, serverId), externalSites())).all();
    const unknown = body.slugs.filter((slug) => !hosted.some((site) => site.slug === slug) && !keptHere.some((site) => site.slug === slug));
    if (unknown.length > 0) throw badRequest(`Not a site hosted on "${server.name}": ${unknown.join(', ')}`);
    hosted = hosted.filter((site) => wanted.has(site.slug));
  }

  // A backup whose files left with a reinstalled disk must not be picked as one that is there: asked
  // of the servers holding its backups' files, as for the report.
  const slugs = hosted.map((site) => site.slug);
  const gone = await filesGone(s, slugs, [target.id, ...[serverId, ...serversHolding(s, slugs)].filter((id) => answers || id !== serverId)]);
  const skipped: { slug: string; reason: string }[] = [];
  const planned: { site: SiteRow; checked: ReturnType<typeof checkRecoverRequest> }[] = [];
  for (const site of hosted) {
    const { state, refusal } = await siteRecoveryState(s, site, { answers, dbs });
    if (refusal) {
      skipped.push({ slug: site.slug, reason: refusal });
      continue;
    }
    // Its own: a slug is free again once its site is deleted, and that site's backups keep it.
    const newest = usableBackups(s, site.slug, Number.MAX_SAFE_INTEGER, gone).find((u) => u.row.siteId === site.id && sourceFor(u, target.id) !== undefined);
    const wait = settlingBackup(s, site, newest?.row.createdAt ?? 0, gone);
    if (wait) {
      skipped.push({ slug: site.slug, reason: settlingReason(wait) });
      continue;
    }
    if (!newest) {
      skipped.push({ slug: site.slug, reason: 'It has no complete backup with an offsite copy.' });
      continue;
    }
    try {
      planned.push({ site, checked: checkRecoverRequest(s, site, state, { backupId: newest.row.id, targetServerId: target.id }, gone) });
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      skipped.push({ slug: site.slug, reason: err.message });
    }
  }
  // An app and the site whose hostname it routes on come back together, or neither does: one left
  // behind leaves the other's routes behind too, so this runs until nothing more drops out.
  for (let dropped = true; dropped; ) {
    dropped = false;
    const together = new Set(planned.map((p) => p.site.slug));
    for (const plan of [...planned]) {
      const routes = routesRefusal(s, plan.site, target, together);
      if (!routes) continue;
      planned.splice(planned.indexOf(plan), 1);
      skipped.push({ slug: plan.site.slug, reason: routes });
      dropped = true;
    }
  }
  // One job a group, the sites it shares routes with coming back in it, all of them or none. Each of
  // those has a job of its own that waits on it and holds its site meanwhile.
  const jobs: JobRow[] = [];
  for (const group of routeGroups(s, planned)) {
    // Checked again right before, with nothing awaited from here to the last insert: a site may have
    // gained a job of its own while the others were looked at.
    const busy = group.flatMap((plan) => {
      const job = s.worker.activeSiteJob(plan.site.id);
      return job ? [{ slug: plan.site.slug, job }] : [];
    });
    if (busy.length > 0) {
      for (const plan of group) {
        const own = busy.find((b) => b.slug === plan.site.slug);
        skipped.push({
          slug: plan.site.slug,
          reason: own
            ? `Job #${own.job.id} (${jobLabel(own.job.type)}) is on it. Wait for it, or cancel it under Jobs.`
            : `It comes back only with ${busy.map((b) => `"${b.slug}"`).join(', ')}, which another job is on.`,
        });
      }
      continue;
    }
    const queued: JobRow[] = [];
    try {
      const [lead, ...rest] = group;
      const leader = s.worker.enqueue(
        'site.recover',
        {
          siteId: lead!.site.id,
          backupId: lead!.checked.backup.row.id,
          destinationId: lead!.checked.destinationId,
          targetServerId: target.id,
          asNew: false,
          together: rest.map((plan) => plan.site.id),
        },
        { id: lead!.site.id, slug: lead!.site.slug },
        { serverId: target.id },
      );
      queued.push(leader);
      for (const plan of rest) {
        queued.push(
          s.worker.enqueue(
            'site.recover',
            {
              siteId: plan.site.id,
              backupId: plan.checked.backup.row.id,
              destinationId: plan.checked.destinationId,
              targetServerId: target.id,
              asNew: false,
              // The others of the group: this job starts only once none of them is held either.
              together: group.filter((other) => other !== plan).map((other) => other.site.id),
              recoveredBy: leader.id,
            },
            { id: plan.site.id, slug: plan.site.slug },
            { serverId: target.id },
          ),
        );
      }
      jobs.push(...queued);
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      // None of the group, then: what was queued of it is canceled before any of it runs.
      for (const job of queued) s.worker.cancel(job.id);
      for (const plan of group) skipped.push({ slug: plan.site.slug, reason: err.message });
    }
  }

  const external: string[] = [];
  if (target.id !== serverId) {
    const kept = s.db.select().from(sites).where(and(eq(sites.serverId, serverId), externalSites())).all();
    for (const site of kept) {
      if (body.slugs && !body.slugs.includes(site.slug)) continue;
      let updated: SiteRow;
      try {
        updated = await s.connections.update(site, { storageServerId: target.id });
      } catch (err) {
        // The jobs above are queued whatever becomes of this one: it is reported with them.
        if (!(err instanceof AppError)) throw err;
        skipped.push({ slug: site.slug, reason: err.message });
        continue;
      }
      // A copy on the old server is no longer the one the next backup builds on: it starts over.
      await s.externalBackups.forgetMirror(site).catch(() => undefined);
      if (updated.serverId === target.id) external.push(site.slug);
    }
  }
  return { jobs, skipped, external };
}

// ---------------------------------------------------------------------------
// A deleted site, made again from one of its backups

/** What a backup's manifest.json says, as far as a recovery reads it (BackupService.createOn writes it). */
export interface BackupManifest {
  format?: number;
  kind?: string;
  slug?: string;
  title?: string;
  app?: string;
  domains?: unknown;
  devHostname?: unknown;
  phpVersion?: string;
  locale?: string;
  database?: boolean;
  dbName?: string;
  dbUser?: string;
  tablePrefix?: string;
  webRoot?: unknown;
  databases?: unknown;
  stack?: unknown;
  /** Format 2: the site's own settings. Older backups have none, and the defaults stand in. */
  site?: {
    isLive?: boolean;
    keepDevAlias?: boolean;
    wpAdminUser?: string | null;
    wpAdminEmail?: string | null;
    pageCache?: string | null;
    objectCache?: boolean;
    cacheRules?: string | null;
    cpuLimit?: number | null;
    memoryLimitMb?: number | null;
    pidsLimit?: number | null;
    uploadMaxMb?: number | null;
    backupsEnabled?: boolean;
    offsiteEnabled?: boolean;
    backupKeepDays?: number | null;
    backupBeforeUpdates?: string | null;
    backupCron?: string | null;
    backupRetention?: number | null;
    remoteBackupRetention?: number | null;
    remoteBackupKeepDays?: number | null;
  };
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
/** A whole number from 0 to `max`, or null. */
const count = (v: unknown, max: number): number | null => {
  const n = num(v);
  return n !== null && Number.isInteger(n) && n >= 0 && n <= max ? n : null;
};

/**
 * The row of a deleted site, made from its backup's manifest, on `target`. Its name is the
 * backup's. Its domains are those no other site holds now, and a dev address on the target's dev
 * domain when none is left. New passwords for its database and its mail login: neither is in a
 * backup. `warn` hears what comes back other than it was.
 */
export function siteRowFromManifest(
  s: CoreServices,
  slug: string,
  manifest: BackupManifest,
  target: ServerRow,
  warn: (message: string) => void,
): typeof sites.$inferInsert {
  if (manifest.kind === 'external') {
    throw new Error('This is a backup of a site hosted elsewhere: it is restored by hand, from its download. Nothing was changed.');
  }
  if (manifest.app === 'container') {
    throw new Error(
      "A container app's settings, secrets and routes are not in its backups. Create the app again, then restore this backup into it. Nothing was changed.",
    );
  }
  if (manifest.slug !== undefined && manifest.slug !== slug) {
    throw new Error(`The backup's manifest names "${manifest.slug}", not "${slug}". Nothing was changed.`);
  }
  const app = manifest.app === 'php' ? 'php' : 'wordpress';
  const offered = s.settings.get('phpVersions') ?? [];
  const phpVersion = manifest.phpVersion && offered.includes(manifest.phpVersion) ? manifest.phpVersion : s.settings.get('defaultPhpVersion');
  if (manifest.phpVersion && phpVersion !== manifest.phpVersion) {
    warn(`The backup was taken on PHP ${manifest.phpVersion}, which is no longer offered; the site comes back on PHP ${phpVersion}.`);
  }

  // A manifest comes out of a bucket: every value that reaches a label, a config file or a
  // container goes through the schema the panel holds the same value to everywhere else.
  const hostname = (v: unknown): string | null => {
    const parsed = domainSchema.safeParse(v);
    return parsed.success ? parsed.data : null;
  };
  const dev = hostname(manifest.devHostname);
  // A name under a dev domain is only ever the site's own dev hostname: the one it had, or the one it gets.
  const free = (domain: string, ownDev: string | null = dev): boolean => {
    try {
      assertDomainsFree(s, [domain], { allowDevHostname: ownDev });
      return true;
    } catch {
      return false;
    }
  };
  const raw = Array.isArray(manifest.domains) ? manifest.domains : [];
  const listed = raw.map(hostname).filter((d): d is string => d !== null);
  if (listed.length < raw.length) warn('The backup lists a domain that is not a valid hostname: the site comes back without it.');
  const domains = [...new Set(listed)].filter((domain) => free(domain));
  for (const domain of listed.filter((d) => !domains.includes(d))) warn(`${domain} is another site's now: the site comes back without it.`);
  // Its dev address has its DNS record written by the panel (siteHandover.ts repointSiteDns): only its
  // name under a dev domain the panel has now. One under a dev domain since given up, or handed to
  // someone else, is not routed to it, and its record never touched.
  const devHere = `${slug}.${target.devDomain || s.config.devDomain}`;
  const devDomains = new Set([s.config.devDomain, ...s.servers.listRows().map((row) => row.devDomain)].filter(Boolean));
  let devHostname: string | null = null;
  if (dev && domains.includes(dev)) {
    if ([...devDomains].some((domain) => dev === `${slug}.${domain}`)) {
      devHostname = dev;
    } else {
      const at = domains.indexOf(dev);
      domains.splice(at, 1);
      if (!domains.includes(devHere) && free(devHere, devHere)) {
        domains.splice(at, 0, devHere);
        devHostname = devHere;
        warn(`The backup's dev address, ${dev}, is under no dev domain the panel has now: the site comes back on ${devHere} instead.`);
      } else {
        warn(`The backup's dev address, ${dev}, is under no dev domain the panel has now: the site comes back without it.`);
      }
    }
  }
  if (domains.length === 0) {
    devHostname = devHere;
    if (!free(devHostname, devHostname)) throw new Error(`${devHostname} is another site's now, and the backup's domains are too. Nothing was changed.`);
    domains.push(devHostname);
    warn(`It comes back on ${devHostname}.`);
  }
  const own = manifest.site && typeof manifest.site === 'object' ? manifest.site : {};
  const valid = <T,>(schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } }, v: unknown): T | null => {
    const parsed = schema.safeParse(v);
    return parsed.success ? parsed.data : null;
  };
  const webRoot = app === 'php' ? valid(webRootSchema, manifest.webRoot) : '';
  if (app === 'php' && webRoot === null) warn("The backup's web root is not one the panel takes: the site's folder is its web root.");
  // Its backups' own settings, as its backup settings sheet would take them now (routes/sites.ts).
  let backupCron = str(own.backupCron);
  if (backupCron !== null && customCronProblem(backupCron) !== null) {
    warn(`The backup's own schedule, ${backupCron}, is not one the panel takes: the site follows the one in Settings → Backups.`);
    backupCron = null;
  }
  let counts = {
    backupRetention: count(own.backupRetention, MAX_BACKUP_RETENTION),
    remoteBackupRetention: count(own.remoteBackupRetention, MAX_REMOTE_BACKUP_RETENTION),
    offsiteEnabled: own.offsiteEnabled === false ? 0 : 1,
  };
  // None on the server needs a destination that copies them, and a number there: Settings may have
  // changed since the backup, and what a site keeps has to be kept somewhere.
  const countsTrouble = changeProblem(countsOf(s.settings, null), countsOf(s.settings, counts), s.offsite.copiesScheduledBackups());
  if (countsTrouble) {
    const copiedNow = counts.offsiteEnabled === 0;
    warn(`Its own backup counts can't be kept now (${countsTrouble}), so it follows Settings → Backups${copiedNow ? ', and its backups are copied' : ''}.`);
    counts = { backupRetention: null, remoteBackupRetention: null, offsiteEnabled: 1 };
  }
  const isLive = typeof own.isLive === 'boolean' ? own.isLive : devHostname === null || domains[0] !== devHostname;
  // A WordPress site always has a database; a PHP site has one when its backup says so.
  const withDatabase = app === 'wordpress' || manifest.database === true;
  // Named after the slug, as every site's are: the job drops whatever has these names on the target
  // first, so a name read from the manifest could be another site's database or user, or MariaDB's.
  // A PHP site's own config names the same ones, as they were never named otherwise.
  const dbName = withDatabase ? dbIdentifier(slug) : '';
  const dbUser = dbName;
  const other = (value: unknown, what: string) => (typeof value === 'string' && value !== '' && value !== dbName ? [`its ${what} ${value}`] : []);
  const named = [...other(manifest.dbName, 'database'), ...other(manifest.dbUser, 'user')];
  if (withDatabase && named.length > 0) warn(`The backup names ${named.join(' and ')}; the site gets ${dbName}, the name the panel gives it.`);
  if (withDatabase && app === 'php') {
    warn("The site's database user gets a new password, which its own config can't know: put it there from the Database tab.");
  }
  const now = Date.now();
  return {
    slug,
    serverId: target.id,
    title: str(manifest.title) || slug,
    domains: JSON.stringify(domains),
    devHostname,
    isLive: isLive ? 1 : 0,
    keepDevAlias: own.keepDevAlias === false ? 0 : 1,
    phpVersion,
    app,
    webRoot: webRoot ?? '',
    locale: valid(localeSchema, manifest.locale) ?? s.settings.get('defaultLocale') ?? 'en_US',
    status: 'provisioning',
    dbName,
    dbUser,
    dbPassword: withDatabase ? generateSecret(24) : '',
    mailPassword: generateSecret(24),
    wpAdminUser: app === 'php' ? null : (str(own.wpAdminUser)?.slice(0, 60) ?? null),
    wpAdminEmail: app === 'php' ? null : (str(own.wpAdminEmail)?.slice(0, 254) ?? null),
    containerName: containerName(slug),
    tablePrefix: manifest.tablePrefix && TABLE_PREFIX_RE.test(manifest.tablePrefix) ? manifest.tablePrefix : 'wp_',
    pageCache: own.pageCache === 'on' || own.pageCache === 'off' ? own.pageCache : null,
    objectCache: own.objectCache === true ? 1 : 0,
    // Read back through the parser the renderers use, which drops what can't be a rule.
    cacheRules: str(own.cacheRules) ? JSON.stringify(parseSiteCacheRules(own.cacheRules)) : null,
    cpuLimit: valid(cpuLimitSchema, own.cpuLimit),
    memoryLimitMb: valid(memoryLimitMbSchema, own.memoryLimitMb),
    pidsLimit: valid(pidsLimitSchema, own.pidsLimit),
    uploadMaxMb: valid(uploadMaxMbSchema, own.uploadMaxMb),
    backupsEnabled: own.backupsEnabled === false ? 0 : 1,
    backupCron,
    ...counts,
    backupKeepDays: count(own.backupKeepDays, MAX_BACKUP_KEEP_DAYS),
    remoteBackupKeepDays: count(own.remoteBackupKeepDays, MAX_BACKUP_KEEP_DAYS),
    backupBeforeUpdates: (backupBeforeUpdatesValues as readonly string[]).includes(String(own.backupBeforeUpdates)) ? String(own.backupBeforeUpdates) : null,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * `POST /api/backups/:id/restore-site`: a deleted site made again from this backup, under its own
 * name, on `targetServerId`. The job reads the manifest once the backup is on the target and
 * makes the site's row from it (siteRowFromManifest), so a backup kept only offsite can do it too.
 */
export async function queueDeletedSiteRestore(s: CoreServices, backupId: number, targetServerId: number): Promise<JobRow> {
  const row = s.db.select().from(backups).where(eq(backups.id, backupId)).get();
  if (!row) throw notFound(`Backup #${backupId} not found`);
  if (row.type === 'panel') throw badRequest("A panel snapshot is not a site's backup.");
  if (row.status !== 'complete') throw conflict('Only a complete backup can make a site again.');
  if (s.db.select({ id: sites.id }).from(sites).where(eq(sites.slug, row.siteSlug)).get()) {
    throw conflict(`"${row.siteSlug}" is a site already: restore the backup from its Backups tab.`);
  }
  const target = s.servers.rowById(targetServerId);
  if (!target) throw notFound(`Server #${targetServerId} not found`);
  if (target.status !== 'ok') throw conflict(`"${target.name}" is ${target.status}: pick a server that is ok.`);
  const gone = await filesGone(s, [row.siteSlug], [target.id]);
  const usable = usableBackups(s, row.siteSlug, Number.MAX_SAFE_INTEGER, gone).find((u) => u.row.id === row.id);
  const destinationId = usable ? sourceFor(usable, target.id) : undefined;
  if (destinationId === undefined) {
    throw conflict(`Backup #${row.id} has no complete offsite copy, and its files are not on "${target.name}".`);
  }
  const waiting = s.db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(eq(jobs.type, 'site.recover'), eq(jobs.siteSlug, row.siteSlug), inArray(jobs.status, ['queued', 'running'])))
    .get();
  if (waiting) throw conflict(`Job #${waiting.id} is making "${row.siteSlug}" again already.`);
  return s.worker.enqueue(
    'site.recover',
    { siteId: 0, backupId: row.id, destinationId, targetServerId: target.id, asNew: true },
    undefined,
    { serverId: target.id, siteSlug: row.siteSlug },
  );
}
