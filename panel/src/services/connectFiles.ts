// @docs sites/files, sites/external
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import type { Writable } from 'node:stream';
import { FILE_LIMITS, parseSiteFilePath, siteFileBase, utf8Bytes } from '../../shared/siteFilePath.js';
import type {
  SiteDirListingDto,
  SiteFileEntryDto,
  SiteFileSearchDto,
  SiteFileSearchMatchDto,
  SiteFileType,
  SiteFileWrittenDto,
  SiteUploadChunkDto,
} from '../../shared/types.js';
import type { SiteRow } from '../db/schema.js';
import {
  AppError,
  badGateway,
  badRequest,
  conflict,
  forbidden,
  notFound,
  preconditionFailed,
  syntaxError,
  tooManyRequests,
} from '../lib/errors.js';
import { TarWriter } from '../lib/tarWriter.js';
import { compareVersions } from '../lib/wpVersions.js';
import { ConnectRefusal, type ConnectClient, type FsRecord } from './connectClient.js';
import type { ConnectionsService } from './connections.js';
import type { FilesBackend, SearchQuery, UploadChunk, WriteOptions } from './filesBackend.js';
import { PluginSourceError } from './pluginClient.js';
import { matchSnippet, type ArchiveResult } from './siteFiles.js';

/**
 * The Files tab on a site hosted elsewhere: every operation is an action of WPL7 Connect on the
 * site (docs/internal/connect-protocol.md, Files), signed like every other request the panel
 * makes there. What the plugin may do is what the site's own PHP may, inside the site's WordPress
 * folder; it refuses changes where wp-config.php sets DISALLOW_FILE_MODS, and never touches its
 * own files. This side words what it answers for the API, and does what the plugin leaves to it:
 *
 * - uploads and saves go in pieces small enough for any host's request limit (512 KiB, halved
 *   down to 64 KiB when a host refuses one), each safe to send again;
 * - a folder download is a .tar.gz the panel builds from the plugin's walk and reads;
 * - a search, a delete and an extraction go on request after request until done.
 *
 * Everything the site answers is the site's word, not the panel's: names and paths are checked
 * before they are used, and sizes before bytes are trusted.
 */

/** The first WPL7 Connect with file and database access. */
export const CONNECT_FILES_VERSION = '1.1.0';

const PIECE_BYTES = 512 * 1024;
const MIN_PIECE_BYTES = 64 * 1024;
/** What an upload, an extraction or a copy must leave free on the site's disk. Its host keeps its own quota. */
export const EXTERNAL_MIN_FREE = 64 * 1024 * 1024;
const READ_BYTES = 4 * 1024 * 1024;
const SEARCH_MS = 45_000;
const BUNDLE_FILES = 200;
const BUNDLE_BYTES = 4 * 1024 * 1024;
/** Downloads at once from one site: each is a stream of requests to it. */
const MAX_DOWNLOADS = 2;
const FINISHED_UPLOAD_TTL_MS = 10 * 60_000;
const FINISHED_UPLOADS_KEPT = 1000;
const LIMITS_TTL_MS = 10 * 60_000;

const TYPES: Record<string, SiteFileType> = { f: 'file', d: 'dir', l: 'link', o: 'other' };

const FILE_MODS_REASON = "The site's wp-config.php sets DISALLOW_FILE_MODS, so its files are read-only here";

/** What one connection's site has taught the panel, kept while the panel runs. */
const learned = new Map<number, { maxBytes?: number; at?: number; pieceBytes?: number }>();
const finishedUploads = new Map<string, { at: number; path: string; size: number; offset: number; sha: string; result: SiteUploadChunkDto }>();
const uploadsBusy = new Map<string, Promise<unknown>>();
const downloads = new Map<number, number>();

interface OpContext {
  op: string;
  path?: string;
  wrongType?: string;
  createOnly?: boolean;
  /** A `replace` save: its target missing means If-Match: * found nothing to replace. */
  mustExist?: boolean;
}

const describe = (path: string | null | undefined): string => (path === undefined || path === null ? 'That entry' : path === '' ? 'The site folder' : `"${path}"`);

/** A name the site listed, when it is one the panel can show and name again; null otherwise. */
function safeName(name: unknown): string | null {
  if (typeof name !== 'string' || name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\0')) return null;
  return name.length > 1024 ? null : name;
}

/** A record of the site's as an entry of the API, or null when it is not one the panel takes. */
export function entryOf(rec: FsRecord, name?: string): SiteFileEntryDto | null {
  if (!rec || typeof rec !== 'object') return null;
  const shown = name ?? safeName(rec.name);
  if (shown === null) return null;
  const type = TYPES[rec.t] ?? 'other';
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  return {
    name: shown,
    nameOk: rec.nb === undefined,
    type,
    target: type === 'link' ? String(rec.l ?? '').slice(0, 4096) : null,
    targetType: type === 'link' ? (rec.lt ? (TYPES[rec.lt] ?? 'other') : null) : null,
    size: num(rec.s),
    mtimeMs: num(rec.m) * 1000,
    mode: /^[0-7]{3,4}$/.test(String(rec.md)) ? String(rec.md) : '000',
    uid: num(rec.u),
    gid: num(rec.g),
    readable: rec.r === true,
    writable: rec.w === true,
  };
}

/** A refusal of the plugin's, as the API's own error. */
export function refusalError(r: ConnectRefusal, ctx: OpContext): AppError {
  const path = r.path ?? ctx.path;
  const what = describe(path);
  const message = typeof r.fields.message === 'string' ? r.fields.message.slice(0, 2000) : null;
  switch (r.reason) {
    case 'not_found':
      return notFound(`${what} does not exist`);
    case 'wrong_type':
      return conflict(ctx.wrongType ?? `${what} is not something this can ${ctx.op}`);
    case 'denied':
      return forbidden(`Permission denied: the site's PHP may not ${ctx.op} ${what}`);
    case 'exists':
      if (Array.isArray(r.fields.conflicts)) {
        const count = Number(r.fields.count ?? r.fields.conflicts.length);
        return conflict(`${count} entries are in the way`, { conflicts: r.fields.conflicts.slice(0, 50).map(String), count });
      }
      return ctx.createOnly ? preconditionFailed(`${what} already exists`) : conflict(`${what} already exists`);
    case 'mode':
      // The site's PHP cannot chmod(): a file put in place would be more open than the one it replaces.
      if (Array.isArray(r.fields.conflicts)) {
        const count = Number(r.fields.count ?? r.fields.conflicts.length);
        return conflict(`Nothing was extracted: chmod is disabled on the site, so ${count} files it would replace would become more open`, {
          conflicts: r.fields.conflicts.slice(0, 50).map(String),
          count,
        });
      }
      if (ctx.op === 'copy') return conflict(`${what} was not copied: chmod is disabled on the site, so the copy would be more open than the original`);
      return conflict(`${what} was not replaced: chmod is disabled on the site, so the new file would be more open than the old one`);
    case 'changed':
      if (ctx.mustExist && r.fields.missing === true) {
        return preconditionFailed(`${what} does not exist, and If-Match: * only replaces a file that does`);
      }
      return preconditionFailed(`${what} changed since it was opened (or no longer exists)`);
    case 'too_large':
      return conflict(message ?? (ctx.op === 'copy' ? `${what} is too large to copy on the site in one go` : `${what} is too large for this`));
    case 'short':
      return badRequest('The data arrived incomplete and was not saved; send it again');
    case 'offset': {
      const received = Number(r.fields.received ?? 0);
      return new AppError('conflict', 409, `The upload has ${received} bytes; continue from there`, { received });
    }
    case 'no_space':
      return conflict("Not enough free disk space on the site's server");
    case 'into_itself':
      return badRequest('A folder cannot be moved or copied into itself');
    case 'bad_pattern':
      return badRequest(`Not a valid search pattern${message ? `: ${message}` : ''}`);
    case 'syntax': {
      const line = typeof r.fields.line === 'number' ? r.fields.line : null;
      return syntaxError(`Not saved: ${path ?? 'the file'} does not parse as PHP${line ? ` (line ${line})` : ''}${message ? ` - ${message}` : ''}`, {
        line,
        output: message ?? '',
      });
    }
    case 'bad_archive':
    case 'unsafe_archive':
      return badRequest(message ?? 'The archive cannot be extracted');
    case 'digest':
      return badRequest(`Not saved: the file that arrived is not the one declared for ${what} (its SHA-256 differs)`);
    case 'outside':
      return forbidden(`${what} leads outside the site's WordPress folder through a link; the panel stays inside it`);
    case 'protected':
      return conflict(`${what} is part of WPL7 Connect, which connects the site to the panel; it is not changed here`);
    case 'file_mods':
      return conflict(FILE_MODS_REASON);
    case 'op_unknown':
      return conflict('The site stopped while it made this change, before it said how it went: look before trying again');
    case 'upload_gone':
      return notFound('This upload is gone from the site (abandoned for over a day?); start it again');
    case 'no_zip':
      return conflict("The site's PHP has no zip support");
    case 'op_done':
      return conflict('The change was made, but its answer was lost on the way; reload to see it');
    default:
      return badGateway(`Could not ${ctx.op} ${what} on the site (${r.code}: ${r.reason})`, message ?? undefined);
  }
}

/** Anything else the client threw, as the API's own error: the site's trouble is a 502, never a 500. */
function siteError(err: unknown): unknown {
  if (err instanceof AppError) return err;
  if (err instanceof PluginSourceError) {
    if (err.code === 'not_found' && err.details?.detail === 'action') {
      return conflict(`WPL7 Connect on the site is too old for this: update it to ${CONNECT_FILES_VERSION} or later`);
    }
    return badGateway(err.message);
  }
  return err;
}

const sha256 = (buf: Buffer): string => crypto.createHash('sha256').update(buf).digest('hex');

/**
 * A client for the site's connection: its refusals (disconnected) as they are, and a connection
 * whose key cannot sign anything as what to do about it, never as the crypto library's words.
 */
export function clientFor(connections: ConnectionsService, site: SiteRow, opts: { canceled?: () => boolean } = {}): ConnectClient {
  try {
    return connections.clientForSite(site, opts);
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw conflict("The panel cannot sign requests to this site: its connection's key is unusable. Reconnect it from its Settings tab.");
  }
}

/** A relative path the site sent back, when it is one: below the site's folder, as the API names paths. */
function safeRel(p: unknown): string | null {
  if (typeof p !== 'string' || p === '') return null;
  const parsed = parseSiteFilePath(p);
  return parsed.ok && parsed.path === p ? p : null;
}

/** The longest path WPL7 Connect reads, in bytes (docs/internal/connect-protocol.md, Files). */
const PLUGIN_PATH_BYTES = 4096;

/**
 * A path below `base` the site's walk sent, as a name in a folder's archive: no empty, `.` or `..`
 * part, no NUL, names of at most 255 bytes - and the whole path within what the plugin reads, not
 * the API's shorter limit for a path in a query string.
 */
function archiveRel(p: unknown, base: string): string | null {
  if (typeof p !== 'string' || p === '' || p.includes('\0')) return null;
  if (utf8Bytes(joinPath(base, p)) > PLUGIN_PATH_BYTES) return null;
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.' || seg === '..' || utf8Bytes(seg) > FILE_LIMITS.nameBytes) return null;
  }
  return p;
}

export class ConnectFiles implements FilesBackend {
  readonly kind = 'external' as const;

  constructor(
    private readonly connections: ConnectionsService,
    readonly site: SiteRow,
    /** `canceled`: asked before each request, which are up to 8 for one that gets no answer. Then it ends with a PullCanceledError. */
    private readonly opts: { canceled?: () => boolean } = {},
  ) {}

  private get connectionId(): number {
    return this.connections.forSite(this.site).id;
  }

  /** Refused before the site is asked when its WPL7 Connect is known to be older than file access. */
  private requireVersion(): void {
    const version = this.connections.forSite(this.site).pluginVersion;
    if (version && compareVersions(version, CONNECT_FILES_VERSION) < 0) {
      throw conflict(`WPL7 Connect ${version} on the site has no file or database access: update it to ${CONNECT_FILES_VERSION} or later`);
    }
  }

  /** Work with a client of its own, whose lessons (transport, clock) go back with the connection. */
  private async withClient<T>(ctx: OpContext, work: (c: ConnectClient) => Promise<T>): Promise<T> {
    this.requireVersion();
    const client = clientFor(this.connections, this.site, this.opts);
    try {
      const out = await work(client);
      this.connections.remember(this.site, client);
      return out;
    } catch (err) {
      if (err instanceof ConnectRefusal) {
        this.connections.remember(this.site, client);
        throw refusalError(err, ctx);
      }
      if (err instanceof PluginSourceError) {
        this.connections.remember(this.site, client, { ok: false, error: err.message });
      }
      throw siteError(err);
    } finally {
      client.close();
    }
  }

  /** The most one read may ask for here: the plugin's own limit, from its ping, kept a while. */
  private async readBytes(client: ConnectClient): Promise<number> {
    const known = learned.get(this.connectionId);
    if (known?.maxBytes && known.at && Date.now() - known.at < LIMITS_TTL_MS) return Math.min(READ_BYTES, known.maxBytes);
    const ping = await client.ping();
    const maxBytes = Math.max(64 * 1024, Number(ping.limits?.max_bytes) || 256 * 1024);
    learned.set(this.connectionId, { ...known, maxBytes, at: Date.now() });
    return Math.min(READ_BYTES, maxBytes);
  }

  // ------------------------------------------------------------------ reading

  async list(path: string): Promise<SiteDirListingDto> {
    const res = await this.withClient({ op: 'list', path, wrongType: `"${path}" is not a folder` }, (c) => c.fsList(path, FILE_LIMITS.listEntries));
    const entries = (Array.isArray(res.entries) ? res.entries : [])
      .slice(0, FILE_LIMITS.listEntries)
      .map((rec) => entryOf(rec))
      .filter((e): e is SiteFileEntryDto => e !== null);
    return {
      path,
      writable: res.writable === true,
      entries,
      truncated: res.truncated === true,
      ...((res as { file_mods?: unknown }).file_mods === false ? { lockedReason: FILE_MODS_REASON } : {}),
    };
  }

  async stat(path: string): Promise<SiteFileEntryDto> {
    const rec = await this.withClient({ op: 'read', path }, (c) => c.fsStat(path));
    const entry = entryOf(rec, siteFileBase(path));
    if (!entry) throw badGateway('The site did not describe the entry');
    return entry;
  }

  /**
   * A whole file, range by range, every range of one version of it: a file that changes while it
   * is read is read again, up to three times.
   */
  private async readWhole(c: ConnectClient, path: string, max: number): Promise<Buffer> {
    const step = await this.readBytes(c);
    for (let attempt = 0; attempt < 3; attempt++) {
      const first = await c.fsRead(path, 0, step);
      if (first.size > max) throw conflict(`"${path}" is too large to open here; download it instead`);
      const parts = [first.data];
      let got = first.data.length;
      let same = true;
      while (got < first.size) {
        const next = await c.fsRead(path, got, Math.min(step, first.size - got));
        if (next.size !== first.size || next.mtime !== first.mtime || next.ino !== first.ino || next.data.length === 0) {
          same = false;
          break;
        }
        parts.push(next.data);
        got += next.data.length;
      }
      if (same && got === first.size) return Buffer.concat(parts, got);
    }
    throw conflict(`"${path}" keeps changing while it is read; try again in a moment`);
  }

  async read(path: string): Promise<{ bytes: Buffer; etag: string }> {
    const bytes = await this.withClient({ op: 'read', path, wrongType: `"${path}" is not a file` }, (c) => this.readWhole(c, path, FILE_LIMITS.editBytes));
    return { bytes, etag: sha256(bytes) };
  }

  // ------------------------------------------------------------------ writing

  /**
   * Bytes into a file, in pieces: each a request of its own, small enough for any host, safe to
   * send again (the site goes by its offset), the last one checking and putting the file in place.
   */
  private async sendPieces(
    c: ConnectClient,
    up: { id: string; path: string; offset: number; size: number; mode: 'create' | 'replace' | 'any'; ifSha256?: string; sha256?: string; lint?: 'php' },
    data: Buffer,
  ): Promise<{ received: number; written: { entry: FsRecord; sha256: string } | null }> {
    const id = this.connectionId;
    let at = up.offset;
    let last: { received: number; written: { entry: FsRecord; sha256: string } | null } = { received: at, written: null };
    const end = up.offset + data.length;
    let first = true;
    while (first || at < end) {
      first = false;
      const piece = learned.get(id)?.pieceBytes ?? PIECE_BYTES;
      const slice = data.subarray(at - up.offset, Math.min(end, at + piece) - up.offset);
      try {
        last = await c.fsUpload({ ...up, offset: at, data: slice, minFree: EXTERNAL_MIN_FREE });
        at += slice.length;
      } catch (err) {
        if (err instanceof ConnectRefusal && err.reason === 'offset') {
          const received = Number(err.fields.received);
          // Pieces sent before, whose answers were lost: they are there. Anything else is not ours to guess.
          if (Number.isSafeInteger(received) && received > at && received <= end) {
            at = received;
            last = { received, written: null };
            continue;
          }
          throw err;
        }
        // A host that refuses bodies this large: smaller pieces from now on, for this site.
        if (err instanceof PluginSourceError && err.details?.status === 413 && piece > MIN_PIECE_BYTES) {
          learned.set(id, { ...learned.get(id), pieceBytes: Math.max(MIN_PIECE_BYTES, Math.floor(piece / 2)) });
          continue;
        }
        throw err;
      }
    }
    return last;
  }

  async write(path: string, body: Buffer, opts: WriteOptions = {}): Promise<SiteFileWrittenDto> {
    if (body.length > FILE_LIMITS.editBytes) throw badRequest(`Too large: at most ${FILE_LIMITS.editBytes} bytes per save`);
    const mode = opts.createOnly ? 'create' : opts.ifMatch || opts.mustExist ? 'replace' : 'any';
    const etag = sha256(body);
    const res = await this.withClient(
      { op: 'save', path, wrongType: `"${path}" is not a file`, createOnly: opts.createOnly, mustExist: opts.mustExist && !opts.ifMatch },
      (c) =>
        this.sendPieces(
          c,
          { id: crypto.randomBytes(18).toString('base64url'), path, offset: 0, size: body.length, mode, ifSha256: opts.ifMatch, sha256: etag, lint: opts.lint },
          body,
        ),
    );
    const entry = res.written ? entryOf(res.written.entry, siteFileBase(path)) : null;
    if (!entry) throw badGateway('The site did not say the file is in place');
    return { path, entry, etag };
  }

  async appendChunk(upload: UploadChunk, chunk: Buffer): Promise<SiteUploadChunkDto & { replayed?: true }> {
    const { path, id, offset, size, overwrite } = upload;
    if (offset + chunk.length > size) throw badRequest('The chunk runs past the size of the file');
    if (chunk.length === 0 && offset !== size) throw badRequest('An empty chunk only completes an upload (offset = size)');
    const key = `${this.site.id}/${id}`;
    const chunkSha = sha256(chunk);
    return oneAtATime(key, async () => {
      const done = finishedUploads.get(key);
      if (done && Date.now() - done.at <= FINISHED_UPLOAD_TTL_MS && done.path === path && done.size === size && done.offset === offset && done.sha === chunkSha) {
        return { ...done.result, replayed: true as const };
      }
      const res = await this.withClient(
        { op: 'upload to', path, wrongType: `"${path}" is a folder or a special file, not something an upload can replace`, createOnly: false },
        (c) => this.sendPieces(c, { id, path, offset, size, mode: overwrite ? 'any' : 'create', sha256: upload.sha256, lint: upload.lint }, chunk),
      );
      const received = offset + chunk.length;
      if (!res.written) return { received, written: null };
      const entry = entryOf(res.written.entry, siteFileBase(path));
      if (!entry) throw badGateway('The site did not say the file is in place');
      const result = { received, written: { path, entry, etag: res.written.sha256 } };
      remember(key, { path, size, offset, sha: chunkSha, result });
      return result;
    });
  }

  async abortUpload(path: string, id: string): Promise<void> {
    await this.withClient({ op: 'abort the upload to', path }, (c) => c.fsAbort(id, path));
  }

  async mkdir(path: string): Promise<SiteFileEntryDto> {
    const res = await this.withClient({ op: 'create', path }, (c) => c.fsChange<{ entry: FsRecord }>('fs_mkdir', { path }));
    return this.described(res.entry, path);
  }

  async move(from: string, to: string, overwrite: boolean): Promise<SiteFileEntryDto> {
    if (from === to) throw badRequest('That is already its name and place');
    const res = await this.withClient({ op: 'move', path: from, wrongType: `"${to}" is a folder; a folder is never replaced` }, (c) =>
      c.fsChange<{ entry: FsRecord }>('fs_move', { from, to, overwrite }),
    );
    return this.described(res.entry, to);
  }

  async copy(from: string, to: string): Promise<SiteFileEntryDto> {
    const res = await this.withClient({ op: 'copy', path: from }, (c) =>
      c.fsChange<{ entry: FsRecord }>('fs_copy', { from, to, min_free: EXTERNAL_MIN_FREE }, { timeoutMs: 180_000 }),
    );
    return this.described(res.entry, to);
  }

  /** Request after request, until the site says it is done: a big folder takes longer than one. */
  async remove(paths: string[]): Promise<void> {
    if (paths.includes('')) throw badRequest('The site folder itself cannot be deleted');
    await this.withClient({ op: 'delete', path: paths.length === 1 ? paths[0] : undefined }, async (c) => {
      let first = true;
      for (let round = 0; round < 500; round++) {
        const res = await c.fsChange<{ done: boolean }>('fs_delete', { paths, first }, { timeoutMs: 120_000 });
        if (res.done) return;
        first = false;
      }
      throw conflict('The site is still deleting; look again in a moment');
    });
  }

  async chmod(path: string, mode: string): Promise<SiteFileEntryDto> {
    const res = await this.withClient(
      { op: 'change the permissions of', path, wrongType: `"${path}" is a symlink; change the permissions of what it points at instead` },
      (c) => c.fsChange<{ entry: FsRecord }>('fs_chmod', { path, mode }),
    );
    return this.described(res.entry, path);
  }

  async fixOwnership(): Promise<void> {
    throw conflict('Fix ownership is for sites the panel hosts: on a site hosted elsewhere, its host decides who owns its files');
  }

  private described(rec: FsRecord, path: string): SiteFileEntryDto {
    const entry = entryOf(rec, siteFileBase(path));
    if (!entry) throw badGateway('The site did not describe the result');
    return entry;
  }

  // ------------------------------------------------------------------ downloads

  acquireDownload(): () => void {
    const now = downloads.get(this.site.id) ?? 0;
    if (now >= MAX_DOWNLOADS) {
      throw tooManyRequests(`${MAX_DOWNLOADS} downloads are already running from this site; try again when one finishes`);
    }
    downloads.set(this.site.id, now + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      downloads.set(this.site.id, Math.max(0, (downloads.get(this.site.id) ?? 1) - 1));
    };
  }

  /**
   * What a download of `path` is, checked as a site the panel hosts checks it before the response
   * starts: a folder the site's PHP can list (one it cannot would come out an empty archive that
   * looks whole), a file it can read.
   */
  async probeDownload(path: string): Promise<{ kind: 'file'; size: number } | { kind: 'dir' }> {
    const ctx = { op: 'download', path, wrongType: `"${path}" is neither a file nor a folder` };
    return this.withClient(ctx, async (c) => {
      const rec = path === '' ? null : await c.fsStat(path);
      const type = rec === null ? 'd' : rec.t === 'l' ? rec.lt : rec.t;
      if (type === 'd') {
        await c.fsList(path, 1);
        return { kind: 'dir' as const };
      }
      if (type !== 'f' || rec === null) throw conflict(`"${path}" is neither a file nor a folder`);
      if (rec.r === false) throw refusalError(new ConnectRefusal('file', 'denied', { path }), ctx);
      if (rec.t === 'f') return { kind: 'file' as const, size: Math.max(0, Number(rec.s) || 0) };
      // A link to a file: the size is the file's, which a read says.
      const first = await c.fsRead(path, 0, 1);
      return { kind: 'file' as const, size: first.size };
    });
  }

  /**
   * A file of `size` bytes into `dest`, range by range, and `dest` ended - or destroyed, when the
   * file changed on the way or anything failed, so the client sees a broken download rather than a
   * short one.
   */
  async streamFile(path: string, size: number, dest: Writable, signal?: AbortSignal): Promise<void> {
    dest.on('error', () => undefined);
    try {
      await this.withClient({ op: 'download', path }, async (c) => {
        const step = await this.readBytes(c);
        let got = 0;
        let first: { mtime: number; ino: number | null } | null = null;
        while (got < size) {
          if (signal?.aborted) throw new Error('The download was cancelled');
          const part = await c.fsRead(path, got, Math.min(step, size - got));
          first ??= { mtime: part.mtime, ino: part.ino };
          // Every range of the one version: a file replaced by one of the same size is another file.
          if (part.size !== size || part.mtime !== first.mtime || part.ino !== first.ino || part.data.length === 0) {
            throw new Error(`"${path}" changed while it was being downloaded`);
          }
          await write(dest, part.data);
          got += part.data.length;
        }
      });
      dest.end();
    } catch (err) {
      dest.destroy(err instanceof Error ? err : new Error(String(err)));
      throw err;
    }
  }

  /**
   * A folder as .tar.gz into `dest`: the plugin's walk of it, small files in bundles and large ones
   * range by range, each under `topName/`. Paths the site sends are checked before they become
   * names in the archive; links and names that are not UTF-8 are left out.
   */
  async streamFolder(path: string, topName: string, dest: Writable, signal?: AbortSignal): Promise<void> {
    dest.on('error', () => undefined);
    const tar = new TarWriter();
    const gzip = zlib.createGzip();
    const piping = pipeline(tar, gzip, dest);
    piping.catch(() => undefined);
    try {
      await this.withClient({ op: 'download', path }, async (c) => {
        // What one answer of this site may carry: its bundles stay within it, and so do its small files.
        const step = await this.readBytes(c);
        const smallMax = Math.min(1024 * 1024, step);
        const bundleBytes = Math.min(BUNDLE_BYTES, step);
        const top = safeName(topName) ?? 'site';
        await tar.addDir({ name: top, mode: 0o755, mtime: Math.floor(Date.now() / 1000) });
        let small: { rel: string; mode: number }[] = [];
        let smallBytes = 0;
        const flush = async () => {
          while (small.length > 0) {
            const batch = small;
            const answer = await c.fsBundle(
              batch.map((f) => joinPath(path, f.rel)),
              bundleBytes,
            );
            const byPath = new Map(answer.files.map((f) => [f.path, f]));
            const answered = answer.next === null ? batch.length : answer.next;
            for (const f of batch.slice(0, answered)) {
              const got = byPath.get(joinPath(path, f.rel));
              if (!got) continue;
              if ('error' in got) {
                // Grown past what a bundle carries since the walk: range by range, then.
                if (got.error === 'too_large') await this.tarLargeFile(c, tar, `${top}/${f.rel}`, joinPath(path, f.rel), f.mode, step, signal);
                // Gone or unreadable now: left out, as tar --ignore-failed-read leaves it.
                continue;
              }
              await tar.beginFile({ name: `${top}/${f.rel}`, mode: parseInt(got.mode, 8) & 0o777, mtime: got.mtime }, got.data.length);
              await tar.writeFileData(got.data);
              await tar.endFile();
            }
            small = batch.slice(answered);
          }
          smallBytes = 0;
        };
        let cursor: string | null = null;
        do {
          if (signal?.aborted) throw new Error('The download was cancelled');
          const page = await c.fsWalk(path, cursor, 1000);
          for (const rec of page.entries) {
            const rel = archiveRel(rec.p, path);
            if (rel === null || rec.pb !== undefined) continue;
            const mode = /^[0-7]{3,4}$/.test(String(rec.md)) ? parseInt(String(rec.md), 8) & 0o777 : 0o644;
            if (rec.t === 'd') {
              await tar.addDir({ name: `${top}/${rel}`, mode, mtime: Number(rec.m) || 0 });
            } else if (rec.t === 'f') {
              const size = Math.max(0, Number(rec.s) || 0);
              if (size <= smallMax) {
                small.push({ rel, mode });
                smallBytes += size;
                if (small.length >= BUNDLE_FILES || smallBytes >= bundleBytes) await flush();
              } else {
                await this.tarLargeFile(c, tar, `${top}/${rel}`, joinPath(path, rel), mode, step, signal);
              }
            }
          }
          cursor = page.next;
        } while (cursor !== null);
        await flush();
      });
      await tar.finish();
      await piping;
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      tar.destroy(e);
      dest.destroy(e);
      throw err;
    }
  }

  /**
   * A large file into the archive, range by range. Its first range is read before its header is
   * written: a file gone or unreadable is left out, as tar --ignore-failed-read leaves it, never
   * put in as zeros. One that changes, or is replaced, once it has begun breaks the download: an
   * archive holding parts of two versions would look whole.
   */
  private async tarLargeFile(c: ConnectClient, tar: TarWriter, name: string, path: string, mode: number, step: number, signal?: AbortSignal): Promise<void> {
    let part: Awaited<ReturnType<ConnectClient['fsRead']>>;
    try {
      part = await c.fsRead(path, 0, step);
    } catch (err) {
      if (err instanceof ConnectRefusal) return;
      throw err;
    }
    const first = part;
    const size = first.size;
    await tar.beginFile({ name, mode, mtime: first.mtime }, size);
    let got = 0;
    for (;;) {
      const data = part.data.subarray(0, size - got);
      await tar.writeFileData(data);
      got += data.length;
      if (got >= size) break;
      if (signal?.aborted) throw new Error('The download was cancelled');
      part = await c.fsRead(path, got, Math.min(step, size - got));
      if (part.size !== size || part.mtime !== first.mtime || part.ino !== first.ino || part.data.length === 0) {
        throw new Error(`"${path}" changed while it was being downloaded`);
      }
    }
    await tar.endFile();
  }

  // ------------------------------------------------------------------ search

  async search(q: SearchQuery): Promise<SiteFileSearchDto> {
    const started = Date.now();
    const matches: SiteFileSearchMatchDto[] = [];
    let truncated = false;
    let timedOut = false;
    await this.withClient({ op: 'search', path: q.path }, async (c) => {
      let cursor: string | null = null;
      do {
        const page = await c.fsSearch({
          path: q.path,
          q: q.q,
          mode: q.mode,
          case: q.case,
          regex: q.regex,
          include: q.include,
          cursor,
          max: FILE_LIMITS.searchResults - matches.length,
        });
        for (const m of page.matches ?? []) {
          const path = safeRel(m.p);
          if (path === null) continue;
          if (q.mode === 'name') {
            matches.push({ path, type: TYPES[String(m.t)] ?? 'other' });
          } else if (typeof m.n === 'number') {
            matches.push({ path, line: m.n, text: matchSnippet(String(m.x ?? ''), q.q, { regex: q.regex, caseSensitive: q.case }) });
          }
        }
        if (page.truncated || matches.length >= FILE_LIMITS.searchResults) {
          truncated = page.truncated || page.next !== null;
          break;
        }
        cursor = page.next;
        if (cursor !== null && Date.now() - started > SEARCH_MS) {
          timedOut = true;
          break;
        }
      } while (cursor !== null);
    });
    return { mode: q.mode, path: q.path, matches: matches.slice(0, FILE_LIMITS.searchResults), truncated, timedOut };
  }

  // ------------------------------------------------------------------ archives

  /** On the site, batch after batch, each a change of its own: an archive larger than one request's time is fine. */
  async extractZip(a: { path: string; to: string; overwrite: boolean }, onLine: (line: string) => void): Promise<ArchiveResult> {
    return this.withClient({ op: 'extract', path: a.path, wrongType: `"${a.path}" is not a file` }, async (c) => {
      const total: ArchiveResult = { files: 0, folders: 0, bytes: 0, skipped: 0 };
      let next: number | null = null;
      let archive: { size: number; mtime: number } | null = null;
      for (let round = 0; round < 100_000; round++) {
        const res: { next: number | null; entries: number; files: number; folders: number; bytes: number; skipped: number; archive: { size: number; mtime: number } } =
          await c.fsChange('fs_extract', {
            path: a.path,
            to: a.to,
            overwrite: a.overwrite,
            min_free: EXTERNAL_MIN_FREE,
            ...(next !== null ? { next, archive } : {}),
          });
        total.files += Number(res.files) || 0;
        total.folders += Number(res.folders) || 0;
        total.bytes += Number(res.bytes) || 0;
        total.skipped += Number(res.skipped) || 0;
        archive = res.archive;
        if (res.next === null) return total;
        if (!Number.isSafeInteger(res.next) || (next !== null && res.next <= next)) throw badGateway('The site lost its place in the archive');
        next = res.next;
        onLine(`Extracted ${next} of ${res.entries} entries`);
      }
      throw badGateway('The extraction did not finish');
    });
  }

  /** On the site, in one request that runs as long as its host lets PHP run. */
  async compressZip(a: { paths: string[]; to: string; overwrite: boolean }, onLine: (line: string) => void): Promise<ArchiveResult> {
    onLine('Compressing on the site…');
    const res = await this.withClient({ op: 'compress into', path: a.to }, (c) =>
      c.fsChange<{ files: number; folders: number; bytes: number; skipped: number }>(
        'fs_compress',
        { paths: a.paths, to: a.to, overwrite: a.overwrite, min_free: EXTERNAL_MIN_FREE },
        { timeoutMs: 30 * 60_000, attempts: 40 },
      ),
    );
    return { files: Number(res.files) || 0, folders: Number(res.folders) || 0, bytes: Number(res.bytes) || 0, skipped: Number(res.skipped) || 0 };
  }
}

function joinPath(dir: string, rel: string): string {
  return dir === '' ? rel : `${dir}/${rel}`;
}

/** Into a stream the route sends, waiting while its reader is slower than the site. */
function write(dest: Writable, chunk: Buffer): Promise<void> {
  if (dest.destroyed) return Promise.reject(new Error('The download was cancelled'));
  if (dest.write(chunk)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const done = (err?: Error) => {
      dest.off('drain', ok);
      dest.off('close', closed);
      if (err) reject(err);
      else resolve();
    };
    const ok = () => done();
    const closed = () => done(new Error('The download was cancelled'));
    dest.once('drain', ok);
    dest.once('close', closed);
  });
}

/** One chunk of an upload at a time: a chunk sent again waits for its first copy, then finds it landed. */
async function oneAtATime<T>(key: string, work: () => Promise<T>): Promise<T> {
  const before = uploadsBusy.get(key);
  const mine = before ? before.then(work) : work();
  const settled = mine.then(
    () => undefined,
    () => undefined,
  );
  uploadsBusy.set(key, settled);
  try {
    return await mine;
  } finally {
    if (uploadsBusy.get(key) === settled) uploadsBusy.delete(key);
  }
}

function remember(key: string, record: { path: string; size: number; offset: number; sha: string; result: SiteUploadChunkDto }): void {
  const now = Date.now();
  for (const [k, old] of finishedUploads) {
    if (now - old.at <= FINISHED_UPLOAD_TTL_MS && finishedUploads.size < FINISHED_UPLOADS_KEPT) break;
    finishedUploads.delete(k);
  }
  finishedUploads.set(key, { ...record, at: now });
}
