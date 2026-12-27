/**
 * Search Console per site (src/modules/marketing/google/searchConsole.ts): the Google sign-in, which properties cover a
 * site, the numbers fetched and kept, a period's report, and sitemaps - against a fake Google.
 */
import { marketingOf } from '../../src/modules/marketing/runtime.js';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { siteConnections, sites, type SiteRow } from '../../src/db/schema.js';
import { mktGoogleDaily, siteSearchConsole, siteSearchDaily } from '../../src/modules/marketing/schema.js';
import { guardedFetch, pinnedFetch } from '../../src/lib/guardedFetch.js';
import { PROBE_AGENT } from '../../src/lib/httpProbe.js';
import {
  SCOPE_SEARCH_CONSOLE,
  SCOPE_VERIFY,
  SYNC_EVERY_MS,
  addMonths,
  hostsOf,
  matchRank,
  narrowTo,
  pacificDay,
  periodStart,
} from '../../src/modules/marketing/google/searchConsole.js';
import { externalWorld, siteRow } from '../connectWorld.js';
import { FAKE_CLIENT_ID, FAKE_CLIENT_SECRET, FakeGoogle, type FakeRow } from '../googleFake.js';
import { makeWorld, type TestWorld } from '../helpers.js';

const ALL_SCOPES = ['openid', 'email', SCOPE_SEARCH_CONSOLE, SCOPE_VERIFY];

async function world(env: Record<string, string> = {}) {
  const google = new FakeGoogle();
  const w = await makeWorld({ moduleFetch: google.fetch, modulePageFetch: google.pageFetch, env: { TLS_MODE: 'letsencrypt', ...env } });
  return { w, google, sc: marketingOf(w.core).searchConsole };
}

/** A signed-in account, as the callback leaves it. */
async function connected(env: Record<string, string> = {}, scopes = ALL_SCOPES) {
  const t = await world(env);
  await t.sc.setClient(FAKE_CLIENT_ID, FAKE_CLIENT_SECRET);
  const state = new URL(t.sc.startConnect('admin')).searchParams.get('state')!;
  expect(await t.sc.finishConnect({ state, code: t.google.issueCode(scopes) })).toBe('connected');
  return t;
}

function addSite(w: TestWorld, slug: string, domains: string[], extra: Partial<typeof sites.$inferInsert> = {}): SiteRow {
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
      ...extra,
    })
    .returning()
    .get();
}

/** Google's day n days before today, in Pacific Time. */
const daysAgo = (n: number) => {
  const x = new Date(`${pacificDay(Date.now())}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() - n);
  return x.toISOString().slice(0, 10);
};

const row = (day: string, clicks: number, impressions: number, position: number): FakeRow => ({
  keys: [day],
  clicks,
  impressions,
  ctr: impressions ? clicks / impressions : 0,
  position,
});

describe('Search Console: connecting a Google account', () => {
  it('signs in with the client, keeps the refresh token out of every answer, and says who is connected', async () => {
    const { sc, google } = await world();
    expect(sc.status()).toMatchObject({ clientId: '', secretSet: false, connectProblem: 'Save the client ID and secret first.', account: null });
    await sc.setClient(FAKE_CLIENT_ID, FAKE_CLIENT_SECRET);
    const status = sc.status();
    expect(status).toMatchObject({
      clientId: FAKE_CLIENT_ID,
      secretSet: true,
      redirectUri: 'https://panel.example.test/api/search-console/callback',
      connectProblem: null,
    });

    const url = new URL(sc.startConnect('admin'));
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: FAKE_CLIENT_ID,
      redirect_uri: 'https://panel.example.test/api/search-console/callback',
      response_type: 'code',
      access_type: 'offline',
      prompt: 'consent',
      scope: ALL_SCOPES.join(' '),
    });
    const state = url.searchParams.get('state')!;
    expect(await sc.finishConnect({ state, code: google.issueCode(ALL_SCOPES, 'owner@example.com') })).toBe('connected');
    const after = sc.status();
    expect(after.account).toMatchObject({ email: 'owner@example.com', connectedBy: 'admin', canVerify: true, expiresAt: null });
    expect(after.problem).toBeNull();
    expect(JSON.stringify(after)).not.toMatch(/refresh-|GOCSPX/);

    // A state is good for one try.
    expect(await sc.finishConnect({ state, code: google.issueCode(ALL_SCOPES) })).toBe('expired');
    expect(await sc.finishConnect({ state: 'made-up', code: google.issueCode(ALL_SCOPES) })).toBe('expired');
  });

  it('says why Connect cannot be used without a domain or without HTTPS', async () => {
    expect((await world({ TLS_MODE: 'none' })).sc.status().connectProblem).toMatch(/HTTPS/);
    const noDomain = await world({ PANEL_DOMAIN: '' });
    await noDomain.sc.setClient(FAKE_CLIENT_ID, FAKE_CLIENT_SECRET);
    // `npm run dev`: Google takes localhost.
    expect(noDomain.sc.status().redirectUri).toBe(`http://localhost:${noDomain.w.config.port}/api/search-console/callback`);
    (noDomain.w.config as { nodeEnv: string }).nodeEnv = 'production';
    expect(noDomain.sc.status().connectProblem).toMatch(/PANEL_DOMAIN/);
    expect(() => noDomain.sc.startConnect('admin')).toThrow(/PANEL_DOMAIN/);
  });

  it('refuses a sign-in that did not allow Search Console, and hands the access back', async () => {
    const { sc, google } = await world();
    await sc.setClient(FAKE_CLIENT_ID, FAKE_CLIENT_SECRET);
    const state = new URL(sc.startConnect('admin')).searchParams.get('state')!;
    expect(await sc.finishConnect({ state, code: google.issueCode(['openid', 'email', SCOPE_VERIFY]) })).toBe('failed');
    expect(sc.connected()).toBe(false);
    expect(sc.status().problem).toMatch(/Search Console was not allowed/);
    expect(google.revoked).toHaveLength(1);

    const denied = new URL(sc.startConnect('admin')).searchParams.get('state')!;
    expect(await sc.finishConnect({ state: denied, error: 'access_denied' })).toBe('denied');
  });

  it('can link without the permission to verify, and says Add needs it', async () => {
    const { w, sc } = await connected({}, ['openid', 'email', SCOPE_SEARCH_CONSOLE]);
    expect(sc.status().account?.canVerify).toBe(false);
    const site = addSite(w, 'acme', ['example.com']);
    expect((await sc.addOptions(site)).dns.problem).toMatch(/did not allow verifying sites/);
  });

  it('disconnects for good when Google no longer takes the refresh token', async () => {
    const { w, sc, google } = await connected();
    const site = addSite(w, 'acme', ['example.com']);
    google.properties.set('sc-domain:example.com', { permission: 'siteOwner' });
    google.refreshTokens.clear();
    google.accessTokens.clear();
    await expect(sc.properties(true)).rejects.toThrow(/no longer accepts/);
    expect(sc.connected()).toBe(false);
    expect(sc.status().problem).toMatch(/Connect again/);
    expect((await sc.siteView(site)).connected).toBe(false);
  });

  it('ends the connection when the client ID changes, and asks for its secret', async () => {
    const { sc, google } = await connected();
    await expect(sc.setClient('999-other.apps.googleusercontent.com', undefined)).rejects.toThrow(/client secret too/);
    // The same client with a new secret keeps it.
    await sc.setClient(FAKE_CLIENT_ID, FAKE_CLIENT_SECRET);
    expect(sc.connected()).toBe(true);
    await sc.setClient('999-other.apps.googleusercontent.com', 'GOCSPX-another-secret');
    expect(sc.connected()).toBe(false);
    expect(google.revoked).toHaveLength(1);
  });

  it("connects the same account again without ending its access, and ends another account's", async () => {
    const { sc, google } = await connected();
    google.properties.set('sc-domain:example.com', { permission: 'siteOwner' });
    const again = new URL(sc.startConnect('admin')).searchParams.get('state')!;
    expect(await sc.finishConnect({ state: again, code: google.issueCode(ALL_SCOPES) })).toBe('connected');
    // Revoking the old token would end the new one too: Google ends the whole grant.
    expect(google.revoked).toEqual([]);
    const unticked = new URL(sc.startConnect('admin')).searchParams.get('state')!;
    expect(await sc.finishConnect({ state: unticked, code: google.issueCode(['openid', 'email', SCOPE_VERIFY]) })).toBe('failed');
    expect(google.revoked).toEqual([]);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // Past the access token's hour, the stored refresh token still works.
      vi.setSystemTime(start + 2 * 3600_000);
      expect(await sc.properties(true)).toEqual([expect.objectContaining({ property: 'sc-domain:example.com' })]);
    } finally {
      vi.useRealTimers();
    }

    const owners = [...google.refreshTokens];
    const other = new URL(sc.startConnect('admin')).searchParams.get('state')!;
    expect(await sc.finishConnect({ state: other, code: google.issueCode(ALL_SCOPES, 'other@example.com') })).toBe('connected');
    expect(google.revoked).toHaveLength(1);
    expect([...google.refreshTokens].filter((t) => owners.includes(t))).toEqual([]);
    expect(sc.status().account?.email).toBe('other@example.com');
  });

  it('keeps nothing Google answers for an account that is no longer the connected one', async () => {
    const { sc, google } = await connected();
    google.properties.set('sc-domain:example.com', { permission: 'siteOwner' });
    let release = () => undefined as void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    google.hold = (url) => (url.endsWith('/webmasters/v3/sites') ? held : Promise.resolve());
    const late = sc.properties(true);
    await vi.waitFor(() => expect(google.calls.some((c) => c.url.endsWith('/webmasters/v3/sites'))).toBe(true));
    // Another account connects while the answer is on its way; it has no properties.
    const state = new URL(sc.startConnect('admin')).searchParams.get('state')!;
    expect(await sc.finishConnect({ state, code: google.issueCode(ALL_SCOPES, 'other@example.com') })).toBe('connected');
    google.properties.clear();
    release();
    // Whoever asked gets the answer; nobody after them does.
    expect(await late).toHaveLength(1);
    google.hold = null;
    expect(await sc.properties()).toEqual([]);
    await sc.disconnect();
    await expect(sc.properties()).rejects.toThrow(/No Google account is connected/);
  });
});

describe('Search Console: which properties cover a site', () => {
  it("ranks the site's own Domain property first, and narrows a parent domain's to the site", () => {
    const hosts = ['example.com', 'www.example.com'];
    expect(matchRank('sc-domain:example.com', hosts)).toBe(0);
    expect(matchRank('https://example.com/', hosts)).toBe(1);
    expect(matchRank('http://www.example.com/', hosts)).toBe(3);
    expect(matchRank('https://example.com/blog/', hosts)).toBe(5);
    expect(matchRank('sc-domain:example.org', hosts)).toBeNull();
    expect(matchRank('sc-creator-profile:youtube/@example', hosts)).toBeNull();
    expect(matchRank('sc-domain:example.com', ['shop.example.com'])).toBe(4);

    expect(narrowTo('sc-domain:example.com', ['www.example.com', 'example.com'])).toBeNull();
    expect(narrowTo('sc-domain:example.com', ['shop.example.com'])).toEqual(['shop.example.com']);
    expect(narrowTo('https://example.com/', ['shop.example.com'])).toBeNull();
    // Only the site's names under the domain; none at all for a domain the site left, never the whole domain.
    expect(narrowTo('sc-domain:example.com', ['shop.example.com', 'shop.example.org'])).toEqual(['shop.example.com']);
    expect(narrowTo('sc-domain:example.org', ['example.com', 'www.example.com'])).toEqual([]);
    // A Domain property of the www name itself covers it.
    expect(matchRank('sc-domain:www.example.com', hosts)).toBe(2);
  });

  it("puts a container app's dev hostname last, so Add makes the property of its own domain", async () => {
    const { w, sc } = await connected();
    const app = addSite(w, 'board', ['board.dev.example.net', 'board.example.com'], { app: 'container', devHostname: 'board.dev.example.net' });
    expect(hostsOf(app)).toEqual(['board.example.com', 'board.dev.example.net']);
    expect((await sc.addOptions(app)).dns.property).toBe('sc-domain:board.example.com');
    // A site that has only its dev hostname keeps it.
    expect(hostsOf({ domains: '["board.dev.example.net"]', devHostname: 'board.dev.example.net' })).toEqual(['board.dev.example.net']);
  });

  it('adds a site hosted elsewhere at the address WPL7 Connect found, and by file only where WordPress serves it', async () => {
    const t = await connected();
    const { fake, site } = await externalWorld({ world: t.w });
    const home = (url: string, siteurl = url) =>
      t.w.db
        .update(siteConnections)
        .set({ homeUrl: url, report: JSON.stringify({ ...fake.report(), home: url, siteurl }) })
        .where(eq(siteConnections.siteId, site.id))
        .run();

    home('http://shop.example.org/blog');
    expect((await t.sc.addOptions(siteRow(t.w))).file).toEqual({ property: 'http://shop.example.org/blog/', problem: null });
    expect(t.sc.addTarget(siteRow(t.w), 'file')).toMatchObject({ identifier: 'http://shop.example.org/blog/', method: 'FILE' });

    // WordPress in a folder of its own: the file would land in that folder, not at the home.
    home('https://shop.example.org', 'https://shop.example.org/wp');
    expect((await t.sc.addOptions(siteRow(t.w))).file).toEqual({
      property: 'https://shop.example.org/',
      problem: "The file has to be at https://shop.example.org/, outside WordPress's folder.",
    });
  });

  it("lists the account's matching properties, closest first, and leaves platform properties out", async () => {
    const { w, sc, google } = await connected();
    for (const p of ['https://example.com/', 'sc-domain:example.com', 'sc-domain:example.org', 'http://www.example.com/']) {
      google.properties.set(p, { permission: 'siteOwner' });
    }
    google.properties.set('https://example.com/shop/', { permission: 'siteUnverifiedUser' });
    const site = addSite(w, 'acme', ['example.com', 'www.example.com']);
    const view = await sc.siteView(site);
    expect(view.matches.map((m) => [m.property, m.permission])).toEqual([
      ['sc-domain:example.com', 'owner'],
      ['https://example.com/', 'owner'],
      ['http://www.example.com/', 'owner'],
      ['https://example.com/shop/', 'unverified'],
    ]);
    expect((await sc.properties()).map((p) => p.property)).not.toContain('sc-creator-profile:youtube/@example');
  });
});

describe('Search Console: the numbers', () => {
  it('fetches 16 months at link time, totals a period from what is kept, and fills the days nobody saw', async () => {
    const { w, sc, google } = await connected();
    google.properties.set('sc-domain:example.com', { permission: 'siteOwner' });
    const today = pacificDay(Date.now());
    const d = (n: number) => {
      const x = new Date(`${today}T00:00:00Z`);
      x.setUTCDate(x.getUTCDate() - n);
      return x.toISOString().slice(0, 10);
    };
    google.daily.set('sc-domain:example.com', [row(d(400), 1, 10, 9), row(d(5), 10, 100, 4), row(d(3), 30, 300, 8)]);
    google.firstIncompleteDate = d(2);
    google.top = { query: [{ keys: ['harbor yoga'], clicks: 20, impressions: 90, ctr: 0.22, position: 2.5 }], page: [] };
    const site = addSite(w, 'acme', ['example.com']);

    const link = await sc.link(site, 'sc-domain:example.com', 'admin');
    expect(link).toMatchObject({ property: 'sc-domain:example.com', linkedBy: 'admin', syncError: null, onlyHosts: null });
    const first = google.bodiesOf('searchAnalytics/query')[0]!;
    expect(first).toMatchObject({ endDate: today, dimensions: ['date'], dataState: 'all', type: 'web' });
    expect(first.startDate! < d(480)).toBe(true);
    expect(first).not.toHaveProperty('dimensionFilterGroups');
    expect(w.db.select().from(siteSearchDaily).all()).toHaveLength(3);

    // The period ends the day before the fetch: Google had nothing for the site after d(3).
    const report = await sc.report(site, '7d');
    expect(report.from).toBe(d(7));
    expect(report.to).toBe(d(1));
    expect(report.days).toHaveLength(7);
    expect(report.days.find((x) => x.day === d(4))).toEqual({ day: d(4), clicks: 0, impressions: 0, position: null });
    expect(report.totals.clicks).toBe(40);
    expect(report.totals.impressions).toBe(400);
    expect(report.totals.ctr).toBeCloseTo(0.1);
    // Weighted by impressions: (4 x 100 + 8 x 300) / 400.
    expect(report.totals.position).toBeCloseTo(7);
    expect(report.incompleteFrom).toBe(d(2));
    expect(report.queries).toEqual([{ key: 'harbor yoga', clicks: 20, impressions: 90, ctr: 0.22, position: 2.5 }]);
    expect((await sc.report(site, 'all')).totals.clicks).toBe(41);

    // The next fetch starts a few days before the first day Google may still change.
    await sc.sync(site.id);
    expect(google.bodiesOf('searchAnalytics/query').at(-1)!.startDate).toBe(d(5));
    // The reference page's spelling of it counts too.
    google.metadataSpelling = 'snake';
    google.firstIncompleteDate = d(1);
    await sc.sync(site.id);
    expect(sc.linkRow(site.id)!.incompleteFrom).toBe(d(1));

    expect(sc.unlink(site.id)).toBe(true);
    expect(w.db.select().from(siteSearchDaily).all()).toEqual([]);
    await expect(sc.report(site, '7d')).rejects.toThrow(/not linked/);
  });

  it("narrows a parent domain's property to the site's own pages", async () => {
    const { w, sc, google } = await connected();
    google.properties.set('sc-domain:example.com', { permission: 'siteOwner' });
    const site = addSite(w, 'shop', ['shop.example.com']);
    expect((await sc.link(site, 'sc-domain:example.com', null)).onlyHosts).toEqual(['shop.example.com']);
    expect(google.bodiesOf('searchAnalytics/query')[0]!.dimensionFilterGroups).toEqual([
      { groupType: 'and', filters: [{ dimension: 'page', operator: 'includingRegex', expression: '^https?://(shop\\.example\\.com)(:[0-9]+)?(/|$)' }] },
    ]);
  });

  it("refuses a Domain property that covers none of the site's addresses", async () => {
    const { w, sc, google } = await connected();
    google.properties.set('sc-domain:example.org', { permission: 'siteOwner' });
    const site = addSite(w, 'acme', ['example.com', 'www.example.com']);
    await expect(sc.link(site, 'sc-domain:example.org', null)).rejects.toMatchObject({
      statusCode: 409,
      message: "sc-domain:example.org covers none of the site's addresses: example.com, www.example.com.",
    });
    expect(sc.linkRow(site.id)).toBeNull();
  });

  it("pauses a link once none of the site's addresses is in its property, and keeps its numbers", async () => {
    const { w, sc, google } = await connected();
    google.properties.set('sc-domain:example.com', { permission: 'siteOwner' });
    google.daily.set('sc-domain:example.com', [row(daysAgo(20), 3, 30, 4), row(daysAgo(2), 6, 60, 4)]);
    google.top = { query: [{ keys: ['harbor yoga'], clicks: 2, impressions: 9, ctr: 0.22, position: 2.5 }], page: [] };
    const site = addSite(w, 'shop', ['shop.example.com']);
    expect((await sc.link(site, 'sc-domain:example.com', null)).onlyHosts).toEqual(['shop.example.com']);

    // The site moves to a name outside the property: counted whole, the property would be other sites' numbers.
    w.db.update(sites).set({ domains: JSON.stringify(['shop.example.org']) }).where(eq(sites.id, site.id)).run();
    const moved = w.db.select().from(sites).where(eq(sites.id, site.id)).get()!;
    const asked = google.calls.length;
    await expect(sc.sync(site.id)).resolves.toBe(0);
    expect(google.calls.length).toBe(asked);
    expect(w.db.select().from(siteSearchDaily).all().map((r) => r.clicks).sort()).toEqual([3, 6]);
    expect((await sc.siteView(moved)).link?.onlyHosts).toEqual([]);
    const report = await sc.report(moved, '28d');
    expect([report.totals.clicks, report.queries, report.liveError]).toEqual([9, null, null]);
    expect(google.calls.length).toBe(asked);
  });

  it('lets one of two links at once win, and refuses the other', async () => {
    const { w, sc, google } = await connected();
    google.properties.set('sc-domain:example.com', { permission: 'siteOwner' });
    google.properties.set('https://example.com/', { permission: 'siteOwner' });
    const site = addSite(w, 'acme', ['example.com']);
    const [first, second] = await Promise.allSettled([sc.link(site, 'sc-domain:example.com', null), sc.link(site, 'https://example.com/', null)]);
    expect(first).toMatchObject({ status: 'fulfilled', value: { property: 'sc-domain:example.com' } });
    expect(second).toMatchObject({ status: 'rejected', reason: { statusCode: 409, message: '"acme" is already linked to sc-domain:example.com. Unlink it first.' } });
  });

  it('puts a failed fetch on the link it was for, not on one made while Google answered', async () => {
    const { w, sc, google } = await connected();
    google.properties.set('sc-domain:example.com', { permission: 'siteOwner' });
    google.properties.set('https://example.com/', { permission: 'siteOwner' });
    const site = addSite(w, 'acme', ['example.com']);
    await sc.link(site, 'sc-domain:example.com', null);
    google.properties.delete('sc-domain:example.com');
    let release = () => undefined as void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = encodeURIComponent('sc-domain:example.com');
    const asked = () => google.calls.filter((c) => c.url.includes(`/sites/${first}/searchAnalytics`)).length;
    // The link's own fetch asked already: its daily numbers, then Google's other ones (AI features, images...).
    const before = asked();
    google.hold = (url) => (url.includes(`/sites/${first}/searchAnalytics`) ? held : Promise.resolve());
    const late = sc.sync(site.id);
    await vi.waitFor(() => expect(asked()).toBe(before + 1));
    sc.unlink(site.id);
    await sc.link(site, 'https://example.com/', null);
    release();
    await expect(late).rejects.toThrow(/sufficient permission/);
    expect(sc.linkRow(site.id)).toMatchObject({ property: 'https://example.com/', syncError: null });
  });

  it('refuses a property the account does not have, or has not verified, and a second link', async () => {
    const { w, sc, google } = await connected();
    google.properties.set('https://example.com/', { permission: 'siteUnverifiedUser' });
    google.properties.set('sc-domain:example.com', { permission: 'siteFullUser' });
    const site = addSite(w, 'acme', ['example.com']);
    await expect(sc.link(site, 'https://example.com/blog/', null)).rejects.toThrow(/not a property of the connected Google account/);
    await expect(sc.link(site, 'https://example.com/', null)).rejects.toThrow(/not verified/);
    await sc.link(site, 'sc-domain:example.com', null);
    await expect(sc.link(site, 'sc-domain:example.com', null)).rejects.toThrow(/already linked/);
  });

  it('keeps the link when a fetch fails, with the error on it', async () => {
    const { w, sc, google } = await connected();
    google.properties.set('sc-domain:example.com', { permission: 'siteOwner' });
    const site = addSite(w, 'acme', ['example.com']);
    await sc.link(site, 'sc-domain:example.com', null);
    google.properties.delete('sc-domain:example.com');
    await expect(sc.syncAll()).resolves.toEqual({ synced: 0, failed: 1 });
    expect(w.db.select().from(siteSearchConsole).where(eq(siteSearchConsole.siteId, site.id)).get()!.syncError).toMatch(/sufficient permission/);
  });
  it("keeps a quiet site's history when Google answers nothing for it", async () => {
    const { w, sc, google } = await connected();
    google.properties.set('sc-domain:example.com', { permission: 'siteOwner' });
    google.daily.set('sc-domain:example.com', [row(daysAgo(400), 5, 50, 3)]);
    const site = addSite(w, 'acme', ['example.com']);
    await sc.link(site, 'sc-domain:example.com', null);
    const week = await sc.report(site, '7d');
    expect([week.from, week.to]).toEqual([daysAgo(7), daysAgo(1)]);
    expect(week.totals).toMatchObject({ clicks: 0, impressions: 0 });
    expect((await sc.report(site, 'all')).totals.clicks).toBe(5);

    // Past Google's 16 months the day is gone at Google: the next fetch starts from the last one, not before it.
    google.daily.set('sc-domain:example.com', []);
    await sc.sync(site.id);
    expect(google.bodiesOf('searchAnalytics/query').at(-1)!.startDate).toBe(daysAgo(3));
    expect(w.db.select().from(siteSearchDaily).all()).toHaveLength(1);
  });

  it('fetches the whole history of each of the other numbers once, for a link older than them too, and again until it came', async () => {
    const { w, sc, google } = await connected();
    google.properties.set('sc-domain:example.com', { permission: 'siteOwner' });
    google.daily.set('sc-domain:example.com', [row(daysAgo(300), 4, 40, 3), row(daysAgo(2), 6, 60, 4)]);
    const site = addSite(w, 'acme', ['example.com']);
    // Linked before the panel asked for them: its web numbers fetched a moment ago, the others never.
    w.db.insert(siteSearchConsole).values({ siteId: site.id, property: 'sc-domain:example.com', linkedAt: 1, syncedAt: Date.now() }).run();
    /** What each kind was asked from, at the fetches since the last look. */
    const asked = () => {
      const from = new Map<string, string>();
      for (const b of google.bodiesOf('searchAnalytics/query')) {
        const dimensions = b.dimensions as string[];
        if (dimensions[0] !== 'date') continue;
        from.set(dimensions[1] === 'brandedClassification' ? 'branded' : b.scope ? 'ai' : String(b.type), b.startDate as string);
      }
      google.calls.length = 0;
      return from;
    };
    const oldest = (day: string | undefined) => day !== undefined && day < daysAgo(400);

    // Google does not answer for Discover the first time.
    google.refuseQuery = (body) => (body.type === 'discover' ? 'Try again later.' : null);
    await sc.sync(site.id);
    const first = asked();
    expect(first.get('web')).toBe(daysAgo(3));
    for (const kind of ['ai', 'image', 'video', 'news', 'discover', 'googleNews', 'branded']) expect(oldest(first.get(kind)), kind).toBe(true);
    const days = (kind: string) => w.db.select().from(mktGoogleDaily).all().filter((r) => r.kind === kind).map((r) => r.day).sort();
    expect(days('ai')).toEqual([daysAgo(300), daysAgo(2)]);
    expect(days('discover')).toEqual([]);

    google.refuseQuery = null;
    await sc.sync(site.id);
    const second = asked();
    expect(second.get('ai')).toBe(daysAgo(3));
    expect(oldest(second.get('discover'))).toBe(true);
    expect(days('discover')).toEqual([daysAgo(300), daysAgo(2)]);
    await sc.sync(site.id);
    expect(asked().get('discover')).toBe(daysAgo(3));
    // The newest days again, and the ones before them kept.
    expect(days('ai')).toEqual([daysAgo(300), daysAgo(2)]);
  });

  it('keeps the history of a link that was not fetched for longer than Google keeps numbers', async () => {
    const { w, sc, google } = await connected();
    google.properties.set('sc-domain:example.com', { permission: 'siteOwner' });
    google.daily.set('sc-domain:example.com', [row(daysAgo(20), 3, 30, 4), row(daysAgo(2), 6, 60, 4)]);
    const site = addSite(w, 'acme', ['example.com']);
    await sc.link(site, 'sc-domain:example.com', null);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // 550 days on, Google has only the new days: the old ones stay as they were fetched, the
      // last few before that fetch too, which a fetch otherwise asks Google for again.
      vi.setSystemTime(start + 550 * 86_400_000);
      google.daily.set('sc-domain:example.com', [row(daysAgo(2), 1, 10, 2)]);
      await sc.sync(site.id);
      expect(w.db.select().from(siteSearchDaily).all().map((r) => r.clicks).sort()).toEqual([1, 3, 6]);
      expect((await sc.report(site, 'all')).totals.clicks).toBe(10);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fetches each link every six hours from a tick that runs more often, a failing one too', async () => {
    const { w, sc, google } = await connected();
    google.properties.set('sc-domain:example.com', { permission: 'siteOwner' });
    google.properties.set('sc-domain:example.org', { permission: 'siteOwner' });
    await sc.link(addSite(w, 'acme', ['example.com']), 'sc-domain:example.com', null);
    await sc.link(addSite(w, 'globex', ['example.org']), 'sc-domain:example.org', null);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // Both were fetched when they were linked.
      await expect(sc.syncAll({ due: true })).resolves.toEqual({ synced: 0, failed: 0 });
      expect(sc.nextDue()).toBeGreaterThan(start + SYNC_EVERY_MS - 5000);
      expect(sc.nextDue()).toBeLessThanOrEqual(start + SYNC_EVERY_MS);

      vi.setSystemTime(start + SYNC_EVERY_MS + 60_000);
      google.properties.delete('sc-domain:example.org');
      await expect(sc.syncAll({ due: true })).resolves.toEqual({ synced: 1, failed: 1 });
      // The failed one waits six hours like the other, rather than being asked again every tick.
      vi.setSystemTime(start + SYNC_EVERY_MS + 11 * 60_000);
      await expect(sc.syncAll({ due: true })).resolves.toEqual({ synced: 0, failed: 0 });
      // Run now asks for every link.
      await expect(sc.syncAll()).resolves.toEqual({ synced: 1, failed: 1 });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Search Console: sitemaps', () => {
  it("suggests the sitemap robots.txt names, and submits only one on the site's own address", async () => {
    const { w, sc, google } = await connected();
    google.properties.set('https://example.com/', { permission: 'siteOwner' });
    google.robots.set('example.com', 'User-agent: *\nSitemap: https://cdn.example.net/sitemap.xml\nSitemap: https://example.com/sitemap_index.xml\n');
    const site = addSite(w, 'acme', ['example.com']);
    await sc.link(site, 'https://example.com/', null);
    expect(await sc.sitemaps(site)).toEqual({ sitemaps: [], suggested: 'https://example.com/sitemap_index.xml' });

    await expect(sc.submitSitemap(site, 'https://cdn.example.net/sitemap.xml')).rejects.toThrow(/has to be under https:\/\/example\.com\//);
    const after = await sc.submitSitemap(site, 'https://example.com/sitemap_index.xml');
    expect(after.sitemaps).toEqual([
      expect.objectContaining({ path: 'https://example.com/sitemap_index.xml', isPending: true, errors: 0, warnings: 0 }),
    ]);
  });

  it("follows robots.txt's redirects only on the site's own addresses, and keeps a URL-prefix property's sitemaps under it", async () => {
    const { w, sc, google } = await connected();
    google.properties.set('https://www.example.com/', { permission: 'siteOwner' });
    google.properties.set('sc-domain:example.org', { permission: 'siteOwner' });
    google.robotsRedirect.set('www.example.com', 'https://203.0.113.10/robots.txt');
    google.robots.set('203.0.113.10', 'Sitemap: https://www.example.com/elsewhere.xml\n');
    google.robotsRedirect.set('example.org', 'https://www.example.org/robots.txt');
    google.robots.set('www.example.org', 'Sitemap: https://www.example.org/sitemap_index.xml\n');

    const com = addSite(w, 'acme', ['example.com', 'www.example.com']);
    await sc.link(com, 'https://www.example.com/', null);
    expect((await sc.sitemaps(com)).suggested).toBe('https://www.example.com/wp-sitemap.xml');
    expect(google.calls.some((c) => c.url.includes('203.0.113.10'))).toBe(false);
    await expect(sc.submitSitemap(com, 'https://example.com/wp-sitemap.xml')).rejects.toThrow(/under https:\/\/www\.example\.com\//);

    const org = addSite(w, 'globex', ['example.org', 'www.example.org']);
    await sc.link(org, 'sc-domain:example.org', null);
    expect((await sc.sitemaps(org)).suggested).toBe('https://www.example.org/sitemap_index.xml');
  });

  it('reads robots.txt only at public addresses, on port 80 or 443', async () => {
    const { w, sc, google } = await connected();
    google.properties.set('sc-domain:example.com', { permission: 'siteOwner' });
    google.properties.set('sc-domain:example.org', { permission: 'siteOwner' });
    // The site's own name, pointed at the panel's network.
    google.addresses.set('example.com', '10.0.0.5');
    google.robots.set('example.com', 'Sitemap: https://example.com/inside.xml\n');
    const com = addSite(w, 'acme', ['example.com']);
    await sc.link(com, 'sc-domain:example.com', null);
    expect((await sc.sitemaps(com)).suggested).toBe('https://example.com/wp-sitemap.xml');

    // A redirect to another port of the site's own name.
    google.robotsRedirect.set('example.org', 'https://example.org:8443/robots.txt');
    const org = addSite(w, 'globex', ['example.org']);
    await sc.link(org, 'sc-domain:example.org', null);
    expect((await sc.sitemaps(org)).suggested).toBe('https://example.org/wp-sitemap.xml');
    expect(google.calls.filter((c) => c.url.endsWith('robots.txt')).map((c) => c.url)).toEqual(['https://example.org/robots.txt']);

    await expect(guardedFetch()('http://127.0.0.1/robots.txt')).rejects.toThrow(/private or reserved/);
  });

  it("asks as the panel's probe, which the visitor statistics leave out", async () => {
    const agents: (string | undefined)[] = [];
    const server = http.createServer((req, res) => {
      agents.push(req.headers['user-agent']);
      res.end('<title>Acme</title>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const target = { url: new URL(`http://example.com:${port}/`), address: '127.0.0.1', family: 4 as const };
      expect(await pinnedFetch(target)).toMatchObject({ status: 200, truncated: false });
      // test/unit/traffic.test.ts: a request that says so is no visit.
      expect(agents).toEqual([PROBE_AGENT]);
      expect(await pinnedFetch(target, { maxBytes: 5 })).toMatchObject({ status: 200, truncated: true, body: Buffer.from('<titl') });
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('hands over a header sent more than once line by line, but the first address and type', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(302, [
        ['X-Robots-Tag', 'googlebot-news: nosnippet, nofollow'],
        ['Location', '/first'],
        ['x-robots-tag', 'noindex'],
        ['Location', '/second'],
        ['Content-Type', 'text/html'],
      ].flat());
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const page = await pinnedFetch({ url: new URL(`http://example.com:${port}/`), address: '127.0.0.1', family: 4 });
      expect(page).toMatchObject({ status: 302, location: '/first', contentType: 'text/html' });
      expect(page.headers['x-robots-tag']).toBe('googlebot-news: nosnippet, nofollow\nnoindex');
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('gives up on a page that comes in slower than its deadline, however often a piece arrives', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      const drip = setInterval(() => res.write('User-agent: *\n'), 50);
      res.on('close', () => clearInterval(drip));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const started = Date.now();
      // The guard's checked address, as the panel would have it: this test's own server stands in.
      const target = { url: new URL(`http://example.com:${port}/robots.txt`), address: '127.0.0.1', family: 4 as const };
      await expect(pinnedFetch(target, { timeoutMs: 300 })).rejects.toThrow('No answer within 300 ms');
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("suggests WordPress's own sitemap when robots.txt names none", async () => {
    const { w, sc, google } = await connected();
    google.properties.set('https://example.com/', { permission: 'siteOwner' });
    const site = addSite(w, 'acme', ['example.com']);
    await sc.link(site, 'https://example.com/', null);
    expect((await sc.sitemaps(site)).suggested).toBe('https://example.com/wp-sitemap.xml');
  });
});

describe('Search Console: periods', () => {
  it('counts months as Search Console does, to the last day of a shorter month', () => {
    expect(addMonths('2026-05-31', -3)).toBe('2026-02-28');
    expect(addMonths('2026-03-15', -16)).toBe('2024-11-15');
    expect(periodStart('2026-10-03', '7d')).toBe('2026-09-27');
    expect(periodStart('2026-10-03', '28d')).toBe('2026-09-06');
    expect(periodStart('2026-10-03', '3m')).toBe('2026-07-04');
    expect(periodStart('2026-10-03', '16m')).toBe('2025-06-04');
  });
});
