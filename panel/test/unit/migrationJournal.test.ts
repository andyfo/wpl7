/**
 * The migration journal Drizzle runs from. Its migrator applies only the migrations stamped later
 * (`when`) than the last one a database ran: a migration renumbered at a merge but left with its
 * older stamp would be skipped, without an error, by every panel that ran the one before it.
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const folder = fileURLToPath(new URL('../../src/db/migrations/', import.meta.url));
const journal = JSON.parse(fs.readFileSync(`${folder}meta/_journal.json`, 'utf8')) as {
  entries: { idx: number; when: number; tag: string }[];
};

describe('the migration journal', () => {
  it('numbers the migrations in order, each with its file', () => {
    expect(journal.entries.map((e) => e.idx)).toEqual(journal.entries.map((_, i) => i));
    for (const e of journal.entries) {
      expect(e.tag.startsWith(String(e.idx).padStart(4, '0') + '_'), e.tag).toBe(true);
      expect(fs.existsSync(`${folder}${e.tag}.sql`), e.tag).toBe(true);
    }
    const files = fs.readdirSync(folder).filter((f) => f.endsWith('.sql'));
    expect(files.length).toBe(journal.entries.length);
  });

  it('stamps each migration later than the one before it', () => {
    const late = journal.entries.filter((e, i) => i > 0 && e.when <= journal.entries[i - 1]!.when).map((e) => e.tag);
    expect(late, 'regenerate these, or give them a later "when"').toEqual([]);
  });
});
