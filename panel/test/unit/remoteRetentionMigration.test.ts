/**
 * Migration 0036 moves the remote copies' retention from each destination into Settings, where an
 * empty value keeps them as on the server. Upgrading must delete no copy the panel kept before: a
 * panel with a destination it prunes gets each setting whose "as on the server" would delete more.
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

const folder = fileURLToPath(new URL('../../src/db/migrations/', import.meta.url));
const journal = JSON.parse(fs.readFileSync(`${folder}meta/_journal.json`, 'utf8')) as { entries: { idx: number; tag: string }[] };
const THIS = journal.entries.findIndex((e) => e.tag === '0036_remote_backup_retention');

function apply(db: Database.Database, from: number, to: number): void {
  for (const e of journal.entries.slice(from, to + 1)) {
    for (const statement of fs.readFileSync(`${folder}${e.tag}.sql`, 'utf8').split('--> statement-breakpoint')) {
      if (statement.trim()) db.exec(statement);
    }
  }
}

/** The remote settings migration 0036 writes, after `before` set up a panel as it was. */
function upgrade(before: (db: Database.Database) => void): Record<string, unknown> {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = OFF');
  apply(db, 0, THIS - 1);
  before(db);
  apply(db, THIS, THIS);
  // Unread from now on, and still there for a panel taken back to an older version.
  expect(db.prepare('pragma table_info(backup_destinations)').all().map((c) => (c as { name: string }).name)).toContain('retention_scheduled');
  const rows = db.prepare("select key, value from settings where key like 'backup.remote%'").all() as { key: string; value: string }[];
  return Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value)]));
}

const setting = (db: Database.Database, key: string, value: unknown) =>
  db.prepare('insert into settings (key, value, updated_at) values (?, ?, 0)').run(key, JSON.stringify(value));
const destination = (db: Database.Database, name: string, kept: number, mode = 'panel') =>
  db
    .prepare(
      `insert into backup_destinations (name, provider, config, secrets, enabled, copy_types, copy_from_ts, retention_scheduled, retention_mode, encryption, created_at, updated_at)
       values (?, 's3', '{}', '{}', 1, '[]', 0, ?, ?, 'none', 0, 0)`,
    )
    .run(name, kept, mode);
const panel = (db: Database.Database, retention: number, siteDays: number, panelDays: number) => {
  setting(db, 'backup.retention', retention);
  setting(db, 'backup.keepDays', siteDays);
  setting(db, 'backup.panelKeepDays', panelDays);
};

describe('migration 0036: the remote copies keep what they had', () => {
  it('sets nothing without a destination the panel prunes', () => {
    expect(upgrade((db) => panel(db, 10, 30, 90))).toEqual({});
    expect(upgrade((db) => (panel(db, 10, 30, 90), destination(db, 'locked', 30, 'external')))).toEqual({});
  });

  it("sets the old count and no keep period where the server's would delete copies", () => {
    expect(upgrade((db) => (panel(db, 10, 14, 0), destination(db, 'bucket', 30)))).toEqual({
      'backup.remoteRetention': 30,
      'backup.remoteKeepDays': 0,
    });
    // Two destinations: the one keeping more wins, and 0 kept every one.
    expect(upgrade((db) => (panel(db, 10, 0, 30), destination(db, 'a', 0), destination(db, 'b', 40)))).toEqual({
      'backup.remoteRetention': 0,
      'backup.remotePanelKeepDays': 0,
    });
  });

  it("sets the count even where it is the server's: a set count is of each destination's own copies", () => {
    // Left empty, the server's ranking of the site's backups would take the copies of one that missed some.
    expect(upgrade((db) => (panel(db, 10, 0, 0), destination(db, 'bucket', 10)))).toEqual({ 'backup.remoteRetention': 10 });
  });

  it("sets no keep period for the copies when a site's own would delete them", () => {
    const upgraded = upgrade((db) => {
      panel(db, 10, 0, 0);
      destination(db, 'bucket', 10);
      db.prepare(
        `insert into sites (slug, server_id, title, domains, dev_hostname, php_version, status, db_name, db_user, db_password, container_name, created_at, updated_at, backup_keep_days)
         values ('shop', 1, 'Shop', '[]', 'shop.test', '8.3', 'running', 'd', 'u', 'p', 'c', 0, 0, 7)`,
      ).run();
    });
    expect(upgraded).toEqual({ 'backup.remoteRetention': 10, 'backup.remoteKeepDays': 0 });
  });
});
