// @docs backups/overview, reference/architecture, sites/external
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

/**
 * What the copy of a site hosted elsewhere holds that its next backup can build on
 * (services/externalBackup.ts), kept on the panel's disk by site id.
 *
 * The record vouches for files, each with a time (`t`, by the site's clock): the copy holds what
 * the site's file held at that time, with the size and the modification time it was written with.
 * Only positive evidence puts a file in it: the file was read whole and tar has its batch on disk,
 * or it was found unchanged since an earlier time the record gave it. A file with the right size
 * and time in the copy proves nothing: one cut off by a stopped run, or filled out with zeros where
 * a part did not come back, has them too. The record names its copy (`copy`), which says the same
 * of itself: a record whose copy is gone, or another's, vouches for nothing.
 *
 * A run keeps a log of its own as it goes: the files it is about to write, and the files it vouches
 * for. When the run ends, or the next one begins after the panel stopped, the log is settled into
 * the record. A run that saw every file replaces it with its own files. One that stopped keeps the
 * record's other files, without those it touched, and adds those it vouched for, with the time its
 * listing began. The record names the last run settled into it, so settling a log twice changes
 * nothing.
 *
 * A record or a log that is there but does not read as one says nothing, and goes: the next backup
 * starts the copy over. A disk that cannot be read is no such answer. The read fails, and the
 * caller's run with it, and the record and the log stay as they were for the next run: taken for
 * no record, one bad read would empty a copy that hours of copying went into.
 */

/** A file as the record vouches for it: its size and modification time in the copy, and since when (unix seconds). */
export interface VouchedFile {
  s: number;
  m: number;
  t: number;
}

export interface CopyRecord {
  /** The copy it describes, as the copy names itself. */
  copy: string;
  /** The last run settled into it. */
  applied: string | null;
  files: Map<string, VouchedFile>;
}

interface RunLog {
  /** The run, when its listing began (unix seconds, the site's clock), and the copy it wrote. Null when it cannot be read. */
  header: { run: string; at: number; copy: string } | null;
  /** In order: a file written (null), or vouched for with its size and modification time. */
  events: [string, { s: number; m: number } | null][];
  /** The run saw every file the site listed. */
  done: boolean;
}

const gunzip = promisify(zlib.gunzip);
const gzip = promisify(zlib.gzip);
/** Lines handled between two turns of the event loop: a record of a big site is long. */
const LINES_PER_TURN = 20_000;
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

export class CopyRecords {
  constructor(private readonly dir: string) {}

  private file(id: number, which: 'record' | 'run'): string {
    return path.join(this.dir, `${id}.${which}.gz`);
  }

  /** The record, once a run the panel stopped has been settled into it. Null when there is none. */
  async read(id: number): Promise<CopyRecord | null> {
    await this.settle(id);
    return this.readRecord(id);
  }

  /** A record of nothing for a copy started empty: `copy` is the name the copy has. */
  async reset(id: number, copy: string): Promise<CopyRecord> {
    fs.rmSync(this.file(id, 'run'), { force: true });
    const record: CopyRecord = { copy, applied: null, files: new Map() };
    await this.writeRecord(id, record);
    return record;
  }

  /** A run begins: `run` names it, `at` is when its listing began, `copy` the copy it writes. */
  begin(id: number, run: string, at: number, copy: string): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.file(id, 'run'), zlib.gzipSync(`${JSON.stringify({ run, at, copy })}\n`), { mode: 0o600 });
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
  async settle(id: number): Promise<void> {
    let log: RunLog | null;
    try {
      log = await this.readRun(id);
    } catch (err) {
      if (!(err instanceof NotARecord)) throw err;
      // A log that does not unpack says nothing of what the run touched: nothing it touched is vouched for.
      await this.writeRecordOrDrop(id, null);
      fs.rmSync(this.file(id, 'run'), { force: true });
      return;
    }
    if (log === null) return;
    const before = await this.readRecord(id);
    let after: CopyRecord | null = before;
    if (before === null) {
      // The record was dropped while the run went on: the copy it wrote is no longer the record's.
      after = null;
    } else if (log.header === null) {
      // Which run, and when, cannot be read: the files it named are no longer vouched for.
      const files = new Map(before.files);
      for (const [p] of log.events) files.delete(p);
      after = { ...before, files };
    } else if (log.header.copy !== before.copy) {
      // A run on a copy that has been started over since: it says nothing of this one.
      after = before;
    } else if (log.header.run !== before.applied) {
      const files = log.done ? new Map<string, VouchedFile>() : new Map(before.files);
      let n = 0;
      for (const [p, v] of log.events) {
        if (v === null) files.delete(p);
        else files.set(p, { ...v, t: log.header.at });
        if (++n % LINES_PER_TURN === 0) await turn();
      }
      after = { copy: before.copy, applied: log.header.run, files };
    }
    if (after !== before) await this.writeRecordOrDrop(id, after);
    fs.rmSync(this.file(id, 'run'), { force: true });
  }

  /** The record and any log of a run: the next backup starts the copy over. */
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

  /**
   * The record, or null when there is none, or what is there does not read as one: then the next
   * backup starts the copy over. A disk that cannot be read throws.
   */
  private async readRecord(id: number): Promise<CopyRecord | null> {
    let text: string | null;
    try {
      text = await readGzip(this.file(id, 'record'), false);
    } catch (err) {
      if (err instanceof NotARecord) return null;
      throw err;
    }
    return text === null ? null : parseRecord(text);
  }

  private async writeRecordOrDrop(id: number, record: CopyRecord | null): Promise<void> {
    if (record === null) fs.rmSync(this.file(id, 'record'), { force: true });
    else await this.writeRecord(id, record);
  }

  private async writeRecord(id: number, record: CopyRecord): Promise<void> {
    const lines = [JSON.stringify({ copy: record.copy, applied: record.applied })];
    let n = 0;
    for (const [p, f] of record.files) {
      lines.push(JSON.stringify([p, f.s, f.m, f.t]));
      if (++n % LINES_PER_TURN === 0) await turn();
    }
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = this.file(id, 'record');
    const tmp = `${file}.tmp`;
    await fsp.writeFile(tmp, await gzip(`${lines.join('\n')}\n`), { mode: 0o600 });
    await fsp.rename(tmp, file);
  }

  private async readRun(id: number): Promise<RunLog | null> {
    // A run the panel stopped in the middle of an append leaves the last member cut off: what is
    // there is read, and the line cut short, which never parses, is left out.
    const text = await readGzip(this.file(id, 'run'), true);
    if (text === null) return null;
    const log: RunLog = { header: null, events: [], done: false };
    let n = 0;
    for (const line of text.split('\n')) {
      if (++n % LINES_PER_TURN === 0) await turn();
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const object = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
      if (n === 1 && object && typeof object.run === 'string' && typeof object.at === 'number' && typeof object.copy === 'string') {
        log.header = { run: object.run, at: object.at, copy: object.copy };
        continue;
      }
      if (Array.isArray(parsed) && parsed[0] === 't' && typeof parsed[1] === 'string') log.events.push([parsed[1], null]);
      else if (Array.isArray(parsed) && parsed[0] === 'v' && typeof parsed[1] === 'string' && typeof parsed[2] === 'number' && typeof parsed[3] === 'number') {
        log.events.push([parsed[1], { s: parsed[2], m: parsed[3] }]);
      } else if (object?.done === true) log.done = true;
      // A whole line that is none of these: nothing that writes the log wrote it. A line a crash
      // cut short never parses, and is left out above.
      else throw new NotARecord(`A run's log has a line it does not know: ${line.slice(0, 80)}`);
    }
    return log;
  }
}

/** A file of the record, or of a run's log, that is there but does not unpack. */
class NotARecord extends Error {}

/**
 * A gzip file's text, or null when it is not there. `lenient` reads one cut off as far as it goes.
 * Content that does not unpack is NotARecord; a disk that cannot be read throws its own error.
 */
async function readGzip(file: string, lenient: boolean): Promise<string | null> {
  let data: Buffer;
  try {
    data = await fsp.readFile(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`The panel could not read its record of the site's copy, which is kept: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  const opts = lenient ? { finishFlush: zlib.constants.Z_SYNC_FLUSH } : {};
  try {
    return (await gunzip(data, opts)).toString('utf8');
  } catch (err) {
    throw new NotARecord(`${path.basename(file)} does not unpack: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** A record's text as a record, or null when it does not read as one. */
async function parseRecord(text: string): Promise<CopyRecord | null> {
  const lines = text.split('\n');
  let header: unknown;
  try {
    header = JSON.parse(lines[0] ?? '');
  } catch {
    return null;
  }
  const { copy, applied } = (header ?? {}) as { copy?: unknown; applied?: unknown };
  if (typeof copy !== 'string') return null;
  const files = new Map<string, VouchedFile>();
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line) continue;
    let f: unknown;
    try {
      f = JSON.parse(line);
    } catch {
      return null;
    }
    if (!Array.isArray(f) || typeof f[0] !== 'string' || typeof f[1] !== 'number' || typeof f[2] !== 'number' || typeof f[3] !== 'number') return null;
    files.set(f[0], { s: f[1], m: f[2], t: f[3] });
    if (i % LINES_PER_TURN === 0) await turn();
  }
  return { copy, applied: typeof applied === 'string' ? applied : null, files };
}
