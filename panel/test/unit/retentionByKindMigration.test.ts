/**
 * Migration 0038 takes "Keep backups on the server too" away: a count of 0 on the server does its
 * work now. A panel that had the switch off has to go on as it did, deleting nothing more: its count
 * goes to 0, and a remote count "as on the server" gets the old count, which it was.
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

const folder = fileURLToPath(new URL('../../src/db/migrations/', import.meta.url));
const journal = JSON.parse(fs.readFileSync(`${folder}meta/_journal.json`, 'utf8')) as { entries: { idx: number; tag: string }[] };
const THIS = journal.entries.findIndex((e) => e.tag === '0038_retention_by_kind');

function apply(db: Database.Database, from: number, to: number): void {
  for (const e of journal.entries.slice(from, to + 1)) {
    for (const statement of fs.readFileSync(`${folder}${e.tag}.sql`, 'utf8').split('--> statement-breakpoint')) {
      if (statement.trim()) db.exec(statement);
    }
  }
}

/** The backup settings after migration 0038, once `before` set up a panel as it was. */
function upgrade(before: (db: Database.Database) => void): Record<string, unknown> {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = OFF');
  apply(db, 0, THIS - 1);
  before(db);
  apply(db, THIS, THIS);
  const rows = db.prepare("select key, value from settings where key like 'backup.%'").all() as { key: string; value: string }[];
  return Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value)]));
}

const setting = (db: Database.Database, key: string, value: unknown) =>
  db.prepare('insert into settings (key, value, updated_at) values (?, ?, 0)').run(key, JSON.stringify(value));
const destination = (db: Database.Database) =>
  db
    .prepare(
      `insert into backup_destinations (name, provider, config, secrets, enabled, copy_types, copy_from_ts, retention_scheduled, retention_mode, encryption, created_at, updated_at)
       values ('bucket', 's3', '{}', '{}', 1, '[]', 0, 30, 'panel', 'none', 0, 0)`,
    )
    .run();
/** A panel as 0.6 left it: the switch, the count, the remote count, and both panel keep periods. */
const panel = (db: Database.Database, keepLocal: boolean, retention: number, remote: number | null) => {
  setting(db, 'backup.keepLocal', keepLocal);
  setting(db, 'backup.retention', retention);
  setting(db, 'backup.keepDays', 14);
  setting(db, 'backup.panelKeepDays', 30);
  setting(db, 'backup.remoteRetention', remote);
  setting(db, 'backup.remoteKeepDays', null);
  setting(db, 'backup.remotePanelKeepDays', null);
};

describe('migration 0038: none on the server is a count of 0', () => {
  it('keeps none on the server where the switch was off, the remote count what "as on the server" was', () => {
    expect(upgrade((db) => (panel(db, false, 5, null), destination(db)))).toEqual({
      'backup.retention': 0,
      'backup.remoteRetention': 5,
      'backup.keepDays': 14,
      'backup.remoteKeepDays': null,
    });
    // A remote count of its own stays as it was, or 0, every one.
    expect(upgrade((db) => (panel(db, false, 5, 30), destination(db)))).toMatchObject({ 'backup.retention': 0, 'backup.remoteRetention': 30 });
    expect(upgrade((db) => (panel(db, false, 5, 0), destination(db)))).toMatchObject({ 'backup.retention': 0, 'backup.remoteRetention': 0 });
  });

  it('raises a remote count below the old count to it: the backups not copied were kept by the old count', () => {
    expect(upgrade((db) => (panel(db, false, 10, 3), destination(db)))).toMatchObject({ 'backup.retention': 0, 'backup.remoteRetention': 10 });
  });

  it('reads a count below 1 as the 10 it was, not as none on the server', () => {
    expect(upgrade((db) => panel(db, true, 0, null))).toMatchObject({ 'backup.retention': 10 });
    expect(upgrade((db) => (panel(db, false, 0, null), destination(db)))).toMatchObject({ 'backup.retention': 0, 'backup.remoteRetention': 10 });
  });

  it('changes no count where the switch was on, or where nothing was copied to leave', () => {
    const kept = { 'backup.retention': 5, 'backup.remoteRetention': null, 'backup.keepDays': 14, 'backup.remoteKeepDays': null };
    expect(upgrade((db) => (panel(db, true, 5, null), destination(db)))).toEqual(kept);
    // Off without a destination: nothing was copied, so the server kept its 5.
    expect(upgrade((db) => panel(db, false, 5, null))).toEqual(kept);
  });

  it('takes the server count the panel ran on when it was never set', () => {
    expect(upgrade((db) => (setting(db, 'backup.keepLocal', false), destination(db)))).toEqual({
      'backup.retention': 0,
      'backup.remoteRetention': 10,
    });
  });

  it('does nothing on a new panel', () => {
    expect(upgrade(() => undefined)).toEqual({});
  });
});
