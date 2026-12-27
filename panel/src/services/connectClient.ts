// @docs integrations/connect-commands, sites/external
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import {
  PluginClient,
  PluginSourceError,
  sha256,
  type Answer,
  type CallOptions,
  type PingAnswer,
  type PluginClientOptions,
  type PluginProtocol,
  type Transport,
} from './pluginClient.js';

/**
 * The panel's side of the Connect protocol (docs/internal/connect-protocol.md): every request to
 * WPL7 Connect on a site hosted elsewhere, signed with the connection's Ed25519 key. The
 * transport, the retries and the paging actions a backup pulls with are PluginClient's; this adds
 * the signature, the site's home in every request, and the actions only a connected site has.
 */

export const CONNECT_PROTOCOL = { min: 1, max: 1 } as const;

/** The canonical string a request's signature covers (section 3). */
export function connectCanonical(connectionId: number, home: string, action: string, timestamp: number, nonce: string, body: Buffer): string {
  return ['WPL7-CONNECT-V1', String(connectionId), home, action, String(timestamp), nonce, sha256(body)].join('\n');
}

/** `ed25519=<base64url>` over the canonical string. */
export function connectSignature(privateKeyPem: string, canonical: string): string {
  const key = crypto.createPrivateKey(privateKeyPem);
  return `ed25519=${crypto.sign(null, Buffer.from(canonical, 'utf8'), key).toString('base64url')}`;
}

/** A fresh key pair: the private key as PKCS8 PEM for the panel, the public one raw in base64url for the plugin. */
export function connectKeyPair(): { privateKey: string; publicKey: string } {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' }) as { x?: string };
  if (!jwk.x) throw new Error('Could not read the new public key');
  return { privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), publicKey: jwk.x };
}

export function connectProtocol(connectionId: number, home: string, privateKeyPem: string): PluginProtocol {
  const key = crypto.createPrivateKey(privateKeyPem);
  const encodedHome = encodeURIComponent(home);
  return {
    marker: 'x-wpl7-connect',
    queryVar: 'wpl7-connect',
    version: 1,
    budgeted: ['snapshot', 'files', 'bundle', 'sql', 'fs_bundle', 'fs_walk', 'fs_search', 'fs_delete', 'fs_extract'],
    sign(action, timestamp, nonce, body) {
      const canonical = connectCanonical(connectionId, home, action, timestamp, nonce, body);
      const signature = `ed25519=${crypto.sign(null, Buffer.from(canonical, 'utf8'), key).toString('base64url')}`;
      return {
        headers: {
          'x-wpl7-site': String(connectionId),
          'x-wpl7-home': encodedHome,
          'x-wpl7-timestamp': String(timestamp),
          'x-wpl7-nonce': nonce,
          'x-wpl7-signature': signature,
        },
        query: { _site: String(connectionId), _home: encodedHome, _ts: String(timestamp), _nonce: nonce, _sig: signature },
      };
    },
    words: {
      site: 'the site',
      Site: 'The site',
      host: "the site's host",
      Host: "The site's host",
      refused: 'WPL7 Connect on the site refused the panel. It was disconnected or replaced there: reconnect the site from its Settings tab.',
      paths: '/wp-json/wpl7-connect/ and ?wpl7-connect=',
    },
  };
}

export interface ConnectPing extends PingAnswer {
  home?: string;
  wp?: string;
  php?: string;
  commands?: string[];
  loader?: boolean;
  fs_method?: string;
  file_mods?: boolean;
  /** 1 while WordPress lets search engines in, else 0. Not there before 1.2.1. */
  blog_public?: number;
  offer_seen?: string | null;
}

/** One row of the inventory, in WP-CLI's `plugin list` / `theme list` words. */
export type InventoryRow = Record<string, unknown>;

export interface InventoryAnswer {
  core: { version: string | null; update: { version: string; type: 'major' | 'minor' | null } | null } | null;
  plugins: InventoryRow[];
  themes: InventoryRow[];
  partial: boolean;
}

export interface UpdateResult {
  ok: boolean;
  from: string | null;
  to: string | null;
  error?: string;
  rollback: boolean;
}

export interface OpAnswer {
  op: string;
  state: 'running' | 'done';
  result?: UpdateResult;
}

export interface RestAnswer {
  status: number;
  headers: Record<string, string>;
  body: string;
  truncated: boolean;
}

/** The first WPL7 Connect with `read`. */
export const CONNECT_READ_VERSION = '1.2.0';

function restAnswer(answer: Answer): RestAnswer {
  const json = answer.json as Partial<RestAnswer> | null;
  return {
    status: Number(json?.status ?? 0),
    headers: (json?.headers ?? {}) as Record<string, string>,
    body: typeof json?.body === 'string' ? json.body : '',
    truncated: json?.truncated === true,
  };
}

export interface RunAnswer {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** Skip these, for this one request (section 10): what the must-use loader takes. */
export interface Rescue {
  skipPlugins?: string[];
  skipTheme?: boolean;
}

export interface ConnectClientOptions extends PluginClientOptions {
  connectionId: number;
  privateKey: string;
}

/** WP-CLI's global flags that WPL7 Connect refuses: the command does not run (section 6, run). */
const REFUSED_FLAGS = ['path', 'url', 'ssh', 'http', 'skip-plugins', 'skip-themes', 'skip-packages', 'require', 'exec', 'context', 'prompt'];
/** WP-CLI's global flags that change only how WP-CLI itself talks: dropped. */
const DROPPED_FLAGS = ['quiet', 'debug', 'color'];

/**
 * WP-CLI's global flags, as WPL7 Connect deals with them before any command runs: `--user=<who>`
 * taken out, the output flags dropped, the ones that would reach outside the site refused. The
 * plugin's WPL7_Connect_Commands::global_flags(), held to the same vectors (`globalFlags`), so the
 * panel answers `wp help …` itself with the words the plugin would answer a command with.
 */
export function connectGlobalFlags(args: readonly string[]): { args: string[]; user: string | null } | { error: string } {
  const out: string[] = [];
  let user: string | null = null;
  for (const arg of args) {
    let flag: string | null = null;
    let value: string | boolean = true;
    let m: RegExpExecArray | null;
    if ((m = /^--no-([^=]+)$/.exec(arg))) {
      flag = m[1]!;
      value = false;
    } else if ((m = /^--([^=]+)$/.exec(arg))) {
      flag = m[1]!;
    } else if ((m = /^--([^=]+)=(.*)$/s.exec(arg))) {
      flag = m[1]!;
      value = m[2]!;
    }
    if (flag === 'user') {
      if (typeof value !== 'string' || value === '') return { error: '--user needs a value.' };
      user = value;
      continue;
    }
    if (flag !== null && REFUSED_FLAGS.includes(flag)) return { error: `--${flag} is not available through WPL7 Connect.` };
    if (flag !== null && DROPPED_FLAGS.includes(flag)) continue;
    out.push(arg);
  }
  return { args: out, user };
}

/**
 * A file or database action the site refused (409 `file` or `database`, section 6, Files and
 * Database): `reason` says why, in the protocol's words, with the path it is about and what else
 * goes with it. The caller words it for its user.
 */
export class ConnectRefusal extends Error {
  constructor(
    readonly code: string,
    readonly reason: string,
    readonly fields: Record<string, unknown>,
  ) {
    super(typeof fields.message === 'string' ? fields.message : `${code}: ${reason}`);
    this.name = 'ConnectRefusal';
  }

  get path(): string | null {
    return typeof this.fields.path === 'string' ? this.fields.path : null;
  }
}

/** One entry as `fs_list`, `fs_stat` and `fs_walk` give it (section 6, Files). */
export interface FsRecord {
  name?: string;
  nb?: string;
  p?: string;
  pb?: string;
  t: 'f' | 'd' | 'l' | 'o';
  s: number;
  m: number;
  md: string;
  u: number;
  g: number;
  r: boolean;
  w: boolean;
  l?: string;
  lt?: 'f' | 'd' | 'l' | 'o' | null;
}

export type FsBundleFile =
  | { path: string; size: number; mtime: number; mode: string; sha256: string; data: Buffer }
  | { path: string; error: string; size?: number };

/**
 * A cell of `db_query`, as the plugin sends it: text, null, `{x: base64}` for bytes, and a value
 * over the batch's `max_cell` cut, with its whole length in bytes: `{c, n}` text, `{x, n}` bytes.
 */
export type DbQueryCell = string | null | { x: string; n?: number } | { c: string; n: number };
export type DbQueryResult =
  | { kind: 'rows'; columns: { name: string; type: number; charset: number; flags: number; length: number }[]; rows: DbQueryCell[][]; truncated: boolean; ms: number }
  | { kind: 'ok'; affected: number; insert_id: string; info: string; warnings: number; ms: number }
  | { kind: 'error'; errno: number; sqlstate: string; message: string };

export interface DbInfo {
  name: string | null;
  server: string | null;
  prefix: string;
  charset: string;
  collation: string;
  problem: string | null;
}

/** The largest file a bundle carries (section 6, fs_bundle). */
const BUNDLE_FILE_BYTES = 1024 * 1024;

/** A result of `db_query` in the shape the protocol gives it, cells and all. */
function dbResultOk(r: unknown): r is DbQueryResult {
  if (!r || typeof r !== 'object') return false;
  const x = r as Record<string, unknown>;
  if (x.kind === 'ok') return typeof x.affected === 'number';
  if (x.kind === 'error') return typeof x.message === 'string' && typeof x.errno === 'number';
  if (x.kind !== 'rows' || !Array.isArray(x.columns) || !Array.isArray(x.rows)) return false;
  const cellOk = (c: unknown) => {
    if (c === null || typeof c === 'string') return true;
    if (!c || typeof c !== 'object') return false;
    const cell = c as { x?: unknown; c?: unknown; n?: unknown };
    if (cell.n !== undefined && (typeof cell.n !== 'number' || !Number.isSafeInteger(cell.n) || cell.n < 0)) return false;
    return typeof cell.x === 'string' || (typeof cell.c === 'string' && typeof cell.n === 'number');
  };
  return (
    x.columns.every((c) => !!c && typeof c === 'object' && typeof (c as { name?: unknown }).name === 'string') &&
    x.rows.every((row) => Array.isArray(row) && row.every(cellOk))
  );
}

/** An op id: the panel's name for one change, which the site runs once (section 6, Changes). */
export const newOp = (): string => crypto.randomBytes(16).toString('hex');

/** A registered command nobody registered: the 404 of `help` and `run`. */
export class UnknownCommandError extends Error {
  constructor(readonly command: string) {
    super(`'${command}' is not a registered command on this site`);
    this.name = 'UnknownCommandError';
  }
}

export class ConnectClient extends PluginClient {
  constructor(opts: ConnectClientOptions) {
    super(connectProtocol(opts.connectionId, opts.home, opts.privateKey), opts);
  }

  /** `ping`, with the panel's update offer when there is one (section 12). */
  override ping(body: { offer?: { version: string; package: string; expires: number } } = {}): Promise<ConnectPing> {
    return super.ping(body) as Promise<ConnectPing>;
  }

  async info(): Promise<unknown> {
    return (await this.call('info', {})).json;
  }

  async inventory(opts: { check?: boolean; rescue?: Rescue } = {}): Promise<InventoryAnswer> {
    const answer = await this.call('inventory', { check: opts.check ?? true, ...rescueParams(opts.rescue) }, rescueOptions(opts.rescue, 180_000));
    const json = answer.json as Partial<InventoryAnswer> | null;
    return {
      core: json?.core ?? null,
      plugins: Array.isArray(json?.plugins) ? json.plugins : [],
      themes: Array.isArray(json?.themes) ? json.themes : [],
      partial: json?.partial === true,
    };
  }

  /**
   * One update (section 6). A plugin or theme answers when it is done; a core update may answer
   * `running`, and is polled with `op` until it is done or `timeoutMs` passes.
   */
  async update(
    params: { op: string; kind: 'plugin' | 'theme' | 'core' | 'db'; slug?: string; version?: string; user?: string },
    opts: { pollMs?: number; timeoutMs?: number } = {},
  ): Promise<OpAnswer> {
    let answer: OpAnswer;
    try {
      answer = (await this.call('update', params, { attempts: 1, timeoutMs: 15 * 60_000 })).json as unknown as OpAnswer;
    } catch (err) {
      // The answer was lost on its way (a proxy gave up, the connection dropped): the plugin
      // keeps the op's state, and says how it went.
      if (err instanceof PluginSourceError && err.fatal) throw err;
      answer = { op: params.op, state: 'running' };
    }
    const deadline = this.now() + (opts.timeoutMs ?? 15 * 60_000);
    while (answer.state !== 'done') {
      if (this.now() > deadline) {
        return { op: params.op, state: 'done', result: { ok: false, from: null, to: null, rollback: false, error: 'The update did not finish within 15 minutes.' } };
      }
      await this.sleep(opts.pollMs ?? 5000);
      const polled = await this.call('op', { op: params.op }, { pass: [404] });
      if (polled.status === 404) {
        return { op: params.op, state: 'done', result: { ok: false, from: null, to: null, rollback: false, error: 'The site does not know this update: it never started.' } };
      }
      answer = polled.json as unknown as OpAnswer;
    }
    return answer;
  }

  async rollback(op: string, items: { kind: 'plugin' | 'theme'; slug: string }[], rescue?: Rescue): Promise<{ kind: string; slug: string; ok: boolean; error?: string }[]> {
    const answer = await this.call('rollback', { op, items, ...rescueParams(rescue) }, rescueOptions(rescue, 300_000));
    const json = answer.json as { items?: { kind: string; slug: string; ok: boolean; error?: string }[] } | null;
    return json?.items ?? [];
  }

  async cleanup(op: string): Promise<void> {
    await this.call('cleanup', { op });
  }

  async component(params: {
    kind: 'plugin' | 'theme';
    slug: string;
    action: 'activate' | 'deactivate' | 'delete' | 'install';
    source?: { wporg: string } | { url: string };
    activate?: boolean;
    /** The administrator it runs as (section 6): hooks of the change see who made it. */
    user?: string;
  }): Promise<{ ok: boolean; status?: string; error?: string; warning?: string }> {
    const answer = await this.call('component', params, { attempts: 2, timeoutMs: 10 * 60_000, pass: [404] });
    if (answer.status === 404) return { ok: false, error: `${params.kind === 'plugin' ? 'Plugin' : 'Theme'} "${params.slug}" is not installed on the site.` };
    return answer.json as unknown as { ok: boolean; status?: string; error?: string; warning?: string };
  }

  async rest(params: { method: string; route: string; query?: string; body?: unknown; user?: string }, timeoutMs = 50_000): Promise<RestAnswer> {
    return restAnswer(await this.call('rest', params, { attempts: 1, timeoutMs }));
  }

  /** A GET with the site's database read-only (section 6, read). CONNECT_READ_VERSION or later has it. */
  async read(params: { route: string; query?: string; user: string }, timeoutMs = 50_000): Promise<RestAnswer> {
    return restAnswer(await this.call('read', params, { attempts: 1, timeoutMs }));
  }

  async commands(): Promise<{ name: string; summary: string }[]> {
    const json = (await this.call('commands', {})).json as { commands?: { name: string; summary: string }[] } | null;
    return json?.commands ?? [];
  }

  /**
   * The text a registered command's help gives for these words; UnknownCommandError for none.
   * `attempts` and `timeoutMs` bound it inside a caller's own limit, as `run` is bound.
   */
  async help(words: string[], opts: { attempts?: number; timeoutMs?: number } = {}): Promise<string> {
    const answer = await this.call('help', { words }, { pass: [404], ...opts });
    if (answer.status === 404) throw new UnknownCommandError(words.join(' '));
    return String((answer.json as { text?: unknown } | null)?.text ?? '');
  }

  /** Run a registered command; UnknownCommandError when nobody registered `args[0]`. */
  async run(args: string[], opts: { stdin?: string; timeoutMs?: number } = {}): Promise<RunAnswer> {
    const answer = await this.call(
      'run',
      { args, ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}) },
      { attempts: 1, pass: [404], timeoutMs: opts.timeoutMs ?? 58_000 },
    );
    if (answer.status === 404) throw new UnknownCommandError(args[0] ?? '');
    const json = answer.json as { stdout?: unknown; stderr?: unknown; exit_code?: unknown } | null;
    return {
      stdout: typeof json?.stdout === 'string' ? json.stdout : '',
      stderr: typeof json?.stderr === 'string' ? json.stderr : '',
      exitCode: typeof json?.exit_code === 'number' ? json.exit_code : 1,
    };
  }

  async login(user: string | null, rescue?: Rescue): Promise<{ url: string; user: string; expiresIn: number }> {
    const answer = await this.call('login', { ...(user ? { user } : {}), ...rescueParams(rescue) }, rescueOptions(rescue, 30_000));
    const json = answer.json as { url?: string; user?: string; expires_in?: number } | null;
    if (!json?.url) throw new PluginSourceError('The site did not send a login link.', false, 'login');
    return { url: json.url, user: String(json.user ?? user ?? ''), expiresIn: Number(json.expires_in ?? 120) };
  }

  async disconnect(): Promise<void> {
    await this.call('disconnect', {}, { attempts: 2 });
  }

  /** The transport that worked last, for the connection's record. */
  get transportUsed(): Transport | null {
    return this.state.transport;
  }

  // ------------------------------------------------------------------ files and the database

  /**
   * A file or database action. Its refusals (409 `file`, `database`, `op_done`) come back as a
   * ConnectRefusal; `busy` is waited out, as the client waits out a busy snapshot.
   */
  private async act<T>(action: string, params: Record<string, unknown>, opts: CallOptions = {}): Promise<{ json: T; answer: Answer }> {
    const answer = await this.call(action, params, { ...opts, pass: [409, ...(opts.pass ?? [])] });
    if (answer.status === 409) {
      const error = (answer.json?.error ?? {}) as Record<string, unknown>;
      const code = typeof error.code === 'string' ? error.code : 'conflict';
      const reason = typeof error.reason === 'string' ? error.reason : code;
      throw new ConnectRefusal(code, reason, error);
    }
    return { json: answer.json as T, answer };
  }

  fsList(path: string, limit: number): Promise<{ path: string; writable: boolean; entries: FsRecord[]; truncated: boolean; file_mods?: boolean }> {
    return this.act<{ path: string; writable: boolean; entries: FsRecord[]; truncated: boolean; file_mods?: boolean }>('fs_list', { path, limit }).then(
      (a) => a.json,
    );
  }

  fsStat(path: string): Promise<FsRecord> {
    return this.act<{ entry: FsRecord }>('fs_stat', { path }).then((a) => a.json.entry);
  }

  /** Part of one file, as `range` gives part of a snapshot's, through the encoding that works. */
  async fsRead(path: string, offset: number, length: number): Promise<{ data: Buffer; size: number; mtime: number; ino: number | null; wholeSha256: string | null }> {
    for (;;) {
      const encoding = this.state.encoding;
      const { answer } = await this.act<unknown>('fs_read', { path, offset, length, encoding }, { binary: encoding === 'raw' });
      const read = this.decodeRange(answer, encoding, length, `Part of "${path}"`);
      if (read) return read;
    }
  }

  /** Several small files whole (section 6, Files); `next` is the first path not answered for. */
  async fsBundle(paths: string[], maxBytes: number): Promise<{ files: FsBundleFile[]; next: number | null }> {
    const encoding = this.gzipOk ? 'gzip' : 'base64';
    const { json } = await this.act<{ files?: Record<string, unknown>[]; next?: number | null }>('fs_bundle', { paths, max_bytes: maxBytes, encoding });
    if (!json || !Array.isArray(json.files)) throw new PluginSourceError('The site sent no files back.', false, 'mangled');
    const next = json.next === null || json.next === undefined ? null : Number(json.next);
    // The first path not answered for: past the first, and before the end, or the reading goes nowhere.
    if (next !== null && (!Number.isSafeInteger(next) || next < 1 || next >= paths.length)) {
      throw new PluginSourceError('The site lost its place in the files it was sending.', false, 'mangled');
    }
    const files: FsBundleFile[] = [];
    for (const f of json.files) {
      if (!f || typeof f !== 'object') continue;
      const path = String(f.path ?? '');
      if (typeof f.error === 'string') {
        files.push({ path, error: f.error, ...(typeof f.size === 'number' ? { size: f.size } : {}) });
        continue;
      }
      const raw = Buffer.from(String(f.data ?? ''), 'base64');
      // A file of a bundle is at most 1 MiB: nothing it carries may inflate past that.
      let data: Buffer;
      try {
        data = encoding === 'gzip' ? zlib.gunzipSync(raw, { maxOutputLength: BUNDLE_FILE_BYTES + 1 }) : raw;
      } catch {
        throw new PluginSourceError(`A file arrived altered (${path}).`, false, 'mangled');
      }
      const sum = String(f.sha256 ?? '');
      if (data.length > BUNDLE_FILE_BYTES || sha256(data) !== sum) throw new PluginSourceError(`A file arrived altered (${path}).`, false, 'mangled');
      files.push({ path, size: data.length, mtime: Number(f.mtime) || 0, mode: String(f.mode ?? '644'), sha256: sum, data });
    }
    return { files, next };
  }

  async fsWalk(path: string, cursor: string | null, limit: number): Promise<{ entries: FsRecord[]; next: string | null }> {
    const { json } = await this.act<{ entries?: unknown; next?: unknown }>('fs_walk', { path, cursor, limit });
    if (!json || !Array.isArray(json.entries) || (json.next !== null && typeof json.next !== 'string')) {
      throw new PluginSourceError('The site sent a walk the panel cannot read.', false, 'mangled');
    }
    return { entries: json.entries.filter((e): e is FsRecord => !!e && typeof e === 'object'), next: json.next as string | null };
  }

  async fsSearch(params: {
    path: string;
    q: string;
    mode: 'name' | 'content';
    case: boolean;
    regex: boolean;
    include: string[];
    cursor: string | null;
    max: number;
  }): Promise<{ matches: { p: string; t?: FsRecord['t']; n?: number; x?: string }[]; truncated: boolean; next: string | null }> {
    const { json } = await this.act<{ matches?: unknown; truncated?: unknown; next?: unknown }>('fs_search', params);
    if (!json || !Array.isArray(json.matches) || (json.next !== null && typeof json.next !== 'string')) {
      throw new PluginSourceError('The site sent search results the panel cannot read.', false, 'mangled');
    }
    return {
      matches: json.matches.filter((m): m is { p: string } => !!m && typeof m === 'object' && typeof (m as { p?: unknown }).p === 'string'),
      truncated: json.truncated === true,
      next: json.next as string | null,
    };
  }

  /** One piece of an upload (section 6, fs_upload): safe to send again, by its offset. */
  fsUpload(params: {
    id: string;
    path: string;
    offset: number;
    size: number;
    data: Buffer;
    mode: 'create' | 'replace' | 'any';
    ifSha256?: string;
    sha256?: string;
    lint?: 'php';
    minFree: number;
  }): Promise<{ received: number; written: { entry: FsRecord; sha256: string } | null }> {
    const { data, ifSha256, sha256: whole, minFree, ...rest } = params;
    return this.act<{ received: number; written: { entry: FsRecord; sha256: string } | null }>(
      'fs_upload',
      {
        ...rest,
        data: data.toString('base64'),
        min_free: minFree,
        ...(ifSha256 ? { if_sha256: ifSha256 } : {}),
        ...(whole ? { sha256: whole } : {}),
      },
      { timeoutMs: 120_000 },
    ).then((a) => a.json);
  }

  async fsAbort(id: string, path: string): Promise<void> {
    await this.act('fs_abort', { id, path }, { attempts: 2 });
  }

  /**
   * A change to files, run once on the site whatever the retries (section 6, Changes). The answer
   * may be one kept from the first try, its own lost on the way.
   */
  fsChange<T>(action: 'fs_mkdir' | 'fs_move' | 'fs_copy' | 'fs_delete' | 'fs_chmod' | 'fs_extract' | 'fs_compress', params: Record<string, unknown>, opts: CallOptions = {}): Promise<T> {
    return this.act<T>(action, { op: newOp(), ...params }, { timeoutMs: 120_000, ...opts }).then((a) => a.json);
  }

  dbInfo(): Promise<DbInfo> {
    return this.act<DbInfo>('db_info', {}, { attempts: 2, timeoutMs: 30_000 }).then((a) => a.json);
  }

  /**
   * Statements in order, on one connection of the site's (section 6, db_query), to `database`: the
   * site runs none of them when its connection is on another one by now. `change`: they may change
   * something, so they carry an op and run once whatever the retries.
   */
  dbQuery(
    statements: string[],
    opts: {
      database: string;
      change?: boolean;
      /** The op to run it under, when the caller needs to name it (to stop it with dbKill); a new one otherwise. */
      op?: string;
      maxRows?: number;
      maxBytes?: number;
      maxCell?: number;
      timeS?: number;
      lockWaitS?: number;
      transaction?: boolean;
    },
  ): Promise<{ results: DbQueryResult[]; ms: number; rolledBack: boolean }> {
    const timeS = opts.timeS ?? 30;
    return this.act<{ results: DbQueryResult[]; ms: number; rolled_back?: unknown }>(
      'db_query',
      {
        database: opts.database,
        statements,
        ...(opts.change || opts.op ? { op: opts.op ?? newOp() } : {}),
        ...(opts.maxRows !== undefined ? { max_rows: opts.maxRows } : {}),
        ...(opts.maxBytes !== undefined ? { max_bytes: opts.maxBytes } : {}),
        ...(opts.maxCell !== undefined ? { max_cell: opts.maxCell } : {}),
        time_s: timeS,
        ...(opts.lockWaitS ? { lock_wait_s: opts.lockWaitS } : {}),
        ...(opts.transaction ? { transaction: true } : {}),
      },
      { timeoutMs: (timeS + 60) * 1000, ...(opts.change ? {} : { attempts: 3 }) },
    ).then((a) => {
      const results = a.json?.results;
      if (!Array.isArray(results) || !results.every(dbResultOk)) throw new PluginSourceError('The site sent database results the panel cannot read.', false, 'mangled');
      // False when a failed transaction's ROLLBACK could not undo everything: a table without transactions.
      return { results, ms: Number(a.json?.ms ?? 0), rolledBack: a.json?.rolled_back !== false };
    });
  }

  /** Stops the statement the batch of `op` runs now on the site (section 6, db_kill). */
  async dbKill(op: string): Promise<boolean> {
    const { json } = await this.act<{ killed?: unknown }>('db_kill', { op }, { attempts: 3, timeoutMs: 20_000 });
    return json?.killed === true;
  }
}

function rescueParams(rescue?: Rescue): Record<string, unknown> {
  if (!rescue) return {};
  return {
    ...(rescue.skipPlugins?.length ? { skip_plugins: rescue.skipPlugins } : {}),
    ...(rescue.skipTheme ? { skip_theme: true } : {}),
  };
}

/** A rescue goes through the must-use loader, which only the query transport reaches. */
function rescueOptions(rescue: Rescue | undefined, timeoutMs: number) {
  return rescue ? { only: 'query' as const, attempts: 2, timeoutMs } : { timeoutMs };
}
