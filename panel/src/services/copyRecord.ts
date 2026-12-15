// @docs backups/overview, reference/architecture, sites/external
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

/**
 * What the copy of a site hosted elsewhere holds that its next backup can build on
 * (services/externalBackup.ts), kept on the panel's disk by site id.
 *
 * The record vouches for files. Each holds in the copy what the site's file held at the record's
 * time (`at`, by the site's clock) or later, with the size and the modification time it was
 * written with. A file the site has not changed since a little before then, by its modification
 * and change times, is not copied again. Only positive evidence puts a file in the record: it was
 * read whole and tar has its batch on disk, or it was found unchanged. A file with the right size
 * and time in the copy proves nothing: one cut off by a stopped run, or filled out with zeros where
 * a part did not come back, has them too.
 *
 * A run keeps a log of its own as it goes: the files it is about to write, and the files it vouches
 * for. When the run ends, or the next one begins after a crash, the log is settled into the record.
 * A run that saw all, or nearly all, of the files the record had replaces it: its own files, from
 * when its listing began, so that the next run lists from then on. A run that stopped early leaves
 * the record's time as it was, without the files the run touched and with the files it vouched for.
 */

/** A file as the record vouches for it: its size and modification time (unix seconds) in the copy. */
export interface VouchedFile {
  s: number;
  m: number;
}

export interface CopyRecord {
  /** Every file in `files` holds what the site's file held at this time or later (unix seconds, the site's clock). */
  at: number;
  files: Map<string, VouchedFile>;
}

/** The share of the record's files a stopped run must have seen for its own time to become the record's. */
const COVERAGE = 0.9;

interface RunLog {
  /** When the run's listing began, and the record's time it listed from (null: none). */
  header: { run: number; from: number | null } | null;
  /** Every file the run wrote or vouched for: the record's word on any of them no longer stands. */
  seen: Set<string>;
  vouched: Map<string, VouchedFile>;
  /** The run saw every file the site listed. */
  done: boolean;
}

export class CopyRecords {
  constructor(private readonly dir: string) {}

  private file(id: number, which: 'record' | 'run'): string {
    return path.join(this.dir, `${id}.${which}.gz`);
  }

  /** The record, once a run that never ended (the panel stopped) has been settled into it. Null when there is none. */
  read(id: number): CopyRecord | null {
    this.settle(id);
    return this.readRecord(id);
  }

  /** A run begins: its listing began at `listedAt`, from the record's time `from` (null without a record). */
  begin(id: number, listedAt: number, from: number | null): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.file(id, 'run'), zlib.gzipSync(`${JSON.stringify({ run: listedAt, from })}\n`), { mode: 0o600 });
  }

  /** Files the run is about to write. */
  touch(id: number, paths: string[]): void {
    this.append(id, paths.map((p) => JSON.stringify(['t', p])));
  }

  /** Files the run vouches for, with the size and the time the copy has them with. */
  vouch(id: number, files: [string, number, number][]): void {
    this.append(id, files.map(([p, s, m]) => JSON.stringify(['v', p, s, m])));
  }

  /** The run saw every file the site listed. */
  finish(id: number): void {
    this.append(id, [JSON.stringify({ done: true })]);
  }

  /** The run's log, settled into the record, and removed. Nothing to do without one. */
  settle(id: number): void {
    let log: RunLog | null;
    try {
      log = this.readRun(id);
    } catch {
      // A log that does not unpack says nothing of what the run touched.
      log = { header: null, seen: new Set(), vouched: new Map(), done: false };
    }
    if (log === null) return;
    const before = this.readRecord(id);
    let after: CopyRecord | null;
    if (log.header === null || log.header.from !== (before?.at ?? null)) {
      // A log without its start, or one begun from another record: nothing it says can be placed,
      // and the files it touched are no longer what the record says. Nothing is vouched for.
      after = null;
    } else if (log.done || before === null || before.files.size === 0 || covered(before, log.seen) >= COVERAGE * before.files.size) {
      after = { at: log.header.run, files: log.vouched };
    } else {
      const files = new Map(before.files);
      for (const p of log.seen) files.delete(p);
      for (const [p, f] of log.vouched) files.set(p, f);
      after = { at: before.at, files };
    }
    this.writeRecord(id, after);
    fs.rmSync(this.file(id, 'run'), { force: true });
  }

  /** The record and any log of a run: the next backup copies every file. */
  drop(id: number): void {
    fs.rmSync(this.file(id, 'record'), { force: true });
    fs.rmSync(this.file(id, 'run'), { force: true });
  }

  /** The sites the panel keeps a record or a log for. */
  ids(): number[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return [];
    }
    const ids = new Set<number>();
    for (const name of names) {
      const m = /^(\d+)\.(?:record|run)\.gz$/.exec(name);
      if (m) ids.add(Number(m[1]));
    }
    return [...ids];
  }

  private append(id: number, lines: string[]): void {
    if (lines.length === 0) return;
    fs.appendFileSync(this.file(id, 'run'), zlib.gzipSync(`${lines.join('\n')}\n`), { mode: 0o600 });
  }

  /** The record, or null when there is none, or none that can be read: then every file is copied, and the next settle writes it anew. */
  private readRecord(id: number): CopyRecord | null {
    try {
      const text = readGzip(this.file(id, 'record'), false);
      if (text === null) return null;
      const files = new Map<string, VouchedFile>();
      let at: number | null = null;
      for (const line of text.split('\n')) {
        if (!line) continue;
        const parsed = JSON.parse(line) as [string, number, number] | { at: number };
        if (Array.isArray(parsed)) files.set(parsed[0], { s: parsed[1], m: parsed[2] });
        else at = parsed.at;
      }
      return typeof at === 'number' ? { at, files } : null;
    } catch {
      return null;
    }
  }

  private writeRecord(id: number, record: CopyRecord | null): void {
    const file = this.file(id, 'record');
    if (record === null) {
      fs.rmSync(file, { force: true });
      return;
    }
    const lines = [JSON.stringify({ at: record.at })];
    for (const [p, f] of record.files) lines.push(JSON.stringify([p, f.s, f.m]));
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, zlib.gzipSync(`${lines.join('\n')}\n`), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  private readRun(id: number): RunLog | null {
    // A run the panel stopped in the middle of an append leaves the last member cut off: what is
    // there is read, and the line cut short, which never parses, is left out.
    const text = readGzip(this.file(id, 'run'), true);
    if (text === null) return null;
    const log: RunLog = { header: null, seen: new Set(), vouched: new Map(), done: false };
    let first = true;
    for (const line of text.split('\n')) {
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (first) {
        first = false;
        const h = parsed as { run?: unknown; from?: unknown };
        if (!Array.isArray(parsed) && typeof h.run === 'number' && (h.from === null || typeof h.from === 'number')) {
          log.header = { run: h.run, from: h.from };
          continue;
        }
      }
      if (Array.isArray(parsed) && parsed[0] === 't' && typeof parsed[1] === 'string') log.seen.add(parsed[1]);
      else if (Array.isArray(parsed) && parsed[0] === 'v' && typeof parsed[1] === 'string' && typeof parsed[2] === 'number' && typeof parsed[3] === 'number') {
        log.seen.add(parsed[1]);
        log.vouched.set(parsed[1], { s: parsed[2], m: parsed[3] });
      } else if ((parsed as { done?: unknown }).done === true) log.done = true;
    }
    return log;
  }
}

function covered(record: CopyRecord, seen: Set<string>): number {
  let n = 0;
  for (const p of record.files.keys()) if (seen.has(p)) n++;
  return n;
}

/** A gzip file's text, or null when it is not there. `lenient` reads one cut off as far as it goes. */
function readGzip(file: string, lenient: boolean): string | null {
  let data: Buffer;
  try {
    data = fs.readFileSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  const opts = lenient ? { finishFlush: zlib.constants.Z_SYNC_FLUSH } : {};
  return zlib.gunzipSync(data, opts).toString('utf8');
}
