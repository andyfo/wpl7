/**
 * Search Console through the API: the client secret and Google's tokens in no answer, the open
 * callback, who may do what, and a site added to Search Console by the job.
 */
import { eq } from 'drizzle-orm';
import { marketingOf } from '../../src/modules/marketing/runtime.js';
import { inspectDue } from '../../src/modules/marketing/google/inspect.js';
import { describe, expect, it } from 'vitest';
import { jobs, sites } from '../../src/db/schema.js';
import { mktGoogleDaily, mktIndexDaily, mktPages, mktTracked, mktTrackedDaily, siteSearchConsole } from '../../src/modules/marketing/schema.js';
import { SCOPE_SEARCH_CONSOLE, SCOPE_VERIFY } from '../../src/modules/marketing/google/searchConsole.js';
import type { AccessLevel } from '../../shared/access.js';
import type { SiteSearchConsoleDto } from '../../shared/types.js';
import { FAKE_CLIENT_ID, FAKE_CLIENT_SECRET, FakeGoogle } from '../googleFake.js';
import { FakeDnsProvider, makeApp, makeWorld, waitFor, type TestWorld } from '../helpers.js';

const ALL_SCOPES = ['openid', 'email', SCOPE_SEARCH_CONSOLE, SCOPE_VERIFY];

async function panel() {
  const google = new FakeGoogle();
  const dns = new FakeDnsProvider();
  const world = await makeWorld({ moduleFetch: google.fetch, dnsProvider: dns, env: { TLS_MODE: 'letsencrypt' } });
  const { app } = await makeApp(world);
  // With TLS the session cookie is Secure: it is only set on a request that came over HTTPS.
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { 'x-forwarded-proto': 'https' },
    payload: { username: 'admin', password: 'correct-horse-battery' },
  });
  const c = login.cookies.find((x) => x.name === 'panel.sid')!;
  const headers = { cookie: `${c.name}=${c.value}`, 'x-csrf': '1' };
  const keyOf = (access: AccessLevel) => ({ authorization: `Bearer ${world.deps.apiKeys.create(`key-${access}`, access).token}` });
  const call = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown, as: Record<string, string> = headers) =>
    app.inject({ method, url, headers: as, ...(payload !== undefined ? { payload: payload as object } : {}) });
  /** Save the client and sign in, as a person would: Connect, then Google's redirect back. */
  const connect = async (scopes = ALL_SCOPES) => {
    expect((await call('PUT', '/api/search-console/client', { clientId: FAKE_CLIENT_ID, clientSecret: FAKE_CLIENT_SECRET })).statusCode).toBe(200);
    const state = new URL((await call('POST', '/api/search-console/connect')).json().url).searchParams.get('state')!;
    // No session cookie: it does not come along on a redirect from Google.
    return app.inject({ method: 'GET', url: `/api/search-console/callback?state=${state}&code=${google.issueCode(scopes)}&scope=x` });
  };
  return { world, google, dns, call, keyOf, connect };
}

function addSite(w: TestWorld, slug: string, domains: string[]): number {
  const now = Date.now();
  return w.db
    .insert(sites)
    .values({
      slug,
      title: slug,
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
    })
    .returning()
    .get().id;
}

async function runJob(w: TestWorld, jobId: number) {
  w.worker.start();
  await waitFor(() => {
    const row = w.db.select().from(jobs).where(eq(jobs.id, jobId)).get();
    return row!.status !== 'queued' && row!.status !== 'running';
  }, 15_000);
  await w.worker.stop();
  return w.db.select().from(jobs).where(eq(jobs.id, jobId)).get()!;
}

describe('Search Console: the Google account', () => {
  it('signs in through the open callback, and puts neither the secret nor a token in any answer', async () => {
    const { call, connect } = await panel();
    const back = await connect();
    expect(back.statusCode).toBe(302);
    expect(back.headers.location).toBe('/settings?tab=marketing&google=connected');

    const status = await call('GET', '/api/search-console');
    expect(status.json()).toMatchObject({ secretSet: true, account: { email: 'owner@example.com', connectedBy: 'admin' }, problem: null });
    for (const res of [status, await call('GET', '/api/settings')]) {
      expect(res.body).not.toContain(FAKE_CLIENT_SECRET);
      expect(res.body).not.toMatch(/refresh-\d|access-\d/);
    }
    // A link made up, or used once already, signs nobody in.
    const replay = await call('GET', '/api/search-console/callback?state=nope&code=whatever', undefined, {});
    expect(replay.headers.location).toBe('/settings?tab=marketing&google=expired');
  });

  it('keeps the client and the sign-in to Full, and away from MCP', async () => {
    const { call, keyOf } = await panel();
    const manage = keyOf('manage');
    expect((await call('PUT', '/api/search-console/client', { clientId: FAKE_CLIENT_ID, clientSecret: FAKE_CLIENT_SECRET }, manage)).statusCode).toBe(403);
    expect((await call('POST', '/api/search-console/connect', undefined, manage)).statusCode).toBe(403);
    expect((await call('GET', '/api/search-console', undefined, keyOf('read'))).statusCode).toBe(200);
    const bad = await call('PUT', '/api/search-console/client', { clientId: 'not-a-client', clientSecret: FAKE_CLIENT_SECRET });
    expect(bad.statusCode).toBe(400);
  });

  it('disconnects, and tells Google to end the access', async () => {
    const { call, connect, google } = await panel();
    await connect();
    const res = await call('DELETE', '/api/search-console/connection');
    expect(res.json()).toMatchObject({ account: null });
    expect(google.revoked).toHaveLength(1);
  });
});

describe("Search Console: a site's link", () => {
  it('links a property the account has, lets Manage do it and Read only look, and unlinks', async () => {
    const { world, google, call, keyOf, connect } = await panel();
    await connect();
    google.properties.set('sc-domain:example.com', { permission: 'siteOwner' });
    addSite(world, 'acme', ['example.com', 'www.example.com']);

    const view = (await call('GET', '/api/sites/acme/search-console', undefined, keyOf('read'))).json() as SiteSearchConsoleDto;
    expect(view).toMatchObject({ connected: true, link: null, matches: [{ property: 'sc-domain:example.com', kind: 'domain', permission: 'owner' }] });
    expect((await call('PUT', '/api/sites/acme/search-console', { property: 'sc-domain:example.com' }, keyOf('read'))).statusCode).toBe(403);
    const linked = await call('PUT', '/api/sites/acme/search-console', { property: 'sc-domain:example.com' }, keyOf('manage'));
    expect(linked.statusCode, linked.body).toBe(200);
    expect(linked.json()).toMatchObject({ property: 'sc-domain:example.com', linkedBy: 'API key "key-manage"' });
    expect((await call('GET', '/api/sites/acme/search-console/report?period=28d')).json()).toMatchObject({ property: 'sc-domain:example.com' });

    // What came from the property, and the searches the site follows.
    const siteId = world.db.select().from(sites).where(eq(sites.slug, 'acme')).get()!.id;
    world.db.insert(mktGoogleDaily).values({ siteId, day: '2026-11-01', kind: 'ai', clicks: 3, impressions: 40 }).run();
    world.db.insert(mktTracked).values({ siteId, query: 'acme widgets', addedAt: 1 }).run();
    world.db.insert(mktTrackedDaily).values({ siteId, query: 'acme widgets', day: '2026-11-01', clicks: 1, impressions: 9, position: 4.2 }).run();
    world.db.insert(mktIndexDaily).values({ siteId, day: '2026-11-01', indexed: 5, notIndexed: 1, unchecked: 0 }).run();
    world.db
      .insert(mktPages)
      .values({ siteId, url: 'https://example.com/', firstSeenAt: 1, indexState: 'indexed', indexDetail: 'Submitted and indexed', inspectedAt: 1 })
      .run();

    expect((await call('DELETE', '/api/sites/acme/search-console')).statusCode).toBe(204);
    expect(world.db.select().from(siteSearchConsole).all()).toEqual([]);
    expect(world.db.select().from(mktGoogleDaily).all()).toEqual([]);
    expect(world.db.select().from(mktTrackedDaily).all()).toEqual([]);
    expect(world.db.select().from(mktIndexDaily).all()).toEqual([]);
    expect(world.db.select().from(mktPages).all()).toMatchObject([{ url: 'https://example.com/', indexState: null, inspectedAt: null }]);
    // Which searches it follows is the user's choice, not Google's numbers: it stays.
    expect(world.db.select().from(mktTracked).all()).toMatchObject([{ query: 'acme widgets' }]);
  });

  it('adds a site by a TXT record in Cloudflare, verifies it when Google sees it, and links it', async () => {
    const { world, google, dns, call, connect } = await panel();
    await connect();
    dns.zones = ['example.com'];
    // Google finds the record on its second look.
    google.foundAfter.set('example.com', 1);
    addSite(world, 'acme', ['www.example.com', 'example.com']);

    const view = (await call('GET', '/api/sites/acme/search-console')).json() as SiteSearchConsoleDto;
    expect(view.add.dns).toEqual({ property: 'sc-domain:example.com', problem: null });
    const queued = await call('POST', '/api/sites/acme/search-console/add', { method: 'dns' });
    expect(queued.statusCode, queued.body).toBe(202);
    const job = await runJob(world, queued.json().job.id);
    expect([job.status, job.error]).toEqual(['succeeded', null]);

    expect(dns.txt.get('example.com')).toEqual([{ id: expect.any(String), content: 'google-site-verification=dns-example.com' }]);
    expect(google.verifyAttempts.get('example.com')).toBe(2);
    expect(google.properties.get('sc-domain:example.com')).toEqual({ permission: 'siteOwner' });
    expect(world.db.select().from(siteSearchConsole).get()).toMatchObject({ property: 'sc-domain:example.com', linkedBy: 'admin' });
  });

  it('adds a site by a file in its web root', async () => {
    const { world, google, call, connect } = await panel();
    await connect();
    google.verifiable.add('https://example.com/');
    addSite(world, 'acme', ['example.com']);
    world.docker.containers.set('wp-acme', 'running');
    world.docker.execQueue.push({ stdout: 'rw/f/f/53/644/1727000000.25/33/33/google0123456789abcdef.html/\0', stderr: '', exitCode: 0 });

    const queued = await call('POST', '/api/sites/acme/search-console/add', { method: 'file' });
    const job = await runJob(world, queued.json().job.id);
    expect([job.status, job.error]).toEqual(['succeeded', null]);
    expect(world.docker.inputs[0]!.toString()).toBe('google-site-verification: google0123456789abcdef.html');
    const write = world.docker.calls.find((c) => c.method === 'execWithInput')!;
    expect((write.args[1] as string[])[4]).toBe('/var/www/html/google0123456789abcdef.html');
    expect(world.db.select().from(siteSearchConsole).get()).toMatchObject({ property: 'https://example.com/' });
  });

  it('keeps adding by a DNS record to Full; a file in the site is Manage', async () => {
    const { world, dns, call, keyOf, connect } = await panel();
    await connect();
    dns.zones = ['example.com'];
    addSite(world, 'acme', ['example.com']);
    const manage = keyOf('manage');
    const byDns = await call('POST', '/api/sites/acme/search-console/add', { method: 'dns' }, manage);
    expect(byDns.statusCode).toBe(403);
    expect(byDns.json().error.message).toBe('This key is Manage; adding a TXT record in Cloudflare (method dns) needs Full');
    expect(world.db.select().from(jobs).all()).toEqual([]);
    const byFile = await call('POST', '/api/sites/acme/search-console/add', { method: 'file' }, manage);
    expect(byFile.statusCode, byFile.body).toBe(202);
  });

  it('says why a site cannot be added that way', async () => {
    const { world, call, connect } = await panel();
    await connect();
    addSite(world, 'acme', ['example.com']);
    const res = await call('POST', '/api/sites/acme/search-console/add', { method: 'dns' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toBe('example.com is not in your Cloudflare account.');
  });
});

describe("Search Console: pages in Google", () => {
  it('passes over a page Google will not answer about, and one outside the property', async () => {
    const { world, google, call, connect } = await panel();
    await connect();
    google.properties.set('sc-domain:example.com', { permission: 'siteOwner' });
    const siteId = addSite(world, 'acme', ['example.com']);
    expect((await call('PUT', '/api/sites/acme/search-console', { property: 'sc-domain:example.com' })).statusCode).toBe(200);
    const { marketing: m, searchConsole: sc } = marketingOf(world.core);
    m.ensureRow(siteId);
    m.update(siteId, { setUpAt: Date.now() });
    const now = Date.now();
    const urls = ['https://example.com/broken/', 'https://other.example.net/x/', 'https://example.com/a/', 'https://example.com/b/'];
    world.db.insert(mktPages).values(urls.map((url, i) => ({ siteId, url, firstSeenAt: now + i }))).run();
    google.inspections.set('https://example.com/broken/', { error: 400, message: 'Invalid URL.' });

    expect(await inspectDue(m, sc, { manual: true })).toEqual({ asked: 2, failed: 1 });
    // Asked about the property's pages only, and the one that failed held up none of the others.
    expect(google.bodiesOf('urlInspection').map((b) => b.inspectionUrl)).toEqual(['https://example.com/broken/', 'https://example.com/a/', 'https://example.com/b/']);
    const by = new Map(world.db.select().from(mktPages).where(eq(mktPages.siteId, siteId)).all().map((r) => [r.url, r]));
    expect(by.get('https://example.com/a/')).toMatchObject({ indexState: 'indexed', indexDetail: 'Submitted and indexed' });
    expect(by.get('https://example.com/broken/')).toMatchObject({ indexState: null, indexDetail: expect.stringContaining('Google could not check it') });
    expect(by.get('https://example.com/broken/')!.inspectedAt).not.toBeNull();
    expect(by.get('https://other.example.net/x/')).toMatchObject({ indexState: null, indexDetail: 'Not in the linked Search Console property.' });
    // Each waits for its next turn.
    expect(await inspectDue(m, sc, { manual: true })).toEqual({ asked: 0, failed: 0 });
  });

  it('keeps nothing Google says of a site that was unlinked while it was asked', async () => {
    const { world, google, call, connect } = await panel();
    await connect();
    for (const property of ['sc-domain:example.com', 'https://example.com/']) google.properties.set(property, { permission: 'siteOwner' });
    google.daily.set('https://example.com/', [{ keys: ['2026-12-01'], clicks: 3, impressions: 30, ctr: 0.1, position: 4 }]);
    const siteId = addSite(world, 'acme', ['example.com']);
    const link = (property: string) => call('PUT', '/api/sites/acme/search-console', { property });
    await link('sc-domain:example.com');
    const { marketing: m, searchConsole: sc } = marketingOf(world.core);
    m.update(siteId, { setUpAt: 1 });
    world.db.insert(mktPages).values(['a', 'b', 'c'].map((p, i) => ({ siteId, url: `https://example.com/${p}/`, firstSeenAt: i }))).run();
    /** Do something while Google's first answer to `part` is on its way. */
    const during = async (part: string, begin: () => Promise<unknown>, meanwhile: () => Promise<unknown>) => {
      let release = () => undefined as void;
      let arrived = () => undefined as void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const reached = new Promise<void>((resolve) => (arrived = resolve));
      google.hold = async (url) => {
        if (!url.includes(part)) return;
        google.hold = null;
        arrived();
        await held;
      };
      const run = begin();
      await reached;
      await meanwhile();
      release();
      return run;
    };

    // Its pages: one was asked about, and the others are not any more.
    expect(await during('urlInspection', () => inspectDue(m, sc, { manual: true }), () => call('DELETE', '/api/sites/acme/search-console'))).toEqual({ asked: 0, failed: 0 });
    expect(google.bodiesOf('urlInspection')).toHaveLength(1);
    const untouched = () => world.db.select().from(mktPages).all().every((p) => p.indexState === null && p.inspectedAt === null);
    expect(untouched()).toBe(true);
    expect(world.db.select().from(mktIndexDaily).all()).toEqual([]);

    // Linked to another property meanwhile: not what the old one says either.
    await link('sc-domain:example.com');
    await during(
      'urlInspection',
      () => inspectDue(m, sc, { manual: true }),
      async () => {
        await call('DELETE', '/api/sites/acme/search-console');
        await link('https://example.com/');
      },
    );
    expect(untouched()).toBe(true);

    // A search it follows from now on, whose past days are on their way.
    const follow = () => call('POST', '/api/sites/acme/marketing/google/tracked', { query: 'acme widgets' });
    await during('searchAnalytics', follow, () => call('DELETE', '/api/sites/acme/search-console'));
    expect(world.db.select().from(mktTracked).all()).toMatchObject([{ query: 'acme widgets', fetchedDay: null }]);
    expect(world.db.select().from(mktTrackedDaily).all()).toEqual([]);
  });
});
