import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { CopyRecords } from '../../src/services/copyRecord.js';
import { failNextRead } from '../failReads.js';

/** The record of what a site's copy holds, and the logs of the runs that change it (services/copyRecord.ts). */

function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'copy-record-'));
  return { r: new CopyRecords(dir), log: path.join(dir, '1.run.gz'), record: path.join(dir, '1.record.gz') };
}

const files = async (r: CopyRecords) => Object.fromEntries([...((await r.read(1))?.files ?? [])].sort(([a], [b]) => a.localeCompare(b)));

/** A record of three files, vouched for by a run whose listing began at 1000. */
async function threeFiles(r: CopyRecords) {
  await r.reset(1, 'copy-a');
  r.begin(1, 'run-1', 1000, 'copy-a');
  r.vouch(1, [
    ['a', 1, 500],
    ['b', 2, 500],
    ['c', 3, 500],
  ]);
  r.finish(1);
  await r.settle(1);
}

describe('the record of a copy', () => {
  it('is what a run that saw every file vouched for, each file with the time its listing began', async () => {
    const { r } = fresh();
    await threeFiles(r);
    r.begin(1, 'run-2', 2000, 'copy-a');
    r.vouch(1, [['a', 1, 500]]);
    r.finish(1);
    await r.settle(1);
    expect(await files(r)).toEqual({ a: { s: 1, m: 500, t: 2000 } });
  });

  it('keeps for a stopped run the files it did not touch, with their own times, and gives those it vouched for its own', async () => {
    const { r } = fresh();
    await threeFiles(r);
    r.begin(1, 'run-2', 2000, 'copy-a');
    r.touch(1, ['a', 'b']);
    r.vouch(1, [['a', 1, 600]]);
    await r.settle(1);
    expect(await files(r)).toEqual({ a: { s: 1, m: 600, t: 2000 }, c: { s: 3, m: 500, t: 1000 } });
  });

  it('settles the same log twice to the same record: a panel stopped before it removed the log', async () => {
    const { r, log } = fresh();
    await threeFiles(r);
    r.begin(1, 'run-2', 2000, 'copy-a');
    r.touch(1, ['b']);
    r.vouch(1, [['d', 4, 600]]);
    const kept = fs.readFileSync(log);
    await r.settle(1);
    const once = await files(r);
    fs.writeFileSync(log, kept);
    expect(await files(r)).toEqual(once);
    expect(once).toEqual({ a: { s: 1, m: 500, t: 1000 }, c: { s: 3, m: 500, t: 1000 }, d: { s: 4, m: 600, t: 2000 } });
  });

  it('reads the log of a run the panel stopped in the middle of writing it, as far as it goes', async () => {
    const { r, log } = fresh();
    await r.reset(1, 'copy-a');
    r.begin(1, 'run-1', 1000, 'copy-a');
    r.vouch(1, [['a', 1, 500]]);
    r.vouch(1, [['b', 2, 500]]);
    fs.truncateSync(log, fs.statSync(log).size - 12);
    // read() settles a log left behind.
    expect(Object.keys(await files(r))).toEqual(['a']);
    expect(fs.existsSync(log)).toBe(false);
  });

  it('vouches for no file a log names when the log cannot say which run it was', async () => {
    const { r } = fresh();
    await threeFiles(r);
    // A log without its first line: which run, and from when, is not known.
    r.touch(1, ['b']);
    r.vouch(1, [['b', 2, 500]]);
    await r.settle(1);
    expect(Object.keys(await files(r))).toEqual(['a', 'c']);
  });

  it('takes nothing from the log of a copy that was started over since', async () => {
    const { r } = fresh();
    await threeFiles(r);
    r.begin(1, 'run-2', 2000, 'copy-b');
    r.touch(1, ['a']);
    r.vouch(1, [['d', 4, 600]]);
    r.finish(1);
    await r.settle(1);
    expect(Object.keys(await files(r))).toEqual(['a', 'b', 'c']);
  });

  it('fails a read the disk does not answer, and has the record for the next one', async () => {
    const { r } = fresh();
    await threeFiles(r);
    const failing = failNextRead('1.record.gz');
    try {
      await expect(r.read(1)).rejects.toThrow(/could not read its record.*EIO/);
    } finally {
      failing.mockRestore();
    }
    expect(Object.keys(await files(r))).toEqual(['a', 'b', 'c']);
  });

  it('leaves the log of a run and the record as they were when the log cannot be read for a moment', async () => {
    const { r, log } = fresh();
    await threeFiles(r);
    r.begin(1, 'run-2', 2000, 'copy-a');
    r.touch(1, ['b']);
    const failing = failNextRead('1.run.gz');
    try {
      await expect(r.read(1)).rejects.toThrow(/EIO/);
    } finally {
      failing.mockRestore();
    }
    expect(fs.existsSync(log)).toBe(true);
    // Settled on the next read: b was touched and not vouched for.
    expect(Object.keys(await files(r))).toEqual(['a', 'c']);
  });

  it('takes a record that does not unpack, or does not read as one, for none: the copy starts over', async () => {
    const { r, record } = fresh();
    await threeFiles(r);
    fs.writeFileSync(record, 'not gzip');
    expect(await r.read(1)).toBeNull();
    await threeFiles(r);
    fs.writeFileSync(record, zlib.gzipSync('{"copy":"copy-a","applied":"run-1"}\n["a",1]\n'));
    expect(await r.read(1)).toBeNull();
  });

  it('drops the record, and the log, when a line of the log is something no run writes: the next read goes on', async () => {
    for (const odd of ['null', '["x"]', '42']) {
      const { r, log } = fresh();
      await threeFiles(r);
      r.begin(1, 'run-2', 2000, 'copy-a');
      r.touch(1, ['b']);
      fs.appendFileSync(log, zlib.gzipSync(`${odd}\n`));
      expect(await r.read(1), odd).toBeNull();
      expect(fs.existsSync(log), odd).toBe(false);
      expect(await r.read(1), odd).toBeNull();
    }
  });

  it('drops the record when a log does not unpack: nothing says which files the run touched', async () => {
    const { r, log } = fresh();
    await threeFiles(r);
    fs.writeFileSync(log, 'not gzip');
    expect(await r.read(1)).toBeNull();
  });
});
