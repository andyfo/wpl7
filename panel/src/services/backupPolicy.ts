// @docs backups/overview, backups/offsite, backups/delete-old, panel/settings
/**
 * How a site's scheduled backups are kept: what Settings -> Backups says for every site, or what the
 * site says itself, on its Backups tab. One place reads both, so the server's retention
 * (BackupService.prune), the remote one (OffsiteService.applyRetention), leaving the server
 * (OffsiteService.removeLocalOnceCopied) and the forms that refuse what cannot be kept agree.
 */
import { eq, inArray, isNotNull, isNull, notInArray, or, sql, type SQL } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { backups, sites, type BackupRow, type SiteRow } from '../db/schema.js';
import type { SettingsService } from './settings.js';

export interface BackupCounts {
  /** Kept on the server, the newest; 0 = none: each leaves it once copied. */
  server: number;
  /** Copies kept at each destination the panel prunes; 0 = every one. */
  remote: number;
  /**
   * `remote` is "as on the server" - neither the site nor Settings gives one of its own: the copies
   * of the site's newest `server` backups stay, as the server ranks them. Otherwise each destination
   * keeps its own newest `remote` copies.
   */
  remoteIsServers: boolean;
  /** Whether its backups are copied to the remote destinations at all: false where the site says none. */
  copied: boolean;
}

/** A site's own values, as its row holds them: NULL follows Settings. */
export type OwnCounts = Pick<SiteRow, 'backupRetention' | 'remoteBackupRetention' | 'offsiteEnabled'>;

const OWN = {
  backupRetention: sites.backupRetention,
  remoteBackupRetention: sites.remoteBackupRetention,
  offsiteEnabled: sites.offsiteEnabled,
};

/** What Settings -> Backups says for every site: the count on the server, and the remote one (null = as on the server). */
export interface BackupDefaults {
  server: number;
  remote: number | null;
}

export function defaultsOf(settings: SettingsService): BackupDefaults {
  return { server: settings.backupCountOnServer(), remote: settings.get('remoteBackupRetention') ?? null };
}

/** The counts a site with these own values goes by, under these defaults; none (undefined) = the defaults alone. */
export function resolveCounts(defaults: BackupDefaults, own: OwnCounts | null | undefined): BackupCounts {
  const server = own?.backupRetention ?? defaults.server;
  const remote = own?.remoteBackupRetention ?? defaults.remote;
  return { server, remote: remote ?? server, remoteIsServers: remote === null, copied: own ? own.offsiteEnabled !== 0 : true };
}

/** The counts a site with these own values goes by, as Settings stands. */
export function countsOf(settings: SettingsService, own: OwnCounts | null | undefined): BackupCounts {
  return resolveCounts(defaultsOf(settings), own);
}

/** Every site's own values, by slug: what a change to the defaults has to be checked against. */
export function everySitesOwnCounts(db: Db): (OwnCounts & { slug: string })[] {
  return db.select({ slug: sites.slug, ...OWN }).from(sites).orderBy(sites.slug).all();
}

/** The counts one backup goes by: its site's, by site id - a deleted site's backups follow Settings - or Settings'. */
export function countsForBackup(db: Db, settings: SettingsService, row: Pick<BackupRow, 'siteId'>): BackupCounts {
  if (row.siteId === null) return countsOf(settings, null);
  return countsOf(settings, db.select(OWN).from(sites).where(eq(sites.id, row.siteId)).get());
}

/**
 * The backups that may leave their server, as a condition on `backups`: those of the sites that keep
 * none there - their own 0, or Settings' 0 where they have no count of their own, deleted sites'
 * included. Null when none may.
 */
export function leavingBackups(db: Db, settings: SettingsService): SQL | null {
  const own = db.select({ id: sites.id, n: sites.backupRetention }).from(sites).where(isNotNull(sites.backupRetention)).all();
  if (settings.backupCountOnServer() === 0) {
    const keeping = own.filter((s) => s.n !== 0).map((s) => s.id);
    return keeping.length === 0 ? sql`1 = 1` : or(isNull(backups.siteId), notInArray(backups.siteId, keeping))!;
  }
  const leaving = own.filter((s) => s.n === 0).map((s) => s.id);
  return leaving.length === 0 ? null : inArray(backups.siteId, leaving);
}

/**
 * Why these counts cannot be kept, or null. None on the server takes somewhere else to keep the
 * backups - a destination that copies them, `copying` (OffsiteService.copiesScheduledBackups) - and
 * a number there: "as on the server" would be none too.
 */
export function countsProblem(counts: BackupCounts, copying: boolean): string | null {
  if (counts.server !== 0) return null;
  if (!counts.copied) return 'its backups are not copied, so it needs a count on the server';
  if (!copying) return 'keeping none on the server needs a remote destination that copies scheduled backups';
  if (counts.remoteIsServers) return 'with none on the server, the remote copies need a number';
  return null;
}

const same = (a: BackupCounts, b: BackupCounts) =>
  a.server === b.server && a.remote === b.remote && a.remoteIsServers === b.remoteIsServers && a.copied === b.copied;

/**
 * Why a change from `before` to `after` may not be made, or null: only a change that leaves the
 * counts other than they were, and cannot be kept. A site already short of what it needs - its
 * destination removed since - blocks nothing that does not touch its counts.
 */
export function changeProblem(before: BackupCounts, after: BackupCounts, copying: boolean): string | null {
  if (same(before, after)) return null;
  return countsProblem(after, copying);
}
