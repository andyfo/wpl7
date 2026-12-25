import { eq } from 'drizzle-orm';
import type { AccessLevel } from '../shared/access.js';
import type { SiteFileEntryDto } from '../shared/types.js';
import { alertStates, jobLogs, jobs, sites, type SiteRow } from '../src/db/schema.js';
import type { FetchedPage } from '../src/lib/guardedFetch.js';
import { BING_API } from '../src/modules/marketing/bing/client.js';
import { SCOPE_SEARCH_CONSOLE, SCOPE_VERIFY } from '../src/modules/marketing/google/searchConsole.js';
import { CRUX } from '../src/modules/marketing/google/crux.js';
import { WEB_RISK_URL } from '../src/modules/marketing/google/webRisk.js';
import { INDEXNOW_ENDPOINT } from '../src/modules/marketing/indexnow.js';
import { marketingOf } from '../src/modules/marketing/runtime.js';
import { fileOpError, type SiteFilesService } from '../src/services/siteFiles.js';
import { FILE_EXIT } from '../src/services/siteFilesScripts.js';
import { FakeBing } from './bingFake.js';
import { FAKE_CLIENT_ID, FAKE_CLIENT_SECRET, FakeGoogle } from './googleFake.js';
import { FakeDnsProvider, makeApp, makeWorld, waitFor, type TestWorld } from './helpers.js';

/** A panel with the Marketing module on, against a fake internet and sites whose web roots are in memory. */

/** Something a test holds up on its way: `reached` is when it gets there, and `release` lets it go on. */
function gate() {
  let release = () => undefined as void;
  let arrived = () => undefined as void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const reached = new Promise<void>((resolve) => (arrived = resolve));
  const pass = async () => {
    arrived();
    await held;
  };
  return { reached, release, pass };
}

/** An IndexNow key, as the panel makes them. */
export const KEY = 'a'.repeat(32);
export const GOOGLE_KEY = 'AIzaSyD-test-only-key-0123456789abcdef';

const GOOGLE_HOSTS = new Set(['oauth2.googleapis.com', 'www.googleapis.com', 'searchconsole.googleapis.com']);

type FakePage = Partial<Omit<FetchedPage, 'body'>> & { body?: string | Buffer };

/** The sites' pages and the services' APIs, scripted. Every request is kept. */
export class FakeInternet {
  pages = new Map<string, FakePage>();
  calls: { url: string; init?: RequestInit }[] = [];
  indexNow: { status: number; headers?: Record<string, string> } = { status: 200 };
  webRisk: unknown = {};
  crux: Record<'PHONE' | 'DESKTOP', unknown | null> = { PHONE: null, DESKTOP: null };
  bing = new FakeBing();
  google = new FakeGoogle();
  /** What another service answers, an AI one or PageSpeed say, by its address without the path. */
  ai = new Map<string, () => Response>();
  /** Awaited once a request is answered, before the answer gets back: how a test holds one up on the way. */
  hold: ((url: string) => Promise<void>) | null = null;

  fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    this.calls.push({ url, init });
    const res = await this.answer(url, init);
    if (this.hold) await this.hold(url);
    return res;
  };

  private async answer(url: string, init?: RequestInit): Promise<Response> {
    const { hostname, origin } = new URL(url);
    if (GOOGLE_HOSTS.has(hostname)) return this.google.fetch(url, init);
    if (url.startsWith(BING_API)) return this.bing.fetch(url, init);
    if (url === INDEXNOW_ENDPOINT) return new Response('', { status: this.indexNow.status, headers: this.indexNow.headers });
    if (url.startsWith(WEB_RISK_URL)) return Response.json(this.webRisk);
    const ai = this.ai.get(origin);
    if (ai) return ai();
    if (url === CRUX.record) {
      const form = (JSON.parse(String(init?.body)) as { formFactor: 'PHONE' | 'DESKTOP' }).formFactor;
      const record = this.crux[form];
      if (record) return Response.json({ record });
    }
    if (url === CRUX.record || url === CRUX.history) {
      return Response.json({ error: { code: 404, message: 'chrome ux report data not found', status: 'NOT_FOUND' } }, { status: 404 });
    }
    return new Response('', { status: 503 });
  }

  /** Addresses that fail to answer this many more times, as a timeout would. */
  failing = new Map<string, number>();
  pageFetch = async (url: string): Promise<FetchedPage> => {
    this.calls.push({ url });
    const answer = this.pageAnswer(url);
    if (this.hold) await this.hold(url);
    return answer();
  };

  private pageAnswer(url: string): () => FetchedPage {
    const fails = this.failing.get(url) ?? 0;
    if (fails > 0) {
      this.failing.set(url, fails - 1);
      return () => {
        throw new Error('timed out');
      };
    }
    const p = this.pages.get(url) ?? { status: 404, body: 'Not found' };
    const body = typeof p.body === 'string' ? Buffer.from(p.body) : (p.body ?? Buffer.alloc(0));
    const page = {
      status: p.status ?? 200,
      location: p.location ?? null,
      contentType: p.contentType ?? 'text/html',
      headers: p.headers ?? {},
      body,
      truncated: p.truncated ?? false,
    };
    return () => page;
  }

  /** A sitemap at `url`, and with `robots` the robots.txt of its host naming it. */
  sitemap(url: string, pages: (string | { loc: string; lastmod: string })[], opts: { robots?: boolean } = {}): void {
    const entry = (p: (typeof pages)[number]) => (typeof p === 'string' ? `<url><loc>${p}</loc></url>` : `<url><loc>${p.loc}</loc><lastmod>${p.lastmod}</lastmod></url>`);
    this.pages.set(url, {
      body: `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${pages.map(entry).join('')}</urlset>`,
      contentType: 'application/xml',
    });
    if (opts.robots) this.pages.set(`${new URL(url).origin}/robots.txt`, { body: `User-agent: *\nAllow: /\nSitemap: ${url}\n`, contentType: 'text/plain' });
  }

  /** What was sent to IndexNow. */
  sent() {
    return this.calls.filter((c) => c.url === INDEXNOW_ENDPOINT).map((c) => JSON.parse(String(c.init?.body)) as { host: string; urlList: string[] });
  }

  /** The requests an address, or the start of one, got. */
  to(start: string): string[] {
    return this.calls.map((c) => c.url).filter((url) => url.startsWith(start));
  }

  /**
   * Hold the first answer from `at` (the start of an address, or a pattern) until `release`: what a test
   * does meanwhile happens while that request is out. `reached` is when it is. `n`: the first so many,
   * where requests go side by side.
   */
  holdFirst(at: string | RegExp, n = 1): { reached: Promise<void>; release: () => void } {
    const { pass, ...ends } = gate();
    let left = n;
    this.hold = async (url) => {
      if (!(typeof at === 'string' ? url.startsWith(at) : at.test(url))) return;
      if (--left === 0) this.hold = null;
      await pass();
    };
    return ends;
  }
}

/** The files in the sites' containers, in memory, with SiteFilesService's own errors. */
export class FakeWebRoots {
  private readonly roots = new Map<string, Map<string, Buffer>>();
  /** Paths that cannot be removed, as in a folder the site's user may not write to. */
  readonly stuck = new Set<string>();
  private held: (() => Promise<void>) | null = null;

  /** Hold the next write until `release`: what a test does meanwhile happens while it is on its way. */
  holdWrite(): { reached: Promise<void>; release: () => void } {
    const { pass, ...ends } = gate();
    this.held = pass;
    return ends;
  }

  /** A site's files, by path in its web root. */
  of(slug: string): Map<string, Buffer> {
    const container = `wp-${slug}`;
    const root = this.roots.get(container) ?? new Map<string, Buffer>();
    this.roots.set(container, root);
    return root;
  }

  text(slug: string, path: string): string | undefined {
    return this.of(slug).get(path)?.toString();
  }

  /** Stand in for a server's file service. */
  answerFor(files: SiteFilesService): void {
    const root = (container: string) => this.of(container.replace(/^wp-/, ''));
    const found = (container: string, path: string): Buffer => {
      const body = root(container).get(path);
      if (!body) throw fileOpError(FILE_EXIT.notFound, '', { op: 'read', path });
      return body;
    };
    const entry = (path: string, body: Buffer): SiteFileEntryDto => ({
      name: path.split('/').at(-1)!,
      nameOk: true,
      type: 'file',
      target: null,
      targetType: null,
      size: body.length,
      mtimeMs: 0,
      mode: '644',
      uid: 33,
      gid: 33,
      readable: true,
      writable: true,
    });
    files.stat = async (container, path) => entry(path, found(container, path));
    files.read = async (container, path) => ({ bytes: found(container, path), etag: 'etag' });
    files.write = async (container, path, body, opts = {}) => {
      const hold = this.held;
      this.held = null;
      await hold?.();
      if (opts.createOnly && root(container).has(path)) throw fileOpError(FILE_EXIT.exists, '', { op: 'save', path, createOnly: true });
      root(container).set(path, body);
      return { path, entry: entry(path, body), etag: 'etag' };
    };
    files.remove = async (container, paths) => {
      for (const path of paths) {
        found(container, path);
        if (this.stuck.has(path)) throw fileOpError(FILE_EXIT.denied, '', { op: 'delete', path });
        root(container).delete(path);
      }
    };
  }
}

export async function marketingPanel() {
  const net = new FakeInternet();
  const dns = new FakeDnsProvider();
  const world = await makeWorld({ moduleFetch: net.fetch, modulePageFetch: net.pageFetch, dnsProvider: dns, env: { TLS_MODE: 'letsencrypt' } });
  const { app } = await makeApp(world);
  const { marketing: m, searchConsole: sc } = marketingOf(world.core);
  m.retryMs = 0;
  // With TLS the session cookie is Secure: it is only set on a request that came over HTTPS.
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { 'x-forwarded-proto': 'https' },
    payload: { username: 'admin', password: 'correct-horse-battery' },
  });
  const c = login.cookies.find((x) => x.name === 'panel.sid')!;
  const headers = { cookie: `${c.name}=${c.value}`, 'x-csrf': '1' };
  const call = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown, as: Record<string, string> = headers) =>
    app.inject({ method, url, headers: as, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const keyOf = (access: AccessLevel) => ({ authorization: `Bearer ${world.deps.apiKeys.create(`key-${access}`, access).token}` });
  const mail: { subject: string; body: string }[] = [];
  world.core.settings.set('alertEmail', 'ops@example.com');
  world.core.mail.notifyOperator = async (subject, body) => {
    mail.push({ subject, body });
    return true;
  };
  /** Marketing switched on or off, and what follows from it done. */
  const turn = async (enabled: boolean) => {
    const res = await call('PUT', '/api/modules/marketing', { enabled });
    if (res.statusCode !== 200) throw new Error(res.body);
    await world.core.modules.settled('marketing', 5000);
  };
  /** A Google account signed in, as a person would: the client saved, Connect, then Google's redirect back. */
  const connectGoogle = async (scopes = ['openid', 'email', SCOPE_SEARCH_CONSOLE, SCOPE_VERIFY], email?: string) => {
    await call('PUT', '/api/search-console/client', { clientId: FAKE_CLIENT_ID, clientSecret: FAKE_CLIENT_SECRET });
    const state = new URL((await call('POST', '/api/search-console/connect')).json().url).searchParams.get('state')!;
    await app.inject({ method: 'GET', url: `/api/search-console/callback?state=${state}&code=${net.google.issueCode(scopes, email)}&scope=x` });
  };
  /** The sites' files in memory, in place of the containers' scripted answers. */
  const webRoots = () => {
    const roots = new FakeWebRoots();
    roots.answerFor(world.core.servers.handleFor(1).siteFiles);
    return roots;
  };
  /** One of the module's background tasks, run as its timer or as Run now would. */
  const task = (key: string, how: 'timer' | 'manual' = 'timer') => {
    const found = world.core.modules.tasks().find((t) => t.key === key);
    if (!found) throw new Error(`no task ${key}`);
    return found.tick(how);
  };
  return { world, app, net, dns, m, sc, call, keyOf, mail, turn, connectGoogle, webRoots, task };
}

/** A CrUX record with these p75s; histograms as Google's, good/poor shares made up. */
export function cruxRecord(formFactor: 'PHONE' | 'DESKTOP', lcp: number, inp: number, cls: number) {
  const h = (good: number, poor: number, a: number, b: number) => [
    { start: 0, end: a, density: good },
    { start: a, end: b, density: 1 - good - poor },
    { start: b, density: poor },
  ];
  return {
    key: { formFactor, origin: 'https://example.com' },
    metrics: {
      largest_contentful_paint: { histogram: h(0.8, 0.1, 2500, 4000), percentiles: { p75: lcp } },
      interaction_to_next_paint: { histogram: h(0.8, 0.1, 200, 500), percentiles: { p75: inp } },
      cumulative_layout_shift: { histogram: h(0.8, 0.1, 0.1, 0.25), percentiles: { p75: cls.toFixed(2) } },
    },
    collectionPeriod: { firstDate: { year: 2026, month: 11, day: 1 }, lastDate: { year: 2026, month: 11, day: 28 } },
  };
}

export function addSite(w: TestWorld, slug: string, domains: string[], extra: Partial<typeof sites.$inferInsert> = {}): SiteRow {
  const now = Date.now();
  // Its container runs, as the status says.
  w.docker.containers.set(`wp-${slug}`, 'running');
  return w.db
    .insert(sites)
    .values({
      slug,
      title: `Site ${slug}`,
      domains: JSON.stringify(domains),
      isLive: 1,
      phpVersion: '8.3',
      status: 'running',
      dbName: slug,
      dbUser: slug,
      dbPassword: 'x',
      containerName: `wp-${slug}`,
      createdAt: now,
      updatedAt: now,
      ...extra,
    })
    .returning()
    .get();
}

export const standing = (w: TestWorld, key: string) => w.db.select().from(alertStates).where(eq(alertStates.key, key)).get();

/** Wait for a job that the worker runs, and return it with its log. */
export async function finished(w: TestWorld, jobId: number) {
  const row = () => w.db.select().from(jobs).where(eq(jobs.id, jobId)).get()!;
  await waitFor(() => !['queued', 'running'].includes(row().status), 15_000);
  const log = w.db.select().from(jobLogs).where(eq(jobLogs.jobId, jobId)).all().map((l) => l.message);
  return { job: row(), log };
}
