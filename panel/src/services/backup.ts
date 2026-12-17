// @docs backups/delete, backups/delete-old, backups/offsite, backups/overview, backups/restore, help/troubleshooting, reference/manual-recovery, servers/resources
import path from 'node:path';
import { EXPIRING_BACKUP_TYPES } from '../../shared/schemas.js';
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, ne, notInArray, sql } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import {
  backupCopies,
  backups,
  jobs,
  siteDatabases,
  sites,
  type BackupCopyRow,
  type BackupRow,
  type JobRow,
  type ServerRow,
  type SiteRow,
} from '../db/schema.js';
import type { Config } from '../config.js';
import type { BackupType, SiteApp } from '../../shared/schemas.js';
import { backupRootProblem } from '../../shared/backupRoot.js';
import { extraDbNameSchema } from '../../shared/databases.js';
import { JobCanceledError, conflict } from '../lib/errors.js';
import { safeJoin } from '../lib/slug.js';
import { stopWhenAsked } from '../lib/stopCommands.js';
import { shellQuote } from '../servers/sshExec.js';
import type { ServerHandle, ServerRegistry } from '../servers/registry.js';
import { sitePaths } from './siteSpec.js';
import { hasDatabase, isContainerApp } from '../lib/siteKind.js';
import { appOwner, appPaths, appRows, runningReference } from './appSpec.js';

export type LogFn = (level: 'info' | 'warn' | 'error', message: string) => void;
const noopLog: LogFn = () => undefined;

/** How a backup is taken (BackupService.create). */
export interface BackupCreateOpts {
  note?: string;
  jobId?: number;
  log?: LogFn;
  /** Whether a person has asked the backup to stop: its job's cancel, not its deadline. */
  stopped?: () => boolean;
}

/**
 * Backup kinds the count - the newest N - applies to, and nothing else does: they come on a
 * schedule, so a count is how long they stay. The others are kept until they are past their keep
 * period (EXPIRING_BACKUP_TYPES) or somebody deletes them.
 */
export const PRUNED_BACKUP_TYPES = ['scheduled', 'panel'] as const;

/** The kinds deleted by age, which the web's Backups tab names as well (shared/schemas.ts). */
export { EXPIRING_BACKUP_TYPES };

const DAY_MS = 24 * 3600_000;

/** A copy not made yet that still will be: waiting, being made, or failed with a retry to come. */
const copyOnItsWay = (c: BackupCopyRow): boolean =>
  c.status === 'pending' || c.status === 'uploading' || (c.status === 'failed' && c.nextAttemptAt !== null);

/** A site whose backups are ranked by the count: its slug, and the site they were taken of (NULL once deleted). */
export interface BackupSite {
  slug: string;
  siteId: number | null;
}

/** The keep period, in days, that expire() goes by where a site sets none of its own; 0 = never. May be a getter. */
export interface KeepDays {
  readonly sites: number;
}

/** How long a backup brought back with Fetch back keeps its files, whatever retention says. */
const FETCHED_STAYS_MS = 7 * DAY_MS;

/** How long a backup that does not match a copy of it keeps its files, for a person to compare the two (holdForLook). */
export const LOOK_HOLD_MS = 7 * DAY_MS;

/** Job types that read or write a site's backup files while they run. */
const BACKUP_USING_JOB_TYPES = ['backup.create', 'backup.restore', 'site.move', 'site.delete', 'site.importFinish', 'site.importRefresh', 'site.recover'] as const;
/** Job types that read or write ONE backup's files, outside the site's job lane. */
const COPY_JOB_TYPES = ['backup.offsite', 'backup.fetch'] as const;

/**
 * The named lane `backup.delete` runs in: beside every server's work - purging remote copies
 * is minutes of rclone, which must not hold a server's sites up - and one deletion at a time,
 * so two of them naming the same backup take turns instead of racing.
 */
export const BACKUP_DELETE_LANE = 'backup-delete';

/** The server a `server.relocateBackups` payload moves the backups of; null for one that cannot be read. */
function relocatedServer(payload: string): number | null {
  try {
    const id = (JSON.parse(payload) as { serverId?: unknown }).serverId;
    return typeof id === 'number' ? id : null;
  } catch {
    return null;
  }
}

/** The backup ids a `backup.delete` payload names; none for one that cannot be read. */
function idsToDelete(payload: string): number[] {
  try {
    const ids = (JSON.parse(payload) as { backupIds?: unknown }).backupIds;
    return Array.isArray(ids) ? ids.filter((id): id is number => typeof id === 'number') : [];
  } catch {
    return [];
  }
}

/** Where a backup keeps the site's other databases: databases/<name>.sql.gz. */
/**
 * What GNU tar says, with exit 1, of a file that changed while it read it: the archive is whole and
 * holds the file as tar read it, a file that got shorter filled out with zeros. A running site writes
 * to its caches and logs while it is backed up.
 */
const CHANGED_WHILE_READ_RE = /^tar: (.+): (file changed as we read it|File removed before we read it|File shrank by \d+ bytes; padding with zeros)$/;

/**
 * The files tar names when all its exit 1 says is that they changed while it read them: the
 * backup goes on. Null for any other failure, which fails the backup.
 */
export function changedWhileArchived(exitCode: number, stderr: string): { path: string; shrank: boolean }[] | null {
  if (exitCode !== 1) return null;
  const files: { path: string; shrank: boolean }[] = [];
  for (const line of stderr.split('\n').map((l) => l.trim()).filter(Boolean)) {
    const m = CHANGED_WHILE_READ_RE.exec(line);
    if (!m) return null;
    files.push({ path: m[1]!, shrank: m[2]!.startsWith('File shrank') });
  }
  return files.length > 0 ? files : null;
}

/** The job log's line for files that changed while they were archived. */
export function changedWhileArchivedNote(files: { path: string; shrank: boolean }[]): string {
  const list = (paths: string[]) => `${paths.slice(0, 5).join(', ')}${paths.length > 5 ? ', …' : ''}`;
  const shrank = files.filter((f) => f.shrank).map((f) => f.path);
  const n = files.length;
  return (
    `The site changed ${n === 1 ? 'a file' : `${n} files`} while ${n === 1 ? 'it was' : 'they were'} archived, so the backup has ` +
    `${n === 1 ? 'it' : 'them'} as read then: ${list(files.map((f) => f.path))}.` +
    (shrank.length > 0 ? ` ${shrank.length === 1 ? 'One' : `${shrank.length}`} got shorter while read and ${shrank.length === 1 ? 'is' : 'are'} filled out with zeros: ${list(shrank)}.` : '')
  );
}

export const EXTRA_DB_DIR = 'databases';
export const extraDbFile = (name: string) => `${EXTRA_DB_DIR}/${name}.sql.gz`;

/** The other databases a backup's manifest lists; none for one from before sites had any. */
export function manifestDatabases(manifest: { databases?: unknown } | null): string[] {
  const list = manifest?.databases;
  // Only names a site's other database can have, never the site's own (wp_) nor MariaDB's: a
  // restore makes each one and grants it to the site's user, and whoever can write a backup's
  // files can write its manifest.
  return Array.isArray(list) ? list.filter((n): n is string => extraDbNameSchema.safeParse(n).success) : [];
}

export const tsStamp = (d: Date) =>
  d
    .toISOString()
    .replace(/[-:]/g, '')
    .replace('T', '-')
    .slice(0, 15); // YYYYMMDD-HHMMSS (UTC)

/**
 * When a folder was set aside: the tsStamp at the end of its name. A rename keeps a folder's own
 * mtime, so a site folder untouched for a week would read as a week old the moment it was set
 * aside. The mtime stands in for a name without a stamp.
 */
async function setAsideAt(h: ServerHandle, full: string, name: string): Promise<number> {
  const m = /(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(name);
  if (m) return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  return (await h.files.stat(full))?.mtimeMs ?? Date.now();
}


/** What a backup's site ran: one from before PHP sites names nothing, and is a WordPress site's. */
export const backupApp = (manifest: { app?: unknown } | null): SiteApp =>
  manifest?.app === 'php' ? 'php' : manifest?.app === 'container' ? 'container' : 'wordpress';

/**
 * Why a backup can't go into a site, when it is of the other app; null when it can. With no
 * manifest to read (null), a WordPress site takes it, as before PHP sites, and a PHP site does not:
 * the backup may be an old WordPress site's of the same name.
 */
export function otherAppRefusal(site: Pick<SiteRow, 'slug' | 'app'>, manifest: { app?: unknown } | null): string | null {
  const app = backupApp(manifest);
  if (app === site.app) return null;
  const name = (a: string) => (a === 'php' ? 'a PHP site' : a === 'container' ? 'a container app' : 'a WordPress site');
  const the = site.app === 'php' ? 'the PHP site' : site.app === 'container' ? 'the container app' : 'the WordPress site';
  if (manifest === null) return `The backup's manifest.json can't be read, so it can't be told whose backup it is: it isn't restored into ${the} "${site.slug}". Nothing was changed.`;
  return `This is a backup of ${name(app)}, and "${site.slug}" is ${name(site.app)}: it can't be restored into it. Nothing was changed.`;
}

/** The site's WordPress version, from the first lines of its own - untrusted - version.php. */
export async function readWpVersion(h: ServerHandle, wordpressDir: string): Promise<string | null> {
  const content = await h.files.readUntrusted(path.join(wordpressDir, 'wp-includes', 'version.php'), 64 * 1024);
  return content === null ? null : (/\$wp_version\s*=\s*'([^']+)'/.exec(content)?.[1] ?? null);
}

/**
 * Backups always live on the server that hosts the site; every filesystem/db operation
 * here goes through that server's handle. Rows carry serverId so delete/prune/download
 * keep working after the site moves elsewhere.
 */
export class BackupService {
  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly servers: ServerRegistry,
  ) {}

  /**
   * Where this server keeps its backups. One place, because five call sites used to
   * hard-code `config.paths.backups` and a per-server location has to move all of them
   * together - a claim under one root and a free-space check under another is worse than
   * no choice at all.
   */
  rootFor(server: ServerHandle | ServerRow): string {
    const row = 'row' in server ? server.row : server;
    return row.backupRoot || this.config.paths.backups;
  }

  rootForServerId(serverId: number): string {
    const row = this.servers.rowById(serverId);
    return row?.backupRoot || this.config.paths.backups;
  }

  /**
   * The root a backup was written under. Rows created before roots were selectable have no
   * `root_path`; the layout is fixed at `<root>/<slug>/<ts>`, so it is recoverable.
   */
  rootOf(row: BackupRow): string {
    return row.rootPath || path.dirname(path.dirname(row.path));
  }

  dirFor(root: string, slug: string, ts: string): string {
    return safeJoin(root, slug, ts);
  }

  handleForBackup(row: BackupRow): ServerHandle {
    return this.servers.handleFor(row.serverId);
  }

  /**
   * Claim a fresh snapshot directory. The timestamp has one-second resolution, so two
   * backups of the same site in the same second (e.g. pre_restore + restore) would
   * otherwise share a directory - and deleting either row would rm -rf the other's files.
   * mkdir without parents fails on EEXIST, which makes the claim atomic.
   */
  async claimBackupDir(h: ServerHandle, slug: string): Promise<{ ts: string; dir: string; root: string }> {
    const base = tsStamp(new Date());
    const root = this.rootFor(h);
    // 700 on the way up too: a root on a freshly mounted disk is created here, and a
    // world-readable one would expose every customer's database dump.
    await h.files.mkdirp(safeJoin(root, slug), { mode: 0o700 });
    for (let i = 0; i < 1000; i++) {
      const ts = i === 0 ? base : `${base}-${i + 1}`;
      const dir = this.dirFor(root, slug, ts);
      if ((await h.files.mkdirExclusive(dir)) === 'created') return { ts, dir, root };
    }
    throw new Error(`Could not allocate a backup directory for ${slug}`);
  }

  /**
   * Claim the directory a fetched backup lands in, plus the staging directory it is
   * downloaded into first. Its original location may be gone (the root moved, or the site
   * moved to another server), so the path is re-derived under whatever root that server
   * uses now and the row is updated to match.
   */
  async claimFetchDir(h: ServerHandle, row: BackupRow): Promise<{ dir: string; staging: string; root: string }> {
    const root = this.rootFor(h);
    const ts = path.basename(row.path);
    const dir = this.dirFor(root, row.siteSlug, ts);
    const staging = `${dir}.fetching`;
    await h.files.rm(staging);
    await h.files.mkdirp(staging, { mode: 0o700 });
    return { dir, staging, root };
  }

  /** Create a backup of a site's DB + files ON the site's server. */
  async create(site: SiteRow, type: BackupType, opts: BackupCreateOpts = {}): Promise<BackupRow> {
    const h = this.servers.handleFor(site.serverId);
    return this.createOn(h, site, type, opts);
  }

  /**
   * `stopped`, for a backup a person may stop: once it says so, the command at work ends, the
   * backup's folder and its row go, and this throws JobCanceledError.
   */
  async createOn(h: ServerHandle, site: SiteRow, type: BackupType, opts: BackupCreateOpts = {}): Promise<BackupRow> {
    const log = opts.log ?? noopLog;
    const { dir, root } = await this.claimBackupDir(h, site.slug);
    // A PHP site may have no database of its own: then there is no dump, and nothing to restore.
    const withDatabase = hasDatabase(site);

    await this.assertFreeSpace(h, site);

    const row = this.db
      .insert(backups)
      .values({
        siteId: site.id,
        siteSlug: site.slug,
        serverId: h.id,
        type,
        status: 'creating',
        path: dir,
        rootPath: root,
        note: opts.note ?? null,
        jobId: opts.jobId ?? null,
        phpVersion: site.phpVersion,
        hasDatabase: withDatabase ? 1 : 0,
        createdAt: Date.now(),
      })
      .returning()
      .get();

    const stopIfAsked = () => {
      if (opts.stopped?.()) throw new JobCanceledError();
    };
    try {
      // Every command below names the backup's folder, which is its own: a stop ends them by it, and
      // what runs without a process of its own (a dump read through Docker's API, a checksum read
      // in the panel's process) by `signal`.
      const updated = await stopWhenAsked(h.exec, `${dir}/`, opts.stopped, async (signal) => {
        stopIfAsked();
        if (withDatabase) {
          log('info', `Dumping database ${site.dbName}…`);
          await h.dbAdmin.dumpTo(site.dbName, path.join(dir, 'db.sql.gz'), { signal });
        } else {
          log('info', 'The site has no database of its own: this backup holds its files.');
        }
        // The site's other databases ride along, each a dump of its own beside the site's. One that
        // is not on the server (the site's user may drop its own) is left out, with a warning:
        // failing every backup of the site over it would be worse.
        let extras = this.extraDatabases(site.id);
        if (extras.length > 0) {
          const present = await h.dbAdmin.inventory().then(
            (rows) => new Set(rows.map((r) => r.name)),
            () => null,
          );
          if (present) {
            for (const name of extras.filter((n) => !present.has(n))) {
              log('warn', `Database ${name} is not on the server; this backup leaves it out.`);
            }
            extras = extras.filter((n) => present.has(n));
          }
        }
        if (extras.length > 0) await h.files.mkdirp(path.join(dir, EXTRA_DB_DIR), { mode: 0o700 });
        for (const name of extras) {
          stopIfAsked();
          log('info', `Dumping database ${name}…`);
          await h.dbAdmin.dumpTo(name, path.join(dir, extraDbFile(name)), { signal });
        }
        stopIfAsked();

        const p = sitePaths(this.config, site.slug);
        // A container app's: its data, the mounts kept in backups, and site.json (services/appSpec.ts).
        const app = isContainerApp(site) ? appRows(this.db, site.id) : null;
        const backedUpMounts = app ? app.mounts.filter((m) => m.inBackups === 1).map((m) => m.name) : [];
        const candidates = app ? ['data', ...backedUpMounts.map((name) => `mounts/${name}`), 'site.json'] : ['wordpress', 'config', 'site.json'];
        // A check that fails fails the backup: taken for "not there", it would leave the site's
        // files out of an archive that still says complete.
        const entries: string[] = [];
        for (const e of candidates) {
          if (await h.files.exists(path.join(p.root, e))) entries.push(e);
        }
        log('info', `Archiving site files (${entries.join(', ')})…`);
        const tar = await h.exec.run(
          'tar',
          ['-C', p.root, '-czf', path.join(dir, 'files.tar.gz'), ...entries],
          { timeoutMs: 60 * 60_000 },
        );
        if (tar.exitCode !== 0) {
          stopIfAsked();
          const changed = changedWhileArchived(tar.exitCode, tar.stderr);
          if (!changed) throw new Error(`tar failed (exit ${tar.exitCode}): ${tar.stderr.slice(0, 500)}`);
          log('warn', changedWhileArchivedNote(changed));
        }

        // A PHP site's folder may hold a WordPress of its own, which is not the site's.
        const wpVersion = site.app === 'wordpress' ? await readWpVersion(h, p.wordpress) : null;
        // Only a note for a restore: not knowing it is no reason to fail the backup.
        const container = app ? null : await h.docker.containerStack(site.containerName).catch(() => null);
        const manifest = {
          // 2: with `site`, what a deleted site is made again from (services/recovery.ts).
          format: 2,
          slug: site.slug,
          title: site.title,
          type,
          createdAt: new Date().toISOString(),
          domains: JSON.parse(site.domains) as string[],
          devHostname: site.devHostname,
          phpVersion: site.phpVersion,
          wpVersion,
          /** What the site ran: a backup from before PHP sites names none, and is a WordPress site's. */
          app: site.app,
          webRoot: site.webRoot,
          /** Whether db.sql.gz is here: a PHP site may have no database. */
          database: withDatabase,
          locale: site.locale,
          dbName: site.dbName,
          dbUser: site.dbUser,
          tablePrefix: site.tablePrefix,
          /** The site's other databases, each in databases/<name>.sql.gz. */
          databases: extras,
          serverId: h.id,
          serverName: h.name,
          /**
           * What the site's container ran: 2 is PHP-FPM, which reads a .user.ini, so the ones in this
           * archive are what the site ran with. None from before there was a choice, or with no container.
           */
          stack: container?.stack ?? null,
          /**
           * The site's own settings beyond the ones above, so a deleted site comes back as it was
           * (services/recovery.ts siteRowFromManifest). Nothing secret: no password of any kind.
           */
          site: {
            isLive: site.isLive === 1,
            keepDevAlias: site.keepDevAlias === 1,
            wpAdminUser: site.wpAdminUser,
            wpAdminEmail: site.wpAdminEmail,
            pageCache: site.pageCache,
            objectCache: site.objectCache === 1,
            cacheRules: site.cacheRules,
            cpuLimit: site.cpuLimit,
            memoryLimitMb: site.memoryLimitMb,
            pidsLimit: site.pidsLimit,
            uploadMaxMb: site.uploadMaxMb,
            backupsEnabled: site.backupsEnabled === 1,
            offsiteEnabled: site.offsiteEnabled === 1,
            backupKeepDays: site.backupKeepDays,
            backupBeforeUpdates: site.backupBeforeUpdates,
            backupCron: site.backupCron,
            backupRetention: site.backupRetention,
            remoteBackupRetention: site.remoteBackupRetention,
            remoteBackupKeepDays: site.remoteBackupKeepDays,
          },
          /**
           * A container app's image, which a restore puts back (handlers/backups.ts), and the mounts in
           * this archive. Never a secret: no registry token, no environment value. The reference is the
           * one its digest came by, which the app's own may no longer be.
           */
          ...(app
            ? {
                container: {
                  source: app.settings.source,
                  reference: runningReference(this.db, app.settings),
                  digest: app.settings.digest,
                  imageId: app.settings.imageId,
                  port: app.settings.port,
                  mounts: backedUpMounts,
                },
              }
            : {}),
        };
        await h.files.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));

        stopIfAsked();
        log('info', 'Writing checksums…');
        const sums: string[] = [];
        for (const f of [...(withDatabase ? ['db.sql.gz'] : []), 'files.tar.gz', ...extras.map(extraDbFile)]) {
          stopIfAsked();
          sums.push(`${await h.files.sha256(path.join(dir, f), { signal })}  ${f}`);
        }
        await h.files.writeFile(path.join(dir, 'sha256sums'), sums.join('\n') + '\n');

        // A size that could not be read is counted as 0 rather than failing a finished backup.
        let sizeBytes = 0;
        for (const f of [...(await h.files.readdir(dir)).filter((f) => f !== EXTRA_DB_DIR), ...extras.map(extraDbFile)]) {
          sizeBytes += (await h.files.stat(path.join(dir, f)).catch(() => null))?.sizeBytes ?? 0;
        }

        stopIfAsked();
        return this.db
          .update(backups)
          .set({ status: 'complete', sizeBytes, wpVersion })
          .where(eq(backups.id, row.id))
          .returning()
          .get();
      });
      log('info', `Backup complete (${((updated.sizeBytes ?? 0) / 1024 / 1024).toFixed(1)} MiB)`);
      return updated;
    } catch (err) {
      // Stopped by a person: nothing of it stays, not even a failed row in the site's list. Unless
      // its folder could not be removed: the row stays, failed, so the folder can still be deleted.
      const stopped = opts.stopped?.() === true;
      if (!stopped) this.db.update(backups).set({ status: 'failed' }).where(eq(backups.id, row.id)).run();
      const removed = await h.files.rm(dir).then(
        () => true,
        () => false,
      );
      if (stopped) {
        if (removed) this.db.delete(backups).where(eq(backups.id, row.id)).run();
        else this.db.update(backups).set({ status: 'failed' }).where(eq(backups.id, row.id)).run();
        throw err instanceof JobCanceledError ? err : new JobCanceledError();
      }
      throw err;
    }
  }

  /** The site's other databases (site_databases), by name: what a backup of it dumps besides its own. */
  extraDatabases(siteId: number): string[] {
    return this.db
      .select({ name: siteDatabases.name })
      .from(siteDatabases)
      .where(eq(siteDatabases.siteId, siteId))
      .orderBy(asc(siteDatabases.name))
      .all()
      .map((r) => r.name);
  }

  /** Import one of a backup's other databases into a (recreated or new) database of that name, on its server. */
  async importExtraDatabase(backup: BackupRow, name: string): Promise<void> {
    const h = this.handleForBackup(backup);
    await h.dbAdmin.importFrom(path.join(backup.path, extraDbFile(name)), name);
  }

  private async assertFreeSpace(h: ServerHandle, site: SiteRow): Promise<void> {
    const stat = await h.files.statvfs(this.rootFor(h)).catch(() => null);
    if (!stat) return; // statfs unsupported -> skip the preflight rather than block backups
    const need = (site.diskBytes ?? 0) * 1.5;
    if (need > 0 && stat.freeBytes < need) {
      throw new Error(
        `Not enough free disk space for backup: ${Math.round(stat.freeBytes / 1e6)}MB free, ~${Math.round(need / 1e6)}MB needed`,
      );
    }
  }

  /** A backup's manifest.json, or null when it cannot be read. */
  async readManifest(
    backup: BackupRow,
  ): Promise<{ kind?: string; app?: string; tablePrefix?: string; phpVersion?: string; databases?: string[] } | null> {
    try {
      return JSON.parse(await this.handleForBackup(backup).files.readFile(path.join(backup.path, 'manifest.json'))) as {
        kind?: string;
      };
    } catch {
      return null;
    }
  }

  async verifyChecksums(backup: BackupRow): Promise<void> {
    const h = this.handleForBackup(backup);
    const sums = await h.files.readFile(path.join(backup.path, 'sha256sums'));
    for (const line of sums.split('\n').filter(Boolean)) {
      const [expected, file] = line.split(/\s+/);
      if (!expected || !file) continue;
      const actual = await h.files.sha256(path.join(backup.path, file));
      if (actual !== expected) throw new Error(`Checksum mismatch for ${file} - backup is corrupt`);
    }
  }

  /**
   * Whether this backup's files on its server can be vouched for: `sha256sums` is well formed line by
   * line, lists every data file the folder holds - none missing from it, none extra, never an empty
   * list -, and passes `sha256sum -c --strict`, the check Fetch back runs on it. Stricter than
   * verifyChecksums, which takes the list as it is: what is sent over a copy has to be. A list that
   * covers every file and matches them vouches for itself too. manifest.json is in no list, so it is
   * never sent over a copy (OffsiteService.uploadOne).
   * False when they definitely cannot be: no sha256sums, a line it refuses, a data file it leaves out
   * or one that does not match. Null when that could not be told - a read failed, its server did not
   * answer -, to be asked again later rather than held for a look.
   */
  async filesVouchedFor(backup: BackupRow): Promise<boolean | null> {
    try {
      const h = this.handleForBackup(backup);
      const sums = path.join(backup.path, 'sha256sums');
      if (!(await h.files.exists(sums))) return false;
      const listed = new Map<string, string>();
      const lines = (await h.files.readFile(sums)).split('\n');
      if (lines.at(-1) === '') lines.pop(); // the newline that ends the last line
      for (const line of lines) {
        const entry = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
        if (!entry) return false; // a line sha256sum --strict would refuse
        listed.set(entry[2]!, entry[1]!);
      }
      if (listed.size === 0) return false;
      const present: string[] = [];
      for (const name of await h.files.readdir(backup.path)) {
        if (name === 'manifest.json' || name === 'sha256sums') continue;
        if (name !== EXTRA_DB_DIR) present.push(name);
        else for (const file of await h.files.readdir(path.join(backup.path, EXTRA_DB_DIR))) present.push(`${EXTRA_DB_DIR}/${file}`);
      }
      if (present.length !== listed.size || present.some((file) => !listed.has(file))) return false;
      const check = await h.exec.run('sh', ['-c', `cd ${shellQuote([backup.path])} && exec sha256sum -c --strict sha256sums`], {
        timeoutMs: 60 * 60_000,
      });
      // 1 is sha256sum's own answer: a file that differs or is missing, or a line it refuses. Any
      // other code is the command not running to the end.
      return check.exitCode === 0 ? true : check.exitCode === 1 ? false : null;
    } catch {
      return null; // a read failed, or its server did not answer: asked again later
    }
  }

  /**
   * Whether this backup's folder is gone from its server: not there, or holding neither its
   * manifest.json nor its sha256sums, as Docker leaves a folder that was missing where something
   * mounted it. A reinstalled disk, or a panel installed from its snapshot. Null when that could not be
   * told, a backup root that is not there at all among it: an unmounted disk is no lost one.
   */
  async folderGone(backup: BackupRow): Promise<boolean | null> {
    try {
      const h = this.handleForBackup(backup);
      if (!(await h.files.exists(this.rootOf(backup)))) return null;
      const dir = this.backupDir(backup);
      if (!(await h.files.exists(dir))) return true;
      return !(await h.files.exists(path.join(dir, 'manifest.json'))) && !(await h.files.exists(path.join(dir, 'sha256sums')));
    } catch {
      return null;
    }
  }

  /**
   * Whether a copy of this backup's files, as they are on its server, is one Fetch back could use: its
   * manifest.json is there, and filesVouchedFor vouches for the rest - sha256sums there, and every file
   * it lists there and matching. Copied whole, they make a copy that passes Fetch back's checks
   * (OffsiteService.fetchBackup). Null when that could not be told, to be asked again later.
   */
  async fetchableHere(backup: BackupRow): Promise<boolean | null> {
    try {
      if (!(await this.handleForBackup(backup).files.exists(path.join(backup.path, 'manifest.json')))) return false;
    } catch {
      return null;
    }
    return this.filesVouchedFor(backup);
  }

  /** Import db.sql.gz into the (recreated) site database, on the backup's server. */
  async importDatabase(backup: BackupRow, dbName: string): Promise<void> {
    const h = this.handleForBackup(backup);
    await h.dbAdmin.importFrom(path.join(backup.path, 'db.sql.gz'), dbName);
  }

  /** Swap in the files from a backup. Returns the path of the safety copy of the old tree. */
  async restoreFiles(backup: BackupRow, site: SiteRow, log: LogFn): Promise<string | null> {
    const h = this.servers.handleFor(site.serverId);
    const p = sitePaths(this.config, site.slug);
    const tmp = path.join(p.root, '.restore-tmp');
    await h.files.rm(tmp);
    await h.files.mkdirp(tmp);

    log('info', 'Extracting files archive…');
    const untar = await h.exec.run(
      'tar',
      ['-xzf', path.join(backup.path, 'files.tar.gz'), '-C', tmp],
      { timeoutMs: 60 * 60_000 },
    );
    if (untar.exitCode !== 0) throw new Error(`tar extract failed: ${untar.stderr.slice(0, 500)}`);
    if (isContainerApp(site)) return this.swapAppFiles(h, site, tmp, log);
    if (!(await h.files.exists(path.join(tmp, 'wordpress')))) {
      throw new Error('Backup archive does not contain a wordpress/ directory');
    }

    let safety: string | null = null;
    if (await h.files.exists(p.wordpress)) {
      safety = `${p.wordpress}.pre-restore-${tsStamp(new Date())}`;
      await h.files.rename(p.wordpress, safety);
    }
    try {
      await h.files.rename(path.join(tmp, 'wordpress'), p.wordpress);
    } catch (err) {
      if (safety) {
        await h.files.rename(safety, p.wordpress).catch(() => undefined);
        log('error', 'File swap failed; previous files were moved back.');
      }
      throw err;
    }
    // Restore per-site php config when the archive carried one.
    const backedUpIni = path.join(tmp, 'config', 'uploads.ini');
    if (await h.files.exists(backedUpIni)) {
      await h.files.mkdirp(p.configDir);
      await h.files.writeFile(p.uploadsIni, await h.files.readFile(backedUpIni));
    }
    await h.files.rm(tmp);
    await this.chownWordpress(h, site.slug, log);
    return safety;
  }

  /**
   * A container app's half of restoreFiles: `data/` and each mount the archive holds are swapped
   * in, the old ones kept in one safety folder (`app.pre-restore-<ts>`) that is put back if a swap
   * fails. A mount the archive does not hold stays as it is. Everything is handed to the user the
   * app runs as.
   */
  private async swapAppFiles(h: ServerHandle, site: SiteRow, tmp: string, log: LogFn): Promise<string> {
    const p = appPaths(this.config, site.slug);
    if (!(await h.files.exists(path.join(tmp, 'data')))) throw new Error('Backup archive does not contain a data/ directory');
    const rows = appRows(this.db, site.id);
    const mounts = rows?.mounts ?? [];
    const archived = (await h.files.exists(path.join(tmp, 'mounts'))) ? await h.files.readdir(path.join(tmp, 'mounts')) : [];
    const safety = path.join(p.root, `app.pre-restore-${tsStamp(new Date())}`);
    await h.files.mkdirp(path.join(safety, 'mounts'));
    const swaps: { live: string; aside: string; from: string }[] = [{ live: p.data, aside: path.join(safety, 'data'), from: path.join(tmp, 'data') }];
    for (const m of mounts) {
      if (!archived.includes(m.name)) {
        log('info', `${m.name} is not in this backup: it stays as it is.`);
        continue;
      }
      swaps.push({ live: p.mountDir(m.name), aside: path.join(safety, 'mounts', m.name), from: path.join(tmp, 'mounts', m.name) });
    }
    for (const name of archived.filter((n) => !mounts.some((m) => m.name === n))) {
      log('info', `The backup holds a mount ${name} the app no longer has: it is left out.`);
    }
    await h.files.mkdirp(p.mounts);
    const done: typeof swaps = [];
    try {
      for (const swap of swaps) {
        const had = await h.files.exists(swap.live);
        if (had) await h.files.rename(swap.live, swap.aside);
        done.push(had ? swap : { ...swap, aside: '' });
        await h.files.rename(swap.from, swap.live);
      }
    } catch (err) {
      // Back as it was: what came in goes, what went aside comes back.
      for (const swap of done.reverse()) {
        await h.files.rm(swap.live).catch(() => undefined);
        if (swap.aside) await h.files.rename(swap.aside, swap.live).catch(() => undefined);
      }
      log('error', 'File swap failed; previous files were moved back.');
      throw err;
    }
    await h.files.rm(tmp);
    if (rows) {
      const owner = appOwner(rows.settings);
      const res = await h.exec.run('chown', ['-R', `${owner.uid}:${owner.gid}`, '--', p.data, p.mounts], { timeoutMs: 10 * 60_000 });
      if (res.exitCode !== 0) log('warn', `chown -R ${owner.uid}:${owner.gid} failed (${res.stderr.trim().slice(0, 200)}) - file ownership may be wrong`);
    }
    return safety;
  }

  async chownWordpress(h: ServerHandle, slug: string, log: LogFn): Promise<void> {
    const p = sitePaths(this.config, slug);
    const res = await h.exec.run('chown', ['-R', '33:33', p.wordpress], { timeoutMs: 10 * 60_000 });
    if (res.exitCode !== 0) {
      log('warn', `chown -R 33:33 failed (${res.stderr.trim().slice(0, 200)}) - file ownership may be wrong`);
    }
  }

  /**
   * The queued/running job that may be reading or writing this backup's files, if any.
   * Restore holds the site's job lane, but deletion (API and retention alike) never
   * consulted it: a DELETE could remove a restore's input after the live database had
   * already been dropped, and the site came out of it empty.
   *
   * By slug, not site id, because that is how a restore finds its site: a deleted site's
   * backups keep its slug but lose its id, and a site that later takes the same name can
   * restore them - which the id would never have seen coming.
   *
   * `except` leaves out jobs that are done with the files: the deletion asking, and the site
   * deletion that queued it, which is still finishing up when the deletion starts.
   */
  activeJobFor(row: BackupRow, except: readonly number[] = []): JobRow | undefined {
    const siteJob = this.db
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.siteSlug, row.siteSlug),
          inArray(jobs.status, ['queued', 'running']),
          inArray(jobs.type, [...BACKUP_USING_JOB_TYPES]),
          except.length > 0 ? notInArray(jobs.id, [...except]) : undefined,
        ),
      )
      .get();
    return siteJob ?? this.activeCopyJobFor(row.id, except);
  }

  /**
   * Queued and running `backup.delete` jobs, by the backup ids they name. Whatever one of them
   * names is as good as gone: it is not restored, fetched or copied offsite in the meantime,
   * and retention leaves it to the job.
   */
  pendingDeletion(): Map<number, JobRow> {
    const out = new Map<number, JobRow>();
    const active = this.db
      .select()
      .from(jobs)
      .where(and(eq(jobs.type, 'backup.delete'), inArray(jobs.status, ['queued', 'running'])))
      .all();
    for (const job of active) {
      for (const id of idsToDelete(job.payload)) if (!out.has(id)) out.set(id, job);
    }
    return out;
  }

  /** The queued or running `backup.delete` job that names this backup, if any. */
  deletionJobFor(backupId: number): JobRow | undefined {
    return this.pendingDeletion().get(backupId);
  }

  /**
   * Backups being deleted right now, by id, with how many deletions of each are under way: a
   * Delete answered in its request, a deletion job's current one, retention's. Their rows are
   * still there meanwhile - for minutes, while remote copies are purged - so the database alone
   * would still count each as one a site has.
   */
  private readonly removing = new Map<number, number>();

  /** Runs `fn` with the backup counted as going away (goingAway) until it is done. */
  async whileRemoving<T>(id: number, fn: () => Promise<T>): Promise<T> {
    this.removing.set(id, (this.removing.get(id) ?? 0) + 1);
    try {
      return await fn();
    } finally {
      const left = (this.removing.get(id) ?? 1) - 1;
      if (left > 0) this.removing.set(id, left);
      else this.removing.delete(id);
    }
  }

  /**
   * Every backup on its way out, by id: being deleted right now, or named by a queued or running
   * `backup.delete` - but for the one `exceptJob` names, the job asking.
   */
  goingAway(exceptJob?: number): Set<number> {
    const out = new Set(this.removing.keys());
    for (const [id, job] of this.pendingDeletion()) if (job.id !== exceptJob) out.add(id);
    return out;
  }

  /**
   * The running `server.relocateBackups` that may be moving this backup's files right now. It
   * copies a backup, points the row at the copy, then removes the original - one at a time, and
   * nothing marks which one it is on. Deleting any of that server's local backups meanwhile
   * could remove the files from under the copy, or delete the row after it was pointed at the
   * new place and leave the copy behind with nothing that knows of it. A queued relocation is
   * no reason: when it starts it leaves alone whatever a deletion names (serverRelocateBackups).
   */
  relocationJobFor(row: BackupRow): JobRow | undefined {
    if (row.filesPresent === 0) return undefined; // nothing local to move
    return this.db
      .select()
      .from(jobs)
      .where(and(eq(jobs.type, 'server.relocateBackups'), eq(jobs.status, 'running')))
      .all()
      .find((job) => relocatedServer(job.payload) === row.serverId);
  }

  /**
   * Why deleting this backup right now would be unsafe, in words; null when nothing stands in
   * the way. `except` as for activeJobFor. Another deletion naming the same backup is not a
   * reason: the two take turns in their lane, and the second finds it gone.
   */
  deletionBlocker(row: BackupRow, except: readonly number[] = []): string | null {
    if (row.status === 'creating') return `Backup #${row.id} is still being created`;
    if (this.copiesOf(row.id).some((c) => c.status === 'uploading')) {
      return `Backup #${row.id} is being copied to a remote destination right now; wait for that copy to finish`;
    }
    const job = this.activeJobFor(row, except);
    if (job) {
      return (
        `Backup #${row.id} cannot be deleted while job #${job.id} (${job.type}) for "${row.siteSlug}" is ${job.status}; ` +
        `wait for it to finish`
      );
    }
    const relocation = this.relocationJobFor(row);
    if (relocation) {
      return `Backup #${row.id} cannot be deleted while job #${relocation.id} moves its server's backups to a new location; wait for it to finish`;
    }
    return null;
  }

  /**
   * An offsite upload or fetch in flight for exactly this backup. Those jobs run in their
   * own lane with no siteId (a slow upload must not block the site), so the site-lane
   * lookup above cannot see them - and deleting a backup rclone is reading would fail the
   * upload halfway and leave a partial object in the bucket. `except` as for activeJobFor.
   */
  activeCopyJobFor(backupId: number, except: readonly number[] = []): JobRow | undefined {
    const active = this.db
      .select()
      .from(jobs)
      .where(
        and(
          inArray(jobs.status, ['queued', 'running']),
          inArray(jobs.type, [...COPY_JOB_TYPES]),
          except.length > 0 ? notInArray(jobs.id, [...except]) : undefined,
        ),
      )
      .all();
    return active.find((job) => {
      try {
        return (JSON.parse(job.payload) as { backupId?: number }).backupId === backupId;
      } catch {
        return false;
      }
    });
  }

  copiesOf(backupId: number): BackupCopyRow[] {
    return this.db.select().from(backupCopies).where(eq(backupCopies.backupId, backupId)).all();
  }

  /** 409 when the backup is still being written, a job may be using it, or one is deleting it. */
  assertDeletable(row: BackupRow): void {
    const blocker = this.deletionBlocker(row);
    if (blocker) throw conflict(blocker);
    this.assertNotBeingDeleted(row);
  }

  /** 409 when a `backup.delete` job names this backup: it is about to be gone. */
  assertNotBeingDeleted(row: BackupRow): void {
    const job = this.deletionJobFor(row.id);
    if (job) {
      throw conflict(`Backup #${row.id} is being deleted (job #${job.id}, ${job.status})`);
    }
  }

  /**
   * Apply the count to scheduled backups and panel snapshots: each site's newest `server` stay on
   * their server, and so do the panel's. The counts are each slug's (`counts`: the site's own, or
   * Settings' - services/backupPolicy.ts), or one `serverCount` and `remoteCount` for all. The other
   * kinds are left to `expire` and to whoever deletes them.
   *
   * Local retention never destroys the last copy of anything: a backup that already exists
   * at an offsite destination gives up its local files and stays listed as offsite-only,
   * so a short local retention next to a long offsite one is a sensible thing to configure
   * rather than a way to lose last month.
   *
   * With none kept on the server (`server` 0), backups leave it once copied, after a copy has
   * compared (OffsiteService.removeLocalOnceCopied), but the panel's newest snapshot, which
   * recovering the panel by hand starts from. The count here is then the remote one (`remote`,
   * 0 = every one), and only for what no copy was made of: it stays until it is past the count, then
   * goes. One with a copy leaves through the compare whatever its place: the copy is what it is
   * left with, and the remote count can keep a copy the server's ranking is past.
   *
   * A failed one holds nothing: it goes once that many newer ones are there, failed or not.
   */
  async prune(
    counts: number | ((site: BackupSite) => { server: number; remote: number }),
    remoteCount = 0,
    opts: { checkCanceled?: () => void } = {},
  ): Promise<{ deleted: number; offsiteOnly: number }> {
    const countsOf = typeof counts === 'number' ? () => ({ server: counts, remote: remoteCount }) : counts;
    const out = { deleted: 0, offsiteOnly: 0 };
    const tally = (done: 'deleted' | 'offsiteOnly' | null) => {
      if (done) out[done]++;
    };
    for (const site of this.prunedSites()) {
      // Read for each site as it is reached: a deletion queued while the sites before it were
      // pruned counts too, and so does a count changed meanwhile. The ones a deletion names are
      // its to remove, and not among the newest N.
      const { server, remote } = countsOf(site);
      const keep = server > 0 ? server : remote > 0 ? remote : Infinity;
      const rows = this.prunedRanking(site.slug, this.goingAway(), site.siteId);
      for (const row of rows.slice(keep)) {
        opts.checkCanceled?.();
        tally(await this.retire(row, { uncopiedOnly: server === 0 }));
      }
      for (const row of this.failedPast(site, keep)) {
        opts.checkCanceled?.();
        tally(await this.retire(row));
      }
    }
    return out;
  }

  /**
   * The sites whose scheduled backups and snapshots the count ranks: a slug and the site they were
   * taken of, so a deleted site's leftovers (site id NULL) are counted apart from those of a site that
   * took its name since, by Settings' counts, not that site's (newestCompleteIds draws the same line).
   */
  prunedSites(): BackupSite[] {
    return this.db
      .selectDistinct({ slug: backups.siteSlug, siteId: backups.siteId })
      .from(backups)
      .where(inArray(backups.type, [...PRUNED_BACKUP_TYPES]))
      .orderBy(asc(backups.siteSlug), asc(backups.siteId))
      .all();
  }

  /**
   * A site's failed scheduled backups, or the panel's failed snapshots, with `keep` or more newer
   * ones before them, complete or failed: a site whose backups keep failing does not gather them.
   */
  private failedPast(site: BackupSite, keep: number): BackupRow[] {
    if (!Number.isFinite(keep)) return [];
    const ranked = this.db
      .select()
      .from(backups)
      .where(
        and(
          eq(backups.siteSlug, site.slug),
          site.siteId === null ? isNull(backups.siteId) : eq(backups.siteId, site.siteId),
          inArray(backups.type, [...PRUNED_BACKUP_TYPES]),
          inArray(backups.status, ['complete', 'failed']),
        ),
      )
      .orderBy(desc(backups.createdAt), desc(backups.id))
      .all();
    return ranked.slice(keep).filter((row) => row.status === 'failed');
  }

  /**
   * A site's complete scheduled backups and panel snapshots, newest first, as the newest-N retention
   * ranks them, wherever their files are: by slug, and the site they were taken of when `siteId` is
   * given (prunedSites). Not the ones on their way out (`away`): a backup a deletion job has is not
   * one of the newest N, or the job would leave the site with fewer than N.
   */
  prunedRanking(slug: string, away: ReadonlySet<number>, siteId?: number | null): BackupRow[] {
    return this.db
      .select()
      .from(backups)
      .where(
        and(
          eq(backups.siteSlug, slug),
          siteId === undefined ? undefined : siteId === null ? isNull(backups.siteId) : eq(backups.siteId, siteId),
          inArray(backups.type, [...PRUNED_BACKUP_TYPES]),
          eq(backups.status, 'complete'),
        ),
      )
      .orderBy(desc(backups.createdAt), desc(backups.id))
      .all()
      .filter((row) => !away.has(row.id));
  }

  /**
   * Delete the backups that are older than their keep period, in days: `keep.sites`, unless their
   * site sets its own. 0 keeps them. Only the kinds EXPIRING_BACKUP_TYPES names, failed ones
   * included, which hold nothing.
   *
   * A site's own keep period is its own backups', by site id: the ones a deleted site left behind
   * follow `keep.sites`, also once another site has taken its name.
   *
   * The newest complete backup of each site - deleted ones included - stays whatever its age
   * (retire). A site that is stopped, or whose backups keep failing, takes no new ones, and would
   * otherwise lose its last a few weeks later with nobody having asked for that.
   *
   * Like `prune`, this is local retention: a backup with a complete offsite copy only gives up
   * its files here, and its copies follow the remote retention (OffsiteService.applyRetention).
   * `uncopiedOnly`, for a backup whose site keeps none on the server: one with a copy is left to
   * leave through the compare (OffsiteService.removeLocalOnceCopied), as `prune` leaves it.
   */
  async expire(
    keep: KeepDays,
    opts: { now?: number; checkCanceled?: () => void; uncopiedOnly?: boolean | ((row: BackupRow) => boolean) } = {},
  ): Promise<{ deleted: number; offsiteOnly: number }> {
    const now = opts.now ?? Date.now();
    const out = { deleted: 0, offsiteOnly: 0 };
    const own = this.db
      .select({ days: sites.backupKeepDays })
      .from(sites)
      .where(isNotNull(sites.backupKeepDays))
      .all()
      .flatMap((site) => (site.days === null ? [] : [site.days]));
    const shortest = Math.min(...[keep.sites, ...own].filter((days) => days > 0));
    if (!Number.isFinite(shortest)) return out; // nothing is ever deleted by age
    // Read as each backup is reached, like everything retire() asks: a keep period changed while
    // the run is going - a site set to Never, say - counts from the next backup on. `keep` may
    // be getters for that reason.
    const daysFor = (row: BackupRow): number => this.keepDaysOf(row, keep);

    // Offsite-only ones are left out: there is nothing of them here, and the remote retention is
    // what removes them there.
    const rows = this.db
      .select()
      .from(backups)
      .where(
        and(
          inArray(backups.type, [...EXPIRING_BACKUP_TYPES]),
          inArray(backups.status, ['complete', 'failed']),
          eq(backups.filesPresent, 1),
          lt(backups.createdAt, now - shortest * DAY_MS),
        ),
      )
      .orderBy(asc(backups.createdAt), asc(backups.id))
      .all();
    for (const row of rows) {
      opts.checkCanceled?.();
      const days = daysFor(row);
      if (days <= 0 || row.createdAt >= now - days * DAY_MS) continue;
      const uncopiedOnly = typeof opts.uncopiedOnly === 'function' ? opts.uncopiedOnly(row) : opts.uncopiedOnly;
      const done = await this.retire(row, { uncopiedOnly });
      if (done) out[done]++;
    }
    return out;
  }

  /**
   * This backup's keep period on the server, in days, 0 = never: its site's own, or `keep.sites`.
   * A site's own is its own backups', by site id: the ones a deleted site left behind follow
   * `keep.sites`, also once another site has taken its name.
   */
  keepDaysOf(row: BackupRow, keep: KeepDays): number {
    if (row.siteId === null) return keep.sites;
    const site = this.db.select({ days: sites.backupKeepDays }).from(sites).where(eq(sites.id, row.siteId)).get();
    return site?.days ?? keep.sites;
  }

  /**
   * The newest complete backup of each site and of the panel, by id: what retention never takes,
   * and what "keep the newest" leaves out of a bulk delete.
   *
   * A site here is a slug and the site the backups were taken of. A site deleted and another
   * created under its name are two: the old backups lost their site id with the old site, and
   * the newest of them - quite likely what the new site was created to restore - is the deleted
   * site's newest. Not one on its way out already (`goingAway`): the newest that is staying is.
   */
  newestCompleteIds(goingAway: ReadonlySet<number> = new Set()): Set<number> {
    const leaveOut = [...goingAway];
    const ranked = this.db
      .select({
        id: backups.id,
        rank: sql<number>`row_number() over (partition by ${backups.siteSlug}, coalesce(${backups.siteId}, 0) order by ${backups.createdAt} desc, ${backups.id} desc)`.as(
          'rank',
        ),
      })
      .from(backups)
      .where(and(eq(backups.status, 'complete'), leaveOut.length > 0 ? notInArray(backups.id, leaveOut) : undefined))
      .as('ranked');
    return new Set(
      this.db
        .select({ id: ranked.id })
        .from(ranked)
        .where(eq(ranked.rank, 1))
        .all()
        .map((row) => row.id),
    );
  }

  /**
   * Whether `row` is the newest complete backup of its site, as newestCompleteIds groups them,
   * leaving out the ones `leaveOut` names. A bulk delete asked to keep each site's newest asks this
   * as it reaches each backup: the newest may have been deleted since it was counted. With
   * `copiedTo`, the newest of those with a complete copy at that destination: what the remote
   * retention leaves there.
   */
  isNewestOfItsSite(row: BackupRow, leaveOut: ReadonlySet<number>, copiedTo?: number): boolean {
    if (row.status !== 'complete') return false;
    const newest = this.db
      .select({ id: backups.id })
      .from(backups)
      .where(
        and(
          eq(backups.siteSlug, row.siteSlug),
          row.siteId === null ? isNull(backups.siteId) : eq(backups.siteId, row.siteId),
          eq(backups.status, 'complete'),
          leaveOut.size > 0 ? notInArray(backups.id, [...leaveOut]) : undefined,
          copiedTo === undefined
            ? undefined
            : sql`exists (select 1 from ${backupCopies} where ${backupCopies.backupId} = ${backups.id} and ${backupCopies.destinationId} = ${copiedTo} and ${backupCopies.status} = 'complete')`,
        ),
      )
      .orderBy(desc(backups.createdAt), desc(backups.id))
      .limit(1)
      .get();
    return newest?.id === row.id;
  }

  /**
   * Keep this backup's files on its server, whatever retention says, for LOOK_HOLD_MS from now: it does
   * not match a copy of it, and a person is to compare the two (the job that found it says how).
   * Leaving the server once copied waits as well. Deleting it by hand still works.
   */
  holdForLook(backupId: number): void {
    this.db.update(backups).set({ heldUntil: Date.now() + LOOK_HOLD_MS }).where(eq(backups.id, backupId)).run();
  }

  /** Whether holdForLook keeps this backup's files on its server now. */
  isHeld(row: Pick<BackupRow, 'heldUntil'>, now = Date.now()): boolean {
    return row.heldUntil !== null && row.heldUntil > now;
  }

  /**
   * Whether this backup was brought back with Fetch back within FETCHED_STAYS_MS. Somebody fetched
   * it on purpose, to restore or download it, and retention would otherwise take its files again
   * the next night - or, with the fetch done halfway through a run, within the minute.
   */
  fetchedLately(backupId: number): boolean {
    const fetches = this.db
      .select({ payload: jobs.payload })
      .from(jobs)
      // A recovery fetches the backup it comes back from too, and somebody may want it again soon.
      .where(and(inArray(jobs.type, ['backup.fetch', 'site.recover']), eq(jobs.status, 'succeeded'), gte(jobs.finishedAt, Date.now() - FETCHED_STAYS_MS)))
      .all();
    return fetches.some((job) => {
      try {
        return (JSON.parse(job.payload) as { backupId?: unknown }).backupId === backupId;
      } catch {
        return false; // not a payload this version wrote: nothing to hold back
      }
    });
  }

  /**
   * Retention's part in one backup past it: deleted, or - with a complete offsite copy - its local
   * files removed, the row staying as offsite-only. Null when it is left for the next run.
   * `uncopiedOnly`: one with a complete copy is left as it is, for the compare to take its files.
   */
  private async retire(listed: BackupRow, opts: { uncopiedOnly?: boolean } = {}): Promise<'deleted' | 'offsiteOnly' | null> {
    // Everything here is read as each backup is reached, not once for the run: taking the ones
    // before it took a while, and a backup deleted, fetched back or on its way out meanwhile
    // changes what may be taken.
    const row = this.db.select().from(backups).where(eq(backups.id, listed.id)).get();
    if (!row) return null; // deleted meanwhile
    // It does not match a copy of it, and a person is to compare the two: both stay as they are.
    if (this.isHeld(row)) return null;
    const away = this.goingAway();
    if (away.has(row.id)) return null; // its deletion is under way, or queued: it is that one's
    // The newest backup its site has left stays, whatever went meanwhile.
    if (this.isNewestOfItsSite(row, away)) return null;
    const copies = this.copiesOf(row.id);
    const copied = copies.some((c) => c.status === 'complete');
    if (row.filesPresent === 0 && copied) return null; // offsite-only already
    if (copied && opts.uncopiedOnly) return null; // OffsiteService.removeLocalOnceCopied compares a copy first
    if (row.filesPresent === 1 && this.fetchedLately(row.id)) return null;
    if (this.activeJobFor(row)) return null; // a restore/move/backup of this site is in flight; next run
    if (row.filesPresent === 1 && this.isBeingRead(row.id)) return null; // a download is streaming it
    if (this.relocationJobFor(row)) return null; // its files may be on their way to a new location
    // An upload that has not happened yet - or a failed one still to be retried - would lose its
    // source. Skipping costs a night of retention; not skipping costs the offsite copy entirely.
    if (copies.some(copyOnItsWay)) return null;
    try {
      if (copied) {
        await this.removeLocalFiles(row);
        // Copies that gave up - or that a tick made while the files were removed - have nothing left
        // to upload from now, and would wait or be alerted about for good: dropped, as Delete with
        // "Keep the remote copies" drops them.
        this.dropIncompleteCopies(row.id);
        return 'offsiteOnly';
      }
      await this.whileRemoving(row.id, () => this.deleteBackup(row));
      return 'deleted';
    } catch {
      // Owning server unreachable - keep the row so the files aren't orphaned silently.
      return null;
    }
  }

  /** Copy rows of this backup that never completed; how many. Its files are gone: nothing is left to upload. */
  dropIncompleteCopies(backupId: number): number {
    return this.db
      .delete(backupCopies)
      .where(and(eq(backupCopies.backupId, backupId), ne(backupCopies.status, 'complete')))
      .returning()
      .all().length;
  }

  /** Downloads streaming a backup's files right now, by backup id, with how many of each. */
  private readonly reading = new Map<number, number>();

  /**
   * Counts a download of this backup's files until the function it returns is called, so that
   * retention does not remove them halfway: tar would end the archive early, and the browser would
   * keep what it got as if it were whole.
   */
  startReading(id: number): () => void {
    this.reading.set(id, (this.reading.get(id) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const left = (this.reading.get(id) ?? 1) - 1;
      if (left > 0) this.reading.set(id, left);
      else this.reading.delete(id);
    };
  }

  isBeingRead(id: number): boolean {
    return this.reading.has(id);
  }

  /**
   * The directory this row owns, proven to be `<root>/<slug>/<timestamp>` under a root that
   * is itself a legal backup location, before anything recursive happens to it.
   *
   * This used to re-derive the path under the one hard-coded root, which was only a real
   * guarantee while there was exactly one. With roots per server the check is against the
   * root the row was written under - which is why `root_path` is stored rather than looked
   * up: moving a server's location must not turn old rows into paths that fail the test.
   */
  backupDir(row: BackupRow): string {
    const root = this.rootOf(row);
    const problem = backupRootProblem(root, this.config.srvRoot);
    if (problem) {
      throw new Error(
        `Refusing to touch the files of backup #${row.id}: its recorded location ${root} is not a valid backup root (${problem})`,
      );
    }
    const expected = safeJoin(root, row.siteSlug, path.basename(row.path));
    if (expected !== path.resolve(row.path)) {
      throw new Error(
        `Refusing to delete backup #${row.id}: ${row.path} is not <root>/<site>/<timestamp> under ${root}`,
      );
    }
    return expected;
  }

  /**
   * rm -rf the backup's files, keeping the row (it may still exist offsite). Not while another
   * backup keeps its own files in the same folder: a backup that failed had its folder removed
   * there and then, and one taken in the same second can have claimed the same name since - the
   * files in it are that one's. A failed backup, or one whose files are gone, holds nothing
   * there: a folder left to one of those would be left for good.
   */
  async removeLocalFiles(row: BackupRow): Promise<void> {
    if (row.filesPresent === 0) return;
    // Marked before the first await: a download asking meanwhile is refused (isLosingFiles) rather
    // than streaming a folder on its way out.
    this.losing.set(row.id, (this.losing.get(row.id) ?? 0) + 1);
    try {
      await this.removeFilesNow(row);
    } finally {
      const left = (this.losing.get(row.id) ?? 1) - 1;
      if (left > 0) this.losing.set(row.id, left);
      else this.losing.delete(row.id);
    }
  }

  /** Backups whose files are being removed right now, by id, with how many removals of each. */
  private readonly losing = new Map<number, number>();

  /** Whether this backup's files are being removed from its server right now. */
  isLosingFiles(id: number): boolean {
    return this.losing.has(id);
  }

  private async removeFilesNow(row: BackupRow): Promise<void> {
    const owner = this.db
      .select({ id: backups.id })
      .from(backups)
      .where(
        and(
          eq(backups.serverId, row.serverId),
          eq(backups.path, row.path),
          ne(backups.id, row.id),
          eq(backups.filesPresent, 1),
          inArray(backups.status, ['complete', 'creating']),
        ),
      )
      .get();
    if (!owner) await this.handleForBackup(row).files.rm(this.backupDir(row));
    this.db.update(backups).set({ filesPresent: 0, sizeBytes: row.sizeBytes }).where(eq(backups.id, row.id)).run();
  }

  /**
   * Remove the files and the row. Offsite copies are purged by the caller first (see
   * OffsiteService.purgeCopies); the copy rows themselves cascade away with the backup.
   */
  async deleteBackup(row: BackupRow): Promise<void> {
    await this.removeLocalFiles(row);
    this.db.delete(backups).where(eq(backups.id, row.id)).run();
  }

  /**
   * Bring `files_present` in line with what is on the server's disk, for the backups that have a
   * complete offsite copy. One whose folder is gone - a reinstalled server, a panel database
   * restored onto a new machine - reads as remote only, so Fetch back offers its copy. One at 0
   * whose folder is back, with its `sha256sums` and `manifest.json`, reads as present again.
   *
   * A backup with no copy is never flipped: retention drops a row at 0 that has no copy
   * (OffsiteService.dropEmptyBackups), and an empty mount point looks exactly like a lost disk.
   * Rows under a backup root that is not there at all are left alone too. Either way it is in
   * `missing`, with every other backup listed as present whose folder is not there: a recovery
   * can't take its files from this server. A folder without its `sha256sums` is not there either:
   * Docker makes an empty one where something mounts a folder that is missing. A site folder that
   * can't be listed says nothing about the backups in it. Throws only when the server can't be
   * asked. `slugs` narrows it to those sites'.
   */
  async checkFiles(serverId: number, opts: { slugs?: string[] } = {}): Promise<{ gone: number; back: number; missing: Set<number> }> {
    const h = this.servers.handleFor(serverId);
    const missing = new Set<number>();
    if (opts.slugs?.length === 0) return { gone: 0, back: 0, missing };
    const rows = this.db
      .select()
      .from(backups)
      .where(
        and(
          eq(backups.serverId, serverId),
          eq(backups.status, 'complete'),
          ...(opts.slugs ? [inArray(backups.siteSlug, opts.slugs)] : []),
        ),
      )
      .all();
    if (rows.length === 0) return { gone: 0, back: 0, missing };
    const copied = new Set(
      this.db
        .select({ backupId: backupCopies.backupId })
        .from(backupCopies)
        .where(and(inArray(backupCopies.backupId, rows.map((r) => r.id)), eq(backupCopies.status, 'complete')))
        .all()
        .map((c) => c.backupId),
    );
    const roots = new Map<string, boolean>();
    // One listing per site folder rather than one question per backup: over SSH each is a round trip.
    // tree answers nothing for a folder that is not there; null here is one it could not list.
    const listings = new Map<string, Set<string> | null>();
    const listed = async (folder: string): Promise<Set<string> | null> => {
      if (!listings.has(folder)) listings.set(folder, await h.files.tree(folder).then((t) => new Set(t.files.keys()), () => null));
      return listings.get(folder)!;
    };
    let gone = 0;
    let back = 0;
    for (const row of rows) {
      const copy = copied.has(row.id);
      if (!copy && row.filesPresent !== 1) continue;
      const root = this.rootOf(row);
      let rootThere = roots.get(root);
      if (rootThere === undefined) {
        rootThere = await h.files.exists(root);
        roots.set(root, rootThere);
      }
      if (!rootThere) {
        if (row.filesPresent === 1) missing.add(row.id);
        continue;
      }
      const listing = await listed(path.dirname(row.path));
      if (listing === null) continue;
      const base = path.basename(row.path);
      const there = listing.has(`${base}/sha256sums`);
      if (row.filesPresent === 1) {
        if (there) continue;
        missing.add(row.id);
        if (!copy) continue;
        gone += this.db
          .update(backups)
          .set({ filesPresent: 0 })
          .where(and(eq(backups.id, row.id), eq(backups.filesPresent, 1)))
          .run().changes;
      } else {
        if (!there || !listing.has(`${base}/manifest.json`)) continue;
        back += this.db
          .update(backups)
          .set({ filesPresent: 1 })
          .where(and(eq(backups.id, row.id), eq(backups.filesPresent, 0)))
          .run().changes;
      }
    }
    return { gone, back, missing };
  }

  /**
   * GC wordpress.pre-restore-* (and a container app's app.pre-restore-*) safety copies older than 24h, on every reachable
   * server, and the `<slug>.pre-recover-*` folders a recovery left.
   */
  async gcSafetyCopies(): Promise<void> {
    const cutoff = Date.now() - 24 * 3600_000;
    for (const server of this.servers.listRows()) {
      let h: ServerHandle;
      try {
        h = this.servers.handleFor(server.id);
      } catch {
        continue;
      }
      const slugs = await h.files.readdir(this.config.paths.sites).catch(() => [] as string[]);
      for (const slug of slugs) {
        // What a recovery set aside and did not get to tidy (jobs/handlers/recover.ts): a folder of its own.
        if (/\.pre-recover-\d{8}-\d{6}$/.test(slug)) {
          const full = safeJoin(this.config.paths.sites, slug);
          try {
            if ((await setAsideAt(h, full, slug)) < cutoff) await h.files.rm(full);
          } catch {
            /* ignore */
          }
          continue;
        }
        const entries = await h.files.readdir(path.join(this.config.paths.sites, slug)).catch(() => [] as string[]);
        for (const entry of entries) {
          if (!entry.startsWith('wordpress.pre-restore-') && !entry.startsWith('app.pre-restore-')) continue;
          const full = safeJoin(this.config.paths.sites, slug, entry);
          try {
            if ((await setAsideAt(h, full, entry)) < cutoff) await h.files.rm(full);
          } catch {
            /* ignore */
          }
        }
      }
    }
  }
}
