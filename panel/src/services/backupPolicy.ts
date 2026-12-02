// @docs backups/overview, backups/offsite, backups/delete-old, panel/settings
/**
 * How a site's scheduled backups are kept: what Settings -> Backups says for every site, or what the
 * site says itself, on its Backups tab. One place reads both, so the server's retention
 * (BackupService.prune), the remote one (OffsiteService.applyRetention), leaving the server
 * (OffsiteService.removeLocalOnceCopied) and the forms that refuse what cannot be kept agree.
 */
import { eq, sql } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { sites, type BackupRow, type SiteRow } from '../db/schema.js';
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

/**
 * The counts a slug's backups go by, as the server ranks them by slug: the live site's, or Settings'
 * for a slug no site has - a deleted site's, the panel's own.
 */
export function countsForSlug(db: Db, settings: SettingsService, slug: string): BackupCounts {
  return countsOf(settings, db.select(OWN).from(sites).where(eq(sites.slug, slug)).get());
}

/** The counts one backup goes by: its site's, by site id - a deleted site's backups follow Settings - or Settings'. */
export function countsForBackup(db: Db, settings: SettingsService, row: Pick<BackupRow, 'siteId'>): BackupCounts {
  if (row.siteId === null) return countsOf(settings, null);
  return countsOf(settings, db.select(OWN).from(sites).where(eq(sites.id, row.siteId)).get());
}

/** Whether any backup at all may leave its server: Settings keep none there, or a site does. */
export function anyLeavesServer(db: Db, settings: SettingsService): boolean {
  if (settings.backupCountOnServer() === 0) return true;
  return db.select({ n: sql<number>`count(*)` }).from(sites).where(eq(sites.backupRetention, 0)).get()!.n > 0;
}

/**
 * Why these counts cannot be kept, or null. None on the server takes somewhere else to keep the
 * backups, and a number there: "as on the server" would be none too.
 */
export function countsProblem(counts: BackupCounts, destinations: boolean): string | null {
  if (counts.server !== 0) return null;
  if (!counts.copied) return 'its backups are not copied, so it needs a count on the server';
  if (!destinations) return 'keeping none on the server needs a remote destination';
  if (counts.remoteIsServers) return 'with none on the server, the remote copies need a number';
  return null;
}
