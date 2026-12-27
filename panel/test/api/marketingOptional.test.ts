/**
 * Marketing is optional for every site: nothing is done for a site nobody set up, whether it goes into the
 * panel's accounts at Google and Bing is its own choice, and so is setting it up when it goes live. Its
 * WordPress notes changed pages only while they are sent, and a connected site's own setting for search
 * engines counts as one hosted here does.
 */
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import type { SiteMarketingDto } from '../../shared/marketing/types.js';
import { alertStates, jobs, siteConnections, sites, type SiteRow } from '../../src/db/schema.js';
import { runChecks } from '../../src/modules/marketing/checks.js';
import { sendMonthlyReport } from '../../src/modules/marketing/report.js';
import type { PullResponse } from '../../src/services/pluginClient.js';
import { FAKE_BING_KEY } from '../bingFake.js';
import { connectionRow, externalWorld, shopFiles, siteRow } from '../connectWorld.js';
import { addSite, finished, GOOGLE_KEY, KEY, marketingPanel } from '../marketingWorld.js';

type Panel = Awaited<ReturnType<typeof marketingPanel>>;

/** Google's own API, past the sign-in: where a site is added, proved and read. */
const GOOGLE = 'https://www.googleapis.com/';
const NOT_IN = { google: 'Google Search Console is off for this site.', bing: 'Bing Webmaster Tools is off for this site.' };

/** A panel with every account and key there is: what a site gets of them is its own choice. */
async function withEverything() {
  const t = await marketingPanel();
  const roots = t.webRoots();
  await t.connectGoogle();
  t.m.settings.setKey('bing', FAKE_BING_KEY);
  t.m.settings.setKey('google', GOOGLE_KEY);
  t.m.settings.setKey('openai', 'sk-test-only');
  return { ...t, roots, ...actions(t) };
}

/** What a person does on a site's Marketing tab, and what it shows. */
function actions(t: Panel) {
  const run = async (jobId: number) => {
    t.world.worker.start();
    const done = await finished(t.world, jobId);
    await t.world.worker.stop();
    return done;
  };
  const shown = async (slug: string) => (await t.call('GET', `/api/sites/${slug}/marketing`)).json() as SiteMarketingDto;
  /** Set up, with the ticks as `chosen`; without it, as an API client that says nothing of them. */
  const setUp = async (slug: string, chosen?: { google?: boolean; bing?: boolean }) => {
    const res = await t.call('POST', `/api/sites/${slug}/marketing/setup`, chosen);
    if (res.statusCode !== 202) throw new Error(res.body);
    return run(res.json().job.id);
  };
  const live = (site: SiteRow, domains: string[], restored = false) => {
    t.world.db.update(sites).set({ domains: JSON.stringify(domains), isLive: 1 }).where(eq(sites.id, site.id)).run();
    return t.world.core.hooks.emitAndWait('site.wentLive', { siteId: site.id, slug: site.slug, domains, searchEngines: null, restored });
  };
  /** The sites a set-up was started for. */
  const setups = () => t.world.db.select().from(jobs).where(eq(jobs.type, 'marketing.setup')).all().map((j) => j.siteId);
  return { run, shown, setUp, live, setups };
}

/** A WordPress site here with a home page and a sitemap, which Google and Bing can verify. */
function here(t: Panel, slug: string, host: string, extra: Parameters<typeof addSite>[3] = {}) {
  opened(t, `https://${host}/`);
  return addSite(t.world, slug, [host], extra);
}

function opened(t: Panel, home: string): void {
  t.net.pages.set(home, { body: '<html><head><title>Home</title></head></html>' });
  t.net.sitemap(`${home}sitemap.xml`, [home, `${home}a/`], { robots: true });
  t.net.google.verifiable.add(home);
  t.net.bing.verifiable.add(home.replace(/\/$/, ''));
}

/** "shop", hosted elsewhere, with its files. */
async function elsewhere(t: Panel, blogPublic: 0 | 1 | null = 1) {
  const files = shopFiles();
  const own = Object.keys(files);
  const { fake } = await externalWorld({ world: t.world, pluginVersion: '1.2.1', fake: { files } });
  fake.blogPublic = blogPublic;
  opened(t, SHOP);
  return { fake, site: siteRow(t.world), written: () => Object.keys(files).filter((path) => !own.includes(path)) };
}
const SHOP = 'https://shop.example.org/';

/** The connected site answers `action` no more, and `meanwhile` happens while the panel waits to ask it again. */
function silent(t: Panel, fake: Awaited<ReturnType<typeof elsewhere>>['fake'], action: string, meanwhile: () => Promise<unknown>): void {
  fake.gatewayTimeouts.set(action, 99);
  whileItWaits(t, meanwhile);
}
function whileItWaits(t: Panel, meanwhile: () => Promise<unknown>): void {
  let once = false;
  t.world.core.connections.retrySleep = async () => {
    if (once) return;
    once = true;
    await meanwhile();
  };
}

/** The next answer of the connected site to `action` is `answer(real)`, where `real` has the site answer it. */
function answers(t: Panel, action: string, answer: (real: () => Promise<PullResponse>) => Promise<PullResponse>): { asked: number } {
  const { connections } = t.world.core;
  const transport = connections.transport!;
  const seen = { asked: 0 };
  connections.transport = async (req) => {
    if (!req.url.href.includes(action)) return transport(req);
    return ++seen.asked === 1 ? answer(() => transport(req)) : transport(req);
  };
  return seen;
}
const htmlPage = (status: number): PullResponse => ({ status, headers: { 'content-type': 'text/html' }, body: Buffer.from('<h1>Not WordPress</h1>') });

describe('Marketing: a site nobody set up', () => {
  it('has nothing done for it: no request, no file, no job, no alert and no mail, wherever it is hosted', async () => {
    const t = await withEverything();
    await t.call('PUT', '/api/marketing/settings', { tellOnLive: false, monthlyReport: true });
    const { fake, site: shop, written } = await elsewhere(t);
    const all = [
      shop,
      here(t, 'acme', 'example.com'),
      here(t, 'crm', 'crm.example.com', { app: 'php' }),
      here(t, 'tool', 'tool.example.com', { app: 'container', phpVersion: '' }),
    ];
    const jobsBefore = t.world.db.select().from(jobs).all().length;
    const askedBefore = fake.requests.length;
    const googleBefore = t.net.google.calls.length;
    t.net.calls.length = 0;
    t.world.docker.calls.length = 0;

    // All the rest of the panel says of them.
    const { hooks } = t.world.core;
    for (const [i, s] of all.entries()) {
      const at = { siteId: s.id, slug: s.slug };
      const host = (JSON.parse(s.domains) as string[])[0]!;
      await hooks.emitAndWait('site.wentLive', { ...at, domains: [host], searchEngines: null, restored: false });
      await hooks.emitAndWait('site.domainsChanged', { ...at, before: ['old.example.com'], after: [host] });
      await hooks.emitAndWait('job.finished', { id: 900 + i, type: 'site.update', siteId: s.id, status: 'succeeded' });
      await hooks.emitAndWait('site.contentChanged', { ...at, changed: [`https://${host}/a/`], removed: [], overflow: false, searchEngines: true });
      await hooks.emitAndWait('site.contentChanged', { ...at, changed: [], removed: [], overflow: true, searchEngines: true });
    }
    for (const how of ['timer', 'manual'] as const) {
      for (const task of t.world.core.modules.tasks()) expect([task.key, how, await task.tick(how)]).toEqual([task.key, how, { idle: true }]);
    }
    expect([t.net.calls, t.net.google.calls.length - googleBefore, fake.requests.length - askedBefore]).toEqual([[], 0, 0]);
    expect([written(), all.slice(1).flatMap((s) => [...t.roots.of(s.slug).keys()]), t.world.docker.calls]).toEqual([[], [], []]);
    expect([t.world.db.select().from(jobs).all().length - jobsBefore, t.world.db.select().from(alertStates).all(), t.mail]).toEqual([0, [], []]);
    // Nor does its WordPress get the panel's plugin, or its tab say that no account has it.
    expect(all.map((s) => t.world.core.siteHooks.desired(s))).toEqual([null, null, null, null]);
    for (const s of all) expect((await t.shown(s.slug)).checks).toEqual([]);
    expect((await t.call('GET', '/api/marketing/sites')).json().items.map((r: { setUpAt: number | null }) => r.setUpAt)).toEqual([null, null, null, null]);
  });

  it('gets the lines against AI training once Settings refuses it for all, where WordPress is hosted here, unless it allows it itself', async () => {
    const t = await marketingPanel();
    const { site: shop } = await elsewhere(t);
    const [acme, other] = [here(t, 'acme', 'example.com'), here(t, 'other', 'example.org')];
    const crm = here(t, 'crm', 'crm.example.com', { app: 'php' });
    const refuses = (s: SiteRow) => (t.world.core.siteHooks.desired(s) ?? '').includes('GPTBot');
    const count = () => t.world.db.select().from(jobs).all().length;
    const before = count();
    expect((await t.call('PUT', '/api/sites/other/marketing', { aiTraining: 'allow' })).statusCode).toBe(200);
    expect([acme, other, crm, shop].map(refuses)).toEqual([false, false, false, false]);
    await t.call('PUT', '/api/marketing/settings', { aiTraining: 'block' });
    expect([acme, other, crm, shop].map(refuses)).toEqual([true, false, false, false]);
    expect([t.net.calls, count() - before]).toEqual([[], 0]);
  });
});

describe("Marketing: the panel's accounts at Google and Bing", () => {
  const accounts = async (t: Awaited<ReturnType<typeof withEverything>>, slug: string) => (await t.shown(slug)).accounts;
  const checked = async (t: Panel, site: SiteRow) => (await runChecks(t.m, t.m.site(site.id)!)).map((c) => c.id).filter((id) => id === 'google' || id === 'bing');

  it('get a site hosted elsewhere only when it was ticked for them', async () => {
    const t = await withEverything();
    const { site, written } = await elsewhere(t);
    expect(await accounts(t, 'shop')).toEqual({ google: false, bing: false });
    const first = await t.setUp('shop');
    expect(first.job.status).toBe('succeeded');
    expect(first.log).toEqual(expect.arrayContaining([NOT_IN.google, NOT_IN.bing, 'Set up.']));
    // Its pages went to IndexNow, and its key file is all that was written.
    expect(t.net.sent().map((s) => s.urlList)).toEqual([[SHOP, `${SHOP}a/`]]);
    expect(written()).toEqual([`${t.m.row(site.id)!.indexNowKey}.txt`]);
    expect([t.net.bing.calls, t.net.to(GOOGLE), t.sc.linkRow(site.id)]).toEqual([[], [], null]);
    // It is not told to be there either, now or by a task.
    expect(await checked(t, site)).toEqual([]);
    expect([await t.task('marketing-bing', 'manual'), await t.task('marketing-inspect', 'manual'), t.net.bing.calls]).toEqual([{ idle: true }, { idle: true }, []]);
    const refused = await t.call('POST', '/api/sites/shop/marketing/bing/sync');
    expect([refused.statusCode, refused.json().error.message]).toEqual([409, 'The site is not in Bing Webmaster Tools. To add it, set it up on the Overview with Bing ticked.']);
    expect((await t.call('GET', '/api/sites/shop/marketing/bing')).json()).toMatchObject({ used: false, keySet: true, site: null });

    const second = await t.setUp('shop', { google: true, bing: true });
    expect(second.log).toEqual(expect.arrayContaining(['Bing verified the site.', 'Set up.']));
    expect(t.sc.linkRow(site.id)).toMatchObject({ property: SHOP });
    expect([await accounts(t, 'shop'), (await checked(t, site)).sort()]).toEqual([{ google: true, bing: true }, ['bing', 'google']]);
    // The next one goes by what was chosen.
    expect((await t.setUp('shop')).log).not.toEqual(expect.arrayContaining([NOT_IN.bing]));
    expect(await accounts(t, 'shop')).toEqual({ google: true, bing: true });
  });

  it('get one hosted here unless it was unticked, which later set-ups keep, also one the panel starts', async () => {
    const t = await withEverything();
    const site = here(t, 'acme', 'example.com');
    expect(await accounts(t, 'acme')).toEqual({ google: true, bing: true });
    const none = await t.setUp('acme', { google: false, bing: false });
    expect(none.log).toEqual(expect.arrayContaining([NOT_IN.google, NOT_IN.bing]));
    // It moves: the panel sets it up again at its new address.
    opened(t, 'https://example.org/');
    t.world.db.update(sites).set({ domains: JSON.stringify(['example.org']) }).run();
    await t.world.core.hooks.emitAndWait('site.domainsChanged', { siteId: site.id, slug: 'acme', before: ['example.com'], after: ['example.org'] });
    await t.m.startSetups();
    const moved = await t.run(t.world.db.select().from(jobs).all().at(-1)!.id);
    expect(moved.log).toEqual(expect.arrayContaining([NOT_IN.google, NOT_IN.bing, 'Set up.']));
    expect([t.net.bing.calls, t.net.to(GOOGLE)]).toEqual([[], []]);
    // Ticked for one of them: the other stays as it was.
    const bing = await t.setUp('acme', { bing: true });
    expect(bing.log).toEqual(expect.arrayContaining([NOT_IN.google, 'Bing verified the site.']));
    expect(await accounts(t, 'acme')).toEqual({ google: false, bing: true });

    const other = here(t, 'other', 'other.example.com');
    expect((await t.setUp('other')).log).toContain('Bing verified the site.');
    expect(t.sc.linkRow(other.id)).toMatchObject({ property: 'https://other.example.com/' });
  });

  it('are asked nothing of a site any more once it was unticked, and what they have of it stays', async () => {
    const t = await withEverything();
    const site = here(t, 'acme', 'example.com');
    await t.setUp('acme');
    expect(await t.task('marketing-bing', 'manual')).toEqual({ message: '1 site fetched' });
    await t.setUp('acme', { bing: false });
    t.net.bing.calls.length = 0;
    expect(await t.task('marketing-bing', 'manual')).toEqual({ idle: true });
    expect([t.net.bing.calls, t.net.bing.sites.get('https://example.com')?.verified]).toEqual([[], true]);
    // With IndexNow off, its pages have nowhere to go: they wait, and Send home page now says why.
    await t.call('PUT', '/api/marketing/settings', { indexNow: false });
    t.m.queue(site, ['https://example.com/a/'], 'changed');
    await t.m.sendQueued();
    expect([t.net.bing.calls, t.m.queued(site.id)]).toEqual([[], 1]);
    const res = await t.call('POST', '/api/sites/acme/marketing/submit', {});
    expect([res.statusCode, res.json().error.message]).toEqual([409, 'Nowhere to send pages: IndexNow is off in Settings → Marketing, and the site is not in Bing.']);
  });

  it('are nothing to choose on a panel without them', async () => {
    const t = await marketingPanel();
    here(t, 'acme', 'example.com');
    const { shown, setUp } = actions(t);
    expect((await shown('acme')).accounts).toEqual({ google: null, bing: null });
    const { log } = await setUp('acme');
    for (const said of Object.values(NOT_IN)) expect(log).not.toContain(said);
  });

  it('leave a site that was unlinked from Google out of it, until it is linked or added again', async () => {
    const t = await withEverything();
    const site = here(t, 'acme', 'example.com');
    await t.setUp('acme');
    const property = t.sc.linkRow(site.id)!.property;
    expect((await t.call('DELETE', '/api/sites/acme/search-console')).statusCode).toBe(204);
    expect((await t.setUp('acme')).log).toContain(NOT_IN.google);
    expect([t.sc.linkRow(site.id), await accounts(t, 'acme')]).toEqual([null, { google: false, bing: true }]);

    expect((await t.call('PUT', '/api/sites/acme/search-console', { property })).statusCode).toBe(200);
    expect(await accounts(t, 'acme')).toEqual({ google: true, bing: true });
    expect((await t.setUp('acme')).log).not.toContain(NOT_IN.google);

    await t.call('DELETE', '/api/sites/acme/search-console');
    await t.run((await t.call('POST', '/api/sites/acme/search-console/add', { method: 'file' })).json().job.id);
    expect([t.sc.linkRow(site.id)?.property, await accounts(t, 'acme')]).toEqual([property, { google: true, bing: true }]);
  });

  it('have a site or not as of now, on its Overview, in the list and in the report, however long ago it was checked', async () => {
    const t = await marketingPanel();
    t.webRoots();
    const dev = 'acme.dev.example.net';
    const site = here(t, 'acme', 'example.com', { devHostname: dev });
    const { shown, setUp, run } = actions(t);
    const says = async () => (await shown('acme')).checks.filter((c) => c.id === 'google' || c.id === 'bing').map((c) => c.title);
    const warnings = async () => (await t.call('GET', '/api/marketing/sites')).json().items[0].warnings as number;
    const report = async (month: number) => {
      expect(await sendMonthlyReport(t.m, Date.UTC(2027, month, 3, 8))).toBe('sent');
      return t.mail.at(-1)!.body;
    };
    await t.call('PUT', '/api/marketing/settings', { monthlyReport: true });
    await setUp('acme');
    const { checkedAt } = await shown('acme');
    const others = await warnings();
    expect([checkedAt, await says()]).toEqual([expect.any(Number), []]);
    const opened = t.net.to('https://example.com/').length;

    // The panel gets both accounts only now.
    await t.connectGoogle();
    await t.call('PUT', '/api/marketing/keys/bing', { key: FAKE_BING_KEY });
    expect(await says()).toEqual(['Not verified in Bing Webmaster Tools', 'Not in Google Search Console']);
    expect(await warnings()).toBe(others + 1);
    expect(await report(0)).toContain('! Not verified in Bing Webmaster Tools');
    // Added on the Google tab, as that line says.
    await run((await t.call('POST', '/api/sites/acme/search-console/add', { method: 'file' })).json().job.id);
    expect(await says()).toEqual(['Not verified in Bing Webmaster Tools', 'In Google Search Console']);
    // With only its dev address it is told to no one, so it is not asked to be anywhere.
    const domains = (list: string[]) => t.world.db.update(sites).set({ domains: JSON.stringify(list) }).where(eq(sites.id, site.id)).run();
    domains([dev]);
    expect(await says()).toEqual([]);
    domains(['example.com']);
    await t.call('DELETE', '/api/sites/acme/search-console');
    expect((await t.call('PUT', '/api/marketing/keys/bing', { key: null })).statusCode).toBe(200);
    expect([await says(), await warnings()]).toEqual([[], others]);
    expect(await report(1)).not.toContain('Bing Webmaster Tools');
    // None of it took a check.
    expect([(await shown('acme')).checkedAt, t.net.to('https://example.com/').length]).toEqual([checkedAt, opened]);
    // After one with both accounts there, each is said once.
    await t.call('PUT', '/api/marketing/keys/bing', { key: FAKE_BING_KEY });
    await t.call('PUT', '/api/sites/acme/search-console', { property: 'https://example.com/' });
    await runChecks(t.m, site);
    expect(await says()).toEqual(['Not verified in Bing Webmaster Tools', 'In Google Search Console']);
  });

  it('get what was ticked before again, once an unlinked site is linked by hand', async () => {
    const t = await withEverything();
    // Hosted here, and not to be in Google: a link by hand shows its numbers, and changes nothing of that.
    const site = here(t, 'acme', 'example.com');
    t.net.google.properties.set('sc-domain:example.com', { permission: 'siteFullUser' });
    await t.setUp('acme', { google: false });
    const link = (slug: string, property: string) => t.call('PUT', `/api/sites/${slug}/search-console`, { property });
    expect((await link('acme', 'sc-domain:example.com')).statusCode).toBe(200);
    expect((await accounts(t, 'acme')).google).toBe(false);
    await t.call('DELETE', '/api/sites/acme/search-console');
    await link('acme', 'sc-domain:example.com');
    expect((await accounts(t, 'acme')).google).toBe(false);
    // It moves, and the panel sets it up again: its new address goes into no account at Google.
    opened(t, 'https://example.org/');
    t.world.db.update(sites).set({ domains: JSON.stringify(['example.org']) }).where(eq(sites.id, site.id)).run();
    await t.world.core.hooks.emitAndWait('site.domainsChanged', { siteId: site.id, slug: 'acme', before: ['example.com'], after: ['example.org'] });
    await t.m.startSetups();
    expect((await t.run(t.world.db.select().from(jobs).all().at(-1)!.id)).log).toContain(NOT_IN.google);
    expect([t.net.to(`${GOOGLE}siteVerification`), t.sc.linkRow(site.id)?.property]).toEqual([[], 'sc-domain:example.com']);

    // Hosted elsewhere, and ticked for Google: linked again, it is as ticked again.
    await elsewhere(t);
    await t.setUp('shop', { google: true });
    await t.call('DELETE', '/api/sites/shop/search-console');
    expect((await accounts(t, 'shop')).google).toBe(false);
    expect((await link('shop', SHOP)).statusCode).toBe(200);
    expect((await accounts(t, 'shop')).google).toBe(true);
  });

  it('go by the last word: Unlink counts for a set-up that was asked for before it and still waits', async () => {
    const t = await withEverything();
    const site = here(t, 'acme', 'example.com');
    await t.setUp('acme');
    const waiting = (await t.call('POST', '/api/sites/acme/marketing/setup', { google: true, bing: false })).json().job.id as number;
    // What was ticked shows at once, and an Unlink meanwhile is not undone by the job.
    expect(await accounts(t, 'acme')).toEqual({ google: true, bing: false });
    expect((await t.call('DELETE', '/api/sites/acme/search-console')).statusCode).toBe(204);
    const { job, log } = await t.run(waiting);
    expect([job.status, t.sc.linkRow(site.id)]).toEqual(['succeeded', null]);
    expect(log).toEqual(expect.arrayContaining([NOT_IN.google, NOT_IN.bing]));
    // Ticked once more, that is the last word.
    expect((await t.setUp('acme', { google: true })).log).not.toContain(NOT_IN.google);
    expect(t.sc.linkRow(site.id)).toMatchObject({ property: 'https://example.com/' });
  });

  it('are not chosen for a site whose set-up was refused', async () => {
    const t = await withEverything();
    here(t, 'acme', 'example.com');
    expect((await t.call('POST', '/api/sites/acme/marketing/setup')).statusCode).toBe(202);
    expect((await t.call('POST', '/api/sites/acme/marketing/setup', { google: false, bing: false })).statusCode).toBe(409);
    expect(await accounts(t, 'acme')).toEqual({ google: true, bing: true });
  });

  it('show the numbers of a site hosted elsewhere that is only linked, and a set-up adds it nowhere', async () => {
    const t = await withEverything();
    const { site } = await elsewhere(t);
    t.net.google.properties.set(SHOP, { permission: 'siteRestrictedUser' });
    expect((await t.call('PUT', '/api/sites/shop/search-console', { property: SHOP })).statusCode).toBe(200);
    expect(await accounts(t, 'shop')).toEqual({ google: false, bing: false });
    t.net.calls.length = 0;
    expect((await t.setUp('shop')).log).toContain(NOT_IN.google);
    // Nothing of it was added, proved or given a sitemap. Its link is checked like any other.
    expect([t.net.to(`${GOOGLE}siteVerification`), t.net.google.sitemaps.size]).toEqual([[], 0]);
    expect([t.sc.linkRow(site.id)?.property, await checked(t, site)]).toEqual([SHOP, ['google']]);
  });
});

describe('Marketing: the choice to set a site up when it goes live', () => {
  it.each([
    { settings: true, own: null, starts: true },
    { settings: true, own: false, starts: false },
    { settings: false, own: null, starts: false },
    { settings: false, own: true, starts: true },
  ])('is as Settings says, unless the site has its own: $settings, $own', async ({ settings, own, starts }) => {
    const t = await marketingPanel();
    const { shown, live, setups } = actions(t);
    await t.call('PUT', '/api/marketing/settings', { tellOnLive: settings });
    const site = addSite(t.world, 'acme', [], { isLive: 0 });
    if (own !== null) expect((await t.call('PUT', '/api/sites/acme/marketing', { onLive: own })).json().onLive).toBe(own);
    expect((await shown('acme')).onLive).toBe(starts);
    await live(site, ['example.com']);
    await t.m.startSetups();
    expect(setups()).toEqual(starts ? [site.id] : []);
    // Live, it is no question any more: there is Set up.
    expect((await shown('acme')).onLive).toBeNull();
  });

  it('is nobody\'s for a deleted site that is restored: what was chosen for it went with it', async () => {
    const t = await marketingPanel();
    const { shown, setUp, live, setups } = actions(t);
    const site = here(t, 'acme', 'example.com');
    await live(site, ['example.com'], true);
    expect([(await shown('acme')).setupWaits, [...t.m.setupDue]]).toEqual([false, []]);
    await t.m.startSetups();
    expect(setups()).toEqual([]);
    expect((await setUp('acme')).job.status).toBe('succeeded');
  });

  it('shows on the tab until the set-up is there, or its WordPress says no', async () => {
    const t = await marketingPanel();
    const { shown, live } = actions(t);
    const [acme, staging] = [addSite(t.world, 'acme', [], { isLive: 0 }), addSite(t.world, 'staging', [], { isLive: 0 })];
    t.world.docker.blogPublic.set(staging.containerName, '0');
    const seen = async () => Promise.all(['acme', 'staging'].map(async (slug) => [(await shown(slug)).setupWaits, (await shown(slug)).setupJob]));
    expect(await seen()).toEqual([[false, null], [false, null]]);
    await live(acme, ['example.com']);
    await live(staging, ['example.org']);
    expect(await seen()).toEqual([[true, null], [true, null]]);
    await t.m.startSetups();
    expect(await seen()).toEqual([[false, expect.any(Number)], [false, null]]);
  });

  it('goes back to what Settings says', async () => {
    const t = await marketingPanel();
    addSite(t.world, 'acme', [], { isLive: 0 });
    await t.call('PUT', '/api/sites/acme/marketing', { onLive: false });
    expect((await t.call('PUT', '/api/sites/acme/marketing', { onLive: null })).json().onLive).toBe(true);
  });

  it('is there for WordPress hosted here only', async () => {
    const t = await marketingPanel();
    const { shown } = actions(t);
    addSite(t.world, 'crm', [], { isLive: 0, app: 'php' });
    addSite(t.world, 'tool', [], { isLive: 0, app: 'container', phpVersion: '' });
    await elsewhere(t);
    for (const slug of ['crm', 'tool', 'shop']) {
      expect([slug, (await shown(slug)).onLive]).toEqual([slug, null]);
      const res = await t.call('PUT', `/api/sites/${slug}/marketing`, { onLive: true });
      expect([slug, res.statusCode, res.json().error?.message]).toEqual([slug, 409, 'Only a WordPress site hosted here is set up when it goes live.']);
      // Nothing to change is no error, and changes nothing.
      expect([slug, (await t.call('PUT', `/api/sites/${slug}/marketing`, {})).statusCode]).toEqual([slug, 200]);
    }
  });

  it('is no after Stop: a site that goes live again is set up only by a person', async () => {
    const t = await marketingPanel();
    const { shown, setUp, live, setups } = actions(t);
    const site = here(t, 'acme', 'example.com');
    await setUp('acme');
    expect((await t.call('DELETE', '/api/sites/acme/marketing/setup')).statusCode).toBe(200);
    // Back to its dev address, and live once more.
    t.world.db.update(sites).set({ domains: '[]', isLive: 0 }).run();
    expect((await shown('acme')).onLive).toBe(false);
    await live(site, ['example.com']);
    await t.m.startSetups();
    expect([setups(), t.m.row(site.id)!.setUpAt]).toEqual([[site.id], null]);
    expect((await setUp('acme')).job.status).toBe('succeeded');
  });
});

describe('Marketing: the pages WordPress notes', () => {
  /** What the panel's plugin does in a site: note changed pages, name Google's hub in the feeds. */
  const plugin = (t: Panel, site: SiteRow) => {
    const php = t.world.core.siteHooks.desired(site) ?? '';
    return { notes: php.includes('after_invoke:cron event run'), hub: php.includes('pubsubhubbub') };
  };
  const both = { notes: true, hub: true };
  const neither = { notes: false, hub: false };

  it('are those of a site whose changed pages are sent, from its set-up on', async () => {
    const t = await marketingPanel();
    const { setUp } = actions(t);
    t.webRoots();
    const [site, other] = [here(t, 'acme', 'example.com'), here(t, 'other', 'example.org')];
    const placed: string[] = [];
    const { siteFiles } = t.world.core.servers.handleFor(1);
    siteFiles.putDropIn = async (container, name, content) => {
      placed.push(`${container} ${name}: ${content === null ? 'none' : t.m.row(site.id)?.setUpAt ? 'set up' : 'not set up'}, ${t.net.sent().length} sent`);
      return content === null ? 'absent' : 'written';
    };
    expect([plugin(t, site), plugin(t, other)]).toEqual([neither, neither]);
    // In place before the set-up picks the pages it sends, so one that changes meanwhile is not missed.
    await setUp('acme');
    expect([placed, t.net.sent().length]).toEqual([['wp-acme wpl7-hooks.php: set up, 0 sent'], 1]);
    expect([plugin(t, site), plugin(t, other)]).toEqual([both, neither]);
    await t.call('PUT', '/api/sites/acme/marketing', { notify: false });
    expect(plugin(t, site)).toEqual(neither);
    await t.call('PUT', '/api/sites/acme/marketing', { notify: true });
    expect(plugin(t, site)).toEqual(both);
    await t.call('DELETE', '/api/sites/acme/marketing/setup');
    expect(plugin(t, site)).toEqual(neither);
  });

  it('come later when the plugin could not be written: the set-up says so and goes on', async () => {
    const t = await marketingPanel();
    const { setUp } = actions(t);
    t.webRoots();
    const site = here(t, 'acme', 'example.com');
    t.world.core.servers.handleFor(1).siteFiles.putDropIn = async () => {
      throw new Error('No such container');
    };
    const { job, log } = await setUp('acme');
    expect(job.status).toBe('succeeded');
    expect(log).toContain('WordPress does not say yet which pages change: No such container. The panel tries again within the hour.');
    expect([t.net.sent().length, t.m.row(site.id)!.setUpAt]).toEqual([1, expect.any(Number)]);
  });
});

describe("Marketing: a connected site's own setting for search engines", () => {
  const A = `${SHOP}a/`;
  async function waiting(blogPublic: 0 | 1 | null) {
    const t = await marketingPanel();
    const shop = await elsewhere(t, blogPublic);
    t.m.update(shop.site.id, { setUpAt: 1, setUpBy: 'admin', indexNowKey: KEY });
    t.m.queue(shop.site, [A], 'changed');
    return { ...t, ...actions(t), ...shop };
  }

  it.each([
    [1, [[A]], 0],
    [0, [], 0],
    // WPL7 Connect before 1.2.1 does not say.
    [null, [[A]], 0],
  ] as const)('has its changed pages sent, or dropped: %s', async (blogPublic, sent, left) => {
    const { m, net, site } = await waiting(blogPublic);
    expect(await m.sendQueued()).toMatchObject({ sites: sent.length, failed: 0 });
    expect([net.sent().map((s) => s.urlList), m.queued(site.id)]).toEqual([sent, left]);
  });

  it('has them wait while the site does not say', async () => {
    const { m, net, site, fake } = await waiting(1);
    fake.gatewayTimeouts.set('ping', 9);
    expect(await m.sendQueued()).toEqual({ sites: 0, urls: 0, failed: 1 });
    expect([net.sent(), m.queued(site.id), m.sends(site.id)[0]]).toMatchObject([[], 1, { ok: false, message: 'Not sent yet: WordPress did not answer.' }]);
    fake.gatewayTimeouts.clear();
    expect(await m.sendQueued(Date.now() + 3600_000)).toMatchObject({ sites: 1, urls: 1 });
  });

  it('keeps the panel from setting it up again at a new address; a person still can', async () => {
    const { m, world, setups, setUp, site } = await waiting(0);
    await world.core.hooks.emitAndWait('site.domainsChanged', { siteId: site.id, slug: 'shop', before: ['old.example.org'], after: ['shop.example.org'] });
    expect([...m.setupDue]).toEqual([site.id]);
    await m.startSetups();
    expect([setups(), [...m.setupDue]]).toEqual([[], []]);
    expect((await setUp('shop')).job.status).toBe('succeeded');
  });

  it('is not asked for, and nothing of the site opened or sent, while it is disconnected', async () => {
    const { m, net, call, site, fake, world, task } = await waiting(1);
    const [held, { privateKey }] = [fake.connection, connectionRow(world, site.id)];
    expect((await call('POST', '/api/sites/shop/connection/disconnect')).statusCode).toBe(200);
    const [asked, calls] = [fake.requests.length, net.calls.length];
    expect(await m.sendQueued()).toEqual({ sites: 0, urls: 0, failed: 0 });
    for (const key of ['marketing-sitemaps', 'marketing-checks', 'marketing-watch']) expect([key, await task(key, 'manual')]).toEqual([key, { idle: true }]);
    expect([fake.requests.length - asked, net.calls.length - calls, m.queued(site.id), m.sends(site.id)]).toEqual([0, 0, 1, []]);
    for (const path of ['check', 'submit', 'setup']) {
      const res = await call('POST', `/api/sites/shop/marketing/${path}`, {});
      expect([path, res.statusCode, res.json().error?.message]).toEqual([path, 409, 'The site is disconnected. Reconnect it first.']);
    }
    // Connected again, what waited goes.
    fake.connection = held;
    world.db.update(siteConnections).set({ status: 'active', privateKey }).run();
    world.db.update(sites).set({ status: 'connected' }).where(eq(sites.id, site.id)).run();
    expect(await m.sendQueued()).toMatchObject({ sites: 1, urls: 1 });
  });

  describe('once nobody waits for the answer', () => {
    type Waiting = Awaited<ReturnType<typeof waiting>>;
    const stop = async (t: Waiting) => expect((await t.call('DELETE', '/api/sites/shop/marketing/setup')).statusCode).toBe(200);
    const off = async (t: Waiting) => expect((await t.call('PUT', '/api/modules/marketing', { enabled: false })).statusCode).toBe(200);
    /** It moves, so the panel is to set it up there on its own. */
    const move = (t: Waiting) => t.world.core.hooks.emitAndWait('site.domainsChanged', { siteId: t.site.id, slug: 'shop', before: ['old.example.org'], after: ['shop.example.org'] });

    it.each([
      ['Stop', stop],
      ['Marketing off', off],
    ] as const)('is not asked for: the sitemap came after %s', async (_, end) => {
      const t = await waiting(1);
      const { reached, release } = t.net.holdFirst(`${SHOP}sitemap.xml`);
      const reading = t.task('marketing-sitemaps', 'manual');
      await reached;
      const pings = t.fake.count('ping');
      await end(t);
      release();
      expect([await reading, t.fake.count('ping') - pings]).toEqual([{ idle: true }, 0]);
    });

    it.each<[string, (t: Waiting) => Promise<unknown>, (t: Waiting) => Promise<unknown>]>([
      ['before its changed pages go', (t) => t.m.sendQueued(), stop],
      ['as its sitemaps are read', async (t) => t.task('marketing-sitemaps', 'manual'), stop],
      ['before the panel sets it up', async (t) => (await move(t), t.m.startSetups()), stop],
      ['before the panel sets it up, when a person does', async (t) => (await move(t), t.m.startSetups()), (t) => t.call('POST', '/api/sites/shop/marketing/setup')],
      ['before its changed pages go, with Marketing off', (t) => t.m.sendQueued(), off],
    ])('is not asked for again when it did not answer, which is no trouble of the site: %s', async (_, ask, end) => {
      const t = await waiting(1);
      const jobsBefore = t.setups().length;
      const pings = t.fake.count('ping');
      silent(t, t.fake, 'ping', () => end(t));
      await ask(t);
      expect(t.fake.count('ping') - pings).toBe(1);
      expect([connectionRow(t.world, t.site.id).lastError, t.m.sends(t.site.id), t.net.sent()]).toEqual([null, [], []]);
      // What a person asked for is the only set-up there is.
      expect(t.setups().length - jobsBefore).toBe(end === stop || end === off ? 0 : 1);
    });

    it.each([
      ['Stop', stop],
      ['Marketing off', off],
    ] as const)("is not asked for the other way in either, when the site's firewall refused the first: after %s", async (_, end) => {
      const t = await waiting(1);
      const seen = answers(t, 'ping', async () => (await end(t), htmlPage(403)));
      expect(await t.m.sendQueued()).toEqual({ sites: 0, urls: 0, failed: 0 });
      expect([seen.asked, connectionRow(t.world, t.site.id).lastError, t.net.sent()]).toEqual([1, null, []]);
    });

    it('is not asked for again by a set-up that was stopped', async () => {
      const t = await waiting(1);
      await move(t);
      await t.m.startSetups();
      const { id } = t.world.db.select().from(jobs).where(eq(jobs.type, 'marketing.setup')).get()!;
      const pings = t.fake.count('ping');
      silent(t, t.fake, 'ping', () => stop(t));
      expect((await t.run(id)).job.status).toBe('canceled');
      expect([t.fake.count('ping') - pings, connectionRow(t.world, t.site.id).lastError, t.m.setupDue.size]).toEqual([1, null, 0]);
    });

    it('asks no other site either once Marketing is off, and goes on when it is on again', async () => {
      const t = await marketingPanel();
      const { setups } = actions(t);
      const { wp } = t.world.core.servers.handleFor(1);
      const asked: string[] = [];
      for (const slug of ['one', 'two']) {
        const site = addSite(t.world, slug, [`${slug}.example.com`]);
        await t.world.core.hooks.emitAndWait('site.wentLive', { siteId: site.id, slug, domains: [`${slug}.example.com`], searchEngines: null, restored: false });
      }
      wp.searchEnginesAllowed = async (container) => {
        asked.push(container);
        if (asked.length === 1) await t.turn(false);
        return true;
      };
      await t.m.startSetups();
      expect([asked, setups()]).toEqual([['wp-one'], []]);
      await t.turn(true);
      await t.m.startSetups();
      expect([asked, setups()]).toEqual([['wp-one', 'wp-one', 'wp-two'], [1, 2]]);
    });
  });
});

describe('Marketing: files WPL7 Connect writes', () => {
  type Everything = Awaited<ReturnType<typeof withEverything>>;
  const off = (t: Panel) => t.call('PUT', '/api/modules/marketing', { enabled: false });
  const lines = (what: string, { log }: { log: string[] }) => log.filter((l) => l.includes(what));

  it.each<[string, (t: Everything) => Promise<unknown>, (t: Everything) => Promise<unknown>, unknown]>([
    [
      'its key file, IndexNow turned off',
      async (t) => lines('key file', await t.setUp('shop')),
      (t) => t.call('PUT', '/api/marketing/settings', { indexNow: false }),
      ['Could not write the IndexNow key file: Send changed pages to IndexNow was turned off in Settings.'],
    ],
    [
      "Bing's, its key removed",
      async (t) => (await t.call('PUT', '/api/marketing/settings', { indexNow: false }), lines('rest of Bing', await t.setUp('shop', { bing: true }))),
      (t) => t.call('PUT', '/api/marketing/keys/bing', { key: null }),
      ['The Bing key was changed or removed, so the rest of Bing was left out.'],
    ],
    [
      "Google's, unlinked",
      async (t) => (await t.run((await t.call('POST', '/api/sites/shop/search-console/add', { method: 'file' })).json().job.id)).job.status,
      (t) => t.call('DELETE', '/api/sites/shop/search-console'),
      'canceled',
    ],
    [
      "Google's, its account disconnected",
      async (t) => (await t.run((await t.call('POST', '/api/sites/shop/search-console/add', { method: 'file' })).json().job.id)).job.error,
      (t) => t.call('DELETE', '/api/search-console/connection'),
      'The Google account was changed or disconnected meanwhile.',
    ],
    ['a proof, Marketing off', async (t) => (await t.call('POST', '/api/sites/shop/marketing/verifications', { method: 'file', name: 'yandex_1.html', value: 'proof' })).json().error.message, off, 'Marketing is off.'],
  ])('are not tried again once they are not wanted, and what ended them is said: %s', async (_, write, end, said) => {
    const t = await withEverything();
    const { fake, written } = await elsewhere(t);
    silent(t, fake, 'fs_upload', () => end(t));
    expect(await write(t)).toEqual(said);
    expect([fake.count('fs_upload'), written()]).toEqual([1, []]);
  });

  /** The site writes the file, and its answer is lost on the way: `meanwhile` happens while the panel waits to try again. */
  const writtenUnheard = (t: Panel, meanwhile: () => Promise<unknown>) => {
    whileItWaits(t, meanwhile);
    return answers(t, 'fs_upload', async (real) => (await real(), htmlPage(504)));
  };
  const stop = async (t: Panel) => expect((await t.call('DELETE', '/api/sites/shop/marketing/setup')).statusCode).toBe(200);

  it.each(['at once', 'after another set-up'])('are taken out when the site never said that it wrote them: its key file, %s', async (when) => {
    const t = await withEverything();
    const { written } = await elsewhere(t);
    const seen = writtenUnheard(t, () => stop(t));
    expect((await t.setUp('shop')).job.status).toBe('canceled');
    const files = written();
    expect([seen.asked, files]).toEqual([1, [expect.stringMatching(/^[0-9a-f]{32}\.txt$/)]]);
    if (when !== 'at once') {
      // It writes the same one, rather than leaving that behind.
      expect((await t.setUp('shop')).job.status).toBe('succeeded');
      expect(written()).toEqual(files);
    }
    await t.turn(false);
    expect(written()).toEqual([]);
  });

  it('are taken out when the site never said that it wrote them, and put back: a proof', async () => {
    const t = await withEverything();
    const { written } = await elsewhere(t);
    writtenUnheard(t, () => off(t));
    const add = await t.call('POST', '/api/sites/shop/marketing/verifications', { method: 'file', name: 'yandex_1.html', value: 'proof' });
    expect([add.statusCode, add.json().error.message]).toEqual([409, 'Marketing is off.']);
    await t.world.core.modules.settled('marketing', 5000);
    expect(written()).toEqual([]);
    await t.turn(true);
    const { list } = (await t.call('GET', '/api/sites/shop/marketing/verifications')).json();
    expect([written(), list.map((v: { name: string }) => v.name)]).toEqual([['yandex_1.html'], ['yandex_1.html']]);
  });

  it('are not put back any more once the site is stopped, but for its proofs', async () => {
    const t = await withEverything();
    const { fake, written } = await elsewhere(t);
    await t.setUp('shop');
    await t.call('POST', '/api/sites/shop/marketing/verifications', { method: 'file', name: 'yandex_1.html', value: 'proof' });
    await t.turn(false);
    const [before, warn] = [fake.count('fs_upload'), vi.spyOn(t.m.log, 'warn')];
    silent(t, fake, 'fs_upload', async () => (await stop(t), fake.gatewayTimeouts.clear()));
    await t.turn(true);
    expect([fake.count('fs_upload') - before, written(), warn.mock.calls]).toEqual([2, ['yandex_1.html'], []]);
  });

  it('stay where they are when Marketing is on again before they are taken out', async () => {
    const t = await withEverything();
    const { fake, written, site } = await elsewhere(t);
    await t.setUp('shop');
    const files = [`${t.m.row(site.id)!.indexNowKey}.txt`];
    expect(written()).toEqual(files);
    const warn = vi.spyOn(t.m.log, 'warn');
    silent(t, fake, 'fs_stat', () => t.call('PUT', '/api/modules/marketing', { enabled: true }));
    await t.turn(false);
    expect([t.m.isOn, fake.count('fs_stat'), written(), warn.mock.calls]).toEqual([true, 1, files, []]);
  });
});
