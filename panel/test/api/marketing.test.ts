/**
 * The Marketing module through the API and its services, against a fake internet: the switch,
 * the settings, sending changed pages, the checks and the alerts they raise, the top pages watch,
 * proofs for other services, AI questions, speed and the monthly report.
 */
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { jobs, sites, siteTrafficPaths } from '../../src/db/schema.js';
import { OPENAI_URL } from '../../src/modules/marketing/ai/openai.js';
import { alertKey, clicksAlert } from '../../src/modules/marketing/alerts.js';
import { BING_API } from '../../src/modules/marketing/bing/client.js';
import { bingView, readBacklinks } from '../../src/modules/marketing/bing/view.js';
import { runChecks } from '../../src/modules/marketing/checks.js';
import { CRUX } from '../../src/modules/marketing/google/crux.js';
import { addDays, pacificDay, SCOPE_SEARCH_CONSOLE } from '../../src/modules/marketing/google/searchConsole.js';
import { WEB_RISK_URL } from '../../src/modules/marketing/google/webRisk.js';
import { readSitePages } from '../../src/modules/marketing/pages.js';
import { REPORT_SENT_KEY, sendMonthlyReport } from '../../src/modules/marketing/report.js';
import { setUpBing } from '../../src/modules/marketing/setupJob.js';
import { mktAiRuns, mktBacklinks, mktMarks, mktQueue, mktSends, siteSearchConsole, siteSearchDaily } from '../../src/modules/marketing/schema.js';
import { placeKey } from '../../src/modules/marketing/siteFiles.js';
import { fetchField } from '../../src/modules/marketing/speed.js';
import { pagesToWatch, watchSite } from '../../src/modules/marketing/watch.js';
import { GOOGLE_HUB } from '../../src/modules/marketing/websub.js';
import type { JobContext } from '../../src/jobs/context.js';
import { FAKE_BING_KEY } from '../bingFake.js';
import { connectionRow, externalWorld, placeAt, shopFiles, siteRow } from '../connectWorld.js';
import { domainsHeard, waitFor } from '../helpers.js';
import { addSite, cruxRecord, finished, GOOGLE_KEY, KEY, marketingPanel as panel, standing } from '../marketingWorld.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('Marketing: the switch and the settings', () => {
  it('answers 404 while off, and deletes what it kept only then', async () => {
    const { call, world } = await panel();
    addSite(world, 'acme', ['example.com']);
    expect((await call('GET', '/api/sites/acme/marketing')).statusCode).toBe(200);
    expect((await call('DELETE', '/api/modules/marketing/data')).statusCode).toBe(409);
    expect((await call('PUT', '/api/modules/marketing', { enabled: false })).statusCode).toBe(200);
    for (const url of ['/api/sites/acme/marketing', '/api/sites/acme/marketing/speed', '/api/sites/acme/marketing/watch', '/api/marketing/settings']) {
      expect((await call('GET', url)).statusCode).toBe(404);
    }
    expect((await call('DELETE', '/api/modules/marketing/data')).statusCode).toBe(204);
    expect((await call('PUT', '/api/modules/marketing', { enabled: true })).statusCode).toBe(200);
    expect((await call('GET', '/api/marketing/settings')).json()).toMatchObject({ alerts: true, monthlyReport: false, inspectPerDay: 200 });
  });

  it('keeps alerts, the report and the inspections a day, and never answers a key', async () => {
    const { call } = await panel();
    expect((await call('PUT', '/api/marketing/settings', { alerts: false, monthlyReport: true, inspectPerDay: 50 })).json()).toMatchObject({
      alerts: false,
      monthlyReport: true,
      inspectPerDay: 50,
    });
    expect((await call('PUT', '/api/marketing/settings', { inspectPerDay: 2001 })).statusCode).toBe(400);
    const saved = await call('PUT', '/api/marketing/keys/google', { key: GOOGLE_KEY });
    expect(saved.json().keys.google).toEqual({ set: true, problem: null });
    for (const res of [saved, await call('GET', '/api/marketing/settings'), await call('GET', '/api/settings')]) expect(res.body).not.toContain(GOOGLE_KEY);
  });
});

describe('Marketing: sending changed pages', () => {
  it("sends a set-up site's own pages to IndexNow, leaves other hosts out, and waits when asked to", async () => {
    const { world, net, m } = await panel();
    const site = addSite(world, 'acme', ['example.com']);
    m.update(site.id, { setUpAt: Date.now(), indexNowKey: KEY });
    expect(m.queue(site, ['https://example.com/a/', 'https://elsewhere.example/b/', 'https://example.com/c/'], 'changed')).toBe(2);
    expect(await m.sendQueued()).toMatchObject({ sites: 1, urls: 2, failed: 0 });
    expect(net.sent()).toEqual([expect.objectContaining({ host: 'example.com', urlList: ['https://example.com/a/', 'https://example.com/c/'] })]);
    expect(world.db.select().from(mktQueue).all()).toEqual([]);

    // Too many requests, come back in an hour: the page stays queued, and the next minute does not try.
    net.indexNow = { status: 429, headers: { 'retry-after': '3600' } };
    m.queue(site, ['https://example.com/d/'], 'changed');
    expect(await m.sendQueued()).toMatchObject({ failed: 1 });
    expect(await m.sendQueued(Date.now() + 120_000)).toMatchObject({ sites: 0, failed: 0 });
    expect(net.sent()).toHaveLength(2);
    expect(world.db.select().from(mktQueue).all()).toHaveLength(1);
    const last = world.db.select().from(mktSends).where(eq(mktSends.siteId, site.id)).all().at(-1)!;
    expect(last).toMatchObject({ service: 'indexnow', ok: false, status: 429 });
  });

  it("sends to Bing only what the site's quota has left, and the rest the next day", async () => {
    const { world, net, m } = await panel();
    const site = addSite(world, 'acme', ['example.com']);
    m.settings.update({ indexNow: false });
    m.settings.setKey('bing', FAKE_BING_KEY);
    net.bing.addSite('https://example.com/');
    net.bing.quota.set('https://example.com', { daily: 10, monthly: 100 });
    m.update(site.id, { setUpAt: Date.now(), bingSite: 'https://example.com/', bingVerified: true });
    const pages = Array.from({ length: 40 }, (_, i) => `https://example.com/p${i}/`);
    m.queue(site, pages, 'changed');

    // Ten go; the thirty others wait, without a refused batch.
    expect(await m.sendQueued()).toMatchObject({ sites: 1, urls: 10, failed: 1 });
    const first = net.bing.submitted.get('https://example.com')!;
    expect(first).toHaveLength(10);
    const waiting = world.db.select().from(mktQueue).all().map((q) => q.url);
    expect([...first, ...waiting].sort()).toEqual([...pages].sort());
    const sends = world.db.select().from(mktSends).where(eq(mktSends.siteId, site.id)).all();
    expect(sends.at(-1)).toMatchObject({ service: 'bing', ok: true, urls: 10, message: expect.stringContaining('10 of 40') });
    // Not again within the hour.
    expect(await m.sendQueued(Date.now() + 60_000)).toMatchObject({ urls: 0 });

    // The next day.
    net.bing.quota.set('https://example.com', { daily: 100, monthly: 90 });
    expect(await m.sendQueued(Date.now() + 3 * 3600_000)).toMatchObject({ sites: 1, urls: 30, failed: 0 });
    expect(world.db.select().from(mktQueue).all()).toEqual([]);
    expect([...net.bing.submitted.get('https://example.com')!].sort()).toEqual([...pages].sort());
  });

  it('gives a site that was set up while IndexNow was off its key when pages wait, and says until then that it has none', async () => {
    const { world, net, m, call, webRoots, task } = await panel();
    const roots = webRoots();
    const site = addSite(world, 'acme', ['example.com']);
    m.update(site.id, { setUpAt: 1 });
    await call('PUT', '/api/marketing/settings', { indexNow: false });
    m.queue(site, ['https://example.com/a/'], 'changed');
    expect(await task('marketing-notify')).toEqual({ idle: true });
    const nowhere = async () => (await call('POST', '/api/sites/acme/marketing/submit', {})).json().error.message;
    expect(await nowhere()).toBe('Nowhere to send pages: IndexNow is off in Settings → Marketing, and there is no Bing key.');
    await call('PUT', '/api/marketing/keys/bing', { key: FAKE_BING_KEY });
    expect(await nowhere()).toBe('Nowhere to send pages: IndexNow is off in Settings → Marketing, and Bing has not verified the site.');
    await call('PUT', '/api/marketing/keys/bing', { key: null });

    await call('PUT', '/api/marketing/settings', { indexNow: true });
    const keyCheck = async () => (await runChecks(m, site)).find((c) => c.id === 'indexnow');
    expect(await keyCheck()).toMatchObject({ state: 'warn', title: 'No IndexNow key file yet' });
    expect(await task('marketing-notify')).toEqual({ message: '1 page of 1 site sent' });
    const key = m.row(site.id)!.indexNowKey!;
    expect([...roots.of('acme').entries()].map(([path, body]) => [path, body.toString()])).toEqual([[`${key}.txt`, key]]);
    expect(net.sent()).toEqual([{ host: 'example.com', key, keyLocation: `https://example.com/${key}.txt`, urlList: ['https://example.com/a/'] }]);
  });

  it('says in Sent that the key file could not be written, and tries again later', async () => {
    const { world, net, m, webRoots, task } = await panel();
    webRoots();
    const site = addSite(world, 'acme', ['example.com']);
    m.update(site.id, { setUpAt: 1 });
    const { siteFiles } = world.core.servers.handleFor(1);
    const { write } = siteFiles;
    siteFiles.write = async () => {
      throw new Error('No space left on device');
    };
    m.queue(site, ['https://example.com/a/'], 'changed');
    expect(await task('marketing-notify')).toMatchObject({ outcome: 'failed' });
    expect(m.sends(site.id)).toMatchObject([{ service: 'indexnow', ok: false, message: 'The IndexNow key file could not be written: No space left on device' }]);
    expect([m.queued(site.id), m.row(site.id)!.indexNowKey, net.sent()]).toEqual([1, null, []]);
    siteFiles.write = write;
    expect(await m.sendQueued(Date.now() + 2 * 60_000)).toEqual({ sites: 1, urls: 1, failed: 0 });
  });

  it('names the key file a container app has to add: the panel writes none into it', async () => {
    const { world, m, webRoots } = await panel();
    const roots = webRoots();
    const site = addSite(world, 'tool', ['tool.example.com'], { app: 'container', phpVersion: '' });
    m.update(site.id, { setUpAt: 1 });
    const keyCheck = async () => (await runChecks(m, site)).find((c) => c.id === 'indexnow')?.detail;
    expect(await keyCheck()).toBe('Set up again: the job names the file to add to the app.');
    const key = await placeKey(m, site);
    expect(await keyCheck()).toContain(`Add a file ${key}.txt holding ${key} at the app's root.`);
    expect([...roots.of('tool').keys()]).toEqual([]);
  });

  it('sends on Check now only what WordPress does not say itself', async () => {
    const { world, net, m, call } = await panel();
    for (const app of ['wordpress', 'php'] as const) {
      const site = addSite(world, app, [`${app}.example.com`], { app });
      const base = m.home(site)!;
      m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
      net.sitemap(`${base}sitemap.xml`, [{ loc: `${base}a/`, lastmod: '2026-12-01' }], { robots: true });
      await readSitePages(m, site, { send: 'none' });
      net.sitemap(`${base}sitemap.xml`, [{ loc: `${base}a/`, lastmod: '2026-12-20' }], { robots: true });
      expect((await call('POST', `/api/sites/${app}/marketing/check`)).json().queued).toBe(app === 'php' ? 1 : 0);
    }
  });

  it('queues nothing for a site that is not set up', async () => {
    const { world, m } = await panel();
    const site = addSite(world, 'acme', ['example.com']);
    expect(m.queue(site, ['https://example.com/a/'], 'changed')).toBe(0);
  });
});

describe('Marketing: checks and their alerts', () => {
  const home = (extra = '') => `<html><head><title>Acme</title>${extra}</head><body>Hello</body></html>`;

  it('says Google lists the site as unsafe, and emails it once, with the all clear', async () => {
    const { world, net, m, call, mail } = await panel();
    const site = addSite(world, 'acme', ['example.com']);
    m.update(site.id, { setUpAt: Date.now() });
    expect((await call('PUT', '/api/marketing/keys/google', { key: GOOGLE_KEY })).statusCode).toBe(200);
    net.pages.set('https://example.com/robots.txt', { body: 'User-agent: *\nAllow: /\n', contentType: 'text/plain' });
    net.pages.set('https://example.com/', { body: home() });
    net.webRisk = { threat: { threatTypes: ['MALWARE'], expireTime: '2026-12-31T00:00:00Z' } };

    const checks = await runChecks(m, site);
    expect(checks.find((c) => c.id === 'safe-browsing')).toMatchObject({ state: 'fail', title: expect.stringContaining('Malware') });
    expect(standing(world, alertKey('unsafe', site.id))).toBeTruthy();
    await runChecks(m, site);
    expect(mail.filter((x) => x.subject.includes('unsafe'))).toHaveLength(1);
    // The key went in a header, never in the address.
    expect(net.calls.find((x) => x.url.startsWith(WEB_RISK_URL))!.url).not.toContain(GOOGLE_KEY);

    net.webRisk = {};
    expect((await runChecks(m, site)).find((c) => c.id === 'safe-browsing')).toMatchObject({ state: 'ok' });
    expect(standing(world, alertKey('unsafe', site.id))).toBeUndefined();
    expect(mail.map((x) => x.subject)).toContain(`Google no longer lists ${site.title} as unsafe`);
  });

  it('asks a robots.txt that did not answer again, and alerts only when it answers with an error', async () => {
    const { world, net, m, mail } = await panel();
    const site = addSite(world, 'acme', ['example.com']);
    m.update(site.id, { setUpAt: Date.now() });
    net.pages.set('https://example.com/', { body: home() });
    net.pages.set('https://example.com/robots.txt', { body: 'User-agent: *\nAllow: /\n', contentType: 'text/plain' });
    const robotsOf = (checks: { id: string }[]) => checks.find((c) => c.id === 'robots' || c.id === 'robots-search');

    // A blip: the second try answers.
    net.failing.set('https://example.com/robots.txt', 1);
    expect(robotsOf(await runChecks(m, site))).toMatchObject({ id: 'robots-search', state: 'ok' });
    // No answer at all, twice: the panel's way there may be at fault. A warning, no email.
    net.failing.set('https://example.com/robots.txt', 2);
    expect(robotsOf(await runChecks(m, site))).toMatchObject({ id: 'robots', state: 'warn' });
    expect(mail).toEqual([]);
    // An error the site answers with keeps search engines out: an alert.
    net.pages.set('https://example.com/robots.txt', { status: 503, body: 'busy' });
    expect(robotsOf(await runChecks(m, site))).toMatchObject({ id: 'robots', state: 'fail', detail: expect.stringContaining('HTTP 503') });
    expect(mail.map((x) => x.subject)).toEqual([`${site.title} is kept out of search results`]);
  });

  it("judges a site in a folder by what the host's robots.txt says of that folder", async () => {
    const t = await panel();
    const { site: made } = await externalWorld({ world: t.world });
    placeAt(t.world, made.id, 'https://example.org/blog');
    const site = siteRow(t.world);
    t.m.update(site.id, { setUpAt: 1 });
    t.net.pages.set('https://example.org/blog/', { body: home() });
    const crawl = async (...rules: string[]) => {
      t.net.pages.set('https://example.org/robots.txt', { body: ['User-agent: *', ...rules].join('\n'), contentType: 'text/plain' });
      const states = new Map((await runChecks(t.m, site)).map((c) => [c.id, c.state]));
      return [states.get('robots-search'), states.get('robots-ai-search')];
    };
    const said = () => t.mail.map((x) => x.subject);
    expect(await crawl('Disallow: /wp-admin/')).toEqual(['ok', 'ok']);
    expect(await crawl('Disallow: /blog/')).toEqual(['fail', 'warn']);
    expect(said()).toEqual([`${site.title} is kept out of search results`]);
    // A rule for the rest of the host is none of the site's, and the alert stands while its own does.
    expect(await crawl('Disallow: /blog/', 'Disallow: /shop/')).toEqual(['fail', 'warn']);
    expect(said()).toHaveLength(1);
    expect(await crawl('Disallow: /', 'Allow: /blog/')).toEqual(['ok', 'ok']);
    expect(said()).toEqual([`${site.title} is kept out of search results`, `Search engines can index ${site.title} again`]);
  });

  it('says a home page that says noindex keeps the site out of search, and emails it', async () => {
    const { world, net, m, mail } = await panel();
    const site = addSite(world, 'acme', ['example.com']);
    m.update(site.id, { setUpAt: Date.now() });
    net.pages.set('https://example.com/', { body: home('<meta name="robots" content="noindex, follow">') });
    const checks = await runChecks(m, site);
    expect(checks.find((c) => c.id === 'noindex')).toMatchObject({ state: 'fail' });
    expect(mail.map((x) => x.subject)).toEqual([`${site.title} is kept out of search results`]);
    expect(mail[0]!.body).toContain('Home page says noindex');
  });

  it('takes a noindex header for one only when it speaks to search engines', async () => {
    const { world, net, m } = await panel();
    const site = addSite(world, 'acme', ['example.com']);
    // A header sent more than once comes as one line each.
    const check = async (header: string) => {
      net.pages.set('https://example.com/', { body: home(), headers: { 'x-robots-tag': header } });
      return (await runChecks(m, site)).filter((c) => ['home', 'noindex'].includes(c.id)).map(({ id, state, detail }) => ({ id, state, detail }));
    };
    expect(await check('gptbot: noindex\nnoarchive')).toEqual([{ id: 'home', state: 'ok', detail: null }]);
    expect(await check('noarchive\nbingbot: noindex')).toEqual([
      { id: 'noindex', state: 'fail', detail: 'Its X-Robots-Tag header says "noarchive, bingbot: noindex": search engines leave it out.' },
    ]);
  });

  it("keeps the alert until it saw the site let search engines in again: one that does not answer says neither", async () => {
    const { world, net, m, mail } = await panel();
    const site = addSite(world, 'acme', ['example.com']);
    m.update(site.id, { setUpAt: Date.now() });
    const url = 'https://example.com/';
    net.pages.set(url, { body: home('<meta name="robots" content="noindex">') });
    await runChecks(m, site);
    const alert = () => standing(world, alertKey('indexable', site.id));
    expect(alert()).toBeTruthy();
    // An error, no answer, a robots.txt that did not answer, a redirect to another site: nothing seen.
    net.pages.set(url, { status: 503, body: 'busy' });
    await runChecks(m, site);
    net.failing.set(url, 1);
    await runChecks(m, site);
    net.pages.set(url, { body: home() });
    net.failing.set('https://example.com/robots.txt', 2);
    await runChecks(m, site);
    net.pages.set(url, { status: 302, location: 'https://other.example.net/' });
    await runChecks(m, site);
    expect(alert()).toBeTruthy();
    expect(mail).toHaveLength(1);

    net.pages.set(url, { body: home() });
    await runChecks(m, site);
    expect(alert()).toBeUndefined();
    expect(mail.map((x) => x.subject)).toEqual([`${site.title} is kept out of search results`, `Search engines can index ${site.title} again`]);
  });

  it("follows the home page's redirects on the site to the page search engines index", async () => {
    const { world, net, m } = await panel();
    const site = addSite(world, 'acme', ['example.com', 'www.example.com']);
    const check = async () => (await runChecks(m, site)).filter((c) => ['home', 'noindex'].includes(c.id)).map(({ id, state, title, detail }) => ({ id, state, title, detail }));
    net.pages.set('https://example.com/', { status: 302, location: 'https://www.example.com/en/#top' });
    net.pages.set('https://www.example.com/en/', { body: home() });
    expect(await check()).toEqual([{ id: 'home', state: 'ok', title: 'Home page can be indexed', detail: 'It redirects to https://www.example.com/en/.' }]);
    net.pages.set('https://www.example.com/en/', { body: home('<meta name="robots" content="noindex">') });
    expect(await check()).toMatchObject([{ id: 'noindex', state: 'fail', detail: expect.stringMatching(/^It redirects to https:\/\/www\.example\.com\/en\/\. Its robots meta tag/) }]);
    net.pages.set('https://www.example.com/en/', { status: 301, location: 'https://example.com/' });
    expect(await check()).toMatchObject([{ id: 'home', state: 'fail', title: 'Home page redirects in a circle' }]);
    net.pages.set('https://www.example.com/en/', { status: 301, location: 'https://elsewhere.example.net/' });
    expect(await check()).toMatchObject([{ id: 'home', state: 'warn', title: 'Home page redirects (HTTP 301)', detail: 'To https://elsewhere.example.net/. Search engines index the address it ends on.' }]);
    // Never opened: it is another site's.
    expect(net.to('https://elsewhere.example.net/')).toEqual([]);
  });

  it('raises no alert for a site that is not set up', async () => {
    const { world, net, m, mail } = await panel();
    const site = addSite(world, 'acme', ['example.com']);
    net.pages.set('https://example.com/', { body: home('<meta name="robots" content="noindex">') });
    await runChecks(m, site);
    expect(mail).toEqual([]);
  });

  it('says when the sitemap loses a fifth of its pages, once', async () => {
    const { world, net, m, mail } = await panel();
    const site = addSite(world, 'acme', ['example.com']);
    m.update(site.id, { setUpAt: Date.now() });
    const sitemap = (n: number) =>
      `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${Array.from({ length: n }, (_, i) => `<url><loc>https://example.com/p${i}/</loc></url>`).join('')}</urlset>`;
    net.pages.set('https://example.com/robots.txt', { body: 'User-agent: *\nAllow: /\nSitemap: https://example.com/sitemap.xml\n', contentType: 'text/plain' });
    net.pages.set('https://example.com/sitemap.xml', { body: sitemap(30), contentType: 'application/xml' });
    expect(await readSitePages(m, site, { send: 'none' })).toMatchObject({ pages: 30, error: null });
    net.pages.set('https://example.com/sitemap.xml', { body: sitemap(10), contentType: 'application/xml' });
    expect(await readSitePages(m, site, { send: 'none' })).toMatchObject({ pages: 10 });
    expect(mail.map((x) => x.subject)).toEqual([`${site.title}: the sitemap lost pages`]);
    expect(mail[0]!.body).toContain('It listed 30 pages and lists 10 now.');
    // The read after that finds no new loss: the alert ends without another email.
    await readSitePages(m, site, { send: 'none' });
    expect(standing(world, alertKey('sitemap', site.id))).toBeUndefined();
    expect(mail).toHaveLength(1);
  });

  it('says the sitemap lists pages on another address, as after a move from another domain', async () => {
    const { world, net, m } = await panel();
    const site = addSite(world, 'acme', ['example.com']);
    m.update(site.id, { setUpAt: Date.now() });
    net.pages.set('https://example.com/', { body: home() });
    net.pages.set('https://example.com/robots.txt', { body: 'User-agent: *\nAllow: /\nSitemap: https://example.com/sitemap.xml\n', contentType: 'text/plain' });
    const urls = ['https://old.example.net/a/', 'https://old.example.net/b/', 'https://example.com/'];
    net.pages.set('https://example.com/sitemap.xml', {
      body: `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map((u) => `<url><loc>${u}</loc></url>`).join('')}</urlset>`,
      contentType: 'application/xml',
    });
    // Only the site's own page is kept to send.
    expect(await readSitePages(m, site, { send: 'none' })).toMatchObject({ pages: 1, error: null });
    const sitemapCheck = (await runChecks(m, site)).find((c) => c.id === 'sitemap');
    expect(sitemapCheck).toMatchObject({ state: 'warn', title: '2 pages in the sitemap are on another address', detail: expect.stringContaining('old.example.net') });

    // Put right: the warning goes with the next read.
    net.pages.set('https://example.com/sitemap.xml', {
      body: '<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://example.com/</loc></url></urlset>',
      contentType: 'application/xml',
    });
    await readSitePages(m, site, { send: 'none' });
    expect((await runChecks(m, site)).find((c) => c.id === 'sitemap')).toMatchObject({ state: 'ok', title: 'Sitemap lists 1 page' });
  });

  it("says when Google's clicks halve, and not for a site with few", async () => {
    const { world, m, mail } = await panel();
    const site = addSite(world, 'acme', ['example.com']);
    world.db.insert(siteSearchConsole).values({ siteId: site.id, property: 'sc-domain:example.com', linkedAt: 1, syncedAt: Date.now(), incompleteFrom: '2026-12-06' }).run();
    const day = (i: number) => new Date(Date.UTC(2026, 10, 1) + i * 86_400_000).toISOString().slice(0, 10);
    for (let i = 0; i < 35; i++) {
      world.db.insert(siteSearchDaily).values({ siteId: site.id, day: day(i), clicks: i < 28 ? 20 : 4, impressions: 100, position: 5 }).run();
    }
    await clicksAlert(m, site);
    expect(mail.map((x) => x.subject)).toEqual([`${site.title}: Google clicks halved`]);
    expect(mail[0]!.body).toContain('28 clicks from Google in the 7 days to');

    // Under 100 clicks in the four weeks before: a drop that says nothing.
    const small = addSite(world, 'small', ['small.example.com']);
    world.db.insert(siteSearchConsole).values({ siteId: small.id, property: 'sc-domain:small.example.com', linkedAt: 1, syncedAt: Date.now(), incompleteFrom: '2026-12-06' }).run();
    for (let i = 0; i < 35; i++) world.db.insert(siteSearchDaily).values({ siteId: small.id, day: day(i), clicks: i < 28 ? 3 : 0, impressions: 10, position: 9 }).run();
    await clicksAlert(m, small);
    expect(mail).toHaveLength(1);
  });

  it("says when Google's clicks stop altogether, for which Google gives no days at all", async () => {
    const { world, m, mail } = await panel();
    const site = addSite(world, 'acme', ['example.com']);
    const link = (patch: Partial<typeof siteSearchConsole.$inferInsert>) => world.db.update(siteSearchConsole).set(patch).run();
    world.db.insert(siteSearchConsole).values({ siteId: site.id, property: 'sc-domain:example.com', linkedAt: 1 }).run();
    // 20 clicks a day, then nine days without a row: nobody saw the site.
    const last = '2026-12-10';
    for (let i = 0; i < 40; i++) world.db.insert(siteSearchDaily).values({ siteId: site.id, day: addDays(last, -9 - i), clicks: 20, impressions: 100, position: 5 }).run();
    // Never fetched, or the days before are of the property it was linked to before it moved: nothing to say.
    await clicksAlert(m, site);
    link({ syncedAt: Date.parse('2026-12-13T20:00:00Z'), fromDay: '2026-11-20' });
    await clicksAlert(m, site);
    expect(mail).toEqual([]);
    // Fetched on the 13th without a word on which days may change: the 10th is final.
    link({ fromDay: null });
    await clicksAlert(m, site);
    expect(mail.map((x) => x.subject)).toEqual([`${site.title}: Google clicks halved`]);
    expect(mail[0]!.body).toContain(`0 clicks from Google in the 7 days to ${last}, against 130 a week in the 4 weeks before.`);
    // Weeks later the four weeks before are empty too: not "steady again".
    link({ syncedAt: Date.parse('2027-01-31T20:00:00Z') });
    await clicksAlert(m, site);
    expect(standing(world, alertKey('clicks', site.id))).toBeTruthy();
    expect(mail).toHaveLength(1);
  });
});

describe('Marketing: a site that goes live', () => {
  const setups = (w: Awaited<ReturnType<typeof panel>>['world']) => w.db.select().from(jobs).where(eq(jobs.type, 'marketing.setup')).all().map((j) => j.siteId);

  const live = (w: Awaited<ReturnType<typeof panel>>['world'], s: SiteRow) =>
    w.core.hooks.emitAndWait('site.wentLive', { siteId: s.id, slug: s.slug, domains: JSON.parse(s.domains) as string[], searchEngines: null, restored: false });

  it('is set up on its own when it is WordPress; a PHP site or a container app only by hand', async () => {
    const { world, m, call } = await panel();
    const site = addSite(world, 'acme', ['example.com']);
    const php = addSite(world, 'crm', ['crm.example.com'], { app: 'php' });
    const app = addSite(world, 'tool', ['tool.example.com'], { app: 'container', phpVersion: '' });
    for (const s of [site, php, app]) await live(world, s);
    await m.startSetups();
    expect(setups(world)).toEqual([site.id]);
    // Each gets its mark on the charts all the same.
    expect(world.db.select().from(mktMarks).all().map((x) => x.label)).toEqual(['Went live as example.com', 'Went live as crm.example.com', 'Went live as tool.example.com']);
    for (const slug of ['crm', 'tool']) expect((await call('POST', `/api/sites/${slug}/marketing/setup`)).statusCode).toBe(202);
    expect(setups(world)).toEqual([site.id, php.id, app.id]);
  });

  it('is left to a person while its WordPress keeps search engines out', async () => {
    const { world, m, call } = await panel();
    // Discouraged; and Restricted Site Access's own value, for people who are signed in only.
    for (const [slug, value] of [['staging', '0'], ['members', '2']] as const) {
      const site = addSite(world, slug, [`${slug}.example.com`]);
      world.docker.blogPublic.set(site.containerName, value);
      await live(world, site);
    }
    await m.startSetups();
    expect(setups(world)).toEqual([]);
    // Not asked again: whoever opens it to search engines later sets it up.
    world.docker.blogPublic.clear();
    await m.startSetups();
    expect(setups(world)).toEqual([]);
    expect((await call('POST', '/api/sites/staging/marketing/setup')).statusCode).toBe(202);
  });

  it('is asked again while its WordPress does not answer, until it does or a person sets it up', async () => {
    const { world, m, call } = await panel();
    const [site, other] = [addSite(world, 'acme', ['example.com']), addSite(world, 'other', ['example.org'])];
    for (const s of [site, other]) {
      world.docker.blogPublic.set(s.containerName, null);
      await live(world, s);
    }
    await m.startSetups();
    expect(setups(world)).toEqual([]);
    world.docker.blogPublic.clear();
    expect((await call('POST', '/api/sites/other/marketing/setup')).statusCode).toBe(202);
    world.db.update(jobs).set({ status: 'succeeded' }).run();
    await m.startSetups();
    expect(setups(world)).toEqual([other.id, site.id]);
  });

  it('waits while it is stopped, and cannot be set up by hand then', async () => {
    const { world, m, call } = await panel();
    const site = addSite(world, 'acme', ['example.com'], { status: 'stopped' });
    const res = await call('POST', '/api/sites/acme/marketing/setup');
    expect([res.statusCode, res.json().error.message]).toEqual([409, 'The site is stopped. Start it first.']);
    await live(world, site);
    await m.startSetups();
    expect(setups(world)).toEqual([]);
    world.db.update(sites).set({ status: 'running' }).run();
    await m.startSetups();
    expect(setups(world)).toEqual([site.id]);
  });

  it('starts nothing that Stop, the switch or another job came before, while WordPress was asked', async () => {
    const { world, m, call, turn } = await panel();
    const site = addSite(world, 'acme', ['example.com']);
    const wp = world.core.servers.handleFor(1).wp;
    const asked = wp.searchEnginesAllowed.bind(wp);
    const during = async (meanwhile: () => unknown) => {
      wp.searchEnginesAllowed = async (container) => {
        await meanwhile();
        return asked(container);
      };
      await live(world, site);
      await m.startSetups();
      wp.searchEnginesAllowed = asked;
      return setups(world);
    };
    expect(await during(() => call('DELETE', '/api/sites/acme/marketing/setup'))).toEqual([]);
    expect([...m.setupDue]).toEqual([]);
    // After Stop only a person sets it up. Here it is as before again.
    m.update(site.id, { onLive: null });
    // Off: it waits, for when Marketing is on again.
    expect(await during(() => turn(false))).toEqual([]);
    await turn(true);
    // Two at once, as the end of a job and the minute's tick: one set-up.
    await Promise.all([m.startSetups(), m.startSetups(site.id)]);
    expect(setups(world)).toEqual([site.id]);
  });

  it('waits no more once it goes live again with search engines kept out, or sites are set up by hand', async () => {
    const { world, m, call } = await panel();
    const [acme, shop] = [addSite(world, 'acme', ['example.com'], { status: 'stopped' }), addSite(world, 'shop', ['shop.example.com'], { status: 'stopped' })];
    for (const s of [acme, shop]) await live(world, s);
    expect([...m.setupDue]).toEqual([acme.id, shop.id]);
    await world.core.hooks.emitAndWait('site.wentLive', { siteId: acme.id, slug: 'acme', domains: ['example.com'], searchEngines: false, restored: false });
    expect([...m.setupDue]).toEqual([shop.id]);
    await call('PUT', '/api/marketing/settings', { tellOnLive: false });
    world.db.update(sites).set({ status: 'running' }).run();
    await m.startSetups();
    expect([[...m.setupDue], setups(world)]).toEqual([[], []]);
  });
});

describe('Marketing: a set-up the panel started, by the time its job runs', () => {
  const B = 'https://example.com/';
  const GOOGLE = 'https://www.googleapis.com/';

  /** One that waits in the queue, with Bing and Google to be told too. */
  const setUp = async (row: { setUpAt?: number; setUpBy?: string } = {}) => {
    const t = await panel();
    const roots = t.webRoots();
    t.m.settings.setKey('bing', FAKE_BING_KEY);
    await t.connectGoogle();
    const site = addSite(t.world, 'acme', ['example.com']);
    if (row.setUpAt) t.m.update(site.id, row);
    t.net.sitemap(`${B}sitemap.xml`, [B, `${B}a/`], { robots: true });
    await t.world.core.hooks.emitAndWait('site.wentLive', { siteId: site.id, slug: 'acme', domains: ['example.com'], searchEngines: null, restored: false });
    await t.m.startSetups();
    /** The job's turn. `during`: what happens while its first request to `at` is out. */
    const run = async (during?: { at: string; change: () => unknown }) => {
      const { id } = t.world.db.select().from(jobs).all().at(-1)!;
      const held = during && t.net.holdFirst(during.at);
      t.world.worker.start();
      if (held) {
        await held.reached;
        await during.change();
        held.release();
      }
      const done = await finished(t.world, id);
      await t.world.worker.stop();
      return done;
    };
    const searchEngines = (value: string | null) => t.world.docker.blogPublic.set(site.containerName, value);
    /** What anyone was told, and what is in the site. */
    const told = () => ({
      indexNow: t.net.sent().length,
      bing: t.net.bing.calls.map((c) => new URL(c.url).pathname.split('/').at(-1)),
      google: t.net.to(GOOGLE).length > 0,
      hub: t.net.to(GOOGLE_HUB).length,
      files: [...roots.of('acme').keys()],
    });
    return { ...t, site, run, searchEngines, told };
  };
  const nobody = { indexNow: 0, bing: [], google: false, hub: 0, files: [] };
  const DISCOURAGED = "Ended here: the site's WordPress discourages search engines. To set it up all the same, choose Set up on its Marketing tab.";

  it('does nothing when its WordPress keeps search engines out by then, until a person asks', async () => {
    const { m, call, site, run, searchEngines, told } = await setUp();
    searchEngines('0');
    const { job, log } = await run();
    expect([job.status, log]).toEqual(['succeeded', [DISCOURAGED]]);
    expect([told(), m.row(site.id), m.setupDue.size]).toEqual([nobody, undefined, 0]);
    // Discouraged still: whoever chooses Set up knows better.
    expect((await call('POST', '/api/sites/acme/marketing/setup')).statusCode).toBe(202);
    await run();
    expect(m.row(site.id)).toMatchObject({ setUpBy: 'admin', notify: true });
    expect(told()).toMatchObject({ indexNow: 1, google: true, hub: 1 });
  });

  it.each([
    ['for every site', '/api/marketing/settings', { tellOnLive: false }],
    ['for this one', '/api/sites/acme/marketing', { onLive: false }],
  ])('does nothing when it is left to people by then: %s', async (_where, url, body) => {
    const { m, call, site, run, told } = await setUp();
    expect((await call('PUT', url, body)).statusCode).toBe(200);
    const { log } = await run();
    expect(log).toEqual(['Ended here: setting it up when it goes live was turned off meanwhile.']);
    expect([told(), m.row(site.id)?.setUpAt ?? null]).toEqual([nobody, null]);
  });

  it.each([
    ['its sitemaps are read', `${B}robots.txt`, { bing: 0, google: false }],
    ['Bing is asked', BING_API, { bing: 4, google: false }],
    ['Google is asked', GOOGLE, { bing: 4, google: true }],
  ])('goes no further when that changes while %s', async (_step, at, asked) => {
    const { m, site, run, searchEngines, told } = await setUp();
    const { job, log } = await run({ at, change: () => searchEngines('0') });
    expect([job.status, log.at(-1)]).toEqual(['succeeded', DISCOURAGED]);
    expect({ ...told(), bing: told().bing.length }).toMatchObject({ indexNow: 0, hub: 0, ...asked });
    expect(m.row(site.id)).toMatchObject({ setUpAt: null, setUpBy: null });
  });

  describe('and that is left to people while it runs', () => {
    const LEFT = 'Ended here: setting it up when it goes live was turned off meanwhile.';
    const forAll = ['/api/marketing/settings', { tellOnLive: false }] as const;
    const forThisOne = ['/api/sites/acme/marketing', { onLive: false }] as const;

    it.each([
      ['its sitemaps are read', `${B}robots.txt`, forAll],
      ['Bing is asked', BING_API, forThisOne],
      ['Google is asked for the proof', `${GOOGLE}siteVerification/v1/token`, forAll],
      ['Google is asked whether it finds that', `${GOOGLE}siteVerification/v1/webResource`, forThisOne],
    ])('ends it at its next request: %s', async (_step, at, [url, body]) => {
      const { net, m, call, site, run } = await setUp();
      let before = 0;
      const change = async () => {
        expect((await call('PUT', url, body)).statusCode).toBe(200);
        before = net.calls.length;
      };
      const { job, log } = await run({ at, change });
      expect([job.status, job.error, log.at(-1), net.calls.slice(before)]).toEqual(['succeeded', null, LEFT, []]);
      // Nor is it tried again.
      expect([m.row(site.id)?.setUpAt ?? null, m.setupDue.size]).toEqual([null, 0]);
    });

    it('lets one go on that was set up before, or that a person asked for', async () => {
      const before = await setUp({ setUpAt: 1, setUpBy: 'admin' });
      const leave = (t: typeof before) => async () => expect((await t.call('PUT', ...forAll)).statusCode).toBe(200);
      expect((await before.run({ at: `${B}robots.txt`, change: leave(before) })).log).not.toContain(LEFT);
      expect(before.told()).toMatchObject({ indexNow: 1, google: true });

      const asked = await setUp();
      asked.world.db.delete(jobs).run();
      await asked.call('POST', '/api/sites/acme/marketing/setup');
      expect((await asked.run({ at: `${B}robots.txt`, change: leave(asked) })).log).not.toContain(LEFT);
      expect(asked.m.row(asked.site.id)).toMatchObject({ setUpAt: expect.any(Number), setUpBy: 'admin' });
    });
  });

  it('starts over once its WordPress answers', async () => {
    const { world, m, site, run, searchEngines, told } = await setUp();
    searchEngines(null);
    const { log } = await run();
    expect(log).toEqual(["Ended here: the site's WordPress did not answer. The setup starts over once it does."]);
    expect([told(), [...m.setupDue]]).toEqual([nobody, [site.id]]);
    await m.startSetups();
    expect(world.db.select().from(jobs).all()).toHaveLength(1);
    searchEngines('1');
    await m.startSetups();
    await run();
    expect(m.row(site.id)).toMatchObject({ setUpAt: expect.any(Number), setUpBy: null });
    expect(told().indexNow).toBe(1);
  });

  it('tells nobody of a new domain either, and the site stays set up', async () => {
    const { m, site, run, searchEngines, told } = await setUp({ setUpAt: 1, setUpBy: 'admin' });
    searchEngines('0');
    expect((await run()).log).toEqual([DISCOURAGED]);
    expect([told(), m.row(site.id)]).toEqual([nobody, expect.objectContaining({ setUpAt: 1, setUpBy: 'admin' })]);
  });
});

describe('Marketing: a set-up site whose WordPress keeps search engines out by now', () => {
  const B = 'https://example.com/';
  const waiting = async () => {
    const t = await panel();
    const site = addSite(t.world, 'acme', ['example.com']);
    t.m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    t.m.queue(site, [`${B}a/`], 'changed');
    const searchEngines = (value: string | null) => t.world.docker.blogPublic.set(site.containerName, value);
    const asked = () => t.world.docker.calls.filter((c) => c.method === 'exec' && (c.args[1] as string[]).join(' ') === 'wp option get blog_public').length;
    return { ...t, site, searchEngines, asked };
  };

  it('has what waited dropped when it closed to them meanwhile; a person can still send its home page', async () => {
    const { net, m, call, site, searchEngines } = await waiting();
    searchEngines('0');
    expect(await m.sendQueued()).toEqual({ sites: 0, urls: 0, failed: 0 });
    expect([net.sent(), m.queued(site.id), m.sends(site.id)]).toEqual([[], 0, []]);
    searchEngines('1');
    await m.sendQueued();
    expect(net.sent()).toEqual([]);
    searchEngines('0');
    expect((await call('POST', '/api/sites/acme/marketing/submit', {})).statusCode).toBe(200);
    expect(net.sent().map((s) => s.urlList)).toEqual([[B]]);
  });

  it('has its pages wait while its WordPress does not say, and Sent says why', async () => {
    const { net, m, site, searchEngines, asked, task } = await waiting();
    searchEngines(null);
    expect(await task('marketing-notify')).toEqual({ outcome: 'failed', error: '1 site not sent', message: null });
    expect(m.sends(site.id)).toMatchObject([{ service: 'indexnow', ok: false, status: null, urls: 1, message: 'Not sent yet: WordPress did not answer.', sample: B }]);
    expect([net.sent(), m.queued(site.id), asked()]).toEqual([[], 1, 1]);
    // Not again at once.
    expect(await m.sendQueued()).toEqual({ sites: 0, urls: 0, failed: 0 });
    expect(asked()).toBe(1);
    searchEngines('1');
    expect(await m.sendQueued(Date.now() + 2 * 60_000)).toEqual({ sites: 1, urls: 1, failed: 0 });
    expect(m.queued(site.id)).toBe(0);
  });

  it('is asked again a minute later, without a word, when a job works on it', async () => {
    const { world, net, m, site, searchEngines } = await waiting();
    searchEngines(null);
    const { id } = world.core.worker.enqueue('backup.create', { siteId: site.id, kind: 'manual' } as never, { id: site.id, slug: 'acme', serverId: site.serverId });
    expect(await m.sendQueued()).toEqual({ sites: 0, urls: 0, failed: 0 });
    expect([m.sends(site.id), m.queued(site.id)]).toEqual([[], 1]);
    world.db.update(jobs).set({ status: 'succeeded' }).where(eq(jobs.id, id)).run();
    searchEngines('1');
    await m.sendQueued();
    expect(net.sent()).toHaveLength(1);
  });

  it('is not asked once nobody sets it up any more, also when only its sitemap was still on the way', async () => {
    const { net, call, task, asked } = await waiting();
    net.sitemap(`${B}sitemap.xml`, [B], { robots: true });
    const { reached, release } = net.holdFirst(`${B}sitemap.xml`);
    const reading = task('marketing-sitemaps', 'manual');
    await reached;
    expect((await call('DELETE', '/api/sites/acme/marketing/setup')).statusCode).toBe(200);
    release();
    expect([await reading, asked()]).toEqual([{ idle: true }, 0]);
  });

  it('is not asked for nothing: stopped, with nowhere to send, or no WordPress', async () => {
    const { world, m, site, asked } = await waiting();
    world.db.update(sites).set({ status: 'stopped' }).run();
    await m.sendQueued();
    world.db.update(sites).set({ status: 'running' }).run();
    m.settings.update({ indexNow: false });
    await m.sendQueued();
    expect([asked(), m.queued(site.id)]).toEqual([0, 1]);
    m.settings.update({ indexNow: true });
    world.db.update(sites).set({ app: 'php' }).run();
    expect(await m.sendQueued()).toMatchObject({ sites: 1 });
    expect(asked()).toBe(0);
  });

  it.each([
    ['Stop', (t: Awaited<ReturnType<typeof waiting>>) => t.call('DELETE', '/api/sites/acme/marketing/setup')],
    ['Send changed pages off', (t: Awaited<ReturnType<typeof waiting>>) => t.call('PUT', '/api/sites/acme/marketing', { notify: false })],
    ['the switch', (t: Awaited<ReturnType<typeof waiting>>) => t.turn(false)],
  ])('has nothing sent when %s came while its WordPress was asked', async (_what, change) => {
    const t = await waiting();
    const { wp } = t.world.core.servers.handleFor(1);
    wp.searchEnginesAllowed = async () => {
      await change(t);
      return true;
    };
    expect(await t.m.sendQueued()).toEqual({ sites: 0, urls: 0, failed: 0 });
    expect([t.net.sent(), t.m.sends(t.site.id)]).toEqual([[], []]);
  });

  it.each([true, null])('has its pages wait when it was stopped, or Marketing switched off, while its WordPress was asked: %s', async (said) => {
    const t = await waiting();
    const { wp } = t.world.core.servers.handleFor(1);
    const during = async (change: () => unknown) => {
      wp.searchEnginesAllowed = async () => {
        await change();
        return said;
      };
      expect(await t.m.sendQueued()).toEqual({ sites: 0, urls: 0, failed: 0 });
      expect([t.net.sent(), t.m.sends(t.site.id), t.m.queued(t.site.id)]).toEqual([[], [], 1]);
      wp.searchEnginesAllowed = async () => true;
    };
    await during(() => t.world.db.update(sites).set({ status: 'stopped' }).run());
    t.world.db.update(sites).set({ status: 'running' }).run();
    await during(() => t.turn(false));
    await t.turn(true);
    // Neither was a failure: they go at once.
    expect(await t.m.sendQueued()).toEqual({ sites: 1, urls: 1, failed: 0 });
  });

  it('has nothing sent of what changes on it, until it lets them in again', async () => {
    const { world, net, m } = await panel();
    // Set up on the domain it had, and moved aside since.
    const site = addSite(world, 'acme', ['old.example.com']);
    m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    const changed = (searchEngines: boolean, overflow = false) =>
      world.core.hooks.emitAndWait('site.contentChanged', {
        siteId: site.id,
        slug: 'acme',
        changed: ['https://old.example.com/a/'],
        removed: ['https://old.example.com/b/'],
        overflow,
        searchEngines,
      });
    await changed(false);
    await changed(false, true);
    expect([m.queued(site.id), m.sitemapsDue.size]).toEqual([0, 0]);
    await m.sendQueued();
    expect(net.sent()).toEqual([]);
    await changed(true);
    expect(m.queued(site.id)).toBe(2);
    await m.sendQueued();
    expect(net.sent().flatMap((sent) => sent.urlList).sort()).toEqual(['https://old.example.com/a/', 'https://old.example.com/b/']);
  });
});

describe('Marketing: a site on its dev address', () => {
  const DEV = 'acme.dev.example.net';

  const GO_LIVE = 'The site has only its dev address. Go live first.';
  const NEEDS_DOMAIN = 'The site has only its dev address. Give it a domain of its own first.';

  it.each([
    ['not live yet', 'wordpress', [DEV], 0, GO_LIVE],
    ['a container app without a route on a domain of its own', 'container', [DEV], 0, NEEDS_DOMAIN],
    // Live and set up at a domain that went to another site since: the flag that says live stays.
    ['back on it after it was live', 'wordpress', ['example.com', DEV], 1, NEEDS_DOMAIN],
  ])('is told to no one: %s', async (_how, app, domains, isLive, why) => {
    const { world, net, dns, m, call, connectGoogle } = await panel();
    await connectGoogle();
    await call('PUT', '/api/marketing/keys/google', { key: GOOGLE_KEY });
    dns.zones = ['example.net'];
    const site = addSite(world, 'acme', domains, { devHostname: DEV, isLive, app });
    m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    m.queue(site, ['https://example.com/old/'], 'changed');
    world.db.update(sites).set({ domains: JSON.stringify([DEV]) }).run();

    // What changes there, and what waited to be sent for the domain it had.
    for (const overflow of [false, true]) {
      await world.core.hooks.emitAndWait('site.contentChanged', { siteId: site.id, slug: 'acme', changed: [`https://${DEV}/a/`], removed: [], overflow, searchEngines: true });
    }
    await m.sendQueued();
    expect([net.sent(), m.queued(site.id)]).toEqual([[], 0]);

    // By hand neither.
    for (const path of ['setup', 'submit', 'check', 'watch/check', 'speed/fetch', 'speed/test']) {
      const res = await call('POST', `/api/sites/acme/marketing/${path}`, path === 'submit' ? {} : undefined);
      expect([path, res.statusCode, res.json().error?.message]).toEqual([path, 409, why]);
    }
    expect((await call('GET', '/api/sites/acme/marketing')).json()).toMatchObject({ home: null, canSetUp: { ok: false, reason: why } });
    expect((await call('GET', '/api/marketing/sites')).json().items).toMatchObject([{ slug: 'acme', url: null, isLive: false }]);
    const { add } = (await call('GET', '/api/sites/acme/search-console')).json();
    expect([add.dns.problem, add.file.problem]).toEqual([why, why]);
    // A record under its dev hostname would end the wildcard record's answer for it: the site would be gone.
    const txt = await call('POST', '/api/sites/acme/marketing/verifications', { method: 'txt', name: '', value: 'pinterest-site-verification=abc' });
    expect([txt.statusCode, txt.json().error.message, dns.txt.size]).toEqual([409, why, 0]);
    expect(net.calls.filter((c) => c.url.includes(DEV) || String(c.init?.body).includes(DEV))).toEqual([]);
  });

  it('comes last on Sites → Marketing, after the sites set up and the others', async () => {
    const { world, m, call } = await panel();
    const add = (slug: string, setUp: boolean, isLive = 1) => {
      const dev = `${slug}.dev.example.net`;
      const site = addSite(world, slug, isLive ? [`${slug}.example.com`, dev] : [dev], { title: slug, devHostname: dev, isLive });
      if (setUp) m.update(site.id, { setUpAt: 1 });
    };
    add('a-dev', false, 0);
    add('b-dev-set-up', true, 0);
    add('c-other', false);
    add('e-set-up', true);
    add('d-set-up', true);
    const { items } = (await call('GET', '/api/marketing/sites')).json();
    expect(items.map((r: { slug: string }) => r.slug)).toEqual(['d-set-up', 'e-set-up', 'c-other', 'a-dev', 'b-dev-set-up']);
  });
});

describe('Marketing: a site that moved to another domain', () => {
  const OLD = 'https://example.com/';
  const NEW = 'https://example.org/';
  const day = (n: number) => addDays(pacificDay(Date.now()), -n);
  const numbers = (n: number, clicks: number) => ({ keys: [day(n)], clicks, impressions: clicks * 10, ctr: 0.1, position: 3 });

  /** Set up and linked at example.com, then moved to example.org, where its pages are now. */
  async function moved(opts: { scopes?: string[]; alsoHas?: string[] } = {}) {
    const t = await panel();
    const roots = t.webRoots();
    await t.connectGoogle(opts.scopes);
    for (const property of [OLD, ...(opts.alsoHas ?? [])]) t.net.google.properties.set(property, { permission: 'siteOwner' });
    t.net.google.daily.set(OLD, [numbers(40, 7), numbers(4, 8)]);
    const before = addSite(t.world, 'acme', ['example.com']);
    await t.sc.link(before, OLD, 'admin');
    t.m.update(before.id, { setUpAt: 1, setUpBy: 'admin', indexNowKey: KEY });
    t.world.db.update(sites).set({ domains: JSON.stringify(['example.org', 'example.com']) }).run();
    const site = t.m.site(before.id)!;
    t.net.pages.set(NEW, { body: '<html><head><title>Acme</title></head></html>' });
    t.net.sitemap(`${NEW}sitemap.xml`, [NEW, `${NEW}a/`], { robots: true });
    await t.world.core.hooks.emitAndWait('site.domainsChanged', { siteId: site.id, slug: 'acme', before: ['example.com'], after: ['example.org', 'example.com'] });
    /** The set-up that follows a domain change. */
    const setUpAgain = async () => {
      await t.m.startSetups();
      const [job] = t.world.db.select().from(jobs).where(eq(jobs.type, 'marketing.setup')).all();
      t.world.worker.start();
      const done = await finished(t.world, job!.id);
      await t.world.worker.stop();
      return done;
    };
    const googleCheck = () => t.m.checksOf(site).find((c) => c.id === 'google');
    return { ...t, roots, site, setUpAgain, googleCheck };
  }

  it('is added to Search Console at its new address, and keeps the numbers from the old one', async () => {
    const { world, net, sc, m, roots, site, setUpAgain, googleCheck } = await moved();
    net.google.verifiable.add(NEW);
    net.google.daily.set(NEW, [numbers(0, 1)]);
    const { job, log } = await setUpAgain();
    expect([job.status, job.error]).toEqual(['succeeded', null]);
    expect(log).toContain(`The site was linked to ${OLD}, which is not its address any more. The numbers from it stay.`);
    expect(roots.text('acme', 'google0123456789abcdef.html')).toBe('google-site-verification: google0123456789abcdef.html');
    expect(sc.linkRow(site.id)).toMatchObject({ property: NEW, fromDay: day(0) });
    expect(world.db.select().from(siteSearchDaily).all().map((r) => [r.day, r.clicks])).toEqual([[day(40), 7], [day(4), 8], [day(0), 1]]);
    // Its sitemap went to the new property, and what it is linked to is checked against its address.
    expect(net.google.sitemaps.get(NEW)?.map((s) => s.path)).toEqual([`${NEW}sitemap.xml`]);
    expect(googleCheck()).toMatchObject({ state: 'ok', title: 'In Google Search Console' });
    // Who set the site up, and when, are as they were: the panel started this one.
    expect(m.row(site.id)).toMatchObject({ setUpAt: 1, setUpBy: 'admin' });
  });

  it('is not in Bing until Bing has its new address, also when Bing did not answer the set-up', async () => {
    const { world, net, m, call, task, site, setUpAgain } = await moved();
    const host = (url: string) => url.replace(/\/$/, '');
    m.settings.setKey('bing', FAKE_BING_KEY);
    net.bing.addSite(OLD);
    m.update(site.id, { bingSite: OLD, bingVerified: true });
    net.bing.queries.set(host(OLD), [{ key: 'old search', day: '2026-12-01', clicks: 1, impressions: 5 }]);
    net.bing.refusal = { code: 4 };
    const { job, log } = await setUpAgain();
    expect(job.status).toBe('succeeded');
    expect(log.filter((l) => l.startsWith('Bing: '))).toHaveLength(1);

    // Bing answers again. Nothing is asked of it, or sent to it, about the address the site left.
    net.bing.refusal = null;
    net.bing.calls.length = 0;
    const bing = async () => {
      const check = (await runChecks(m, site)).find((c) => c.id === 'bing');
      const view = (await call('GET', '/api/sites/acme/marketing/bing')).json();
      return [check?.state, (await call('GET', '/api/sites/acme/marketing')).json().bing, view.site, view.queries];
    };
    expect(await bing()).toEqual(['warn', { site: null, verified: false, keySet: true }, null, null]);
    expect((await call('POST', '/api/sites/acme/marketing/bing/sync')).statusCode).toBe(409);
    expect(await task('marketing-bing', 'manual')).toEqual({ idle: true });
    await call('PUT', '/api/marketing/settings', { indexNow: false });
    m.queue(site, [`${NEW}b/`], 'changed');
    expect(await m.sendQueued()).toEqual({ sites: 0, urls: 0, failed: 0 });
    expect((await call('POST', '/api/sites/acme/marketing/submit', {})).json().error.message).toContain('Bing has not verified the site');
    expect(net.bing.calls).toEqual([]);

    // Set up again, it is Bing's at its new address, and what waited goes there.
    net.bing.verifiable.add(host(NEW));
    net.bing.queries.set(host(NEW), [{ key: 'new search', day: '2026-12-20', clicks: 2, impressions: 9 }]);
    world.db.delete(jobs).run();
    m.setupDue.add(site.id);
    expect((await setUpAgain()).log).toContain('Bing verified the site.');
    expect(await bing()).toEqual(['ok', { site: NEW, verified: true, keySet: true }, NEW, [expect.objectContaining({ key: 'new search' })]]);
    await m.sendQueued();
    expect(net.bing.submitted.get(host(OLD))).toBeUndefined();
    expect(net.bing.submitted.get(host(NEW))).toContain(`${NEW}b/`);
  });

  it('is said to be linked at the old one when it cannot be added, and is linked anew by hand without losing them', async () => {
    const elsewhere = 'https://elsewhere.example.net/';
    const { net, sc, call, site, setUpAgain, googleCheck } = await moved({ scopes: ['openid', 'email', SCOPE_SEARCH_CONSOLE], alsoHas: [NEW, elsewhere] });
    const { job, log } = await setUpAgain();
    expect(job.status).toBe('succeeded');
    expect(log).toContain(
      `Google: The Google account did not allow verifying sites. Connect again and allow it. The site stays linked to ${OLD}, which is not its address any more: link its new one on the Google tab.`,
    );
    expect(net.google.sitemaps.size).toBe(0);
    expect(googleCheck()).toMatchObject({ state: 'warn', title: 'Google Search Console has the site at another address', detail: expect.stringContaining(OLD) });

    // The Google tab offers the property of its address, and takes no other.
    net.google.daily.set(NEW, [numbers(0, 1)]);
    const view = (await call('GET', '/api/sites/acme/search-console')).json();
    expect(view.link).toMatchObject({ property: OLD, moved: true });
    expect(view.matches.map((p: { property: string }) => p.property)).toEqual([NEW]);
    expect((await call('PUT', '/api/sites/acme/search-console', { property: elsewhere })).statusCode).toBe(409);
    expect((await call('PUT', '/api/sites/acme/search-console', { property: NEW })).json()).toMatchObject({ property: NEW, moved: false, fromDay: day(0) });
    expect((await sc.report(site, 'all')).totals.clicks).toBe(7 + 8 + 1);
  });
});

describe('Marketing: a connected site whose WordPress is in a folder of its own', () => {
  const HOME = 'https://shop.example.org/';

  async function shop(siteurl: string) {
    const t = await panel();
    const files = shopFiles();
    const own = Object.keys(files);
    const { site: made } = await externalWorld({ world: t.world, pluginVersion: '1.1.0', fake: { files } });
    placeAt(t.world, made.id, 'https://shop.example.org', siteurl);
    const site = siteRow(t.world);
    t.net.pages.set(HOME, { body: '<html><head><title>Shop</title></head></html>' });
    t.net.sitemap(`${HOME}sitemap.xml`, [HOME], { robots: true });
    t.m.settings.setKey('bing', FAKE_BING_KEY);
    const setUp = async () => {
      const queued = await t.call('POST', '/api/sites/shop/marketing/setup', { bing: true });
      t.world.worker.start();
      const done = await finished(t.world, queued.json().job.id);
      await t.world.worker.stop();
      return done;
    };
    const check = async (id: string) => (await runChecks(t.m, site)).find((c) => c.id === id);
    /** What the panel wrote into the site. */
    const written = () => Object.keys(files).filter((path) => !own.includes(path)).sort();
    return { ...t, site, setUp, check, written };
  }

  it('is told which files to add at its home, which WPL7 Connect does not write to', async () => {
    const { net, m, call, turn, site, setUp, check, written } = await shop('https://shop.example.org/wp');
    m.update(site.id, { setUpAt: 1 });
    expect((await check('indexnow'))?.detail).toBe('Set up again: the job names the file to add to the site.');
    const { job, log } = await setUp();
    expect(job.status).toBe('succeeded');
    const key = m.row(site.id)!.indexNowKey!;
    const code = net.bing.sites.get('https://shop.example.org')!.authenticationCode;
    expect(written()).toEqual([]);
    expect(log).toContain(`WPL7 Connect writes only in WordPress's folder. Add a file ${key}.txt holding ${key} at ${HOME}, so IndexNow takes the pages.`);
    expect(log).toContain(`Add a file BingSiteAuth.xml at ${HOME} holding <users><user>${code}</user></users>, then set up again.`);
    expect((await check('indexnow'))?.detail).toBe(`${HOME}${key}.txt answers HTTP 404. Add a file ${key}.txt holding ${key} at ${HOME}.`);

    // A proof is refused with the reason, and the switch puts nothing in the wrong place.
    const reason = `The file has to be at ${HOME}, outside WordPress's folder.`;
    expect((await call('GET', '/api/sites/shop/marketing/verifications')).json().methods.file).toBe(reason);
    const refused = await call('POST', '/api/sites/shop/marketing/verifications', { method: 'file', name: 'yandex.html', value: 'x' });
    expect([refused.statusCode, refused.json().error.message]).toEqual([409, reason]);
    await turn(false);
    await turn(true);
    expect(written()).toEqual([]);

    // Added by hand, both are found.
    net.pages.set(`${HOME}${key}.txt`, { body: key });
    net.bing.verifiable.add('https://shop.example.org');
    expect((await setUp()).log).toContain('Bing verified the site.');
    expect([await check('indexnow'), await check('bing')]).toMatchObject([{ state: 'ok' }, { state: 'ok' }]);
  });

  it.each(['https://shop.example.org', 'https://www.shop.example.org'])('has them written where WordPress is at its home, as %s', async (siteurl) => {
    const { world, m, call, turn, site, setUp, written } = await shop(siteurl);
    await setUp();
    const key = m.row(site.id)!.indexNowKey!;
    expect(written()).toEqual(['BingSiteAuth.xml', `${key}.txt`].sort());
    expect((await call('POST', '/api/sites/shop/marketing/verifications', { method: 'file', name: 'yandex.html', value: 'x' })).statusCode).toBe(200);
    // WordPress moves into a folder of its own: what the panel wrote before is still its own to take out.
    placeAt(world, site.id, 'https://shop.example.org', 'https://shop.example.org/wp');
    await turn(false);
    expect(written()).toEqual(['BingSiteAuth.xml']);
  });
});

describe('Marketing: which domain changes set a site up again', () => {
  it('any kind of site a person set up, but not a WordPress site that keeps search engines out by now', async () => {
    const { world, m } = await panel();
    const php = addSite(world, 'crm', ['crm.example.com'], { app: 'php' });
    const old = addSite(world, 'old', ['old.example.com']);
    world.docker.blogPublic.set(old.containerName, '0');
    for (const [site, before] of [[php, 'example.net'], [old, 'example.com']] as const) {
      m.update(site.id, { setUpAt: 1, setUpBy: 'admin', indexNowKey: KEY });
      await world.core.hooks.emitAndWait('site.domainsChanged', { siteId: site.id, slug: site.slug, before: [before], after: JSON.parse(site.domains) as string[] });
    }
    await m.startSetups();
    expect(world.db.select().from(jobs).where(eq(jobs.type, 'marketing.setup')).all().map((j) => j.siteId)).toEqual([php.id]);
  });

  it('a first domain after a while without one, also with the setting off: any site a person set up', async () => {
    const { world, m, call } = await panel();
    expect((await call('PUT', '/api/marketing/settings', { tellOnLive: false })).json()).toMatchObject({ tellOnLive: false });
    const [wp, php, app, never] = [
      addSite(world, 'acme', ['example.com']),
      addSite(world, 'crm', ['crm.example.com'], { app: 'php' }),
      addSite(world, 'tool', ['tool.example.com'], { app: 'container', phpVersion: '' }),
      addSite(world, 'other', ['example.org']),
    ];
    for (const site of [wp, php, app]) m.update(site.id, { setUpAt: 1, setUpBy: 'admin', indexNowKey: KEY });
    // How the core tells it: the domains went one after the other, so the new one is the site's first.
    for (const site of [wp, php, app, never]) {
      await world.core.hooks.emitAndWait('site.wentLive', { siteId: site.id, slug: site.slug, domains: JSON.parse(site.domains) as string[], searchEngines: null, restored: false });
    }
    await m.startSetups();
    expect(world.db.select().from(jobs).where(eq(jobs.type, 'marketing.setup')).all().map((j) => j.siteId)).toEqual([wp.id, php.id, app.id]);
  });

  it('a new first domain, not an alias that comes or goes: nothing of the site is sent a second time', async () => {
    const { world, m } = await panel();
    const site = addSite(world, 'acme', ['example.com']);
    m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    const change = (before: string[], after: string[]) => world.core.hooks.emitAndWait('site.domainsChanged', { siteId: site.id, slug: 'acme', before, after });
    await change(['example.com'], ['example.com', 'www.example.com']);
    await change(['example.com', 'www.example.com'], ['example.com']);
    expect([...m.setupDue]).toEqual([]);
    await change(['example.com'], ['example.org', 'example.com']);
    expect([...m.setupDue]).toEqual([site.id]);
    expect(world.db.select().from(mktMarks).all().map((x) => x.label)).toEqual(['Domains changed', 'Domains changed', 'Moved to example.org']);
  });

  it('a connected site that takes its new address, also when only https or its folder is new', async () => {
    const t = await panel();
    const { fake, site } = await externalWorld({ world: t.world });
    t.m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    const heard = domainsHeard(t.world);
    for (const [home, host] of [['https://new-shop.example.org', 'new-shop.example.org'], ['https://new-shop.example.org/store', 'new-shop.example.org']] as const) {
      t.m.setupDue.clear();
      fake.currentHome = home;
      const res = await t.call('PATCH', '/api/sites/shop/connection', { useNewHome: true });
      expect([res.statusCode, res.json().domains]).toEqual([200, [host]]);
      await waitFor(() => t.m.setupDue.size > 0);
      expect(t.m.home(siteRow(t.world))).toBe(`${home}/`);
    }
    expect(heard).toEqual(['shop moved: shop.example.org -> new-shop.example.org', 'shop moved: new-shop.example.org -> new-shop.example.org']);
    expect(t.world.db.select().from(mktMarks).all().map((x) => x.label)).toEqual(['Moved to https://new-shop.example.org/', 'Moved to https://new-shop.example.org/store/']);
    // What else is changed about the connection is no news of its address.
    t.m.setupDue.clear();
    const actAs = connectionRow(t.world, site.id).actAsUserId!;
    expect((await t.call('PATCH', '/api/sites/shop/connection', { actAs })).statusCode).toBe(200);
    await new Promise((resolve) => setImmediate(resolve));
    expect([heard.length, t.m.setupDue.size]).toEqual([2, 0]);
  });
});

describe('Marketing: the top pages watch', () => {
  it('keeps what each page says, and emails the pages that broke', async () => {
    const { world, net, m, sc, call, mail } = await panel();
    const site = addSite(world, 'acme', ['example.com']);
    m.update(site.id, { setUpAt: Date.now() });
    net.pages.set('https://example.com/', {
      body: '<html><head><title>Acme &amp; Co</title><meta name="description" content="Things"><meta property="og:image" content="/share.png"><link rel="canonical" href="https://example.com/"></head></html>',
    });
    net.pages.set('https://example.com/share.png', { body: 'png', contentType: 'image/png' });
    expect(await watchSite(m, sc, site)).toMatchObject({ checked: 1, broke: [] });
    let view = (await call('GET', '/api/sites/acme/marketing/watch')).json();
    expect(view.pages[0]).toMatchObject({
      url: 'https://example.com/',
      problem: null,
      snapshot: { status: 200, title: 'Acme & Co', description: 'Things', canonical: 'https://example.com/', ogImage: 'https://example.com/share.png', ogImageOk: true, noindex: false },
    });

    // An update leaves the home page saying noindex.
    net.pages.set('https://example.com/', { body: '<html><head><title>Acme &amp; Co</title><meta name="robots" content="noindex"></head></html>' });
    view = (await call('POST', '/api/sites/acme/marketing/watch/check')).json();
    expect(view.pages[0]).toMatchObject({ problem: 'Says noindex: search engines leave it out', changed: expect.arrayContaining(['noindex', 'description']) });
    expect(view.pages[0].previous).toMatchObject({ noindex: false, description: 'Things' });
    expect(mail.map((x) => x.subject)).toEqual([`${site.title}: a top page broke`]);
    expect(mail[0]!.body).toContain('https://example.com/: Says noindex');
  });

  it('opens no other site for a visit whose path starts with two slashes', async () => {
    const { world, m, sc } = await panel();
    const site = addSite(world, 'acme', ['example.com']);
    const day = Math.floor(Date.now() / 86_400_000) * 86_400_000;
    ['//other.example.org/post', '/\\other.example.org/post', '/own/', '//', '/a//b/'].forEach((path, i) => {
      world.db.insert(siteTrafficPaths).values({ siteId: site.id, day, path, views: 100 - i }).run();
    });
    expect(await pagesToWatch(m, sc, site)).toEqual(['https://example.com/', 'https://example.com/own/', 'https://example.com/a//b/']);
  });

  it('refuses Check now before the site has an address of its own', async () => {
    const { world, call } = await panel();
    addSite(world, 'dev', ['dev.example.com'], { isLive: 0 });
    expect((await call('POST', '/api/sites/dev/marketing/watch/check')).statusCode).toBe(409);
  });
});

describe('Marketing: proofs for other services', () => {
  it('puts a meta tag into the pages, and takes it out again', async () => {
    const { world, call } = await panel();
    const site = addSite(world, 'acme', ['example.com']);
    const added = await call('POST', '/api/sites/acme/marketing/verifications', { method: 'meta', name: 'yandex-verification', value: '0123abcd', label: 'Yandex' });
    expect(added.statusCode).toBe(200);
    expect(added.json().list).toEqual([expect.objectContaining({ method: 'meta', name: 'yandex-verification', value: '0123abcd', label: 'Yandex' })]);
    const tags = world.core.hooks.apply('site.headTags', [], { siteId: site.id });
    expect(tags).toEqual([{ name: 'yandex-verification', content: '0123abcd' }]);
    expect((await call('POST', '/api/sites/acme/marketing/verifications', { method: 'meta', name: 'yandex-verification', value: 'again' })).statusCode).toBe(409);
    const id = added.json().list[0].id as number;
    expect((await call('DELETE', `/api/sites/acme/marketing/verifications/${id}`)).statusCode).toBe(204);
    expect(world.core.hooks.apply('site.headTags', [], { siteId: site.id })).toEqual([]);
  });

  it("writes a file only where none is, and never one of the site's own", async () => {
    const { world, call } = await panel();
    addSite(world, 'acme', ['example.com']);
    world.docker.containers.set('wp-acme', 'running');
    expect((await call('POST', '/api/sites/acme/marketing/verifications', { method: 'file', name: 'robots.txt', value: 'x' })).statusCode).toBe(409);
    world.docker.calls = [];
    // The container's answer to a write: the file it made (siteFilesScripts.ts, an entry record).
    world.docker.execQueue.push({ stdout: 'rw/f/f/19/644/1727000000.25/33/33/yandex_0123.html/\0', stderr: '', exitCode: 0 });
    const ok = await call('POST', '/api/sites/acme/marketing/verifications', { method: 'file', name: 'yandex_0123.html', value: '<html>yandex</html>' });
    expect(ok.statusCode).toBe(200);
    const write = world.docker.calls.find((c) => c.method.startsWith('exec') && JSON.stringify(c.args).includes('yandex_0123.html'));
    expect(JSON.stringify(write?.args)).toContain('"create"');
    // The container says a file of that name is there already (FILE_EXIT.exists).
    world.docker.execQueue.push({ stdout: '', stderr: 'exists', exitCode: 13 });
    const taken = await call('POST', '/api/sites/acme/marketing/verifications', { method: 'file', name: 'pinterest-0123.html', value: 'x' });
    expect(taken.statusCode).toBe(409);
    expect(taken.json().error.message).toContain('already has a file named pinterest-0123.html');
  });

  it("writes BingSiteAuth.xml only where none is, and names the line for the site's own", async () => {
    const { world, net, m, call } = await panel();
    const site = addSite(world, 'acme', ['example.com']);
    world.docker.containers.set('wp-acme', 'running');
    m.settings.setKey('bing', FAKE_BING_KEY);
    const bingSite = net.bing.addSite('https://example.com/', false);
    net.bing.verifiable.add('https://example.com');
    const log: string[] = [];
    const ctx = { info: (s: string) => log.push(s), warn: (s: string) => log.push(`! ${s}`), checkCanceled: () => undefined } as unknown as JobContext<unknown>;

    // The site has a BingSiteAuth.xml of its own, for another Bing account: kept as it is.
    world.docker.calls = [];
    world.docker.execQueue.push({ stdout: '', stderr: 'exists', exitCode: 13 });
    world.docker.streamQueue.push({ stdout: '<?xml version="1.0"?>\n<users>\n\t<user>SOMEONEELSE</user>\n</users>\n' });
    await setUpBing(ctx, world.core, m, site, []);
    expect(world.docker.streamQueue).toHaveLength(0);
    const writes = world.docker.calls.filter((c) => c.method.startsWith('exec') && JSON.stringify(c.args).includes('BingSiteAuth.xml'));
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.every((c) => !JSON.stringify(c.args).includes('"any"'))).toBe(true);
    expect(JSON.stringify(writes[0]!.args)).toContain('"create"');
    expect(log.join('\n')).toContain(`Add <user>${bingSite.authenticationCode}</user>`);
    expect(m.row(site.id)?.bingVerified).toBeFalsy();

    // The site's own file holds this account's line too: nothing to write, and Bing verifies it.
    world.docker.execQueue.push({ stdout: '', stderr: 'exists', exitCode: 13 });
    world.docker.streamQueue.push({ stdout: `<users><user>SOMEONEELSE</user><user>${bingSite.authenticationCode}</user></users>` });
    await setUpBing(ctx, world.core, m, site, []);
    expect(log.at(-1)).toBe('Bing verified the site.');
    bingSite.verified = false;

    // No file yet: it is made, and Bing verifies the site.
    world.docker.execQueue.push({ stdout: 'rw/f/f/80/644/1727000000.25/33/33/BingSiteAuth.xml/\0', stderr: '', exitCode: 0 });
    await setUpBing(ctx, world.core, m, site, []);
    expect(log.at(-1)).toBe('Bing verified the site.');
    expect(m.row(site.id)?.bingVerified).toBe(true);

    // Its crawl issues read in words, not Bing's flag names.
    net.bing.crawlIssues.set('https://example.com', [{ url: 'https://example.com/gone/', httpCode: 404, issues: 4 | 16, inLinks: 3 }]);
    const view = await call('GET', '/api/sites/acme/marketing/bing');
    expect(view.json().issues).toEqual([{ url: 'https://example.com/gone/', httpCode: 404, issues: ['Not found or refused (4xx)', 'Blocked by robots.txt'] }]);
  });

  it("adds a TXT record where the domain is in the DNS account, and removes it", async () => {
    const { world, dns, call, keyOf } = await panel();
    addSite(world, 'acme', ['example.com']);
    dns.zones = ['example.com'];
    const txt = (name: string, value: string, as?: Record<string, string>) =>
      call('POST', '/api/sites/acme/marketing/verifications', { method: 'txt', name, value }, as);
    // DNS work is Full, and a proof is not a certificate's or mail's record.
    const manage = keyOf('manage');
    expect((await txt('', 'pinterest-site-verification=abc', manage)).statusCode).toBe(403);
    expect((await txt('_acme-challenge', 'token', keyOf('full'))).statusCode).toBe(400);
    expect((await txt('_dmarc', 'v=DMARC1; p=none')).statusCode).toBe(400);
    expect((await txt('', 'v=spf1 -all')).statusCode).toBe(400);
    expect((await txt('s1._domainkey', 'k=rsa; p=x')).statusCode).toBe(400);
    expect(dns.txt.size).toBe(0);

    const added = await txt('', 'pinterest-site-verification=abc');
    expect(added.statusCode).toBe(200);
    expect(dns.txt.get('example.com')?.map((r) => r.content)).toContain('pinterest-site-verification=abc');
    const id = added.json().list[0].id as number;
    expect((await call('DELETE', `/api/sites/acme/marketing/verifications/${id}`, undefined, manage)).statusCode).toBe(403);
    expect((await call('DELETE', `/api/sites/acme/marketing/verifications/${id}`)).statusCode).toBe(204);
    expect((dns.txt.get('example.com') ?? []).map((r) => r.content)).not.toContain('pinterest-site-verification=abc');
  });
});

describe('Marketing: AI questions', () => {
  it('keeps ten questions at most, and asks only with a key', async () => {
    const { world, call } = await panel();
    addSite(world, 'acme', ['example.com']);
    expect((await call('POST', '/api/sites/acme/marketing/ai/ask')).statusCode).toBe(409);
    for (let i = 0; i < 10; i++) expect((await call('POST', '/api/sites/acme/marketing/ai/prompts', { prompt: `question number ${i}` })).statusCode).toBe(200);
    const eleventh = await call('POST', '/api/sites/acme/marketing/ai/prompts', { prompt: 'one more question' });
    expect(eleventh.statusCode).toBe(409);
    const view = (await call('GET', '/api/sites/acme/marketing/ai')).json();
    expect(view.answers.prompts).toHaveLength(10);
    expect(view.google).toBeNull();
    expect((await call('DELETE', `/api/sites/acme/marketing/ai/prompts/${view.answers.prompts[0].id}`)).statusCode).toBe(204);
    expect((await call('PUT', '/api/sites/acme/marketing/ai', { brand: 'Acme Bakery' })).json().answers.brand).toBe('Acme Bakery');
    // Still no key: Ask now is refused, and says why.
    expect((await call('POST', '/api/sites/acme/marketing/ai/ask')).json().error.message).toContain('No AI service key');
  });
});

describe('Marketing: a question removed while the answers come in', () => {
  const answer = () =>
    Response.json({
      status: 'completed',
      model: 'gpt-6-luna',
      output: [
        { type: 'web_search_call', status: 'completed', action: { type: 'search', sources: [] } },
        { type: 'message', content: [{ type: 'output_text', text: 'Acme bakes it.', annotations: [{ type: 'url_citation', start_index: 0, end_index: 4, url: 'https://example.com/', title: 'Acme' }] }] },
      ],
    });

  it('drops its answer, asks no more of it, and goes on with the others', async () => {
    for (const reply of [answer, () => Response.json({ error: { message: 'Something broke' } }, { status: 500 })]) {
      const { world, net, m, call } = await panel();
      addSite(world, 'acme', ['example.com']);
      m.settings.setKey('openai', 'sk-test-only-key');
      net.ai.set(new URL(OPENAI_URL).origin, reply);
      for (const n of [1, 2, 3]) await call('POST', '/api/sites/acme/marketing/ai/prompts', { prompt: `question number ${n}` });
      const [first, second, third] = (await call('GET', '/api/sites/acme/marketing/ai')).json().answers.prompts as { id: number }[];
      const { reached, release } = net.holdFirst(OPENAI_URL);
      const queued = await call('POST', '/api/sites/acme/marketing/ai/ask');
      world.worker.start();
      await reached;
      // The one being asked, and one whose turn is still to come.
      for (const p of [first!, second!]) expect((await call('DELETE', `/api/sites/acme/marketing/ai/prompts/${p.id}`)).statusCode).toBe(204);
      release();
      const { job } = await finished(world, queued.json().job.id);
      await world.worker.stop();
      expect([job.status, job.error]).toEqual(['succeeded', null]);
      const asked = net.calls.filter((c) => c.url === OPENAI_URL).map((c) => (JSON.parse(String(c.init?.body)) as { input: string }).input);
      expect(new Set(asked)).toEqual(new Set(['question number 1', 'question number 3']));
      expect(world.db.select().from(mktAiRuns).all().map((r) => [r.promptId, r.cited])).toEqual([[third!.id, reply === answer]]);
    }
  });
});

describe('Marketing: Bing', () => {
  /** A set-up site Bing verified. */
  function atBing(t: Awaited<ReturnType<typeof panel>>, slug: string) {
    const site = addSite(t.world, slug, [`${slug}.example.com`]);
    const url = `https://${slug}.example.com/`;
    t.net.bing.addSite(url);
    t.m.update(site.id, { setUpAt: 1, bingSite: url, bingVerified: true });
    return { site, url };
  }

  it('reads every page of who links to the site, whatever order Bing gives them in', async () => {
    const t = await panel();
    const { world, net, m } = t;
    m.settings.setKey('bing', FAKE_BING_KEY);
    const { site, url } = atBing(t, 'acme');
    const links = Array.from({ length: 25 }, (_, i) => ({ url: `https://blog${i}.example.net/post/`, anchorText: `Post ${i}` }));
    const page = url.replace(/\/$/, '');
    net.bing.linkCounts.set(page, [{ url, count: links.length }]);
    net.bing.urlLinks.set(page, links);
    const DAY = 86_400_000;
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    const news = async (day: number) => {
      vi.setSystemTime(start + day * DAY);
      await readBacklinks(m, site);
      const { links: l } = await bingView(m, site);
      const names = (list: { source: string }[]) => list.map((x) => x.source);
      return { fresh: names(l.fresh), lost: names(l.lost) };
    };
    expect(await news(0)).toEqual({ fresh: [], lost: [] });
    expect(world.db.select().from(mktBacklinks).all()).toHaveLength(25);
    // The same links the other way round, then one gone and one new.
    net.bing.urlLinks.set(page, [...links].reverse());
    expect(await news(7)).toEqual({ fresh: [], lost: [] });
    net.bing.urlLinks.set(page, [...links.slice(1), { url: 'https://new.example.net/', anchorText: 'New' }]);
    expect(await news(14)).toEqual({ fresh: ['https://new.example.net/'], lost: ['https://blog0.example.net/post/'] });

    // More pages than the panel reads: which of them it sees changes from read to read, so none of
    // them counts as new, and none of the known ones as lost.
    net.bing.linksPerPage = 2;
    const many = Array.from({ length: 30 }, (_, i) => ({ url: `https://many${i}.example.net/`, anchorText: 'Many' }));
    net.bing.urlLinks.set(page, many);
    expect(await news(21)).toEqual({ fresh: ['https://new.example.net/'], lost: ['https://blog0.example.net/post/'] });
    net.bing.urlLinks.set(page, [...many].reverse());
    expect(await news(28)).toEqual({ fresh: ['https://new.example.net/'], lost: ['https://blog0.example.net/post/'] });
  });

  it('fetches the sites that wait longest first, so ones that keep failing hold up no other', async () => {
    const t = await panel();
    const { net, m, task } = t;
    m.settings.setKey('bing', FAKE_BING_KEY);
    // Five Bing has trouble with.
    for (let i = 0; i < 5; i++) {
      atBing(t, `bad${i}`);
      net.bing.failing.add(`https://bad${i}.example.com`);
    }
    const { site, url } = atBing(t, 'last');
    net.bing.traffic.set(url.replace(/\/$/, ''), [{ day: '2026-12-01', clicks: 3, impressions: 30 }]);
    expect(await task('marketing-bing')).toMatchObject({ outcome: 'failed', error: expect.stringContaining('5 sites not fetched') });
    expect(m.row(site.id)?.bingSyncedAt).toBeNull();
    // An hour later the five may be tried again: after the one that had no turn yet.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 61 * 60_000);
    expect(await task('marketing-bing')).toMatchObject({ outcome: 'failed', error: expect.stringContaining('4 sites not fetched'), message: '1 site fetched' });
    expect(m.row(site.id)?.bingSyncedAt).not.toBeNull();
    // Then the fifth, and none of them again within the hour.
    expect(await task('marketing-bing')).toMatchObject({ outcome: 'failed', error: expect.stringContaining('1 site not fetched') });
    const asked = net.bing.calls.length;
    expect(await task('marketing-bing')).toEqual({ idle: true });
    expect(net.bing.calls).toHaveLength(asked);
  });

  it('learns from one refusal which sites are not in its Bing account any more, and asks about those no more', async () => {
    const t = await panel();
    const { net, m, task } = t;
    m.settings.setKey('bing', FAKE_BING_KEY);
    const gone = [1, 2, 3].map((i) => atBing(t, `gone${i}`).site);
    const { site } = atBing(t, 'here');
    net.bing.sites.delete('https://gone1.example.com');
    net.bing.sites.delete('https://gone2.example.com');
    // There still, and Bing found its file no more.
    net.bing.sites.get('https://gone3.example.com')!.verified = false;
    const refused = "Bing does not let this API key use the site: it is not among the key's verified sites.";
    expect(await task('marketing-bing')).toEqual({ outcome: 'failed', error: `1 site not fetched: ${refused}`, message: '1 site fetched' });
    expect([...gone, site].map((s) => m.row(s.id)!.bingVerified)).toEqual([false, false, false, true]);
    expect(net.to(`${BING_API}/GetUserSites`)).toHaveLength(1);
    const check = (await runChecks(m, gone[1]!)).find((c) => c.id === 'bing');
    expect(check).toMatchObject({ state: 'warn', title: 'Not verified in Bing Webmaster Tools' });
  });
});

describe('Marketing: a site Bing has not verified', () => {
  const HOUR = 3600_000;
  /** Two set-up sites Bing verified, and the time as the test has it. */
  async function two() {
    const t = await panel();
    const key = async (value: string) => expect((await t.call('PUT', '/api/marketing/keys/bing', { key: value })).statusCode).toBe(200);
    await key(FAKE_BING_KEY);
    const all = ['one', 'two'].map((slug) => {
      const site = addSite(t.world, slug, [`${slug}.example.com`]);
      t.net.bing.addSite(`https://${slug}.example.com/`);
      t.m.update(site.id, { setUpAt: 1, bingSite: `https://${slug}.example.com/`, bingVerified: true });
      return site;
    });
    const verified = () => all.map((s) => t.m.row(s.id)!.bingVerified);
    /** How often Bing was asked which sites it has verified. */
    const asked = () => t.net.to(`${BING_API}/GetUserSites`).length;
    vi.useFakeTimers({ toFake: ['Date'] });
    const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
    return { ...t, key, all, verified, asked, later };
  }

  it('is asked about again an hour later when Bing did not answer as its key was saved, not every ten minutes', async () => {
    const { net, key, verified, asked, later, task } = await two();
    const own = net.bing.sites;
    const OTHER = 'F'.repeat(32);
    // Another account's key by mistake, then their own again, which Bing has no time for.
    Object.assign(net.bing, { apiKey: OTHER, sites: new Map() });
    await key(OTHER);
    expect(verified()).toEqual([false, false]);
    Object.assign(net.bing, { apiKey: FAKE_BING_KEY, sites: own, refusal: { code: 4 } });
    await key(FAKE_BING_KEY);
    net.bing.refusal = null;
    const before = asked();
    later(50 * 60_000);
    expect([await task('marketing-bing'), verified(), asked()]).toEqual([{ idle: true }, [false, false], before]);
    later(11 * 60_000);
    // One question for both, and their numbers right after.
    expect([await task('marketing-bing'), verified(), asked()]).toEqual([{ message: '2 sites fetched' }, [true, true], before + 1]);
  });

  it('is asked about every six hours until it is verified at Bing, or at once with Run now, and only while it is to be there', async () => {
    const { net, m, call, all, verified, asked, later, task } = await two();
    const atBing = net.bing.sites.get('https://two.example.com')!;
    await task('marketing-bing');
    // Both are verified: there is nothing to ask.
    expect(asked()).toBe(0);
    // Bing finds the file of one no more, and says so when it is asked for its numbers.
    atBing.verified = false;
    later(6.1 * HOUR);
    await task('marketing-bing');
    expect([verified(), asked()]).toEqual([[true, false], 1]);
    later(5.9 * HOUR);
    await task('marketing-bing');
    expect(asked()).toBe(1);
    later(0.2 * HOUR);
    await task('marketing-bing');
    expect([verified(), asked()]).toEqual([[true, false], 2]);
    // Verified there by hand, it needs no set-up.
    atBing.verified = true;
    await task('marketing-bing', 'manual');
    expect([verified(), asked()]).toEqual([[true, true], 3]);

    // Not to be in Bing any more, or stopped, it is no reason to ask.
    atBing.verified = false;
    m.update(all[1]!.id, { bingVerified: false, useBing: false });
    later(7 * HOUR);
    await task('marketing-bing');
    m.update(all[1]!.id, { useBing: null });
    expect((await call('DELETE', '/api/sites/two/marketing/setup')).statusCode).toBe(200);
    later(7 * HOUR);
    await task('marketing-bing');
    expect(asked()).toBe(3);
  });
});

describe('Marketing: speed', () => {
  it("fetches Chrome's numbers, and emails when the site turns slow", async () => {
    const { world, net, m, call, mail } = await panel();
    const site = addSite(world, 'acme', ['example.com']);
    m.update(site.id, { setUpAt: Date.now() });
    expect((await call('GET', '/api/sites/acme/marketing/speed')).json()).toMatchObject({ keySet: false, field: null });
    expect((await call('POST', '/api/sites/acme/marketing/speed/fetch')).statusCode).toBe(409);
    await call('PUT', '/api/marketing/keys/google', { key: GOOGLE_KEY });

    net.crux.PHONE = cruxRecord('PHONE', 2000, 150, 0.05);
    const first = (await call('POST', '/api/sites/acme/marketing/speed/fetch')).json();
    expect(first).toMatchObject({ keySet: true, rating: 'good', field: { phone: { metrics: { lcp: { p75: 2000 } } }, desktop: null } });

    net.crux.PHONE = cruxRecord('PHONE', 5200, 150, 0.05);
    expect(await fetchField(m, site)).toEqual({ before: 'good', after: 'poor' });
    expect(mail.map((x) => x.subject)).toEqual([`${site.title} turned slow for Chrome's users`]);
    expect(net.calls.filter((x) => x.url === CRUX.record).every((x) => !x.url.includes(GOOGLE_KEY))).toBe(true);

    net.crux.PHONE = cruxRecord('PHONE', 2000, 150, 0.05);
    await fetchField(m, site);
    expect(mail.map((x) => x.subject).at(-1)).toBe(`${site.title} is no longer slow`);
  });
});

describe('Marketing: the monthly report', () => {
  it('goes once a month from the 3rd, to the alert address, when it is on', async () => {
    const { world, m, mail } = await panel();
    const site = addSite(world, 'acme', ['example.com']);
    m.update(site.id, { setUpAt: Date.now() });
    world.db.insert(siteSearchConsole).values({ siteId: site.id, property: 'sc-domain:example.com', linkedAt: Date.now() }).run();
    world.db.insert(siteSearchDaily).values({ siteId: site.id, day: '2026-11-10', clicks: 40, impressions: 900, position: 6 }).run();
    world.db.insert(siteSearchDaily).values({ siteId: site.id, day: '2026-10-10', clicks: 20, impressions: 500, position: 7 }).run();
    const third = Date.UTC(2026, 11, 3, 8);
    expect(await sendMonthlyReport(m, third)).toBe('not-due');
    m.settings.update({ monthlyReport: true });
    expect(await sendMonthlyReport(m, Date.UTC(2026, 11, 2, 8))).toBe('not-due');
    expect(await sendMonthlyReport(m, third)).toBe('sent');
    expect(mail).toHaveLength(1);
    expect(mail[0]!.subject).toBe('Marketing report: November 2026');
    expect(mail[0]!.body).toContain(`${site.title} - https://example.com/`);
    expect(mail[0]!.body).toContain('Google: 40 clicks (+100% on the month before), 900 impressions, average position 6.0');
    expect(world.core.settings.getRaw(REPORT_SENT_KEY)).toBe('2026-11');
    expect(await sendMonthlyReport(m, third + 3_600_000)).toBe('not-due');
  });
});

describe('Marketing: data of a site', () => {
  it("goes with the site", async () => {
    const { world, m } = await panel();
    const site = addSite(world, 'acme', ['example.com']);
    m.update(site.id, { setUpAt: Date.now(), indexNowKey: KEY });
    m.queue(site, ['https://example.com/a/'], 'changed');
    world.db.delete(sites).where(eq(sites.id, site.id)).run();
    expect(m.row(site.id)).toBeUndefined();
    expect(world.db.select().from(mktQueue).where(and(eq(mktQueue.siteId, site.id))).all()).toEqual([]);
  });
});
