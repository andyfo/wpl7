import crypto from 'node:crypto';
import zlib from 'node:zlib';

const sha256 = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
import type { PullRequest, PullResponse } from '../src/services/pluginClient.js';
import { connectCanonical } from '../src/services/connectClient.js';
import type { ExternalProbe } from '../src/lib/httpProbe.js';
import { compareVersions } from '../src/lib/wpVersions.js';
import { FakeSourceSite, type FakeFile, type FakeTable } from './importFake.js';

/**
 * A WordPress site hosted elsewhere with WPL7 Connect on it, as the panel's ConnectClient sees it
 * (docs/internal/connect-protocol.md): every request's Ed25519 signature checked against the
 * connection's public key and the site's home, the paging actions of the import's fake old site
 * (test/importFake.ts) for backups, and the actions only a connected site has - inventory,
 * updates with rollback, plugin and theme changes, the REST bridge, registered commands, login
 * links, disconnect. Plugins, themes and core live in memory. A test makes it misbehave: an update
 * that breaks the site, an address that changed, a gateway that cuts requests short.
 */

export interface FakePlugin {
  title: string;
  version: string;
  status: 'active' | 'inactive' | 'must-use' | 'dropin' | 'active-network';
  /** The version an update would bring, or null. */
  update?: string | null;
  file?: string;
  autoUpdate?: boolean;
}

export interface FakeTheme {
  title: string;
  version: string;
  status: 'active' | 'parent' | 'inactive';
  update?: string | null;
}

export type FakeCommand = (args: string[], stdin: string | null) => { stdout: string; stderr: string; exitCode: number };

export interface FakeReportExtra {
  admins?: { id: number; login: string; name: string }[];
  fs_method?: string;
  file_mods?: boolean;
  loader?: boolean;
}

const b64urlToBuf = (s: string) => Buffer.from(s, 'base64url');

export class FakeConnectedSite extends FakeSourceSite {
  /** The connection the plugin holds: its id and the panel's public key (raw, base64url). Null once disconnected. */
  connection: { id: number; publicKey: string } | null;
  plugins = new Map<string, FakePlugin>();
  themes = new Map<string, FakeTheme>();
  core = { version: '7.1.2', update: null as { version: string; type: 'major' | 'minor' } | null, dbVersion: 60421, filesDbVersion: 60421 };
  commands = new Map<string, { summary: string; help: string; run: FakeCommand }>();
  /** The site answers at this address now; requests for another home get `home_changed`. */
  currentHome: string;
  /** Plugins whose update breaks the site: after it, every request but a rescue answers 500. */
  fatalAfterUpdate = new Set<string>();
  /** The plugins whose broken update the site has now, which a rescue has to skip. */
  broken = new Set<string>();
  /** Gateway timeouts (504 without the protocol header) for the next requests of these actions. */
  gatewayTimeouts = new Map<string, number>();
  /** Every REST request the bridge ran, with the user it ran as. */
  restCalls: { method: string; route: string; query: string; body: unknown; user: string | null }[] = [];
  /** Answers of the REST bridge, by `METHOD route`. */
  restAnswers = new Map<string, { status: number; body: unknown; headers?: Record<string, string> }>();
  /** Why `read` refuses a route (`detail`): `plugin_route`, or `database` where that cannot be made read-only. */
  readRefusals = new Map<string, string>();
  /** Login links minted, with the user. */
  logins: { user: string; url: string }[] = [];
  /** Updates the site ran, as `kind:slug`, and rollbacks and clean-ups the panel asked for. */
  updates: string[] = [];
  /** Who each update and plugin or theme change ran as (`user`), as `action:kind:slug=user`. */
  actedAs: string[] = [];
  /** A plugin or theme change's answer, by `action:kind:slug`, in place of the fake's own: what a plugin's code made of it. */
  componentAnswers = new Map<string, Record<string, unknown>>();
  rollbacks: { op: string; items: { kind: string; slug: string }[]; skipPlugins: string[]; skipTheme: boolean }[] = [];
  cleanups: string[] = [];
  /** The update offer the last ping carried. */
  offer: { version: string; package: string; expires: number } | null = null;
  /** PHP_VERSION on the site, as its report and every ping say it. */
  php = '8.3.35';
  /** 1 while WordPress lets search engines in, else 0. Null: a WPL7 Connect before 1.2.1, whose ping does not say. */
  blogPublic: 0 | 1 | null = 1;
  /** Permission bits by path; 644 for a file and 755 for a folder otherwise. */
  modes = new Map<string, string>();
  /** The largest request body the site's front proxy lets through: a larger one is its 413, without the protocol header. */
  maxBody = Infinity;
  /** Actions whose next answer is lost on its way back after the site did the work (a gateway gave up). */
  loseAnswer = new Map<string, number>();
  /** Every `db_query` batch, as sent. */
  dbBatches: { statements: string[]; op: string | null; transaction: boolean; maxRows: number | null; lockWaitS: number | null }[] = [];
  /** What a batch answers; an `ok` per statement unless a test says otherwise. */
  dbAnswer: (statements: string[]) => Record<string, unknown>[] = (statements) =>
    statements.map(() => ({ kind: 'ok', affected: 1, insert_id: '0', info: '', warnings: 0, ms: 1 }));
  /** Extra entries a walk reports, as a site that misbehaves would: names the panel must not take. */
  walkExtra: Record<string, unknown>[] = [];
  /** Requests a delete takes before it says it is done. */
  deleteRounds = 1;
  /** What `fs_bundle` answers in place of the files, as a site that misbehaves would. */
  bundleAnswer: ((paths: string[]) => unknown) | null = null;
  /** What `fs_list` answers in place of the folder, as a site that misbehaves would. */
  listAnswer: unknown = null;
  /** A file's mtime and inode as fs_read answers them; a test changes them between two reads. */
  stamps = new Map<string, { mtime: number; ino: number }>();
  /** Paths the site's PHP cannot read: fs_read refuses such a file, fs_list and fs_walk such a folder. */
  unreadable = new Set<string>();
  /** False: a failed transaction's ROLLBACK leaves what it changed, as a MyISAM table does (`rolled_back: false`). */
  dbRollsBack = true;
  /** `db_query` batches with an op wait here until a `db_kill` names it (or 20 s), then end as interrupted; reads go on. */
  holdDb = false;
  /** The database wp-config.php names: a batch for another one runs nothing. */
  dbName = 'shop_db';
  /** The ops `db_kill` stopped. */
  killed: string[] = [];
  /** What a test makes an op answer instead of running: a site whose PHP died mid-change says `op_unknown`. */
  opAnswers = new Map<string, PullResponse>();
  private held = new Map<string, () => void>();
  /** Every `fs_extract` and `fs_compress`, with its parameters. */
  archives: { action: string; params: Record<string, unknown> }[] = [];
  private parts = new Map<string, { path: string; data: Buffer }>();
  private uploaded = new Map<string, { path: string; offset: number; sha: string; answer: PullResponse }>();
  private kept = new Map<string, PullResponse>();
  private deleteCalls = 0;
  readonly extra: FakeReportExtra;
  private ops = new Map<string, { state: 'running' | 'done'; result?: Record<string, unknown>; kind: string; slug: string; previous?: FakePlugin | FakeTheme }>();

  constructor(
    opts: {
      connectionId: number;
      publicKey: string;
      host?: string;
      prefix?: string;
      files?: Record<string, FakeFile>;
      tables?: FakeTable[];
      maxBytes?: number;
    } & FakeReportExtra,
  ) {
    super(
      { token: 'unused', importId: 0, host: opts.host ?? 'shop.example.org', prefix: opts.prefix ?? 'wp_', files: opts.files ?? {}, tables: opts.tables ?? [], maxBytes: opts.maxBytes },
      { name: 'wpl7-connect', marker: 'x-wpl7-connect' },
    );
    this.connection = { id: opts.connectionId, publicKey: opts.publicKey };
    this.currentHome = this.home;
    // A statement that runs until it is stopped: the batch waits for db_kill, and ends interrupted.
    const inner = this.transport;
    this.transport = async (req) => {
      const action = req.url.pathname.split('/').pop() === 'db_query' || req.url.searchParams.get('wpl7-connect') === 'db_query';
      const op = action && this.holdDb ? ((JSON.parse(req.body.toString('utf8') || '{}') as { op?: string }).op ?? '') : '';
      if (op !== '') {
        let stop = () => undefined as void;
        const stopped = new Promise<void>((resolve) => {
          stop = resolve;
        });
        this.held.set(op, stop);
        await Promise.race([stopped, new Promise((r) => setTimeout(r, 20_000))]);
        this.held.delete(op);
        this.requests.push('db_query');
        return this.json(200, { results: [{ kind: 'error', errno: 1317, sqlstate: '70100', message: 'Query execution was interrupted' }], ms: 5 });
      }
      return inner(req);
    };
    this.extra = { admins: opts.admins, fs_method: opts.fs_method, file_mods: opts.file_mods, loader: opts.loader };
    this.plugins.set('akismet', { title: 'Akismet Anti-spam', version: '5.7.2', status: 'active', update: '5.8', file: 'akismet/akismet.php' });
    this.plugins.set('hello', { title: 'Hello Dolly', version: '1.7.2', status: 'inactive', file: 'hello.php' });
    this.plugins.set('wpl7-connect', { title: 'WPL7 Connect', version: '0.4.0', status: 'active', file: 'wpl7-connect/wpl7-connect.php' });
    this.themes.set('twentytwentyfive', { title: 'Twenty Twenty-Five', version: '1.5', status: 'active' });
    this.themes.set('twentytwentyfour', { title: 'Twenty Twenty-Four', version: '1.3', status: 'inactive', update: '1.4' });
  }

  /** What the plugin sends to `enroll` and answers to `info`. */
  report(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      protocol: 1,
      plugin: this.plugins.get('wpl7-connect')?.version ?? '0.4.0',
      time: Math.floor(Date.now() / 1000),
      endpoint: this.endpoint,
      home: this.currentHome,
      siteurl: this.currentHome,
      abspath: '/var/www/html/',
      content_dir: '/var/www/html/wp-content',
      uploads_dir: '/var/www/html/wp-content/uploads',
      multisite: false,
      windows: false,
      table_prefix: this.opts.prefix ?? 'wp_',
      wp: this.core.version,
      php: this.php,
      locale: 'en_US',
      blog_public: this.blogPublic ?? 1,
      admin_email: 'admin@shop.example.org',
      title: 'Example Shop',
      https: this.currentHome.startsWith('https://'),
      db: { server: 'MariaDB 11.4.5', bytes: 2_000_000, tables: (this.opts.tables ?? []).map((t) => ({ name: t.name, rows: t.rows.length, bytes: 1000, pk: t.pk })) },
      files: { count: Object.keys(this.opts.files).length, bytes: 4096, dirs: 3, links: 0, unreadable: 0, excluded: [] },
      dropins: [],
      mu_plugins: [],
      plugins: [...this.plugins.entries()].map(([slug, p]) => ({ file: p.file ?? `${slug}/${slug}.php`, slug, name: p.title, version: p.version, active: p.status === 'active' })),
      theme: { slug: 'twentytwentyfive', name: 'Twenty Twenty-Five', version: '1.5' },
      admins: this.extra.admins ?? [{ id: 1, login: 'admin', name: 'Admin' }, { id: 7, login: 'editor-in-chief', name: 'Chief' }],
      fs_method: this.extra.fs_method ?? 'direct',
      file_mods: this.extra.file_mods ?? true,
      loader: this.extra.loader ?? true,
      commands: [...this.commands.keys()],
      warnings: [],
      ...overrides,
    };
  }

  /** The home page answers 503 (another plugin's maintenance page), while WPL7 Connect still answers. */
  homeDown = false;

  /** The panel's uptime probe of the site's home page. */
  probe: ExternalProbe = async () => {
    if (this.broken.size > 0) return { ok: false, status: 500, ms: 12, certExpiresAt: null };
    if (this.homeDown) return { ok: false, status: 503, ms: 12, certExpiresAt: this.certExpiresAt };
    return { ok: true, status: 200, ms: 12, certExpiresAt: this.certExpiresAt };
  };
  certExpiresAt: number | null = Date.now() + 60 * 24 * 3600_000;

  /** A broken update answers 500 before the plugin is reached, unless the loader skips what broke it. */
  protected override beforeSignature(action: string, req: PullRequest, via: 'rest' | 'query'): PullResponse | null {
    if (req.body.length > this.maxBody) return { status: 413, headers: { 'content-type': 'text/html' }, body: Buffer.from('<h1>413 Request Entity Too Large</h1>') };
    const timeouts = this.gatewayTimeouts.get(action) ?? 0;
    if (timeouts > 0) {
      this.gatewayTimeouts.set(action, timeouts - 1);
      return { status: 504, headers: { 'content-type': 'text/html' }, body: Buffer.from('<h1>Gateway Timeout</h1>') };
    }
    if (this.broken.size === 0) return null;
    const params = JSON.parse(req.body.toString('utf8') || '{}') as { skip_plugins?: string[] };
    const skipped = new Set(params.skip_plugins ?? []);
    const rescued = via === 'query' && [...this.broken].every((slug) => skipped.has(this.plugins.get(slug)?.file ?? `${slug}/${slug}.php`));
    if (rescued) return null;
    return { status: 500, headers: { 'content-type': 'text/html' }, body: Buffer.from('<p>There has been a critical error on this website.</p>') };
  }

  protected override verify(action: string, req: PullRequest, now: number): PullResponse | null {
    if (!this.connection) return this.error(401, 'unauthorized');
    const site = req.headers['x-wpl7-site'];
    const homeHeader = req.headers['x-wpl7-home'] ?? '';
    const ts = Number(req.headers['x-wpl7-timestamp']);
    const nonce = req.headers['x-wpl7-nonce'] ?? '';
    const sig = req.headers['x-wpl7-signature'] ?? '';
    if (site !== String(this.connection.id) || !/^[0-9a-f]{32}$/.test(nonce) || !/^ed25519=[A-Za-z0-9_-]{86}$/.test(sig)) {
      return this.error(401, 'unauthorized');
    }
    const home = decodeURIComponent(homeHeader);
    const key = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: this.connection.publicKey }, format: 'jwk' });
    const canonical = connectCanonical(this.connection.id, home, action, ts, nonce, req.body);
    if (!crypto.verify(null, Buffer.from(canonical, 'utf8'), key, b64urlToBuf(sig.slice('ed25519='.length)))) {
      return this.error(401, 'unauthorized');
    }
    if (home !== this.currentHome) return this.error(409, 'home_changed', { home: this.currentHome });
    if (Math.abs(now - ts) > 300) return this.error(401, 'stale', { time: now });
    return null;
  }

  registerCommand(name: string, summary: string, run: FakeCommand, help = `NAME\n\n  wp ${name}\n\nDESCRIPTION\n\n  ${summary}\n`): void {
    this.commands.set(name, { summary, help, run });
  }

  protected override answer(action: string, p: Record<string, unknown>, now: number, via: 'rest' | 'query' = 'rest'): PullResponse {
    switch (action) {
      case 'ping': {
        if (p.offer && typeof p.offer === 'object') this.offer = p.offer as FakeConnectedSite['offer'];
        return this.json(200, {
          protocol: 1,
          plugin: this.plugins.get('wpl7-connect')?.version ?? '0.4.0',
          time: now,
          limits: { max_ms: 10000, max_bytes: this.maxBytes, max_row_bytes: 15 * 1024 * 1024 },
          transports: ['rest', 'query'],
          encodings: ['raw', 'base64', 'gzip'],
          actions: ['ping', 'info', 'snapshot', 'files', 'range', 'bundle', 'tables', 'sql', 'inventory', 'update', 'op', 'rollback', 'cleanup', 'component', 'rest', 'commands', 'help', 'run', 'login', 'disconnect'],
          home: this.currentHome,
          wp: this.core.version,
          php: this.php,
          commands: [...this.commands.keys()],
          loader: this.extra.loader ?? true,
          fs_method: this.extra.fs_method ?? 'direct',
          file_mods: this.extra.file_mods ?? true,
          ...(this.blogPublic === null ? {} : { blog_public: this.blogPublic }),
          offer_seen: this.offer?.version ?? null,
        });
      }
      case 'info':
        return this.json(200, this.report());
      case 'inventory':
        return this.json(200, this.inventory());
      case 'update':
        return this.update(p);
      case 'op': {
        const op = this.ops.get(String(p.op));
        if (!op) return this.error(404, 'not_found', { detail: 'op' });
        return this.json(200, { op: p.op, state: op.state, ...(op.result ? { result: op.result } : {}) });
      }
      case 'rollback': {
        const items = (p.items as { kind: string; slug: string }[]) ?? [];
        const op = this.ops.get(String(p.op));
        this.rollbacks.push({ op: String(p.op), items, skipPlugins: (p.skip_plugins as string[]) ?? [], skipTheme: p.skip_theme === true });
        const out = items.map((item) => {
          if (!op?.previous || op.slug !== item.slug) return { kind: item.kind, slug: item.slug, ok: false, error: 'No copy to roll back to.' };
          if (item.kind === 'plugin') this.plugins.set(item.slug, op.previous as FakePlugin);
          else this.themes.set(item.slug, op.previous as FakeTheme);
          this.broken.delete(item.slug);
          return { kind: item.kind, slug: item.slug, ok: true };
        });
        return this.json(200, { items: out });
      }
      case 'cleanup':
        this.cleanups.push(String(p.op));
        return this.json(200, { ok: true });
      case 'component':
        return this.component(p);
      case 'read':
        // An action an older plugin does not know.
        if (compareVersions(this.plugins.get('wpl7-connect')!.version, '1.2.0') < 0) return this.error(404, 'not_found', { detail: 'action' });
        if (this.readRefusals.has(String(p.route))) return this.error(422, 'unsupported', { detail: this.readRefusals.get(String(p.route)) });
      // falls through
      case 'rest': {
        const user = this.who(p.user);
        if (user === undefined) return this.error(422, 'unsupported', { detail: 'user' });
        const call = { method: action === 'read' ? 'GET' : String(p.method), route: String(p.route), query: String(p.query ?? ''), body: p.body, user };
        this.restCalls.push(call);
        const answer = this.restAnswers.get(`${call.method} ${call.route}`) ?? { status: 404, body: { code: 'rest_no_route', message: 'No route was found matching the URL and request method.' } };
        return this.json(200, { status: answer.status, headers: { 'content-type': 'application/json; charset=UTF-8', ...(answer.headers ?? {}) }, body: JSON.stringify(answer.body), truncated: false });
      }
      case 'commands':
        return this.json(200, { commands: [...this.commands.entries()].map(([name, c]) => ({ name, summary: c.summary })) });
      case 'help': {
        const words = (p.words as string[]) ?? [];
        if (words.length === 0) {
          return this.json(200, { text: `usage: wp <command>\n\n${[...this.commands.entries()].map(([n, c]) => `  ${n}  ${c.summary}`).join('\n')}\n` });
        }
        const cmd = this.commands.get(words[0]!);
        if (!cmd) return this.error(404, 'not_found', { detail: 'command' });
        return this.json(200, { text: cmd.help });
      }
      case 'run': {
        const args = (p.args as string[]) ?? [];
        const cmd = this.commands.get(args[0] ?? '');
        if (!cmd) return this.error(404, 'not_found', { detail: 'command' });
        const res = cmd.run(args, typeof p.stdin === 'string' ? p.stdin : null);
        return this.json(200, { stdout: res.stdout, stderr: res.stderr, exit_code: res.exitCode });
      }
      case 'login': {
        const user = this.who(p.user ?? '1');
        if (!user) return this.error(422, 'unsupported', { detail: 'user' });
        const url = `${this.currentHome}/?wpl7-connect-login=${crypto.randomBytes(12).toString('hex')}.${crypto.randomBytes(32).toString('base64url')}`;
        this.logins.push({ user, url });
        return this.json(200, { url, user, expires_in: 120 });
      }
      case 'disconnect':
        this.connection = null;
        return this.json(200, { ok: true });
      default:
        if (action.startsWith('fs_') || action.startsWith('db_')) return this.lost(action, this.filesAndDb(action, p));
        return super.answer(action, p, now, via);
    }
  }

  /** The login of the administrator `user` names, as the plugin finds one: digits are an id, not a login. Null for no one. */
  private who(user: unknown): string | null | undefined {
    if (user === undefined || user === null) return null;
    const admins = this.report().admins as { id: number; login: string }[];
    return admins.find((a) => (/^\d+$/.test(String(user)) ? a.id === Number(user) : a.login === user))?.login;
  }

  /** The answer, or - when a test says so - the work done and its answer lost on the way. */
  private lost(action: string, res: PullResponse): PullResponse {
    const n = this.loseAnswer.get(action) ?? 0;
    if (n > 0) {
      this.loseAnswer.set(action, n - 1);
      return { status: 504, headers: { 'content-type': 'text/html' }, body: Buffer.from('<h1>Gateway Timeout</h1>') };
    }
    return res;
  }

  // ------------------------------------------------------------------ files and the database (1.1.0)

  private fsRefuse(reason: string, path: string | undefined, extra: Record<string, unknown> = {}): PullResponse {
    return this.error(409, 'file', { reason, ...(path !== undefined ? { path } : {}), ...extra });
  }

  /** What is at a path: f, d or l, or null; folders are those named 'dir' and those files are in. */
  private kindAt(path: string): 'f' | 'd' | 'l' | null {
    if (path === '') return 'd';
    const f = this.opts.files[path];
    if (f === 'dir') return 'd';
    if (f !== undefined && typeof f === 'object' && !Buffer.isBuffer(f)) return 'l';
    if (f !== undefined) return 'f';
    return Object.keys(this.opts.files).some((k) => k.startsWith(`${path}/`)) ? 'd' : null;
  }

  private bytesAt(path: string): Buffer {
    const f = this.opts.files[path];
    return Buffer.isBuffer(f) ? f : Buffer.from(typeof f === 'string' ? f : '');
  }

  /** A link on the way, or at the end, that leads outside the site's folder. */
  private outside(path: string): boolean {
    const parts = path.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const f = this.opts.files[parts.slice(0, i).join('/')];
      if (f !== undefined && typeof f === 'object' && !Buffer.isBuffer(f) && f.link.startsWith('/')) return true;
    }
    return false;
  }

  private record(path: string, name = path.slice(path.lastIndexOf('/') + 1)): Record<string, unknown> {
    const kind = this.kindAt(path)!;
    const f = this.opts.files[path];
    return {
      name,
      t: kind,
      s: kind === 'f' ? this.bytesAt(path).length : 0,
      m: 1_700_000_000,
      md: this.modes.get(path) ?? (kind === 'd' ? '755' : '644'),
      u: 1001,
      g: 1001,
      r: !this.unreadable.has(path),
      w: true,
      ...(kind === 'l' && f !== undefined && typeof f === 'object' && !Buffer.isBuffer(f) ? { l: f.link, lt: f.link.startsWith('/') ? 'd' : this.kindAt(f.link) } : {}),
    };
  }

  private childrenOf(dir: string): string[] {
    const names = new Set<string>();
    const prefix = dir === '' ? '' : `${dir}/`;
    for (const k of Object.keys(this.opts.files)) {
      if (!k.startsWith(prefix) || k === dir) continue;
      names.add(k.slice(prefix.length).split('/')[0]!);
    }
    return [...names].sort();
  }

  /** Everything below a folder, folders before what is in them, names in order. */
  private below(dir: string): string[] {
    const out: string[] = [];
    for (const name of this.childrenOf(dir)) {
      const path = dir === '' ? name : `${dir}/${name}`;
      out.push(path);
      if (this.kindAt(path) === 'd') out.push(...this.below(path));
    }
    return out;
  }

  private own(path: string, whole: boolean): boolean {
    const plugin = 'wp-content/plugins/wpl7-connect';
    return path === plugin || path.startsWith(`${plugin}/`) || (whole && plugin.startsWith(`${path}/`));
  }

  private removeTree(path: string): void {
    for (const k of Object.keys(this.opts.files)) if (k === path || k.startsWith(`${path}/`)) delete this.opts.files[k];
  }

  private filesAndDb(action: string, p: Record<string, unknown>): PullResponse {
    const op = typeof p.op === 'string' ? p.op : null;
    const scripted = this.opAnswers.get(action);
    if (scripted) {
      this.opAnswers.delete(action);
      return scripted;
    }
    if (op && this.kept.has(op)) {
      const kept = this.kept.get(op)!;
      return { ...kept, headers: { ...kept.headers, 'x-wpl7-replayed': '1' } };
    }
    const res = this.fileAction(action, p);
    if (op && res.status === 200) this.kept.set(op, res);
    return res;
  }

  private fileAction(action: string, p: Record<string, unknown>): PullResponse {
    const path = typeof p.path === 'string' ? p.path : '';
    const changes = ['fs_upload', 'fs_mkdir', 'fs_move', 'fs_copy', 'fs_delete', 'fs_chmod', 'fs_extract', 'fs_compress'];
    if (changes.includes(action) && this.extra.file_mods === false) return this.fsRefuse('file_mods', undefined);
    switch (action) {
      case 'fs_list': {
        if (this.listAnswer) return this.json(200, this.listAnswer);
        if (this.outside(path)) return this.fsRefuse('outside', path);
        if (this.unreadable.has(path)) return this.fsRefuse('denied', path);
        const kind = this.kindAt(path);
        if (kind === null) return this.fsRefuse('not_found', path);
        if (kind !== 'd') return this.fsRefuse('wrong_type', path);
        const prefix = path === '' ? '' : `${path}/`;
        const mods = this.extra.file_mods !== false;
        const entries = this.childrenOf(path).map((n) => ({ ...this.record(`${prefix}${n}`, n), w: mods }));
        return this.json(200, { path, writable: mods, entries, truncated: false, ...(mods ? {} : { file_mods: false }) });
      }
      case 'fs_stat':
        if (this.kindAt(path) === null) return this.fsRefuse('not_found', path);
        return this.json(200, { entry: this.record(path) });
      case 'fs_read': {
        if (this.outside(path)) return this.fsRefuse('outside', path);
        const kind = this.kindAt(path);
        if (kind === null) return this.fsRefuse('not_found', path);
        if (kind !== 'f') return this.fsRefuse('wrong_type', path);
        if (this.unreadable.has(path)) return this.fsRefuse('denied', path);
        const all = this.bytesAt(path);
        const offset = Number(p.offset ?? 0);
        const length = Number(p.length);
        if (length > this.maxBytes) return this.error(413, 'too_large', { detail: 'length', max_bytes: this.maxBytes });
        const data = all.subarray(offset, offset + length);
        const stamp = this.stamps.get(path) ?? { mtime: 1_700_000_000, ino: 4242 };
        const headers = { 'x-wpl7-size': String(all.length), 'x-wpl7-mtime': String(stamp.mtime), 'x-wpl7-ino': String(stamp.ino), 'x-wpl7-range-sha256': sha256(data) };
        if (p.encoding === 'raw') {
          return { status: 200, headers: { 'content-type': 'application/octet-stream', [this.plugin.marker]: '1', ...headers }, body: data };
        }
        return this.json(200, { data: data.toString('base64'), size: all.length, mtime: stamp.mtime, ino: stamp.ino, sha256: sha256(data) }, headers);
      }
      case 'fs_bundle': {
        if (Number(p.max_bytes) > this.maxBytes) return this.error(422, 'unsupported', { detail: 'max_bytes' });
        if (this.bundleAnswer) return this.json(200, this.bundleAnswer(p.paths as string[]));
        const files = (p.paths as string[]).map((one) => {
          if (this.kindAt(one) !== 'f') return { path: one, error: 'missing' };
          const data = this.bytesAt(one);
          const sent = p.encoding === 'gzip' ? zlib.gzipSync(data) : data;
          if (data.length > 1024 * 1024) return { path: one, error: 'too_large', size: data.length };
          return { path: one, size: data.length, mtime: 1_700_000_000, mode: this.modes.get(one) ?? '644', sha256: sha256(data), data: sent.toString('base64') };
        });
        return this.json(200, { files, next: null });
      }
      case 'fs_walk': {
        if (!p.cursor && this.unreadable.has(path)) return this.fsRefuse('denied', path);
        const from = p.cursor ? Number(JSON.parse(String(p.cursor))) : 0;
        const all = this.below(path);
        const cut = path === '' ? 0 : path.length + 1;
        const limit = Number(p.limit ?? 1000);
        const page = all.slice(from, from + limit).map((one) => {
          const { name, ...rec } = this.record(one);
          void name;
          return { ...rec, p: one.slice(cut) };
        });
        const next = from + limit < all.length ? JSON.stringify(from + limit) : null;
        return this.json(200, { entries: [...(from === 0 ? this.walkExtra : []), ...page], next });
      }
      case 'fs_search': {
        const q = String(p.q);
        const fold = (t: string) => (p.case ? t : t.toLowerCase());
        const matches: Record<string, unknown>[] = [];
        for (const one of this.below(path)) {
          const name = one.slice(one.lastIndexOf('/') + 1);
          if (p.mode === 'name') {
            if (fold(name).includes(fold(q))) matches.push({ p: one, t: this.kindAt(one) });
          } else if (this.kindAt(one) === 'f') {
            this.bytesAt(one)
              .toString('utf8')
              .split('\n')
              .forEach((line, i) => {
                if (fold(line).includes(fold(q))) matches.push({ p: one, n: i + 1, x: line });
              });
          }
        }
        return this.json(200, { matches, truncated: false, next: null });
      }
      case 'fs_upload': {
        const id = String(p.id);
        const size = Number(p.size);
        const offset = Number(p.offset);
        const data = Buffer.from(String(p.data ?? ''), 'base64');
        const mode = String(p.mode ?? 'create');
        // The last piece again, its answer lost on the way: what it was answered (as the plugin keeps it).
        const done = this.uploaded.get(id);
        if (done && done.path === path && done.offset === offset && done.sha === sha256(data)) return done.answer;
        if (this.own(path, false)) return this.fsRefuse('protected', path);
        const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
        if (this.kindAt(parent) !== 'd') return this.fsRefuse('not_found', parent);
        const there = this.kindAt(path);
        const check = (): PullResponse | null => {
          if (there === 'd') return this.fsRefuse('wrong_type', path);
          if (mode === 'create' && there !== null) return this.fsRefuse('exists', path);
          if (mode === 'replace' && there === null) return this.fsRefuse('changed', path, { missing: true });
          if (mode === 'replace' && typeof p.if_sha256 === 'string' && sha256(this.bytesAt(path)) !== p.if_sha256) return this.fsRefuse('changed', path);
          return null;
        };
        if (offset === 0) {
          const refused = check();
          if (refused) return refused;
          this.parts.set(id, { path, data: Buffer.alloc(0) });
        }
        const part = this.parts.get(id);
        if (!part) return this.fsRefuse('upload_gone', path);
        if (part.data.length !== offset) return this.fsRefuse('offset', path, { received: part.data.length });
        part.data = Buffer.concat([part.data, data]);
        if (part.data.length < size) return this.json(200, { received: part.data.length, written: null });
        const refused = check();
        if (refused) return refused;
        if (typeof p.sha256 === 'string' && sha256(part.data) !== p.sha256) return this.fsRefuse('digest', path);
        if (p.lint === 'php' && /\.php$/i.test(path) && !/;\s*$/.test(part.data.toString('utf8').trim())) {
          this.parts.delete(id);
          return this.fsRefuse('syntax', path, { message: "syntax error, unexpected end of file, expecting \",\" or \";\"", line: 1 });
        }
        this.opts.files[path] = part.data;
        this.parts.delete(id);
        const answer = this.json(200, { received: size, written: { entry: this.record(path), sha256: sha256(part.data) } });
        this.uploaded.set(id, { path, offset, sha: sha256(data), answer });
        return answer;
      }
      case 'fs_abort':
        this.parts.delete(String(p.id));
        return this.json(200, { ok: true });
      case 'fs_mkdir':
        if (this.kindAt(path) !== null) return this.fsRefuse('exists', path);
        this.opts.files[path] = 'dir';
        return this.json(200, { entry: this.record(path) });
      case 'fs_move': {
        const from = String(p.from);
        const to = String(p.to);
        if (this.own(from, true) || this.own(to, false)) return this.fsRefuse('protected', this.own(from, true) ? from : to);
        if (this.kindAt(from) === null) return this.fsRefuse('not_found', from);
        if (this.kindAt(to) !== null && !p.overwrite) return this.fsRefuse('exists', to);
        for (const k of Object.keys(this.opts.files)) {
          if (k === from || k.startsWith(`${from}/`)) {
            this.opts.files[to + k.slice(from.length)] = this.opts.files[k]!;
            delete this.opts.files[k];
          }
        }
        return this.json(200, { entry: this.record(to) });
      }
      case 'fs_copy': {
        const from = String(p.from);
        const to = String(p.to);
        if (this.kindAt(to) !== null) return this.fsRefuse('exists', to);
        for (const k of Object.keys(this.opts.files)) {
          if (k === from || k.startsWith(`${from}/`)) this.opts.files[to + k.slice(from.length)] = this.opts.files[k]!;
        }
        return this.json(200, { entry: this.record(to) });
      }
      case 'fs_delete': {
        const paths = p.paths as string[];
        if (p.first !== false) {
          for (const one of paths) {
            if (this.own(one, true)) return this.fsRefuse('protected', one);
            if (this.kindAt(one) === null) return this.fsRefuse('not_found', one);
          }
        }
        this.deleteCalls++;
        if (this.deleteCalls < this.deleteRounds) return this.json(200, { done: false, deleted: 0 });
        this.deleteCalls = 0;
        for (const one of paths) this.removeTree(one);
        return this.json(200, { done: true, deleted: paths.length });
      }
      case 'fs_chmod':
        if (this.kindAt(path) === null) return this.fsRefuse('not_found', path);
        if (this.kindAt(path) === 'l') return this.fsRefuse('wrong_type', path);
        this.modes.set(path, String(p.mode));
        return this.json(200, { entry: this.record(path) });
      case 'fs_extract': {
        this.archives.push({ action, params: p });
        const next = p.next === undefined || p.next === null ? 0 : Number(p.next);
        if (next < 2) return this.json(200, { next: next + 1, entries: 3, files: 1, folders: 0, bytes: 10, skipped: next === 0 ? 1 : 0, archive: { size: 99, mtime: 1_700_000_000 } });
        return this.json(200, { next: null, entries: 3, files: 1, folders: 0, bytes: 10, skipped: 0, archive: { size: 99, mtime: 1_700_000_000 } });
      }
      case 'fs_compress': {
        this.archives.push({ action, params: p });
        const to = String(p.to);
        this.opts.files[to] = Buffer.from('PK\u0005\u0006');
        return this.json(200, { files: 2, folders: 1, bytes: 20, skipped: 0, entry: this.record(to) });
      }
      case 'db_info':
        return this.json(200, { name: this.dbName, server: 'MariaDB 10.11.6', prefix: this.opts.prefix ?? 'wp_', charset: 'utf8mb4', collation: 'utf8mb4_unicode_520_ci', problem: null });
      case 'db_query': {
        const statements = p.statements as string[];
        if (typeof p.database !== 'string' || p.database === '') return this.error(422, 'unsupported', { detail: 'database' });
        if (p.database !== this.dbName) {
          return this.error(409, 'database', { message: `The site uses another database now (${this.dbName}): reload the page.` });
        }
        this.dbBatches.push({
          statements,
          op: typeof p.op === 'string' ? p.op : null,
          transaction: p.transaction === true,
          maxRows: typeof p.max_rows === 'number' ? p.max_rows : null,
          lockWaitS: typeof p.lock_wait_s === 'number' ? p.lock_wait_s : null,
        });
        const results = this.dbAnswer(statements);
        const failed = p.transaction === true && results.some((r) => r.kind === 'error');
        return this.json(200, { results, ms: 3, ...(failed && !this.dbRollsBack ? { rolled_back: false } : {}) });
      }
      case 'db_kill': {
        const release = this.held.get(String(p.op));
        if (!release) return this.json(200, { killed: false });
        this.killed.push(String(p.op));
        release();
        return this.json(200, { killed: true });
      }
    }
    return this.error(404, 'not_found', { detail: 'action' });
  }

  private inventory(): Record<string, unknown> {
    const plugin = ([name, p]: [string, FakePlugin]) => ({
      name,
      title: p.title,
      status: p.status,
      version: p.version,
      update: p.update ? 'available' : 'none',
      update_version: p.update ?? '',
      auto_update: p.autoUpdate ? 'on' : 'off',
      file: p.file ?? `${name}/${name}.php`,
    });
    const theme = ([name, t]: [string, FakeTheme]) => ({
      name,
      title: t.title,
      status: t.status,
      version: t.version,
      update: t.update ? 'available' : 'none',
      update_version: t.update ?? '',
      auto_update: 'off',
    });
    return {
      core: { version: this.core.version, update: this.core.update },
      plugins: [...this.plugins.entries()].map(plugin),
      themes: [...this.themes.entries()].map(theme),
      partial: false,
    };
  }

  private update(p: Record<string, unknown>): PullResponse {
    this.actedAs.push(`update:${String(p.kind)}:${String(p.slug ?? p.version ?? '')}=${this.who(p.user) ?? '-'}`);
    const op = String(p.op ?? '');
    if (!/^[a-z0-9]{16,64}$/.test(op)) return this.error(422, 'unsupported', { detail: 'op' });
    if ((this.extra.fs_method ?? 'direct') !== 'direct') return this.error(422, 'unsupported', { detail: 'filesystem' });
    const kind = String(p.kind);
    const slug = String(p.slug ?? '');
    const done = (result: Record<string, unknown>, previous?: FakePlugin | FakeTheme) => {
      this.ops.set(op, { state: 'done', result, kind, slug, previous });
      return this.json(200, { op, state: 'done', result });
    };
    if (kind === 'plugin' || kind === 'theme') {
      const list = kind === 'plugin' ? this.plugins : this.themes;
      const item = list.get(slug) as FakePlugin | FakeTheme | undefined;
      if (!item) return this.error(404, 'not_found', { detail: kind });
      if (!item.update) return done({ ok: false, from: item.version, to: null, error: 'No update is available.', rollback: false });
      const previous = { ...item };
      const to = item.update;
      list.set(slug, { ...item, version: to, update: null } as never);
      this.updates.push(`${kind}:${slug}`);
      if (kind === 'plugin' && this.fatalAfterUpdate.has(slug)) this.broken.add(slug);
      return done({ ok: true, from: previous.version, to, rollback: true }, previous);
    }
    if (kind === 'core') {
      const from = this.core.version;
      if (!this.core.update || this.core.update.version !== p.version) return done({ ok: false, from, to: null, error: `WordPress ${String(p.version)} is not on offer.`, rollback: false });
      this.core.version = this.core.update.version;
      this.core.update = null;
      this.core.filesDbVersion++;
      this.updates.push('core');
      // A core update answers `running` at once; the panel asks `op` for the outcome.
      this.ops.set(op, { state: 'done', result: { ok: true, from, to: this.core.version, rollback: false }, kind, slug: '' });
      return this.json(200, { op, state: 'running' });
    }
    if (kind === 'db') {
      const from = this.core.dbVersion;
      this.core.dbVersion = this.core.filesDbVersion;
      this.updates.push('db');
      return done({ ok: true, from: String(from), to: String(this.core.dbVersion), rollback: false });
    }
    return this.error(422, 'unsupported', { detail: 'kind' });
  }

  private component(p: Record<string, unknown>): PullResponse {
    const kind = String(p.kind);
    const slug = String(p.slug);
    const action = String(p.action);
    this.actedAs.push(`${action}:${kind}:${slug}=${this.who(p.user) ?? '-'}`);
    const scripted = this.componentAnswers.get(`${action}:${kind}:${slug}`);
    if (scripted) return this.json(200, scripted);
    if (kind === 'plugin' && slug === 'wpl7-connect' && (action === 'deactivate' || action === 'delete')) {
      return this.json(200, { ok: false, error: 'WPL7 Connect connects this site to the panel.' });
    }
    if (action === 'install') {
      const source = (p.source ?? {}) as { wporg?: string; url?: string };
      if (source.url !== undefined && !source.url.includes('/api/connect/catalog/')) return this.error(422, 'unsupported', { detail: 'source' });
      const name = source.wporg ?? slug;
      if (kind === 'plugin') this.plugins.set(name, { title: name, version: '1.0', status: p.activate === false ? 'inactive' : 'active' });
      else this.themes.set(name, { title: name, version: '1.0', status: 'inactive' });
      return this.json(200, { ok: true, status: kind === 'plugin' && p.activate !== false ? 'active' : 'inactive' });
    }
    const list = kind === 'plugin' ? this.plugins : this.themes;
    const item = list.get(slug);
    if (!item) return this.error(404, 'not_found', { detail: kind });
    if (action === 'delete') {
      if (kind === 'theme' && (item.status === 'active' || item.status === 'parent')) return this.json(200, { ok: false, error: 'The active theme cannot be deleted.' });
      list.delete(slug);
      return this.json(200, { ok: true, status: 'deleted' });
    }
    if (kind === 'theme' && action === 'activate') {
      for (const [n, t] of this.themes) if (t.status === 'active') this.themes.set(n, { ...t, status: 'inactive' });
    }
    list.set(slug, { ...item, status: action === 'activate' ? 'active' : 'inactive' } as never);
    return this.json(200, { ok: true, status: action === 'activate' ? 'active' : 'inactive' });
  }
}
