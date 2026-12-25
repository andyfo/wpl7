/**
 * Search Console through the API: the client secret and Google's tokens in no answer, the open
 * callback, who may do what, and a site added to Search Console by the job.
 */
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { jobs, siteSearchConsole, sites } from '../../src/db/schema.js';
import { SCOPE_SEARCH_CONSOLE, SCOPE_VERIFY } from '../../src/services/searchConsole.js';
import type { AccessLevel } from '../../shared/access.js';
import type { SiteSearchConsoleDto } from '../../shared/types.js';
import { FAKE_CLIENT_ID, FAKE_CLIENT_SECRET, FakeGoogle } from '../googleFake.js';
import { FakeDnsProvider, makeApp, makeWorld, waitFor, type TestWorld } from '../helpers.js';

const ALL_SCOPES = ['openid', 'email', SCOPE_SEARCH_CONSOLE, SCOPE_VERIFY];

async function panel() {
  const google = new FakeGoogle();
  const dns = new FakeDnsProvider();
  const world = await makeWorld({ googleFetch: google.fetch, dnsProvider: dns, env: { TLS_MODE: 'letsencrypt' } });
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
    expect(back.headers.location).toBe('/settings?tab=search-console&google=connected');

    const status = await call('GET', '/api/search-console');
    expect(status.json()).toMatchObject({ secretSet: true, account: { email: 'owner@example.com', connectedBy: 'admin' }, problem: null });
    for (const res of [status, await call('GET', '/api/settings')]) {
      expect(res.body).not.toContain(FAKE_CLIENT_SECRET);
      expect(res.body).not.toMatch(/refresh-\d|access-\d/);
    }
    // A link made up, or used once already, signs nobody in.
    const replay = await call('GET', '/api/search-console/callback?state=nope&code=whatever', undefined, {});
    expect(replay.headers.location).toBe('/settings?tab=search-console&google=expired');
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

    expect((await call('DELETE', '/api/sites/acme/search-console')).statusCode).toBe(204);
    expect(world.db.select().from(siteSearchConsole).all()).toEqual([]);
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

  it('adds no TXT record for a site only a wildcard record reaches', async () => {
    const { world, google, dns, call, connect } = await panel();
    await connect();
    dns.zones = ['example.com'];
    dns.records.set('*.example.com', '203.0.113.9');
    addSite(world, 'acme', ['shop.example.com']);

    const queued = await call('POST', '/api/sites/acme/search-console/add', { method: 'dns' });
    const job = await runJob(world, queued.json().job.id);
    expect(job.status).toBe('failed');
    expect(job.error).toContain('Only the wildcard record *.example.com answers for shop.example.com.');
    expect(dns.txt.size).toBe(0);
    expect(google.properties.size).toBe(0);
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
