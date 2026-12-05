// @docs backups/offsite, help/troubleshooting, reference/manual-recovery
import crypto from 'node:crypto';
import path from 'node:path';
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, ne, sql } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import {
  backupCopies,
  backupDestinations,
  backups,
  jobs,
  sites,
  type BackupCopyRow,
  type BackupDestinationRow,
  type BackupRow,
} from '../db/schema.js';
import type { Config } from '../config.js';
import {
  destinationProblems,
  locationChanges,
  providerByKey,
  RCLONE_CRYPT_REMOTE,
  RCLONE_REMOTE,
  rcloneRemoteFor,
  remoteJoin,
  remotePathFor,
  secretFieldKeys,
  type CryptKey,
} from '../../shared/backupProviders.js';
import { DEFAULT_COPY_TYPES, type BackupType } from '../../shared/schemas.js';
import type { BackupCopyDto, BackupDestinationDto, OffsiteOverviewDto, ServerCheck } from '../../shared/types.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import {
  explainRcloneFailure,
  rcloneFailure,
  refusedDelete,
  switchedRegion,
  type FailureContext,
} from '../lib/rcloneMessages.js';
import { shellQuote } from '../servers/sshExec.js';
import type { ServerHandle, ServerRegistry } from '../servers/registry.js';
import type { JobWorker } from '../jobs/worker.js';
import { EXPIRING_BACKUP_TYPES, PRUNED_BACKUP_TYPES, type BackupService, type BackupSite, type LogFn } from './backup.js';
import { countsForBackup, leavingBackups } from './backupPolicy.js';
import type { SettingsService } from './settings.js';
import type { MailService } from './mail.js';
import type { Logger } from './index.js';

/** How long a failed copy waits before the next attempt; after the last one it gives up. */
const RETRY_BACKOFF_MS = [10 * 60_000, 60 * 60_000, 6 * 60 * 60_000];
/** Jobs enqueued per reconciler tick per server, so a backfill does not flood the queue. */
const MAX_ENQUEUE_PER_TICK = 20;
/** Backups examined per destination per tick. */
const MAX_CANDIDATES_PER_TICK = 500;
const ALERT_INTERVAL_MS = 24 * 3600_000;
const DAY_MS = 24 * 3600_000;

/**
 * Whether rclone can only compare sizes at this kind of destination: FTP, and WebDAV but for
 * Nextcloud's and ownCloud's, keep no checksum of what they store. Others may still lack one - an
 * SFTP account that may run no command, a custom remote of any kind -, which comparedBySizeAlone
 * finds out from what rclone says.
 */
const checksSizeOnly = (provider: string, config: Record<string, string>): boolean =>
  provider === 'ftp' || (provider === 'webdav' && !['nextcloud', 'owncloud'].includes(config.vendor ?? ''));

/**
 * Whether `rclone check` compared some files by their size alone: its summary then says how many
 * "hashes could not be checked" (fs/operations/check.go). Its exit code is 0 either way.
 */
export const comparedBySizeAlone = (output: string): boolean => /\b[1-9]\d* hashes could not be checked\b/.test(output);

/**
 * The start of the error a copy row keeps when a comparison found it other than the backup - bytes
 * that differ, or a file missing: what its next upload sends again in full (uploadOne).
 */
const CONTENT_DIFFERS = 'Differs from the backup';

/** A comparison that found the copy other than the backup's files, rather than one that could not run. */
class CopyDiffers extends Error {}

/**
 * A failure no retry can put right, so none is scheduled and the backup is held for a look: another
 * backup at the copy's path, two manifest.json that differ, files the checksums cannot vouch for.
 */
class NeedsLook extends Error {
  /**
   * `untouched`: nothing was written at the destination, so a copy that had compared before is as it
   * was then, and stays complete: Fetch back keeps offering it while the files' side waits for a look.
   */
  constructor(
    message: string,
    readonly untouched = false,
  ) {
    super(message);
  }
}

/** What a copy whose comparison could not be finished says: compared again by its next upload, which resends nothing whole. */
const unsettledMessage = (dest: BackupDestinationRow, what: string): string =>
  `The copy at "${dest.name}" did not compare, and ${what} could not be checked to tell what differs`;

/**
 * What to say when the two manifest.json differ, and how to look at both without changing either.
 * `outcome` says what became of them, as it was: "neither was changed", or that the copy's was not
 * written over.
 */
const manifestDiffersMessage = (backupId: number, dest: BackupDestinationRow, remotePath: string, outcome: string): string =>
  `Backup #${backupId}'s manifest.json differs between its server and its copy at "${dest.name}": ${outcome}. ` +
  compareByHand(`${remotePath}/manifest.json`);

/** Another backup's manifest.json or sha256sums at the copy's path: nothing is written there. */
const elsewhereMessage = (backupId: number, dest: BackupDestinationRow, remotePath: string, file: string): string =>
  `Something else is at the path of backup #${backupId}'s copy at "${dest.name}": its ${file} is not this backup's. ` +
  `Nothing was written there. ${compareByHand(`${remotePath}/${file}`)}`;

/**
 * How to look at both sides without changing either - Fetch back is not offered while the files are on
 * the server, and through the API it would replace them -, and that they stay (BackupService.holdForLook).
 */
const compareByHand = (remote: string): string =>
  `The backup stays on its server for a week, whatever retention says. To compare, download it (Download, Everything) ` +
  `for the server's side, and read ${remote} by hand, as Manual recovery in the docs shows.`;

/** Files on the server a copy of which Fetch back could not use: no copy of them is made. */
const incompleteMessage = (backupId: number, dest: BackupDestinationRow): string =>
  `Backup #${backupId}'s files on its server are incomplete or damaged - manifest.json or sha256sums is missing, or a file ` +
  `it lists is missing or no longer matches -, so a copy of them could not be fetched back: none was made at "${dest.name}". ` +
  `The backup stays on its server for a week, whatever retention says.`;

/** A copy that differs from the files on the server, and that Fetch back could not use on its own either. */
const unusableMessage = (backupId: number, dest: BackupDestinationRow, remotePath: string): string =>
  `Backup #${backupId}'s copy at "${dest.name}" could not be fetched back as it is - a file Fetch back needs is missing or ` +
  `does not match its sha256sums -, and the files on its server cannot put it right: neither was changed. ` +
  compareByHand(remotePath);

/** Files on the server that cannot be vouched for, where something is to be sent over a copy, or compared with one. */
const notVouchedMessage = (backupId: number, dest: BackupDestinationRow, remotePath: string, what: string): string =>
  `Backup #${backupId}'s files on its server cannot be vouched for - sha256sums does not list them all, or one no longer ` +
  `matches - and ${what} at "${dest.name}": neither was changed. ${compareByHand(remotePath)}`;

/**
 * Whether the panel has written at this copy's path: a complete copy has, and an upload sets `startedAt`
 * only once its check of what is there already has passed (OffsiteService.uploadOne), and clears it when
 * another backup is there. A copy that never did owns nothing at its path.
 */
const copyWrote = (copy: Pick<BackupCopyRow, 'status' | 'startedAt' | 'completedAt'>): boolean =>
  copy.status === 'complete' || copy.startedAt !== null || copy.completedAt !== null;

/** A copy an upload is to make now: waiting, being made, or failed with its retry due. */
const outstanding = (c: BackupCopyRow, now: number): boolean =>
  c.status === 'pending' || c.status === 'uploading' || (c.status === 'failed' && c.nextAttemptAt !== null && c.nextAttemptAt <= now);

/** A copy's error, kept through a reset when it says a comparison found it different: its retry resends in full. */
const repairMarkerOf = (copy: BackupCopyRow): string | null => (copy.error?.startsWith(CONTENT_DIFFERS) ? copy.error : null);

/**
 * rclone check's failure when it ran and found the copy other than the files: its summary counts the
 * differences, a file missing at the destination among them (fs/operations/check.go).
 */
const differs =
  (dest: BackupDestinationRow) =>
  (detail: string): Error | undefined => {
    const summary = /\b([1-9]\d*) differences found\b/.exec(detail);
    return summary ? new CopyDiffers(`${CONTENT_DIFFERS} at "${dest.name}": ${summary[1]} file(s) differ or are missing`) : undefined;
  };

/** A destination's copy that compared, and the destination as it was then (its `updatedAt`). */
export interface ComparedCopy {
  destinationId: number;
  updatedAt: number;
}

/** How long a backup that could not leave its server waits before it is tried again (enqueueLeaving). */
const LEAVE_RETRY_MS = 60 * 60_000;

export const offsiteLane = (serverId: number) => `offsite:${serverId}`;
/** Where the jobs that compare a copy before a backup leaves its server run, beside the offsite lane. */
export const leavingLane = (serverId: number) => `offsite-leave:${serverId}`;

/** Marker the probe script prints, one per check, so one container answers everything. */
const CHECK_PREFIX = 'CEOCHECK';

export interface DestinationInput {
  name: string;
  provider: string;
  config: Record<string, string>;
  secrets: Record<string, string>;
  enabled?: boolean;
  copyTypes?: readonly string[];
  retentionMode?: string;
  bwlimit?: string;
  /** 'crypt' encrypts everything before it leaves the server; 'none' (default) does not. */
  encryption?: string;
  /** Supply both to adopt an existing passphrase; omit them and the panel mints one. */
  cryptPassword?: string;
  cryptSalt?: string;
}

/**
 * How long remote copies are kept (OffsiteService.applyRetention). retention() reads it as each site
 * and each copy is reached: a setting changed while the run is going counts from the next one on.
 */
export interface RemoteRetention {
  /**
   * A slug's scheduled backups and panel snapshots kept, its own count or Settings'
   * (services/backupPolicy.ts); 0 = every one. `isServers`: the count is the server's ("as on the
   * server"), and the copies of the site's newest `count` backups stay, as the server ranks them.
   * Otherwise each destination keeps its own newest `count` copies of the site, so one that missed
   * backups - paused, or failing - keeps as many recovery points as the others.
   */
  countFor(site: BackupSite): { count: number; isServers: boolean };
  /** After how many days this backup's copies go; 0 = not by age. */
  daysFor(backup: BackupRow): number;
  /**
   * daysFor for many backups, from what is read once: how expireCopies sorts out the copies not due
   * yet, so only the ones due are read again and asked daysFor as they are reached. Left out, daysFor.
   */
  daysForAll?(): (backup: BackupRow) => number;
  /** The shortest period daysFor gives any backup, above 0; Infinity when none goes by age. */
  readonly shortestDays: number;
}

/** A job-shaped logger; the reconciler and the API pass a no-op. */
export interface CopyLog {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

const silentLog: CopyLog = { info: () => undefined, warn: () => undefined, error: () => undefined };

/**
 * Offsite copies of backups.
 *
 * One mechanism for every provider: rclone, in a container that lives for the length of one
 * transfer, on the server that holds the backup. The backup directory goes in as a
 * read-only bind, credentials as environment variables of that container (never argv,
 * never a config file on disk), and the data goes straight from that machine to the
 * destination — the panel is never in the path, and a worker needs nothing installed.
 *
 * Copies are driven by a reconciler rather than by hooks on backup creation. That survives
 * a restart mid-upload, catches up when a destination is added or re-enabled, and keeps the
 * backup code itself ignorant of whether offsite copies exist at all.
 */
export class OffsiteService {
  private worker: JobWorker | null = null;
  private kicker: (() => void) | null = null;

  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly servers: ServerRegistry,
    private readonly backup: BackupService,
    private readonly mail: MailService,
    private readonly log: Logger,
    private readonly settings: SettingsService,
  ) {}

  /**
   * The worker is built after the service bundle it belongs to, so it is attached rather
   * than injected. Until it is, the reconciler simply creates copy rows and enqueues
   * nothing — which is also what tests that do not run jobs want.
   */
  attachWorker(worker: JobWorker): void {
    this.worker = worker;
  }

  // ------------------------------------------------------------------ registry

  list(): BackupDestinationRow[] {
    return this.db.select().from(backupDestinations).orderBy(asc(backupDestinations.id)).all();
  }

  byId(id: number): BackupDestinationRow {
    const row = this.db.select().from(backupDestinations).where(eq(backupDestinations.id, id)).get();
    if (!row) throw notFound(`Backup destination #${id} not found`);
    return row;
  }

  configOf(row: BackupDestinationRow): Record<string, string> {
    return JSON.parse(row.config) as Record<string, string>;
  }

  secretsOf(row: BackupDestinationRow): Record<string, string> {
    return JSON.parse(row.secrets) as Record<string, string>;
  }

  copyTypesOf(row: BackupDestinationRow): string[] {
    return JSON.parse(row.copyTypes) as string[];
  }

  /** The crypt keys for a destination, or null when it stores plaintext. */
  cryptOf(row: BackupDestinationRow): CryptKey | null {
    if (row.encryption !== 'crypt' || !row.cryptPassword || !row.cryptSalt) return null;
    return { password: row.cryptPassword, salt: row.cryptSalt };
  }

  /**
   * The passphrase, for the operator to put in a password manager. The one endpoint in the
   * panel that returns a stored secret, and deliberately so: without it, a bucket full of
   * encrypted backups is unreadable by anybody, including them. It is in `panel.db`
   * regardless, and the panel already hands out a root shell on every server.
   */
  revealCrypt(id: number): CryptKey {
    const key = this.cryptOf(this.byId(id));
    if (!key) throw badRequest('This destination is not encrypted');
    return key;
  }

  /**
   * Whether a destination copies scheduled backups now: not paused, and taking them. What keeping
   * none on the server needs, or nothing would leave it (services/backupPolicy.ts countsProblem).
   */
  copiesScheduledBackups(): boolean {
    return this.list().some((d) => d.enabled === 1 && this.copyTypesOf(d).includes('scheduled'));
  }

  anyConfigured(): boolean {
    return this.db.select({ id: backupDestinations.id }).from(backupDestinations).limit(1).all().length > 0;
  }

  create(input: DestinationInput & { backfill?: 'none' | 'latest' | 'all' }): BackupDestinationRow {
    const problems = destinationProblems(input.provider, input.config, input.secrets);
    if (problems.length > 0) throw badRequest(problems[0]!, { problems });
    if (this.list().some((d) => d.name === input.name)) {
      throw conflict(`A destination called "${input.name}" already exists`);
    }
    const now = Date.now();
    const backfill = input.backfill ?? 'none';
    // Either both halves are supplied - re-adding a destination whose backups already exist,
    // which is the only way to read them after losing panel.db - or the panel mints a pair.
    const crypt = input.encryption === 'crypt' ? (adoptCryptKey(input) ?? generateCryptKey()) : null;
    const row = this.db
      .insert(backupDestinations)
      .values({
        name: input.name,
        provider: input.provider,
        config: JSON.stringify(input.config),
        secrets: JSON.stringify(stripEmpty(input.secrets)),
        enabled: input.enabled === false ? 0 : 1,
        copyTypes: JSON.stringify(input.copyTypes ?? DEFAULT_COPY_TYPES),
        // 'all' reaches back to the beginning; 'none' and 'latest' start from now, and
        // 'latest' seeds one copy row per site below so today's backup still goes up.
        copyFromTs: backfill === 'all' ? 0 : now,
        retentionMode: input.retentionMode ?? 'panel',
        bwlimit: input.bwlimit || null,
        encryption: crypt ? 'crypt' : 'none',
        cryptPassword: crypt?.password ?? null,
        cryptSalt: crypt?.salt ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    if (backfill === 'latest') this.seedLatest(row);
    this.log.info(
      `Offsite destination "${row.name}" (${row.provider}${crypt ? ', encrypted' : ''}) added`,
    );
    return row;
  }

  update(id: number, patch: Partial<DestinationInput>): BackupDestinationRow {
    const row = this.byId(id);
    const config = patch.config ? { ...this.configOf(row), ...patch.config } : this.configOf(row);
    // An omitted secret keeps its stored value; an explicit empty string clears it. That is
    // what lets the form show "•••••• set · Replace" without ever reading one back out.
    const secrets = patch.secrets ? stripEmpty({ ...this.secretsOf(row), ...patch.secrets }) : this.secretsOf(row);
    const problems = destinationProblems(row.provider, config, secrets);
    if (problems.length > 0) throw badRequest(problems[0]!, { problems });
    if (patch.name && patch.name !== row.name && this.list().some((d) => d.name === patch.name)) {
      throw conflict(`A destination called "${patch.name}" already exists`);
    }
    // Turning encryption on or off decides how everything at this destination is named and
    // written. Changing it with copies in place would leave them unreadable AND unfindable,
    // with no way back, so it is fixed from the first copy onwards.
    let crypt: CryptKey | null | undefined;
    if (patch.encryption !== undefined && patch.encryption !== row.encryption) {
      const copies = this.db
        .select({ id: backupCopies.id })
        .from(backupCopies)
        .where(eq(backupCopies.destinationId, id))
        .limit(1)
        .all();
      if (copies.length > 0) {
        throw conflict(
          `"${row.name}" already holds backups, so its encryption cannot be changed. ` +
            `Add a second destination with the setting you want instead.`,
        );
      }
      crypt = patch.encryption === 'crypt' ? (adoptCryptKey(patch) ?? generateCryptKey()) : null;
    }
    // Where its backups are is fixed once the panel has written there: a copy is only ever where it
    // was written, and a purge or a Fetch back at the new place would reach whatever is there under
    // the same path - another backup, even. Copies that never wrote follow it to the new place.
    const moved = locationChanges(row.provider, this.configOf(row), config, this.secretsOf(row), secrets);
    if (moved.length > 0) {
      if (this.holdsWrites(id)) {
        const labels = moved.map((key) => providerByKey(row.provider)?.fields.find((f) => f.key === key)?.label ?? key);
        throw conflict(
          `"${row.name}" holds backups there, or is copying one, so where it keeps them cannot change (${labels.join(', ')}). ` +
            `Add a second destination for the new place instead.`,
        );
      }
      for (const copy of this.db.select().from(backupCopies).where(eq(backupCopies.destinationId, id)).all()) {
        const backup = this.db.select().from(backups).where(eq(backups.id, copy.backupId)).get();
        if (!backup) continue;
        const remotePath = remotePathFor(row.provider, config, backup.siteSlug, path.basename(backup.path));
        this.db.update(backupCopies).set({ remotePath }).where(eq(backupCopies.id, copy.id)).run();
      }
    }
    return this.db
      .update(backupDestinations)
      .set({
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled ? 1 : 0 } : {}),
        ...(patch.copyTypes !== undefined ? { copyTypes: JSON.stringify(patch.copyTypes) } : {}),
        ...(patch.retentionMode !== undefined ? { retentionMode: patch.retentionMode } : {}),
        ...(patch.bwlimit !== undefined ? { bwlimit: patch.bwlimit || null } : {}),
        ...(crypt !== undefined
          ? {
              encryption: crypt ? 'crypt' : 'none',
              cryptPassword: crypt?.password ?? null,
              cryptSalt: crypt?.salt ?? null,
            }
          : {}),
        config: JSON.stringify(config),
        secrets: JSON.stringify(secrets),
        updatedAt: Date.now(),
      })
      .where(eq(backupDestinations.id, id))
      .returning()
      .get();
  }

  /** One pending copy per site for its newest complete backup — the "latest" backfill. */
  private seedLatest(dest: BackupDestinationRow): void {
    const types = this.copyTypesOf(dest);
    const slugs = this.db.selectDistinct({ slug: backups.siteSlug }).from(backups).all();
    for (const { slug } of slugs) {
      const newest = this.db
        .select()
        .from(backups)
        .where(and(eq(backups.siteSlug, slug), eq(backups.status, 'complete'), eq(backups.filesPresent, 1)))
        .orderBy(desc(backups.createdAt))
        .get();
      if (!newest || !types.includes(newest.type)) continue;
      this.insertCopyRow(newest, dest);
    }
  }

  private insertCopyRow(backup: BackupRow, dest: BackupDestinationRow): void {
    const ts = path.basename(backup.path);
    this.db
      .insert(backupCopies)
      .values({
        backupId: backup.id,
        destinationId: dest.id,
        status: 'pending',
        remotePath: remotePathFor(dest.provider, this.configOf(dest), backup.siteSlug, ts),
        createdAt: Date.now(),
      })
      .onConflictDoNothing()
      .run();
  }

  // ------------------------------------------------------------------ reconciler

  /**
   * Create the copy rows policy says should exist, then enqueue one upload job per backup
   * that has work outstanding. Idempotent, so running it every minute is the whole
   * scheduling mechanism.
   */
  tick(): { created: number; enqueued: number } {
    this.releaseOrphanedUploads();
    let created = 0;
    // Nothing is copied that a deletion job is about to remove: the upload would be reading
    // files on their way out, and an object it finished would be one more for the job to purge.
    const doomed = this.backup.pendingDeletion();
    const destinations = this.list().filter((d) => d.enabled === 1);
    for (const dest of destinations) created += this.reconcileDestination(dest, doomed);
    const enqueued = this.enqueueDue(doomed) + this.enqueueLeaving(doomed);
    return { created, enqueued };
  }

  /**
   * A copy says `uploading` while its job runs. If the panel is restarted mid-transfer the
   * job is marked failed on the next boot but the copy row is not - and an `uploading` row
   * is neither retried by the reconciler nor deletable, so the backup would be stuck for
   * good. Anything claiming to be uploading with no job behind it goes back to pending.
   */
  private releaseOrphanedUploads(): number {
    const uploading = this.db.select().from(backupCopies).where(eq(backupCopies.status, 'uploading')).all();
    if (uploading.length === 0) return 0;
    const live = new Set(this.activeUploadBackupIds());
    let released = 0;
    for (const copy of uploading) {
      if (live.has(copy.backupId)) continue;
      this.db
        .update(backupCopies)
        .set({ status: 'pending', nextAttemptAt: null, error: repairMarkerOf(copy) })
        .where(eq(backupCopies.id, copy.id))
        .run();
      released++;
    }
    if (released > 0) this.log.warn(`Offsite: ${released} interrupted copy/copies reset to pending`);
    return released;
  }

  /** Backup ids with a queued or running `backup.offsite` job. */
  private activeUploadBackupIds(): number[] {
    return this.db
      .select({ payload: jobs.payload })
      .from(jobs)
      .where(and(inArray(jobs.status, ['queued', 'running']), eq(jobs.type, 'backup.offsite')))
      .all()
      .map((j) => {
        try {
          return (JSON.parse(j.payload) as { backupId?: number }).backupId ?? -1;
        } catch {
          return -1;
        }
      });
  }

  /**
   * Hand kicks to the scheduler (src/jobs/schedulers.ts), so a paused "Offsite copies" stays
   * paused however it is poked, and the uploads a kick queues are credited to that schedule.
   */
  attachKicker(kicker: () => void): void {
    this.kicker = kicker;
  }

  /** Run a tick right away (after a backup finishes) without waiting for the minute timer. */
  kick(): void {
    if (this.kicker) {
      this.kicker();
      return;
    }
    try {
      this.tick();
    } catch (err) {
      this.log.warn(`Offsite kick failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private reconcileDestination(dest: BackupDestinationRow, doomed: ReadonlyMap<number, unknown>): number {
    const types = this.copyTypesOf(dest);
    if (types.length === 0) return 0;
    const already = new Set(
      this.db
        .select({ backupId: backupCopies.backupId })
        .from(backupCopies)
        .where(eq(backupCopies.destinationId, dest.id))
        .all()
        .map((r) => r.backupId),
    );
    const candidates = this.db
      .select()
      .from(backups)
      .where(
        and(
          eq(backups.status, 'complete'),
          eq(backups.filesPresent, 1),
          inArray(backups.type, types),
          sql`${backups.createdAt} >= ${dest.copyFromTs}`,
        ),
      )
      .orderBy(asc(backups.createdAt))
      .limit(MAX_CANDIDATES_PER_TICK)
      .all();

    let created = 0;
    for (const backup of candidates) {
      if (already.has(backup.id) || doomed.has(backup.id)) continue;
      // A deleted site's final backup is exactly the one most worth having offsite, so a
      // missing site row means eligible rather than skipped; only a living site that has
      // opted out is excluded.
      if (backup.siteId !== null) {
        const site = this.db.select().from(sites).where(eq(sites.id, backup.siteId)).get();
        if (site && site.offsiteEnabled === 0) continue;
      }
      this.insertCopyRow(backup, dest);
      created++;
    }
    return created;
  }

  /**
   * Backups with a pending copy (or a failed one whose retry is due) and no job running. Only copies at
   * a destination that is switched on count: the uploader passes the others by (uploadBackup), so a job
   * for one would take a place under the per-server cap every tick and copy nothing.
   */
  private enqueueDue(doomed: ReadonlyMap<number, unknown>): number {
    if (!this.worker) return 0;
    const now = Date.now();
    const due = this.db
      .select({ backupId: backupCopies.backupId })
      .from(backupCopies)
      .innerJoin(backupDestinations, eq(backupDestinations.id, backupCopies.destinationId))
      .where(
        and(
          eq(backupDestinations.enabled, 1),
          sql`(${backupCopies.status} = 'pending' OR (${backupCopies.status} = 'failed' AND ${backupCopies.nextAttemptAt} IS NOT NULL AND ${backupCopies.nextAttemptAt} <= ${now}))`,
        ),
      )
      .all();
    const backupIds = [...new Set(due.map((r) => r.backupId))];
    if (backupIds.length === 0) return 0;

    const active = new Set(this.activeUploadBackupIds());

    const rows = this.db
      .select()
      .from(backups)
      .where(inArray(backups.id, backupIds))
      .orderBy(asc(backups.createdAt))
      .all();
    const perServer = new Map<number, number>();
    let enqueued = 0;
    for (const backup of rows) {
      if (active.has(backup.id) || doomed.has(backup.id)) continue;
      // One whose files are gone - kept only offsite since a copy of it was complete - still has this
      // copy to settle, from what its destination holds (uploadOne): no file of it is sent.
      const server = this.servers.rowById(backup.serverId);
      if (!server || server.status === 'unreachable') continue; // next tick
      const count = perServer.get(backup.serverId) ?? 0;
      if (count >= MAX_ENQUEUE_PER_TICK) continue;
      perServer.set(backup.serverId, count + 1);
      this.worker.enqueue('backup.offsite', { backupId: backup.id }, undefined, {
        lane: offsiteLane(backup.serverId),
        siteSlug: backup.siteSlug,
      });
      enqueued++;
    }
    return enqueued;
  }

  /** Copy rows this backup still owes, newest destination policy applied. */
  private outstandingCopies(backupId: number, destinationId?: number): BackupCopyRow[] {
    return this.db
      .select()
      .from(backupCopies)
      .where(eq(backupCopies.backupId, backupId))
      .all()
      .filter((c) => (destinationId === undefined ? true : c.destinationId === destinationId))
      .filter((c) => outstanding(c, Date.now()));
  }

  /**
   * Arm this backup for an immediate copy: create the copy rows that do not exist yet and
   * clear the backoff on ones that gave up. Returns how many are now due, so "Copy now" can
   * say "nothing to do" instead of queueing a job that finds nothing.
   */
  requeue(backup: BackupRow, destinationId?: number): number {
    const targets = this.list().filter((d) => d.enabled === 1 && (destinationId === undefined || d.id === destinationId));
    const existing = new Map(this.copiesOf(backup.id).map((c) => [c.destinationId, c] as const));
    let due = 0;
    for (const dest of targets) {
      const copy = existing.get(dest.id);
      if (!copy) {
        this.insertCopyRow(backup, dest);
        due++;
        continue;
      }
      if (copy.status === 'complete') continue;
      this.db
        .update(backupCopies)
        .set({ status: 'pending', attempts: 0, nextAttemptAt: null, error: repairMarkerOf(copy) })
        .where(eq(backupCopies.id, copy.id))
        .run();
      due++;
    }
    return due;
  }

  /** Drop copy rows that never completed; used when the local source goes away. */
  dropIncompleteCopies(backupId: number): number {
    return this.backup.dropIncompleteCopies(backupId);
  }

  // ------------------------------------------------------------------ transfers

  /**
   * Copy one backup to every destination that is still waiting for it.
   *
   * Succeeds when at least one destination took it and logs the rest as warnings; fails
   * only when every destination failed, so a red job on the Jobs page means "this backup is
   * nowhere" rather than "one of four buckets was grumpy".
   */
  /**
   * Of the `failed`: `retrying` have a retry scheduled, `listed` gave up and wait in Recent failures.
   * The others were left as they were, complete, the job's log saying why (NeedsLook `untouched`).
   */
  async uploadBackup(
    backupId: number,
    ctx: CopyLog = silentLog,
  ): Promise<{ ok: number; failed: number; retrying: number; listed: number; verified: ComparedCopy[] }> {
    const pending = this.outstandingCopies(backupId);
    if (pending.length === 0) return { ok: 0, failed: 0, retrying: 0, listed: 0, verified: [] };
    let ok = 0;
    let failed = 0;
    let retrying = 0;
    let listed = 0;
    // The copies compared as strictly as removing the files asks for, with their destination as it was.
    const verified: ComparedCopy[] = [];

    for (const queued of pending) {
      // Read again, as each is reached: the destination may have moved a copy that had not written yet
      // while the ones before it uploaded - its path is the row's to say. Nothing is awaited from here
      // to uploadOne marking it uploading, which holds the destination where it is (holdsWrites).
      const copy = this.db.select().from(backupCopies).where(eq(backupCopies.id, queued.id)).get();
      if (!copy || !outstanding(copy, Date.now())) continue;
      // Re-read per destination: a backup can be deleted while an earlier upload in this
      // same job was still running, and the row is the only thing that knows.
      const backup = this.db.select().from(backups).where(eq(backups.id, backupId)).get();
      if (!backup) {
        ctx.warn(`Backup #${backupId} was deleted while copying; stopping.`);
        break;
      }
      // One whose files left the server meanwhile is settled from what its destination holds (uploadOne).
      const dest = this.db.select().from(backupDestinations).where(eq(backupDestinations.id, copy.destinationId)).get();
      if (!dest || dest.enabled === 0) continue;

      try {
        if (await this.uploadOne(backup, dest, copy, ctx)) verified.push({ destinationId: dest.id, updatedAt: dest.updatedAt });
        ok++;
      } catch (err) {
        failed++;
        const message = err instanceof Error ? err.message : String(err);
        ctx.error(`Copy to "${dest.name}" failed: ${message}`);
        if (this.recordFailure(copy, dest, message, err instanceof NeedsLook)) retrying++;
        else if (err instanceof NeedsLook && err.untouched && copy.completedAt !== null) {
          // It had compared, and nothing was written to it: complete again if it passes Fetch back's
          // checks on its own; checked again later when that could not be told.
          const usable = await this.remoteFetchable(backup, dest, copy.remotePath, ctx);
          if (usable === true) this.db.update(backupCopies).set({ status: 'complete' }).where(eq(backupCopies.id, copy.id)).run();
          else if (usable === null && this.recordFailure(copy, dest, unsettledMessage(dest, 'whether Fetch back could use it'))) retrying++;
          else listed++;
        } else listed++;
      }
    }
    if (failed > 0 && ok === 0) {
      throw new Error(`Offsite copy failed for every destination (${failed})`);
    }
    return { ok, failed, retrying, listed, verified };
  }

  /**
   * A copy whose backup's folder is gone from its server: a panel installed from its snapshot meets
   * the night's uploads this way, as the old panel may have finished them after the snapshot was taken.
   * Complete when what is at the copy's path is this backup's and passes Fetch back's checks on its own
   * (remoteFetchable); BackupService.checkFiles then reads the backup as kept there only, once every
   * copy of it is settled. Given up on when it is not whole there; asked again later when that could
   * not be told.
   */
  private async settleFromDestination(
    backup: BackupRow,
    dest: BackupDestinationRow,
    copy: BackupCopyRow,
    names: string[] | null,
    ctx: CopyLog,
  ): Promise<false> {
    const handle = this.servers.handleFor(backup.serverId);
    const gone = `Backup #${backup.id}'s files are not on "${handle.name}" any more`;
    if (names === null) throw new Error(`${gone}, and what is at "${dest.name}" could not be listed: it is asked again later`);
    if (!names.includes('manifest.json') || !names.includes('sha256sums')) {
      throw new NeedsLook(`${gone}, and "${dest.name}" has no whole copy of it: none can be made now.`, true);
    }
    // Its manifest.json names the site and the kind of backup: another backup at this path is not this one.
    const remote = this.remoteFor(dest, backup, copy.remotePath);
    let named: { slug?: unknown; type?: unknown } | null = null;
    try {
      const res = await this.rclone(handle, dest, ['cat', `${remote.target}/manifest.json`], {
        timeoutMs: 10 * 60_000,
        what: `manifest.json at ${dest.name}`,
        tolerateFailure: true,
      });
      if (res.exitCode === 0) named = JSON.parse(res.stdout) as { slug?: unknown; type?: unknown };
    } catch {
      named = null;
    }
    if (named === null) throw new Error(`${gone}, and the manifest.json at "${dest.name}" could not be read: it is asked again later`);
    // Another backup of the same site and kind at this path is not this one either: its size, which
    // the panel noted when it made the backup, tells them apart (a panel snapshot's is its database's).
    let size: number | null = null;
    if (named.slug === backup.siteSlug && named.type === backup.type && backup.sizeBytes) {
      try {
        const target = backup.type === 'panel' ? `${remote.target}/panel.db.gz` : remote.target;
        const res = await this.rclone(handle, dest, ['size', target, '--json'], { timeoutMs: 10 * 60_000, what: `size at ${dest.name}`, tolerateFailure: true });
        const bytes = res.exitCode === 0 ? (JSON.parse(res.stdout.trim()) as { bytes?: unknown }).bytes : null;
        if (typeof bytes === 'number') size = bytes;
      } catch {
        size = null;
      }
      if (size === null) throw new Error(`${gone}, and the size of the copy at "${dest.name}" could not be read: it is asked again later`);
    }
    if (named.slug !== backup.siteSlug || named.type !== backup.type || !backup.sizeBytes || size !== backup.sizeBytes) {
      // Not taken as this copy: nothing at that path may ever be purged as this backup's (purgeCopies).
      this.db.update(backupCopies).set({ startedAt: null, completedAt: null }).where(eq(backupCopies.id, copy.id)).run();
      const why = !backup.sizeBytes
        ? 'the panel has no size noted for the backup to tell it is its own'
        : named.slug !== backup.siteSlug || named.type !== backup.type
          ? 'its manifest.json names another backup'
          : `it holds ${size} bytes, and the backup ${backup.sizeBytes}`;
      throw new NeedsLook(`${gone}, and what is at its copy's path at "${dest.name}" is not taken as its copy: ${why}. Look at ${copy.remotePath} there by hand.`);
    }
    const usable = await this.remoteFetchable(backup, dest, copy.remotePath, ctx);
    if (usable === null) throw new Error(`${gone}. ${unsettledMessage(dest, 'whether Fetch back could use the copy there')}: it is asked again later`);
    if (!usable) throw new NeedsLook(`${gone}, and its copy at "${dest.name}" is not whole - a file is missing there, or does not match its sha256sums -: none can be made now.`, true);
    const now = Date.now();
    this.db
      .update(backupCopies)
      .set({ status: 'complete', startedAt: copy.startedAt ?? now, completedAt: now, error: null, nextAttemptAt: null })
      .where(eq(backupCopies.id, copy.id))
      .run();
    this.db.update(backupDestinations).set({ lastSuccessAt: now, lastError: null }).where(eq(backupDestinations.id, dest.id)).run();
    ctx.info(`${gone}, and its copy at "${dest.name}" is whole: it is complete there.`);
    return false;
  }

  /** Upload one copy and compare it; true when compared as strictly as removing the files asks (verifyCopy). */
  private async uploadOne(
    backup: BackupRow,
    dest: BackupDestinationRow,
    copy: BackupCopyRow,
    ctx: CopyLog,
  ): Promise<boolean> {
    const handle = this.servers.handleFor(backup.serverId);
    // Where the copy row says, as its verification, size, fetch and purge read it: a prefix edited
    // since the row was made does not move a copy half made.
    const remote = this.remoteFor(dest, backup, copy.remotePath);
    this.db.update(backupCopies).set({ status: 'uploading', error: null }).where(eq(backupCopies.id, copy.id)).run();

    ctx.info(`Copying backup #${backup.id} to "${dest.name}" (${remote.display})…`);
    await this.ensureImage(handle, ctx);

    // Something may be at the copy's path already: an earlier attempt's, or what a destination removed
    // and added again kept - another backup's, even. Before a byte is written there, the manifest.json
    // and sha256sums already there - a few kilobytes each, read back - have to be this backup's, or not
    // there: another backup's is left as it is, and this one held for a look. Leftover archives with
    // neither are no backup anyone can fetch back. Then what is there is written over only from files
    // that can be vouched for (BackupService.filesVouchedFor), and the copy compared by content, read
    // back where rclone has no checksum: rclone skips an object of the right size - and time, where it
    // keeps one - as done. manifest.json, which nothing vouches for, is sent only where it is missing.
    const names = await this.listAt(handle, dest, remote.target);
    // Nothing here to send, and nothing to compare with: what is at the copy's path settles it. A
    // backup kept only offsite already is never read here, whatever its folder holds now.
    if (backup.filesPresent === 0 || (await this.backup.folderGone(backup)) === true) return this.settleFromDestination(backup, dest, copy, names, ctx);
    const there =
      copy.startedAt !== null || copy.completedAt !== null || repairMarkerOf(copy) !== null || names === null || names.length > 0;
    if (there) {
      // Where the panel wrote, what is there is this copy, perhaps damaged: not another backup.
      const ours = copyWrote(copy);
      for (const file of ['manifest.json', 'sha256sums'] as const) {
        if (names !== null && !names.includes(file)) continue; // not there: nothing of another backup's to keep
        // This copy's own sha256sums that differs is put right with the files, once vouched for below.
        if (ours && file === 'sha256sums') continue;
        const verdict = await this.metadataCompares(backup, dest, copy.remotePath, file, ctx);
        if (verdict === 'differs') {
          this.backup.holdForLook(backup.id);
          // Its own manifest.json, which no upload writes over: someone has to compare the two.
          if (ours) throw new NeedsLook(manifestDiffersMessage(backup.id, dest, copy.remotePath, 'neither was changed'), true);
          // Not this copy's path: nothing of it may ever be purged as this backup's (purgeCopies).
          this.db.update(backupCopies).set({ startedAt: null, completedAt: null }).where(eq(backupCopies.id, copy.id)).run();
          throw new NeedsLook(elsewhereMessage(backup.id, dest, copy.remotePath, file));
        }
        if (verdict === 'unknown') throw new Error(`The ${file} already at "${dest.name}" could not be checked, so nothing was written there`);
      }
    }
    // A copy is made only of files Fetch back could use: the one-way comparison after the upload says
    // the copy holds every file there is here, not that a file is not missing on both sides.
    const vouched = await this.backup.fetchableHere(backup);
    if (vouched === null) {
      throw new Error(`Backup #${backup.id}'s files on its server could not be checked against their checksums, so nothing was written at "${dest.name}"`);
    }
    if (!vouched) {
      this.backup.holdForLook(backup.id);
      if (there) throw new NeedsLook(notVouchedMessage(backup.id, dest, copy.remotePath, 'something is already at its copy\'s path'), true);
      throw new NeedsLook(incompleteMessage(backup.id, dest), true);
    }
    // Read again before the first write: the checks above take a while, and this write has to go where
    // the copy row says, at the destination as it was checked.
    const rowNow = this.db.select().from(backupCopies).where(eq(backupCopies.id, copy.id)).get();
    const destNow = this.db.select().from(backupDestinations).where(eq(backupDestinations.id, dest.id)).get();
    if (
      !rowNow ||
      !destNow ||
      rowNow.remotePath !== copy.remotePath ||
      locationChanges(dest.provider, this.configOf(dest), this.configOf(destNow), this.secretsOf(dest), this.secretsOf(destNow)).length > 0
    ) {
      throw new Error(`"${dest.name}" moved while this copy was checked: nothing was written, and it is tried again`);
    }
    // From here on, what is at the path is this copy's to write, and a purge's to remove (purgeCopies).
    this.db.update(backupCopies).set({ startedAt: Date.now() }).where(eq(backupCopies.id, copy.id)).run();
    // A comparison found an object of the right size and time but the wrong bytes: a plain copy
    // would skip it as done. Any other retry sends only what is not there whole.
    const resend = repairMarkerOf(copy) !== null;

    const flags = [
      '--transfers',
      '2',
      '--checkers',
      '4',
      '--retries',
      '3',
      '--low-level-retries',
      '10',
      '--stats',
      '30s',
      '--stats-one-line',
      '--stats-log-level',
      'NOTICE',
      ...(resend ? ['--ignore-times'] : []),
      ...(dest.bwlimit ? ['--bwlimit', dest.bwlimit] : []),
    ];
    await this.rclone(handle, dest, ['copy', '/data', remote.target, ...flags, '--exclude', '/manifest.json'], {
      binds: [`${this.backup.backupDir(backup)}:/data:ro`],
      timeoutMs: 12 * 3600_000,
      onOutput: (line) => ctx.info(`rclone: ${line}`),
      what: `copy to ${dest.name}`,
    });
    await this.rclone(handle, dest, ['copy', '/data', remote.target, '--ignore-existing', '--include', '/manifest.json'], {
      binds: [`${this.backup.backupDir(backup)}:/data:ro`],
      timeoutMs: 10 * 60_000,
      what: `manifest to ${dest.name}`,
    });

    // Verify rather than trust the exit code. Strictly where something was there before, or the files
    // leave the server once copied (none kept there, backup.retention 0): a size alone vouches for
    // neither. The panel's snapshots too, as they leave once a newer one is there.
    ctx.info('Verifying the uploaded copy…');
    const strict = there || countsForBackup(this.db, this.settings, backup).server === 0;
    try {
      await this.verifyCopy(backup, dest, copy.remotePath, ctx, strict);
    } catch (err) {
      if (!(err instanceof CopyDiffers)) throw err;
      // Only data that differs is resent in full; a manifest.json put there is never written over.
      const manifest = await this.metadataCompares(backup, dest, copy.remotePath, 'manifest.json', ctx);
      if (manifest === 'differs') {
        this.backup.holdForLook(backup.id);
        throw new NeedsLook(manifestDiffersMessage(backup.id, dest, copy.remotePath, "the copy's was not written over"));
      }
      if (manifest === 'same') throw err;
      // Missing: the retry puts it there. Not known: an ordinary retry, which resends nothing whole.
      throw new Error(
        manifest === 'missing'
          ? `manifest.json is missing at "${dest.name}"`
          : unsettledMessage(dest, 'its manifest.json'),
      );
    }

    let sizeBytes: number | null = null;
    try {
      const size = await this.rclone(handle, dest, ['size', remote.target, '--json'], {
        timeoutMs: 10 * 60_000,
        what: `size at ${dest.name}`,
        tolerateFailure: true,
      });
      sizeBytes = (JSON.parse(size.stdout.trim()) as { bytes?: number }).bytes ?? null;
    } catch {
      /* rclone size is a nicety - its container failing too: a copy that verified is complete either way */
    }

    const now = Date.now();
    this.db
      .update(backupCopies)
      .set({ status: 'complete', completedAt: now, error: null, nextAttemptAt: null, sizeBytes })
      .where(eq(backupCopies.id, copy.id))
      .run();
    this.db
      .update(backupDestinations)
      .set({ lastSuccessAt: now, lastError: null })
      .where(eq(backupDestinations.id, dest.id))
      .run();
    ctx.info(`Backup #${backup.id} is now at "${dest.name}".`);
    return strict;
  }

  /**
   * Compare the copy at `remotePath` with the backup's files on its server; throws when it is missing
   * or differs. `check --one-way` compares hashes where both sides have one, and sizes where not;
   * `cryptcheck` is `check` for an encrypted remote, comparing the local file's hash encrypted.
   * `strict` - the files are to leave the server - takes no comparison by size alone: where the
   * destination keeps no checksum, or rclone says it compared some files without one - `cryptcheck`
   * too, for an object that has none -, the copy is read back and compared byte for byte, at the
   * destination's bandwidth limit and with an upload's time.
   */
  private async verifyCopy(backup: BackupRow, dest: BackupDestinationRow, remotePath: string, ctx: CopyLog, strict: boolean): Promise<void> {
    const handle = this.servers.handleFor(backup.serverId);
    const remote = this.remoteFor(dest, backup, remotePath);
    const binds = [`${this.backup.backupDir(backup)}:/data:ro`];
    const verb = dest.encryption === 'crypt' ? 'cryptcheck' : 'check';
    let readBack = strict && verb === 'check' && checksSizeOnly(dest.provider, this.configOf(dest));
    if (!readBack) {
      const res = await this.rclone(handle, dest, [verb, '/data', remote.target, '--one-way'], {
        binds,
        timeoutMs: 2 * 3600_000,
        what: `verify at ${dest.name}`,
        failure: differs(dest),
      });
      readBack = strict && comparedBySizeAlone(`${res.stdout}\n${res.stderr}`);
      if (!readBack) return;
    }
    ctx.info(`Reading the copy at "${dest.name}" back to compare it: rclone has no checksum of it to compare.`);
    const bwlimit = dest.bwlimit ? ['--bwlimit', dest.bwlimit] : [];
    await this.rclone(handle, dest, ['check', '/data', remote.target, '--one-way', '--download', ...bwlimit], {
      binds,
      timeoutMs: 12 * 3600_000,
      what: `read-back at ${dest.name}`,
      failure: differs(dest),
    });
  }

  /**
   * `giveUp`: no retry can put it right, so none is scheduled - someone has to look (Recent failures).
   * True when a retry is scheduled.
   */
  private recordFailure(copy: BackupCopyRow, dest: BackupDestinationRow, message: string, giveUp = false): boolean {
    const attempts = copy.attempts + 1;
    const backoff = giveUp ? undefined : RETRY_BACKOFF_MS[attempts - 1];
    // A copy that had compared, given up on: it no longer matches the files, and no retry will make it.
    // They stay on the server for a look, rather than go with retention.
    if (backoff === undefined && copy.completedAt !== null) this.backup.holdForLook(copy.backupId);
    this.db
      .update(backupCopies)
      .set({
        status: 'failed',
        attempts,
        // null = out of attempts. The row stays so the failures view can show it and a
        // manual "Retry" can reset it.
        nextAttemptAt: backoff === undefined ? null : Date.now() + backoff,
        error: message.slice(0, 1000),
      })
      .where(eq(backupCopies.id, copy.id))
      .run();
    this.db
      .update(backupDestinations)
      .set({ lastFailureAt: Date.now(), lastError: message.slice(0, 500) })
      .where(eq(backupDestinations.id, dest.id))
      .run();
    return backoff !== undefined;
  }

  /**
   * Bring the four files of an offsite-only backup back onto a server, verified.
   *
   * Fetching onto the site's *current* server is what quietly lifts the cross-server
   * restore limitation: a backup taken before a move can be brought to where the site
   * lives now, and the ordinary restore then works. A recovery names the server instead
   * (`targetServerId`): the site's own may be the one that is gone.
   */
  async fetchBackup(
    backupId: number,
    destinationId: number,
    ctx: CopyLog = silentLog,
    opts: { targetServerId?: number } = {},
  ): Promise<BackupRow> {
    const backup = this.db.select().from(backups).where(eq(backups.id, backupId)).get();
    if (!backup) throw notFound(`Backup #${backupId} not found`);
    const dest = this.byId(destinationId);
    const copy = this.db
      .select()
      .from(backupCopies)
      .where(and(eq(backupCopies.backupId, backupId), eq(backupCopies.destinationId, destinationId)))
      .get();
    if (!copy || copy.status !== 'complete') {
      throw badRequest(`Backup #${backupId} has no completed copy at "${dest.name}"`);
    }

    // Prefer the site's current server; fall back to the one the row remembers.
    const site = this.db.select().from(sites).where(eq(sites.slug, backup.siteSlug)).get();
    const targetServerId = opts.targetServerId ?? site?.serverId ?? backup.serverId;
    const handle = this.servers.handleFor(targetServerId);
    // Download into a staging directory and swap it in only once the checksums agree: a
    // half-finished fetch must not be mistaken for a backup, and re-fetching one that is
    // already present must not destroy it on the way.
    const { dir, staging, root } = await this.backup.claimFetchDir(handle, backup);

    ctx.info(`Fetching backup #${backup.id} from "${dest.name}" onto "${handle.name}"…`);
    await this.ensureImage(handle, ctx);
    const remote = this.remoteFor(dest, backup, copy.remotePath);
    try {
      await this.rclone(
        handle,
        dest,
        ['copy', remote.target, '/data', '--transfers', '2', '--stats', '30s', '--stats-one-line', '--stats-log-level', 'NOTICE'],
        {
          binds: [`${staging}:/data`],
          timeoutMs: 12 * 3600_000,
          onOutput: (line) => ctx.info(`rclone: ${line}`),
          what: `fetch from ${dest.name}`,
        },
      );

      ctx.info('Verifying checksums…');
      const sums = await handle.exec.run(
        'sh',
        ['-c', `cd ${shellQuote([staging])} && exec sha256sum -c --strict sha256sums`],
        { timeoutMs: 60 * 60_000 },
      );
      if (sums.exitCode !== 0) {
        throw new Error(`Checksum verification failed: ${(sums.stderr || sums.stdout).slice(0, 300)}`);
      }
      if (!(await handle.files.exists(path.join(staging, 'manifest.json')))) {
        throw new Error('The fetched backup has no manifest.json');
      }
    } catch (err) {
      await handle.files.rm(staging).catch(() => undefined);
      throw err;
    }
    await handle.files.rm(dir);
    await handle.files.rename(staging, dir);

    const updated = this.db
      .update(backups)
      .set({ filesPresent: 1, path: dir, rootPath: root, serverId: handle.id })
      .where(eq(backups.id, backup.id))
      .returning()
      .get();
    ctx.info(`Backup #${backup.id} is back on "${handle.name}" and verified.`);
    return updated;
  }

  // ------------------------------------------------------------------ deletion

  /**
   * Delete a backup everywhere: its remote copies, then its files and its row. A copy that
   * cannot be removed keeps the backup - dropping the row would forget an object still in the
   * bucket, with nothing left that knows it is there. Whether the backup may be deleted at all
   * is the caller's to check first (BackupService.deletionBlocker).
   */
  async deleteEverywhere(row: BackupRow, ctx: CopyLog = silentLog): Promise<{ purgeFailed: number; keptByPolicy: number }> {
    // Counted as going away from the first purge on: retention must not take the backup a site
    // is about to be left with meanwhile.
    return this.backup.whileRemoving(row.id, async () => {
      const { failed, keptByPolicy } = await this.purgeCopies(this.copiesOf(row.id), ctx);
      if (failed > 0) return { purgeFailed: failed, keptByPolicy };
      // Read again: purging can take minutes, and it is the row as it is now that says where the
      // files are. One gone meanwhile is deleted already.
      const current = this.db.select().from(backups).where(eq(backups.id, row.id)).get();
      if (current) await this.backup.deleteBackup(current);
      return { purgeFailed: 0, keptByPolicy };
    });
  }

  /**
   * Remove this panel's objects for the given copies, then the copy rows. Destination-level
   * work runs on server 1: it needs no access to the backup's files, and pinning it to one
   * machine keeps an unreachable worker from blocking a delete.
   */
  async purgeCopies(
    copies: BackupCopyRow[],
    ctx: CopyLog = silentLog,
  ): Promise<{ purged: number; failed: number; keptByPolicy: number }> {
    let purged = 0;
    let failed = 0;
    let keptByPolicy = 0;
    const handle = this.servers.localHandle();
    for (const copy of copies) {
      const dest = this.db.select().from(backupDestinations).where(eq(backupDestinations.id, copy.destinationId)).get();
      if (!dest) {
        this.db.delete(backupCopies).where(eq(backupCopies.id, copy.id)).run();
        continue;
      }
      // A copy that never wrote at its path (copyWrote) has nothing there to remove, and what is
      // there may be another backup's: only its record goes.
      if (!copyWrote(copy)) {
        ctx.info(`Nothing of backup #${copy.backupId} was written at ${copy.remotePath} on "${dest.name}"; the path is left alone.`);
        this.db.delete(backupCopies).where(eq(backupCopies.id, copy.id)).run();
        continue;
      }
      if (dest.retentionMode === 'external') {
        ctx.info(`"${dest.name}" manages its own retention; leaving ${copy.remotePath} alone.`);
        this.db.delete(backupCopies).where(eq(backupCopies.id, copy.id)).run();
        keptByPolicy++;
        continue;
      }
      try {
        await this.ensureImage(handle, ctx);
        // `purge` on one backup's own directory, never on the prefix: the prefix may be
        // shared with another panel, and this is the one operation that cannot be undone.
        await this.rclone(handle, dest, ['purge', this.targetFor(dest, copy.remotePath)], {
          timeoutMs: 60 * 60_000,
          what: `purge at ${dest.name}`,
          tolerateMissing: true,
        });
        this.db.delete(backupCopies).where(eq(backupCopies.id, copy.id)).run();
        purged++;
      } catch (err) {
        failed++;
        const message = err instanceof Error ? err.message : String(err);
        ctx.error(`Could not remove ${copy.remotePath} from "${dest.name}": ${message}`);
      }
    }
    return { purged, failed, keptByPolicy };
  }

  copiesOf(backupId: number): BackupCopyRow[] {
    return this.db.select().from(backupCopies).where(eq(backupCopies.backupId, backupId)).all();
  }

  /**
   * Whether the panel has written at this destination for a copy it still tracks (copyWrote), or may be
   * writing there now: an upload under way, which writes once its checks pass.
   */
  holdsWrites(destinationId: number): boolean {
    return this.db
      .select()
      .from(backupCopies)
      .where(eq(backupCopies.destinationId, destinationId))
      .all()
      .some((c) => copyWrote(c) || c.status === 'uploading');
  }

  /** Forget a destination's copy rows without touching the objects. */
  forgetCopies(destinationId: number): number {
    return this.db.delete(backupCopies).where(eq(backupCopies.destinationId, destinationId)).returning().all().length;
  }

  /**
   * Backups that are now nothing but a row: no local files, no copies left. Called after a
   * purge so a destination removal does not leave phantom entries on the site page.
   */
  dropEmptyBackups(): number {
    const rows = this.db.select().from(backups).where(eq(backups.filesPresent, 0)).all();
    let dropped = 0;
    for (const row of rows) {
      if (this.copiesOf(row.id).length > 0) continue;
      this.db.delete(backups).where(eq(backups.id, row.id)).run();
      dropped++;
    }
    return dropped;
  }

  // ------------------------------------------------------------------ retention

  /**
   * The remote retention: each site's own count or Settings' (services/backupPolicy.ts), and the
   * remote copies' keep period - the site's own, Settings', or the server's where both are left empty:
   * each backup's own (BackupService.keepDaysOf). A site's own is its own backups', by site id, as on
   * the server: a deleted site's copies follow Settings.
   */
  retention(): RemoteRetention {
    const { settings, backup, db } = this;
    const fromSettings = (): number | null => settings.get('remoteBackupKeepDays') ?? null;
    const ownOf = (row: BackupRow): number | null =>
      row.siteId === null
        ? null
        : (db.select({ days: sites.remoteBackupKeepDays }).from(sites).where(eq(sites.id, row.siteId)).get()?.days ?? null);
    const server = {
      get sites() {
        return settings.get('backupKeepDays') || 0;
      },
    };
    return {
      // A site that keeps none on the server has a remote count of its own or Settings' (refused
      // otherwise, PUT /api/settings and the site's); were it "as on the server" anyway, it would be
      // 0, which keeps every copy. A site that copies none now keeps the copies it has, its count of
      // them at each destination: the server's ranking holds backups that will never be copied.
      countFor(site: BackupSite) {
        const counts = countsForBackup(db, settings, site);
        return { count: counts.remote, isServers: counts.remoteIsServers && counts.copied };
      },
      daysFor(row: BackupRow) {
        return ownOf(row) ?? fromSettings() ?? backup.keepDaysOf(row, server);
      },
      daysForAll() {
        const ownDays = (column: typeof sites.remoteBackupKeepDays | typeof sites.backupKeepDays) =>
          new Map(db.select({ id: sites.id, days: column }).from(sites).where(isNotNull(column)).all().map((r) => [r.id, r.days ?? 0]));
        const remote = ownDays(sites.remoteBackupKeepDays);
        const onServer = ownDays(sites.backupKeepDays);
        const settingsDays = fromSettings();
        const serverDays = server.sites;
        return (row) => (row.siteId === null ? null : remote.get(row.siteId)) ?? settingsDays ?? (row.siteId === null ? null : onServer.get(row.siteId)) ?? serverDays;
      },
      // Every period a copy could go by: the sites' own, then Settings', or the server's where
      // Settings has none. More than any one copy goes by; each is still asked its own (daysFor).
      get shortestDays() {
        const days = fromSettings();
        const own = db.select({ days: sites.remoteBackupKeepDays }).from(sites).where(isNotNull(sites.remoteBackupKeepDays)).all().map((r) => r.days ?? 0);
        const periods = [
          ...own,
          ...(days !== null
            ? [days]
            : [server.sites, ...db.select({ days: sites.backupKeepDays }).from(sites).where(isNotNull(sites.backupKeepDays)).all().map((r) => r.days ?? 0)]),
        ].filter((d) => d > 0);
        return periods.length > 0 ? Math.min(...periods) : Infinity;
      },
    };
  }

  /**
   * The remote retention, at every destination the panel prunes, after the server's own. It is set
   * once for all of them, and is the server's unless Settings says otherwise: a week on the server
   * and a year in the bucket is a sensible shape, and only works if the two can differ.
   *
   * As on the server: a copy goes once its backup is not among its site's newest `count` scheduled
   * backups and panel snapshots, or is older than its keep period (the kinds EXPIRING_BACKUP_TYPES
   * names). Manual and final backups' copies stay, and so does the newest copy each site has at a
   * destination. A copy never goes while its backup is still on its server: what the server keeps is
   * offsite too, and a server that cannot be reached loses nothing in the bucket.
   */
  async applyRetention(policy: RemoteRetention = this.retention(), ctx: CopyLog = silentLog, now = Date.now()): Promise<number> {
    let removed = 0;
    for (const dest of this.list()) {
      if (dest.retentionMode === 'external') continue;
      removed += await this.pruneCopies(dest, policy, ctx);
      removed += await this.expireCopies(dest, policy, ctx, now);
    }
    if (removed > 0) this.dropEmptyBackups();
    return removed;
  }

  /** The copies here past their site's newest `count`: of its backups as the server ranks them, or of the copies here. */
  private async pruneCopies(dest: BackupDestinationRow, policy: RemoteRetention, ctx: CopyLog): Promise<number> {
    // Per site as the server ranks them (BackupService.prunedSites): a deleted site's apart.
    const sitesHere = this.db
      .selectDistinct({ slug: backups.siteSlug, siteId: backups.siteId })
      .from(backupCopies)
      .innerJoin(backups, eq(backups.id, backupCopies.backupId))
      .where(and(eq(backupCopies.destinationId, dest.id), eq(backupCopies.status, 'complete'), inArray(backups.type, [...PRUNED_BACKUP_TYPES])))
      .orderBy(asc(backups.siteSlug), asc(backups.siteId))
      .all();
    let removed = 0;
    for (const site of sitesHere) {
      const { slug } = site;
      // Read for each site as it is reached, like the server's prune: a setting changed or a
      // deletion queued while the sites before it were pruned counts too.
      const { count: keep, isServers } = policy.countFor(site);
      if (keep <= 0) continue;
      const away = this.backup.goingAway();
      // Oldest first, newest last: the ranking of the copies here, when that is what the count is of.
      const copies = this.db
        .select({ id: backupCopies.id, backupId: backups.id })
        .from(backupCopies)
        .innerJoin(backups, eq(backups.id, backupCopies.backupId))
        .where(
          and(
            eq(backupCopies.destinationId, dest.id),
            eq(backupCopies.status, 'complete'),
            eq(backups.siteSlug, slug),
            site.siteId === null ? isNull(backups.siteId) : eq(backups.siteId, site.siteId),
            eq(backups.status, 'complete'),
            inArray(backups.type, [...PRUNED_BACKUP_TYPES]),
          ),
        )
        .orderBy(asc(backups.createdAt), asc(backups.id))
        .all();
      const ranked = isServers
        ? this.backup.prunedRanking(slug, away, site.siteId).map((b) => b.id)
        : copies.map((c) => c.backupId).filter((id) => !away.has(id)).reverse();
      const staying = new Set(ranked.slice(0, keep));
      for (const { id } of copies) removed += await this.retireCopy(id, dest.id, (b) => !staying.has(b.id), ctx);
    }
    return removed;
  }

  /** The copies here older than their backup's keep period. */
  private async expireCopies(dest: BackupDestinationRow, policy: RemoteRetention, ctx: CopyLog, now: number): Promise<number> {
    const shortest = policy.shortestDays;
    if (!Number.isFinite(shortest)) return 0; // nothing goes by age
    const copies = this.db
      .select({ id: backupCopies.id, backup: backups })
      .from(backupCopies)
      .innerJoin(backups, eq(backups.id, backupCopies.backupId))
      .where(
        and(
          eq(backupCopies.destinationId, dest.id),
          eq(backupCopies.status, 'complete'),
          inArray(backups.type, [...EXPIRING_BACKUP_TYPES]),
          lt(backups.createdAt, now - shortest * DAY_MS),
        ),
      )
      .orderBy(asc(backups.createdAt), asc(backups.id))
      .all();
    const past = (b: BackupRow, days: number) => days > 0 && b.createdAt < now - days * DAY_MS;
    // The shortest period is any site's: the others' copies are sorted out here, from the periods read
    // once, rather than each read again.
    const daysOf = policy.daysForAll?.() ?? ((b: BackupRow) => policy.daysFor(b));
    let removed = 0;
    for (const { id, backup } of copies) {
      if (!past(backup, daysOf(backup))) continue;
      removed += await this.retireCopy(id, dest.id, (b) => past(b, policy.daysFor(b)), ctx);
    }
    return removed;
  }

  /**
   * Retention's part in one copy, its copy and backup read again as it is reached: purged when `past`
   * says its backup is past retention, unless the copy is gone or not complete, the backup is still
   * on its server, is being deleted (the deletion purges it), fetched back or copied, or this is the
   * newest copy its site has at the destination. 1 when it was purged.
   */
  private async retireCopy(
    copyId: number,
    destinationId: number,
    past: (backup: BackupRow) => boolean,
    ctx: CopyLog,
  ): Promise<number> {
    const copy = this.db.select().from(backupCopies).where(eq(backupCopies.id, copyId)).get();
    if (!copy || copy.status !== 'complete') return 0;
    const backup = this.db.select().from(backups).where(eq(backups.id, copy.backupId)).get();
    if (!backup || backup.filesPresent === 1 || !past(backup)) return 0;
    const away = this.backup.goingAway();
    if (away.has(backup.id) || this.backup.activeCopyJobFor(backup.id)) return 0;
    // A site that is stopped, or whose copies keep failing, would otherwise have none here a while later.
    if (this.backup.isNewestOfItsSite(backup, away, destinationId)) return 0;
    // Read now, not when the run began: switched to "managed by the provider" meanwhile, the panel
    // deletes nothing there - and purgeCopies would forget the copy, as a deletion does. Nothing
    // awaits between this and purgeCopies reading it too.
    const dest = this.db.select().from(backupDestinations).where(eq(backupDestinations.id, destinationId)).get();
    if (!dest || dest.retentionMode === 'external') return 0;
    // Its last copy takes the backup with it: counted as going away meanwhile, as a deletion's is,
    // and its row goes as soon as the copy has - an empty row would pass for a site's newest.
    const last = this.copiesOf(backup.id).every((c) => c.id === copy.id);
    const purge = async () => {
      const { purged } = await this.purgeCopies([copy], ctx);
      if (purged > 0 && last && this.copiesOf(backup.id).length === 0) {
        this.db.delete(backups).where(and(eq(backups.id, backup.id), eq(backups.filesPresent, 0))).run();
      }
      return purged;
    };
    return last ? this.backup.whileRemoving(backup.id, purge) : purge();
  }

  // ------------------------------------------------------------------ leaving the server

  /**
   * None kept on the server (Settings -> Backups, 0 there): whether a backup may leave its server
   * now, read as it is asked; the row, and the copies it would rely on, when it may. It may once every
   * destination that takes it holds a complete copy, and one of them is lasting: at a destination not
   * being removed. Not while a copy is still to be made or failed - its files are what a retry
   * uploads, and a failure has to stay in sight -, a job uses them (but for the ones `except` names:
   * the upload asking), a download streams them, it was fetched back in the last week, or its
   * deletion is on the way.
   *
   * The panel's newest snapshot stays: it is what the panel is put back from when its database is
   * lost (Manual recovery). A site's newest backup stays when its lasting copies are all at
   * destinations whose provider deletes on a schedule the panel cannot see.
   */
  private mayLeaveServer(backupId: number, except: readonly number[] = []): { row: BackupRow; lasting: BackupCopyRow[] } | null {
    const row = this.db.select().from(backups).where(eq(backups.id, backupId)).get();
    if (!row || row.status !== 'complete' || row.filesPresent === 0) return null;
    if (countsForBackup(this.db, this.settings, row).server !== 0) return null;
    if (row.type === 'panel' && this.backup.isNewestOfItsSite(row, this.backup.goingAway())) return null;
    if (this.backup.isHeld(row)) return null; // for a person to compare it with its copy
    const copies = this.copiesOf(row.id);
    if (copies.length === 0 || copies.some((c) => c.status !== 'complete')) return null;
    // One added or resumed since the upload has to have had its turn.
    const destinations = this.list();
    if (destinations.some((d) => d.enabled === 1 && this.takes(d, row) && !copies.some((c) => c.destinationId === d.id))) return null;
    // A destination being removed with its copies (backup.offsitePurge) is about to lose this one.
    const leaving = this.destinationsBeingRemoved();
    let lasting = copies.filter((c) => destinations.some((d) => d.id === c.destinationId) && !leaving.has(c.destinationId));
    if (lasting.length === 0) return null;
    const away = this.backup.goingAway();
    // A site's newest leans only on copies the panel keeps: a provider's own rules may expire the others.
    const prunedHere = (id: number) => destinations.find((d) => d.id === id)?.retentionMode !== 'external';
    if (this.backup.isNewestOfItsSite(row, away)) lasting = lasting.filter((c) => prunedHere(c.destinationId));
    if (lasting.length === 0) return null;
    if (away.has(row.id) || this.backup.isBeingRead(row.id) || this.backup.isLosingFiles(row.id) || this.backup.fetchedLately(row.id)) return null;
    if (this.backup.activeJobFor(row, except) || this.backup.relocationJobFor(row)) return null;
    // The ones the panel prunes first, and of those the ones rclone compares by checksum: the copy
    // to compare, when one has to be.
    const rank = (c: BackupCopyRow) => {
      const dest = destinations.find((d) => d.id === c.destinationId)!;
      return (dest.retentionMode === 'external' ? 2 : 0) + (checksSizeOnly(dest.provider, this.configOf(dest)) ? 1 : 0);
    };
    return { row, lasting: [...lasting].sort((a, b) => rank(a) - rank(b)) };
  }

  /**
   * Remove a backup's files from its server when mayLeaveServer says it may, the row staying as
   * remote only. It relies on one lasting copy that compared: one `verified` names - checked just
   * now, strictly enough - or one compared with the files first, as a copy uploaded long ago may
   * have been deleted by the provider since, or checked by its size alone. Either counts only while
   * its destination is as it was then: an endpoint edited meanwhile is where Fetch back would go,
   * and nothing there was compared.
   *
   * A copy that differs is not simply made again: the backup's files are checked against their own
   * checksums first. Matching, the copy is marked failed and resent from them. Not matching, the
   * damage may be on the server: nothing is changed on either side, the backup is held back, and the
   * job fails saying so. A backup that could not be compared, or removed, is held back for a while
   * so the others on its server get their turn.
   */
  async removeLocalOnceCopied(
    backupId: number,
    opts: { except?: readonly number[]; verified?: readonly ComparedCopy[]; log?: CopyLog; checkCanceled?: () => void } = {},
  ): Promise<boolean> {
    const log = opts.log ?? silentLog;
    const ready = this.mayLeaveServer(backupId, opts.except);
    if (!ready) return false;
    const compared = [...(opts.verified ?? [])];
    if (!ready.lasting.some((c) => this.stillAsCompared(c, compared))) {
      // One copy that compares is enough: one that cannot be reached hands over to the next.
      let comparedOne = false;
      for (const copy of ready.lasting) {
        const dest = this.byId(copy.destinationId);
        try {
          log.info(`Comparing the copy at "${dest.name}" with the files before they leave the server…`);
          await this.ensureImage(this.servers.handleFor(ready.row.serverId), log);
          await this.verifyCopy(ready.row, dest, copy.remotePath, log, true);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (!(err instanceof CopyDiffers)) {
            log.warn(`Could not compare the copy at "${dest.name}": ${message}`);
            continue;
          }
          // A manifest.json that differs cannot be put right from here - nothing vouches for either -,
          // and the data may well be whole: the copy stays as it is, and can still be fetched back.
          // From here on the copy is known to differ: it stops being complete - one retention could
          // lean on - until it is put right, or found to be the side to keep (uploadOne). Its retries
          // start afresh: a complete copy's first upload may have used some.
          const repair = { ...copy, attempts: 0 };
          const manifest = await this.metadataCompares(ready.row, dest, copy.remotePath, 'manifest.json', log);
          if (manifest === 'unknown') {
            log.warn(`Kept on the server: its copy at "${dest.name}" differs from it, and its manifest.json could not be compared. It is compared again.`);
            this.recordFailure(repair, dest, unsettledMessage(dest, 'its manifest.json'));
            return false;
          }
          if (manifest === 'differs') {
            this.backup.holdForLook(backupId);
            await this.keepIfUsable(ready.row, dest, copy, log);
            throw new Error(manifestDiffersMessage(backupId, dest, copy.remotePath, 'neither was changed'));
          }
          if (manifest === 'missing') {
            // Nothing there to keep: the copy is unusable until the server's is put back, and is
            // marked so - neither this nor the server's retention may lean on it meanwhile.
            log.warn(`Kept on the server: its copy at "${dest.name}" has no manifest.json. It is put back.`);
            this.recordFailure(repair, dest, `manifest.json is missing at "${dest.name}"`);
            return false;
          }
          // Which side changed: the files' own checksums, taken when the backup was made, say.
          const vouched = await this.backup.filesVouchedFor(ready.row);
          if (vouched === null) {
            // The data differs: its next upload vouches for the files again before it sends a byte.
            log.warn(`Kept on the server: its copy at "${dest.name}" differs from it, and its files could not be checked against their checksums. It is compared again.`);
            this.recordFailure(repair, dest, message);
            return false;
          }
          if (vouched) {
            log.warn(`Kept on the server: its copy at "${dest.name}" differs from it (${message}). It is copied again.`);
            this.recordFailure(repair, dest, message);
            return false;
          }
          this.backup.holdForLook(backupId);
          await this.keepIfUsable(ready.row, dest, copy, log);
          throw new Error(notVouchedMessage(backupId, dest, copy.remotePath, 'its copy differs from them'));
        }
        // It holds every file there is here, each the same: a copy Fetch back can use when the files
        // here are whole. When they are not, the copy has to pass Fetch back's checks on its own.
        const here = await this.backup.fetchableHere(ready.row);
        const usable = here !== false ? here : await this.remoteFetchable(ready.row, dest, copy.remotePath, log);
        if (usable === null) {
          // Not settled - and until it is, no copy retention may lean on: its next upload checks again.
          log.warn(`Kept on the server: whether its copy at "${dest.name}" could be fetched back could not be checked. It is checked again.`);
          this.recordFailure({ ...copy, attempts: 0 }, dest, unsettledMessage(dest, 'whether Fetch back could use it'));
          return false;
        }
        if (!usable) {
          // A copy of incomplete files - made before uploads checked them -, and no file here to mend it.
          this.backup.holdForLook(backupId);
          this.recordFailure({ ...copy, attempts: 0 }, dest, unusableMessage(backupId, dest, copy.remotePath), true);
          throw new Error(unusableMessage(backupId, dest, copy.remotePath));
        }
        compared.push({ destinationId: dest.id, updatedAt: dest.updatedAt });
        comparedOne = true;
        break;
      }
      if (!comparedOne) {
        this.holdBack(backupId, LEAVE_RETRY_MS);
        log.warn('Kept on the server: no copy of it could be compared. It is tried again later.');
        return false;
      }
    }
    // A job canceled meanwhile, or past its deadline, removes nothing.
    opts.checkCanceled?.();
    // Asked again after the wait, with nothing awaited from here to the removal marking itself
    // (BackupService.removeLocalFiles): a download or a job that started meanwhile wins, and so do a
    // removal or an edit of the destination whose copy compared - another copy on record was not.
    const now = this.mayLeaveServer(backupId, opts.except);
    if (!now || !now.lasting.some((c) => this.stillAsCompared(c, compared))) return false;
    try {
      await this.backup.removeLocalFiles(now.row);
    } catch (err) {
      this.holdBack(backupId, LEAVE_RETRY_MS);
      log.warn(`Kept on the server: its files could not be removed (${err instanceof Error ? err.message : String(err)}).`);
      return false;
    }
    // A copy row a tick made meanwhile has nothing left to upload from.
    this.backup.dropIncompleteCopies(now.row.id);
    return true;
  }

  /**
   * Queue a job for a backup that may leave its server now and has no copy job: copied before the
   * server's count went to 0, or used by a job when its upload ended. The job
   * compares a copy with the files before removing them (removeLocalOnceCopied), which can be a
   * read-back of hours: in a lane of its own, one at a time on each server, so the uploads and
   * fetches of the server's offsite lane never wait behind them.
   */
  private enqueueLeaving(doomed: ReadonlyMap<number, unknown>): number {
    // Only the sites that keep none on the server: every other site's backups stay, and a look at
    // each of them would be a few queries every tick for nothing.
    if (!this.worker) return 0;
    const leaving = leavingBackups(this.db, this.settings);
    if (!leaving) return 0;
    const copied = sql`exists (select 1 from ${backupCopies} where ${backupCopies.backupId} = ${backups.id})`;
    const undone = sql`exists (select 1 from ${backupCopies} where ${backupCopies.backupId} = ${backups.id} and ${backupCopies.status} <> 'complete')`;
    const candidates = this.db
      .select({ id: backups.id, serverId: backups.serverId, siteSlug: backups.siteSlug })
      .from(backups)
      .where(and(eq(backups.status, 'complete'), eq(backups.filesPresent, 1), leaving, copied, sql`not ${undone}`))
      .orderBy(asc(backups.createdAt), asc(backups.id))
      .all();
    if (candidates.length === 0) return 0;
    const active = new Set(this.activeUploadBackupIds());
    // Servers with one already queued or running.
    const busy = new Set(
      this.db
        .select({ lane: jobs.lane })
        .from(jobs)
        .where(and(eq(jobs.type, 'backup.offsite'), inArray(jobs.status, ['queued', 'running'])))
        .all()
        .map((j) => j.lane),
    );
    let enqueued = 0;
    for (const backup of candidates) {
      const lane = leavingLane(backup.serverId);
      if (busy.has(lane) || active.has(backup.id) || doomed.has(backup.id)) continue;
      if ((this.leaveHolds.get(backup.id) ?? 0) > Date.now()) continue;
      const server = this.servers.rowById(backup.serverId);
      if (!server || server.status === 'unreachable') continue;
      if (!this.mayLeaveServer(backup.id)) continue;
      busy.add(lane);
      this.worker.enqueue('backup.offsite', { backupId: backup.id, leaveServer: true }, undefined, {
        lane: leavingLane(backup.serverId),
        siteSlug: backup.siteSlug,
      });
      enqueued++;
    }
    return enqueued;
  }

  /**
   * What is at a copy's path already, by name: rclone's `lsf` lists it, and exits 3 when the path does
   * not exist ("directory not found"), which is nothing. Null when the listing could not say.
   */
  private async listAt(handle: ServerHandle, dest: BackupDestinationRow, target: string): Promise<string[] | null> {
    let res: { stdout: string; exitCode: number };
    try {
      res = await this.rclone(handle, dest, ['lsf', target], {
        timeoutMs: 10 * 60_000,
        what: `listing at ${dest.name}`,
        tolerateFailure: true,
      });
    } catch {
      return null; // the container did not run to its end: the runner's deadline, or a lost connection
    }
    if (res.exitCode === 0) return res.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
    return res.exitCode === 3 ? [] : null;
  }

  /**
   * Whether Fetch back could use the copy at `remotePath` as it is there now, checked without fetching
   * it: its manifest.json and sha256sums are there, and every file sha256sums lists is there and matches
   * - what fetchBackup checks once it has the files. The files are read back for it, at the
   * destination's bandwidth limit (`rclone hashsum sha256 --download --checkfile`). Null when that could
   * not be told.
   */
  private async remoteFetchable(backup: BackupRow, dest: BackupDestinationRow, remotePath: string, log: CopyLog): Promise<boolean | null> {
    const handle = this.servers.handleFor(backup.serverId);
    const remote = this.remoteFor(dest, backup, remotePath);
    const names = await this.listAt(handle, dest, remote.target);
    if (names === null) return null;
    if (!names.includes('manifest.json') || !names.includes('sha256sums')) return false;
    log.info(`Reading the copy at "${dest.name}" back to check it against its own sha256sums…`);
    const bwlimit = dest.bwlimit ? ['--bwlimit', dest.bwlimit] : [];
    let res: { stdout: string; stderr: string; exitCode: number };
    try {
      res = await this.rclone(
        handle,
        dest,
        ['hashsum', 'sha256', '--download', '--checkfile', `${remote.target}/sha256sums`, remote.target, '--exclude', '/manifest.json', '--exclude', '/sha256sums', ...bwlimit],
        { timeoutMs: 12 * 3600_000, what: `check of the copy at ${dest.name}`, tolerateFailure: true },
      );
    } catch (err) {
      // The container did not run to its end - the runner's deadline, or a lost connection -: no
      // answer, which its callers keep in retention's sight as a check still to come.
      log.warn(`Could not check the copy at "${dest.name}": ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
    const output = `${res.stdout}\n${res.stderr}`;
    // rclone reads past a line that sha256sum --strict, as Fetch back runs it, refuses.
    if (/improperly formatted checksum line/.test(output)) return false;
    if (res.exitCode === 0) return /\b[1-9]\d* matching files\b/.test(output);
    if (/\b[1-9]\d* (differences found|files missing)\b/.test(output)) return false;
    return null;
  }

  /**
   * A copy found other than the files on the server, which cannot put it right: it stays complete -
   * Fetch back keeps offering it - only if it passes Fetch back's checks on its own. One that does not
   * is given up on; one that could not be checked is checked again by its next upload (uploadOne).
   */
  private async keepIfUsable(backup: BackupRow, dest: BackupDestinationRow, copy: BackupCopyRow, log: CopyLog): Promise<void> {
    const usable = await this.remoteFetchable(backup, dest, copy.remotePath, log);
    if (usable === true) return;
    const fresh = { ...copy, attempts: 0 };
    if (usable === false) this.recordFailure(fresh, dest, unusableMessage(backup.id, dest, copy.remotePath), true);
    else this.recordFailure(fresh, dest, unsettledMessage(dest, 'whether Fetch back could use it'));
  }

  /**
   * Whether the copy's manifest.json, or sha256sums, is the server's: read back, it is a few kilobytes.
   * 'missing' when the copy has none - rclone names the file "not in" the destination
   * (fs/operations/check.go).
   */
  private async metadataCompares(
    backup: BackupRow,
    dest: BackupDestinationRow,
    remotePath: string,
    file: 'manifest.json' | 'sha256sums',
    log: CopyLog,
  ): Promise<'same' | 'differs' | 'missing' | 'unknown'> {
    const handle = this.servers.handleFor(backup.serverId);
    const remote = this.remoteFor(dest, backup, remotePath);
    const notThere = new RegExp(`\\b${file.replace('.', '\\.')}: file not in\\b`);
    let missing = false;
    try {
      await this.rclone(handle, dest, ['check', '/data', remote.target, '--one-way', '--download', '--include', `/${file}`], {
        binds: [`${this.backup.backupDir(backup)}:/data:ro`],
        timeoutMs: 10 * 60_000,
        what: `${file} check at ${dest.name}`,
        failure: (detail) => {
          missing = notThere.test(detail);
          return differs(dest)(detail);
        },
      });
      return 'same';
    } catch (err) {
      if (err instanceof CopyDiffers) return missing ? 'missing' : 'differs';
      log.warn(`Could not compare ${file} at "${dest.name}": ${err instanceof Error ? err.message : String(err)}`);
      return 'unknown';
    }
  }

  /** Whether this copy is one that compared, at its destination as it was when it did. */
  private stillAsCompared(copy: BackupCopyRow, compared: readonly ComparedCopy[]): boolean {
    const at = compared.find((c) => c.destinationId === copy.destinationId);
    if (!at) return false;
    const dest = this.db.select({ updatedAt: backupDestinations.updatedAt }).from(backupDestinations).where(eq(backupDestinations.id, copy.destinationId)).get();
    return dest?.updatedAt === at.updatedAt;
  }

  /** Backups that could not leave their server lately, by id: when they may be tried again. */
  private readonly leaveHolds = new Map<number, number>();

  private holdBack(backupId: number, ms: number): void {
    this.leaveHolds.set(backupId, Date.now() + ms);
  }

  /** Destinations a queued or running `backup.offsitePurge` is removing, with every copy at them. */
  private destinationsBeingRemoved(): Set<number> {
    const out = new Set<number>();
    const active = this.db
      .select({ payload: jobs.payload })
      .from(jobs)
      .where(and(eq(jobs.type, 'backup.offsitePurge'), inArray(jobs.status, ['queued', 'running'])))
      .all();
    for (const job of active) {
      try {
        const id = (JSON.parse(job.payload) as { destinationId?: unknown }).destinationId;
        if (typeof id === 'number') out.add(id);
      } catch {
        // not a payload this version wrote: nothing to hold back for
      }
    }
    return out;
  }

  /** Whether this destination copies this backup, as the reconciler decides it (reconcileDestination). */
  private takes(dest: BackupDestinationRow, backup: BackupRow): boolean {
    if (!this.copyTypesOf(dest).includes(backup.type) || backup.createdAt < dest.copyFromTs) return false;
    if (backup.siteId === null) return true;
    const site = this.db.select({ offsiteEnabled: sites.offsiteEnabled }).from(sites).where(eq(sites.id, backup.siteId)).get();
    return !site || site.offsiteEnabled !== 0;
  }

  /**
   * Email the operator at most once a day per destination when copies have run out of
   * retries. Silence here means "nothing is failing", which is only true if this is the
   * thing that breaks it.
   */
  async alertOnFailures(): Promise<void> {
    const since = Date.now() - ALERT_INTERVAL_MS;
    for (const dest of this.list()) {
      if (dest.enabled === 0) continue;
      if (dest.lastAlertAt && dest.lastAlertAt > since) continue;
      const stuck = this.db
        .select({ copy: backupCopies, backup: backups })
        .from(backupCopies)
        .innerJoin(backups, eq(backups.id, backupCopies.backupId))
        .where(and(eq(backupCopies.destinationId, dest.id), eq(backupCopies.status, 'failed')))
        .all()
        .filter((r) => r.copy.nextAttemptAt === null);
      if (stuck.length === 0) continue;

      const sites = [...new Set(stuck.map((r) => r.backup.siteSlug))];
      const body = [
        `${stuck.length} backup(s) could not be copied to the offsite destination "${dest.name}"`,
        'and have used up their retries.',
        '',
        `Sites affected: ${sites.join(', ')}`,
        '',
        `Last error: ${dest.lastError ?? stuck[0]?.copy.error ?? 'unknown'}`,
        '',
        'The backups themselves are fine on their server - only the offsite copy is missing.',
        'Open Backups -> Storage -> Recent failures in the panel to see each one and retry.',
      ].join('\n');
      const sent = await this.mail
        .notifyOperator(`Offsite copies failing on "${dest.name}"`, body)
        .catch(() => false);
      this.log.warn(`Offsite destination "${dest.name}": ${stuck.length} copy/copies gave up after retries`);
      if (sent || !dest.lastAlertAt) {
        this.db
          .update(backupDestinations)
          .set({ lastAlertAt: Date.now() })
          .where(eq(backupDestinations.id, dest.id))
          .run();
      }
    }
  }

  // ------------------------------------------------------------------ probing

  /**
   * Can this configuration reach the destination, list it, write to it and delete again?
   * The steps run in one container, so a mistyped endpoint costs one round trip, and each
   * runs only once the one before it passed: a write after a failed list would only fail
   * again, less clearly. A server's directory that is not there yet is no failure, since the
   * first write makes it. A refused delete is a warning: an append-only key is a legitimate,
   * recommended setup. rclone makes one attempt here, with short timeouts, so an address
   * that never answers says so within a minute, not after all its retries.
   */
  async test(input: DestinationInput): Promise<{ ok: boolean; checks: ServerCheck[] }> {
    const problems = destinationProblems(input.provider, input.config, input.secrets);
    if (problems.length > 0) {
      return { ok: false, checks: problems.map((p) => ({ name: 'configuration', ok: false, detail: p })) };
    }
    // Probe through the crypt remote when encryption is on, so the check exercises exactly
    // the path uploads will take rather than a plaintext one beside it.
    const crypt = input.encryption === 'crypt' ? (adoptCryptKey(input) ?? generateCryptKey()) : null;
    const handle = this.servers.localHandle();
    const checks: ServerCheck[] = [];
    try {
      await this.ensureImage(handle, silentLog);
      checks.push({
        name: 'rclone',
        ok: true,
        detail: `${this.config.rcloneImage} present on "${handle.name}"${crypt ? ' · encryption on' : ''}`,
      });
    } catch (err) {
      return {
        ok: false,
        checks: [{ name: 'rclone', ok: false, detail: err instanceof Error ? err.message : String(err) }],
      };
    }

    const remote = rcloneRemoteFor(input.provider, input.config, input.secrets, crypt);
    const probeName = `.ceo-probe-${Math.random().toString(36).slice(2, 10)}`;
    const probePath = remoteJoin(remote.root, probeName);
    // A bucket has to be there already. A server's directory is made by the first upload.
    const folderMadeOnWrite = providerByKey(input.provider)?.group !== 'object';
    const script = [
      ...remote.prelude,
      'set -u',
      PROBE_STEP,
      "printf 'wpl7 offsite probe\\n' > /tmp/probe",
      'step list lsd "$WPL7_ROOT"; listed=$?',
      'if [ $listed -eq 0 ] || { [ $listed -eq 3 ] && [ "$WPL7_FOLDER_MADE_ON_WRITE" = 1 ]; }; then',
      '  step write copyto /tmp/probe "$WPL7_PROBE_PATH" && step delete deletefile "$WPL7_PROBE_PATH"',
      'fi',
    ].join('\n');

    const redact = redactorFor([...Object.values(input.secrets), ...(crypt ? [crypt.password, crypt.salt] : [])]);
    const res = await handle.docker
      .runEphemeral({
        image: this.config.rcloneImage,
        entrypoint: ['/bin/sh'],
        cmd: ['-c', script],
        env: [
          ...remote.env,
          `WPL7_ROOT=${remote.root}`,
          `WPL7_PROBE_PATH=${probePath}`,
          `WPL7_FOLDER_MADE_ON_WRITE=${folderMadeOnWrite ? 1 : 0}`,
        ],
        networks: [],
        timeoutMs: 5 * 60_000,
        labels: { 'ceo.role': 'offsite-probe' },
      })
      .catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))));
    if (res instanceof Error) {
      checks.push({ name: 'probe', ok: false, detail: redact(res.message) });
      return { ok: false, checks };
    }

    const steps = new Map<string, ProbeStep>();
    for (const line of res.stdout.split('\n')) {
      const m = new RegExp(`^${CHECK_PREFIX} (list|write|delete) (\\d+) (\\d+) (\\S+)$`).exec(line.trim());
      if (!m) continue;
      const stderr = m[4] === '-' ? '' : Buffer.from(m[4]!, 'base64').toString('utf8');
      steps.set(m[1]!, { exitCode: Number(m[2]), lines: Number(m[3]), stderr: redact(stderr) });
    }
    const list = steps.get('list');
    if (!list) {
      // The script stopped before rclone ran: a prelude that failed, or no shell at all.
      const output = redact((res.stderr || res.stdout).trim());
      checks.push({ name: 'probe', ok: false, detail: (output && rcloneFailure(output)) || `rclone exited ${res.exitCode}` });
      return { ok: false, checks };
    }
    const ctx: FailureContext = { provider: input.provider, config: input.config };
    checks.push(listCheck(list, folderMadeOnWrite, ctx));

    const write = steps.get('write');
    if (!write) checks.push(notTried('write'));
    else if (write.exitCode === 0) checks.push({ name: 'write', ok: true, detail: `Wrote ${probeName}` });
    else checks.push(failedStep('write', write, ctx));

    const del = steps.get('delete');
    if (!del) checks.push(notTried('delete'));
    else if (del.exitCode === 0) checks.push({ name: 'delete', ok: true, detail: `Deleted ${probeName}` });
    else {
      const failed = failedStep('delete', del, ctx);
      const reason = failed.raw ?? failed.detail;
      // A key that may not delete is the ransomware-resistant setup: say so instead of failing.
      checks.push(
        refusedDelete(reason)
          ? {
              name: 'delete',
              ok: true,
              warn: true,
              detail: 'This key may not delete. Fine if it is append-only: switch on "Retention is managed by the provider".',
              raw: reason,
            }
          : failed,
      );
    }
    return { ok: checks.every((c) => c.ok), checks };
  }

  // ------------------------------------------------------------------ rclone plumbing

  private remoteFor(dest: BackupDestinationRow, backup: BackupRow, explicitPath?: string) {
    const config = this.configOf(dest);
    const ts = path.basename(backup.path);
    const remotePath = explicitPath ?? remotePathFor(dest.provider, config, backup.siteSlug, ts);
    return { target: this.targetFor(dest, remotePath), display: `${dest.name}:${remotePath}` };
  }

  /**
   * Where a stored `remote_path` actually lives, as rclone addresses it.
   *
   * `remote_path` is the *logical* path — `<bucket>/<prefix>/<site>/<timestamp>` — and stays
   * that way whether or not the destination is encrypted, so one column means one thing.
   * An encrypted destination's crypt remote is already anchored at `<bucket>/<prefix>`, so
   * only the part below it is addressed through `CRYPT:` (and what is actually written
   * there is ciphertext, names included).
   */
  private targetFor(dest: BackupDestinationRow, remotePath: string): string {
    if (dest.encryption !== 'crypt') return `${RCLONE_REMOTE}:${remotePath}`;
    const root = providerByKey(dest.provider)?.remoteRoot(this.configOf(dest)) ?? '';
    const relative = root && remotePath.startsWith(`${root}/`) ? remotePath.slice(root.length + 1) : remotePath;
    return remoteJoin(`${RCLONE_CRYPT_REMOTE}:`, relative);
  }

  private async ensureImage(handle: ServerHandle, ctx: CopyLog): Promise<void> {
    const tag = this.config.rcloneImage;
    if (await handle.docker.imageExists(tag)) return;
    ctx.info(`Pulling ${tag} on "${handle.name}"…`);
    await handle.docker.pullImage(tag, (line) => ctx.info(line));
  }

  /**
   * Run one rclone command in a throwaway container on `handle`.
   *
   * Credentials arrive as environment variables and the container is on no network but the
   * default bridge — it needs the internet and nothing of ours. The prelude lines (password
   * obscuring, a known_hosts file) run in the same shell, so no secret is ever an argument.
   */
  private async rclone(
    handle: ServerHandle,
    dest: BackupDestinationRow,
    args: string[],
    opts: {
      binds?: string[];
      timeoutMs: number;
      onOutput?: (line: string) => void;
      what: string;
      tolerateFailure?: boolean;
      tolerateMissing?: boolean;
      /** The error to throw for a failure this recognizes in rclone's (redacted) output. */
      failure?: (detail: string) => Error | undefined;
    },
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const crypt = this.cryptOf(dest);
    const remote = rcloneRemoteFor(dest.provider, this.configOf(dest), this.secretsOf(dest), crypt);
    const script = [...remote.prelude, `exec rclone ${shellQuote(args)}`].join('\n');
    // Everything rclone prints is about to become a job log line the UI shows, or an error
    // stored on the copy row. rclone's own "obscured" form is reversible by design - its
    // documentation calls it protection against eyedropping, not encryption - so a
    // credential echoed back in a diagnostic is a credential leaked.
    const redact = redactorFor([
      ...Object.values(this.secretsOf(dest)),
      ...(crypt ? [crypt.password, crypt.salt] : []),
    ]);
    const res = await handle.docker.runEphemeral({
      image: this.config.rcloneImage,
      entrypoint: ['/bin/sh'],
      cmd: ['-c', script],
      env: remote.env,
      binds: opts.binds,
      networks: [],
      labels: { 'ceo.role': 'offsite' },
      timeoutMs: opts.timeoutMs,
      onOutput: opts.onOutput ? (line) => opts.onOutput!(redact(line)) : undefined,
    });
    if (res.exitCode !== 0 && !opts.tolerateFailure) {
      const detail = (res.stderr || res.stdout).trim();
      // `purge` of a directory that is already gone is success as far as we are concerned.
      if (opts.tolerateMissing && /directory not found|not found|doesn't exist/i.test(detail)) return res;
      const own = opts.failure?.(redact(detail));
      if (own) throw own;
      throw new Error(`rclone ${opts.what} failed (exit ${res.exitCode}): ${redact(detail).slice(0, 500)}`);
    }
    return res;
  }

  // ------------------------------------------------------------------ DTOs

  toDto(row: BackupDestinationRow): BackupDestinationDto {
    const stats = this.db
      .select({ status: backupCopies.status, n: sql<number>`count(*)`, bytes: sql<number>`coalesce(sum(${backupCopies.sizeBytes}), 0)` })
      .from(backupCopies)
      .where(eq(backupCopies.destinationId, row.id))
      .groupBy(backupCopies.status)
      .all();
    const by = (status: string) => Number(stats.find((s) => s.status === status)?.n ?? 0);
    return {
      id: row.id,
      name: row.name,
      provider: row.provider,
      providerLabel: providerByKey(row.provider)?.label ?? row.provider,
      config: this.configOf(row),
      // Which secrets exist, never what they are. That is what lets the form show
      // "•••••• set · Replace" and still never hand a password back to a browser.
      secretsSet: secretFieldKeys(row.provider).filter((k) => (this.secretsOf(row)[k] ?? '') !== ''),
      enabled: row.enabled === 1,
      copyTypes: this.copyTypesOf(row) as BackupType[],
      locationFixed: this.holdsWrites(row.id),
      retentionMode: row.retentionMode as 'panel' | 'external',
      bwlimit: row.bwlimit,
      encryption: row.encryption as 'none' | 'crypt',
      stats: {
        complete: by('complete'),
        pending: by('pending') + by('uploading'),
        failed: by('failed'),
        bytes: Number(stats.find((s) => s.status === 'complete')?.bytes ?? 0),
        // What removing the destination takes out of the panel's lists (dropEmptyBackups).
        onlyHere: Number(
          this.db
            .select({ n: sql<number>`count(*)` })
            .from(backupCopies)
            .innerJoin(backups, eq(backups.id, backupCopies.backupId))
            .where(
              and(
                eq(backupCopies.destinationId, row.id),
                eq(backupCopies.status, 'complete'),
                eq(backups.filesPresent, 0),
                sql`not exists (select 1 from ${backupCopies} other where other.backup_id = ${backups.id} and other.destination_id <> ${row.id} and other.status = 'complete')`,
              ),
            )
            .get()?.n ?? 0,
        ),
      },
      lastSuccessAt: row.lastSuccessAt,
      lastFailureAt: row.lastFailureAt,
      lastError: row.lastError,
      createdAt: row.createdAt,
    };
  }

  copyToDto(copy: BackupCopyRow, destName: string, backup?: BackupRow): BackupCopyDto {
    return {
      id: copy.id,
      backupId: copy.backupId,
      destinationId: copy.destinationId,
      destinationName: destName,
      siteSlug: backup?.siteSlug ?? null,
      backupType: (backup?.type as BackupType) ?? null,
      backupCreatedAt: backup?.createdAt ?? null,
      status: copy.status as BackupCopyDto['status'],
      remotePath: copy.remotePath,
      sizeBytes: copy.sizeBytes,
      attempts: copy.attempts,
      nextAttemptAt: copy.nextAttemptAt,
      error: copy.error,
      completedAt: copy.completedAt,
      createdAt: copy.createdAt,
    };
  }

  /** Copy rows for one backup, for the site page's Offsite column. */
  copyDtosFor(backupIds: number[]): Map<number, BackupCopyDto[]> {
    const out = new Map<number, BackupCopyDto[]>();
    if (backupIds.length === 0) return out;
    const names = new Map(this.list().map((d) => [d.id, d.name] as const));
    for (const copy of this.db.select().from(backupCopies).where(inArray(backupCopies.backupId, backupIds)).all()) {
      const list = out.get(copy.backupId) ?? [];
      list.push(this.copyToDto(copy, names.get(copy.destinationId) ?? `#${copy.destinationId}`));
      out.set(copy.backupId, list);
    }
    return out;
  }

  /** The Storage page (Backups -> Storage) and the Dashboard line. */
  overview(): OffsiteOverviewDto {
    const destinations = this.list().map((d) => this.toDto(d));
    const since = Date.now() - 24 * 3600_000;
    const recent = this.db
      .select()
      .from(backupCopies)
      .where(sql`${backupCopies.createdAt} >= ${since} OR ${backupCopies.completedAt} >= ${since}`)
      .all();
    const names = new Map(this.list().map((d) => [d.id, d.name] as const));
    const failures = this.db
      .select({ copy: backupCopies, backup: backups })
      .from(backupCopies)
      .innerJoin(backups, eq(backups.id, backupCopies.backupId))
      .where(eq(backupCopies.status, 'failed'))
      .orderBy(desc(backupCopies.id))
      .limit(50)
      .all()
      .map((r) => this.copyToDto(r.copy, names.get(r.copy.destinationId) ?? `#${r.copy.destinationId}`, r.backup));
    return {
      destinations,
      lastSuccessAt: destinations.reduce<number | null>(
        (acc, d) => (d.lastSuccessAt && (!acc || d.lastSuccessAt > acc) ? d.lastSuccessAt : acc),
        null,
      ),
      last24h: {
        completed: recent.filter((c) => c.status === 'complete' && (c.completedAt ?? 0) >= since).length,
        failed: recent.filter((c) => c.status === 'failed').length,
        pending: recent.filter((c) => c.status === 'pending' || c.status === 'uploading').length,
      },
      failures,
    };
  }
}

/**
 * The shell function behind each step of the connection test: rclone with one attempt and short
 * timeouts, reported as one line with its exit code, how many lines it printed, and its stderr in
 * base64, so that a long or multi-line message arrives whole.
 */
const PROBE_STEP = String.raw`step() {
  name=$1; cmd=$2; shift 2
  rclone "$cmd" --retries 1 --low-level-retries 1 --contimeout 10s --timeout 30s "$@" >/tmp/out 2>/tmp/err
  code=$?
  if [ -s /tmp/err ]; then said=$(tail -c 16384 /tmp/err | base64 | tr -d '\n'); else said=-; fi
  printf '${CHECK_PREFIX} %s %s %s %s\n' "$name" "$code" "$(wc -l </tmp/out | tr -d ' ')" "$said"
  return $code
}`;

interface ProbeStep {
  exitCode: number;
  /** Lines it printed: for `lsd`, the folders there. */
  lines: number;
  stderr: string;
}

/** A step that failed: a plain sentence where there is one, with rclone's reason under it. */
function failedStep(name: string, step: ProbeStep, ctx: FailureContext): ServerCheck {
  const reason = rcloneFailure(step.stderr) || `rclone exited ${step.exitCode}`;
  const plain = explainRcloneFailure(reason, ctx);
  return plain ? { name, ok: false, detail: plain, raw: reason } : { name, ok: false, detail: reason };
}

function listCheck(step: ProbeStep, folderMadeOnWrite: boolean, ctx: FailureContext): ServerCheck {
  // rclone's exit code 3 is "directory not found".
  if (step.exitCode === 3 && folderMadeOnWrite) return { name: 'list', ok: true, detail: 'Not there yet. The first write makes it.' };
  if (step.exitCode !== 0) return failedStep('list', step, ctx);
  const moved = switchedRegion(step.stderr);
  if (moved) {
    return {
      name: 'list',
      ok: true,
      warn: true,
      detail: `The bucket is in ${moved.to}, not ${moved.from}. Set the region to ${moved.to}.`,
    };
  }
  return { name: 'list', ok: true, detail: step.lines === 0 ? 'Empty' : `${step.lines} ${step.lines === 1 ? 'folder' : 'folders'}` };
}

const notTried = (name: string): ServerCheck => ({ name, ok: false, skipped: true, detail: 'Not tried' });

/**
 * Replace every known credential with a mask, longest first so an overlapping pair cannot
 * leave a fragment behind.
 *
 * Values shorter than `minLength` (eight characters, unless the caller knows better) are left
 * alone: at that length a "secret" is as likely to be a substring of an ordinary word, and
 * mangling every diagnostic that happens to contain it costs more than it protects. This
 * catches what rclone echoes; it cannot catch a form of the value the panel never saw.
 */
export function redactorFor(values: (string | undefined)[], minLength = 8): (text: string) => string {
  const secrets = [...new Set(values.filter((v): v is string => !!v && v.length >= minLength))].sort(
    (a, b) => b.length - a.length,
  );
  if (secrets.length === 0) return (text) => text;
  return (text) => secrets.reduce((acc, value) => acc.split(value).join('••••••'), text);
}

/**
 * A fresh crypt passphrase and salt. 32 bytes of CSPRNG each, base64url so they survive
 * being copied out of a terminal, pasted into a password manager and typed back in.
 */
function generateCryptKey(): CryptKey {
  const secret = () => crypto.randomBytes(32).toString('base64url');
  return { password: secret(), salt: secret() };
}

/**
 * Use the passphrase the caller supplied, if they supplied a whole one. This is how a
 * destination is re-added after `panel.db` is lost: same bucket, same passphrase, and the
 * existing backups become readable again. Half a pair is a mistake, not an intention.
 */
function adoptCryptKey(input: { cryptPassword?: string; cryptSalt?: string }): CryptKey | null {
  const password = (input.cryptPassword ?? '').trim();
  const salt = (input.cryptSalt ?? '').trim();
  if (!password && !salt) return null;
  if (!password || !salt) {
    throw badRequest('An existing passphrase needs both halves: the passphrase and its salt.');
  }
  return { password, salt };
}

/** Empty strings mean "clear this", so they never reach storage. */
function stripEmpty(values: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(values).filter(([, v]) => v !== ''));
}

export type { LogFn };
