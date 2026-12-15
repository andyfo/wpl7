import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CopyRecords } from '../../src/services/copyRecord.js';

/** The record of what a site's copy holds, and the logs of the runs that change it (services/copyRecord.ts). */

const fresh = () => new CopyRecords(fs.mkdtempSync(path.join(os.tmpdir(), 'copy-record-')));
const names = (r: CopyRecords) => [...(r.read(1)?.files.keys() ?? [])].sort();

/** A record of ten files, from a run whose listing began at 1000. */
function tenFiles(r: CopyRecords) {
  r.begin(1, 1000, null);
  r.vouch(1, Array.from({ length: 10 }, (_, i) => [`f${i}`, i, 500] as [string, number, number]));
  r.finish(1);
  r.settle(1);
}

describe('the record of a copy', () => {
  it('is the run that saw every file, from when its listing began', () => {
    const r = fresh();
    tenFiles(r);
    r.begin(1, 2000, 1000);
    r.vouch(1, [['f0', 0, 500]]);
    r.finish(1);
    r.settle(1);
    expect(r.read(1)).toEqual({ at: 2000, files: new Map([['f0', { s: 0, m: 500 }]]) });
  });

  it('is the run that stopped after seeing nine files in ten of it, without the rest', () => {
    const r = fresh();
    tenFiles(r);
    r.begin(1, 2000, 1000);
    r.vouch(1, Array.from({ length: 8 }, (_, i) => [`f${i}`, i, 500] as [string, number, number]));
    r.touch(1, ['f8']);
    r.settle(1);
    expect(r.read(1)!.at).toBe(2000);
    expect(names(r)).toEqual(['f0', 'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7']);
  });

  it('keeps its time for a run that stopped early, without the files the run touched', () => {
    const r = fresh();
    tenFiles(r);
    r.begin(1, 2000, 1000);
    r.vouch(1, [['f0', 0, 600]]);
    r.touch(1, ['f1', 'new']);
    r.settle(1);
    const record = r.read(1)!;
    expect(record.at).toBe(1000);
    expect(record.files.get('f0')).toEqual({ s: 0, m: 600 });
    expect(record.files.has('f1')).toBe(false);
    expect(record.files.size).toBe(9);
  });

  it('reads the log of a run the panel stopped in the middle of writing it, as far as it goes', () => {
    const r = fresh();
    r.begin(1, 1000, null);
    r.vouch(1, [['a', 1, 500]]);
    r.vouch(1, [['b', 2, 500]]);
    const log = path.join((r as unknown as { dir: string }).dir, '1.run.gz');
    fs.truncateSync(log, fs.statSync(log).size - 12);
    // read() settles a log left behind.
    expect(names(r)).toEqual(['a']);
    expect(fs.existsSync(log)).toBe(false);
  });

  it('vouches for nothing after a log that cannot be placed', () => {
    const r = fresh();
    tenFiles(r);
    // Begun from another record than the one there.
    r.begin(1, 2000, 999);
    r.vouch(1, [['f0', 0, 500]]);
    r.settle(1);
    expect(r.read(1)).toBeNull();
    // Without its start: written after the record was dropped in the middle of a run.
    tenFiles(r);
    r.begin(1, 2000, 1000);
    r.drop(1);
    r.vouch(1, [['f0', 0, 500]]);
    expect(r.read(1)).toBeNull();
  });
});
