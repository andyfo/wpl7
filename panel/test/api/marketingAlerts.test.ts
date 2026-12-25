/**
 * When Marketing's alerts are emailed, and when they keep quiet: a top page that breaks and one that never
 * was fine, two looks at once, pages Google was not asked about yet, a speed around the line, a site
 * that is stopped, or busy with a job.
 */
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { jobs, siteTrafficPaths, sites, type SiteRow } from '../../src/db/schema.js';
import { alertKey, indexedAlert } from '../../src/modules/marketing/alerts.js';
import { runChecks } from '../../src/modules/marketing/checks.js';
import { addDays, pacificDay } from '../../src/modules/marketing/google/searchConsole.js';
import { mktIndexDaily, mktWatch } from '../../src/modules/marketing/schema.js';
import { fetchField } from '../../src/modules/marketing/speed.js';
import { addSite, cruxRecord, GOOGLE_KEY, KEY, marketingPanel, standing } from '../marketingWorld.js';

type Panel = Awaited<ReturnType<typeof marketingPanel>>;

const DAY = 86_400_000;
let start = 0;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  start = Date.now();
});
afterEach(() => {
  vi.useRealTimers();
});

const subjects = (t: Panel) => t.mail.map((x) => x.subject);

describe('Marketing: top pages that break', () => {
  const B = 'https://shop.example.com';
  const page = (title: string, head = '') => ({ body: `<html><head><title>${title}</title>${head}</head><body>x</body></html>` });

  /** A shop with visits on these pages, set up. `look` is the next day's look at them. */
  async function shop() {
    const t = await marketingPanel();
    const site = addSite(t.world, 'shop', ['shop.example.com']);
    t.m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    const paths = ['/', '/cart/', '/members/', '/prices.pdf', '/a/', '/b/'];
    paths.forEach((path, i) => t.world.db.insert(siteTrafficPaths).values({ siteId: site.id, day: Math.floor(start / DAY) * DAY, path, views: 100 - i }).run());
    for (const path of ['/', '/a/', '/b/']) t.net.pages.set(`${B}${path}`, page(`Page ${path}`));
    t.net.pages.set(`${B}/cart/`, page('Cart', '<meta name="robots" content="noindex, follow">'));
    t.net.pages.set(`${B}/members/`, { status: 403, body: 'Members only' });
    t.net.pages.set(`${B}/prices.pdf`, { body: '%PDF-1.7', contentType: 'application/pdf' });
    let at = start;
    const look = async (days = 1) => {
      at += days * DAY + 60_000;
      vi.setSystemTime(at);
      const result = await t.task('marketing-watch');
      expect(t.m.row(site.id)!.watchedAt).toBe(at);
      return result;
    };
    const problems = () => Object.fromEntries(t.world.db.select().from(mktWatch).all().map((p) => [p.url.slice(B.length), p.problem]));
    return { ...t, t, site, look, problems };
  }

  it('says nothing of pages that never were fine, and emails each time another one breaks', async () => {
    const { t, net, look, problems } = await shop();
    expect(await look()).toEqual({ message: '1 site watched' });
    // On the tab they show; a file has no title to miss.
    expect(problems()).toEqual({
      '/': null,
      '/cart/': 'Says noindex: search engines leave it out',
      '/members/': 'Answers HTTP 403',
      '/prices.pdf': null,
      '/a/': null,
      '/b/': null,
    });
    await look();
    expect(t.mail).toEqual([]);

    net.pages.set(`${B}/a/`, { status: 404 });
    expect(await look()).toEqual({ message: '1 site watched, 1 page broke' });
    expect(subjects(t)).toEqual(['Site shop: a top page broke']);
    expect(t.mail[0]!.body).toContain(`${B}/a/: Answers HTTP 404`);
    expect(t.mail[0]!.body).not.toContain('/cart/');
    await look();
    expect(t.mail).toHaveLength(1);

    net.pages.set(`${B}/b/`, page('B', '<meta name="robots" content="noindex">'));
    await look();
    expect(subjects(t).slice(1)).toEqual(['Site shop: 2 top pages broke']);
    expect(t.mail[1]!.body.split('\n').slice(0, 2)).toEqual([`${B}/b/: Says noindex: search engines leave it out`, `${B}/a/: Answers HTTP 404`]);

    net.pages.set(`${B}/a/`, page('A'));
    await look();
    expect(t.mail).toHaveLength(2);
    net.pages.set(`${B}/b/`, page('B'));
    await look();
    expect(subjects(t).slice(2)).toEqual(['Site shop: its top pages work again']);
  });

  it('watches a page that broke on when nobody visits it any more, and never calls it fixed', async () => {
    const { t, world, net, site, look, problems } = await shop();
    await look();
    net.pages.set(`${B}/a/`, { status: 404 });
    await look();
    world.db.delete(siteTrafficPaths).where(eq(siteTrafficPaths.path, '/a/')).run();
    await look();
    expect(problems()['/a/']).toBe('Answers HTTP 404');
    expect(subjects(t)).toEqual(['Site shop: a top page broke']);

    // Gone for good, it is let go of a month later, without a word.
    await look(28);
    expect(problems()).not.toHaveProperty('/a/');
    expect(standing(world, alertKey('watch', site.id))).toBeUndefined();
    expect(t.mail).toHaveLength(1);
  });

  it('opens a page that was fine a second time before it says that it broke', async () => {
    const { t, net, look, problems } = await shop();
    net.pages.set(`${B}/a/`, page('A', '<meta property="og:image" content="/share.png">'));
    net.pages.set(`${B}/share.png`, { body: 'png', contentType: 'image/png' });
    await look();
    net.failing.set(`${B}/`, 1);
    net.failing.set(`${B}/share.png`, 1);
    await look();
    expect([problems()['/'], problems()['/a/']]).toEqual([null, null]);
    expect(t.mail).toEqual([]);
    net.failing.set(`${B}/`, 2);
    await look();
    expect(t.mail[0]!.body).toContain(`${B}/: Did not answer: timed out`);
  });
});

describe('Marketing: two looks at a site at the same time', () => {
  const HOME = 'https://example.com/';
  const home = (head = '') => ({ body: `<html><head><title>Acme</title>${head}</head></html>` });

  it.each([
    ['marketing-checks', 'check', 'indexable'],
    ['marketing-watch', 'watch/check', 'watch'],
  ] as const)('the later one has the last word, on the tab and for the alert: %s', async (key, byHand, alert) => {
    const t = await marketingPanel();
    const site = addSite(t.world, 'acme', ['example.com']);
    t.m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    t.net.pages.set(HOME, home());
    await t.task(key);
    vi.setSystemTime(start + DAY + 60_000);
    // The scheduled look still got the page that said noindex: it is put right, and a person checks.
    t.net.pages.set(HOME, home('<meta name="robots" content="noindex">'));
    const { reached, release } = t.net.holdFirst(/^https:\/\/example\.com\/$/);
    const scheduled = t.task(key);
    await reached;
    t.net.pages.set(HOME, home());
    const checking = t.call('POST', `/api/sites/acme/marketing/${byHand}`);
    // As far as it gets while the older look is out.
    await Promise.race([checking, new Promise((resolve) => setTimeout(resolve, 100))]);
    release();
    await scheduled;
    expect((await checking).statusCode).toBe(200);
    if (alert === 'watch') expect(t.world.db.select().from(mktWatch).all().map((p) => p.problem)).toEqual([null]);
    else expect(t.m.checksOf(t.m.row(site.id)).filter((c) => c.state === 'fail')).toEqual([]);
    expect(standing(t.world, alertKey(alert, site.id))).toBeUndefined();
  });

  it('one that waited looks at the site as it is by then: at its new address', async () => {
    const { world, net, m } = await marketingPanel();
    const site = addSite(world, 'acme', ['example.com']);
    const { reached, release } = net.holdFirst(`${HOME}robots.txt`);
    const looks = [runChecks(m, site), runChecks(m, site)];
    await reached;
    world.db.update(sites).set({ domains: JSON.stringify(['example.org']) }).run();
    release();
    await Promise.all(looks);
    expect([net.to(`${HOME}robots.txt`).length, net.to('https://example.org/robots.txt').length]).toEqual([1, 1]);
  });

  it('say once that it turned slow: the daily fetch, and Fetch now beside it', async () => {
    const t = await marketingPanel();
    const site = addSite(t.world, 'acme', ['example.com']);
    t.m.update(site.id, { setUpAt: 1 });
    await t.call('PUT', '/api/marketing/keys/google', { key: GOOGLE_KEY });
    t.net.crux.PHONE = cruxRecord('PHONE', 2000, 100, 0.05);
    await t.task('marketing-speed');
    vi.setSystemTime(start + 2 * DAY);
    t.net.crux.PHONE = cruxRecord('PHONE', 9000, 900, 0.5);
    // Long enough on its way for the other fetch to get as far.
    const { notifyOperator } = t.world.core.mail;
    t.world.core.mail.notifyOperator = async (...mail) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return notifyOperator(...mail);
    };
    const [scheduled, byHand] = await Promise.all([t.task('marketing-speed'), t.call('POST', '/api/sites/acme/marketing/speed/fetch')]);
    expect([scheduled, byHand.json().rating]).toEqual([{ message: '1 site fetched' }, 'poor']);
    expect(subjects(t)).toEqual(["Site acme turned slow for Chrome's users"]);
  });
});

describe('Marketing: Stop while an alert is on its way', () => {
  it.each([
    ['marketing-checks', 'indexable'],
    ['marketing-watch', 'watch'],
  ] as const)('ends it for good, so the same trouble is said again once the site is set up again: %s', async (key, alert) => {
    const t = await marketingPanel();
    const site = addSite(t.world, 'acme', ['example.com']);
    t.m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    t.net.pages.set('https://example.com/', { body: '<title>Acme</title>' });
    await t.task(key);
    t.net.pages.set('https://example.com/', { body: '<title>Acme</title><meta name="robots" content="noindex">' });
    const { notifyOperator } = t.world.core.mail;
    t.world.core.mail.notifyOperator = async (...mail) => {
      expect((await t.call('DELETE', '/api/sites/acme/marketing/setup')).statusCode).toBe(200);
      return notifyOperator(...mail);
    };
    await t.task(key, 'manual');
    expect(t.mail).toHaveLength(1);
    expect(standing(t.world, alertKey(alert, site.id))).toBeUndefined();

    t.world.core.mail.notifyOperator = notifyOperator;
    t.m.update(site.id, { setUpAt: 1 });
    await t.task(key, 'manual');
    expect(t.mail).toHaveLength(2);
    expect(standing(t.world, alertKey(alert, site.id))).toBeTruthy();
  });
});

describe('Marketing: a site that is stopped, or busy', () => {
  const HOME = 'https://example.com/';

  async function setUp() {
    const t = await marketingPanel();
    const site = addSite(t.world, 'acme', ['example.com']);
    t.m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    t.net.pages.set(HOME, { body: '<html><head><title>Acme</title></head></html>' });
    t.net.pages.set(`${HOME}${KEY}.txt`, { body: KEY });
    t.net.sitemap(`${HOME}sitemap.xml`, [HOME], { robots: true });
    const all = async () => [await t.task('marketing-sitemaps'), await t.task('marketing-checks'), await t.task('marketing-watch')];
    expect(await all()).toEqual([{ message: '1 site read' }, { message: '1 site checked' }, { message: '1 site watched' }]);
    vi.setSystemTime(start + 2 * DAY);
    t.net.calls.length = 0;
    /** An update of the site begins, and answers for it with an error. Returns what ends it. */
    const update = () => {
      const fine = new Map(t.net.pages);
      const { id } = t.world.db
        .insert(jobs)
        .values({ type: 'wp.coreUpdate', lane: 'server:1', payload: '{}', status: 'running', siteId: site.id, siteSlug: 'acme', createdAt: start, startedAt: start })
        .returning()
        .get();
      for (const url of fine.keys()) t.net.pages.set(url, { status: 503 });
      return () => {
        t.net.pages = fine;
        t.world.db.update(jobs).set({ status: 'succeeded' }).where(eq(jobs.id, id)).run();
      };
    };
    return { ...t, t, site, all, update };
  }
  const idle = [{ idle: true }, { idle: true }, { idle: true }];

  it('stopped on purpose: no page of it is opened or sent and nothing is emailed, until it runs', async () => {
    const { t, world, net, m, call, site, all } = await setUp();
    world.db.update(sites).set({ status: 'stopped' }).where(eq(sites.id, site.id)).run();
    for (const url of [...net.pages.keys()]) net.pages.set(url, { status: 404 });
    m.queue(site, [HOME], 'changed');
    expect(await all()).toEqual(idle);
    expect(await m.sendQueued()).toEqual({ sites: 0, urls: 0, failed: 0 });
    for (const what of ['check', 'watch/check', 'submit']) {
      const refused = await call('POST', `/api/sites/acme/marketing/${what}`, {});
      expect([refused.statusCode, refused.json().error.message]).toEqual([409, 'The site is stopped. Start it first.']);
    }
    expect((await call('GET', '/api/sites/acme/marketing/watch')).json().blocked).toBe('The site is stopped. Start it first.');
    expect([net.calls, t.mail]).toEqual([[], []]);

    world.db.update(sites).set({ status: 'running' }).where(eq(sites.id, site.id)).run();
    net.pages.set(HOME, { body: '<html><head><title>Acme</title></head></html>' });
    expect((await all())[2]).toEqual({ message: '1 site watched' });
    expect(await m.sendQueued()).toEqual({ sites: 1, urls: 1, failed: 0 });
  });

  it('busy with an update, which answers for it with an error: looked at once that is over', async () => {
    const { t, net, all, update } = await setUp();
    const over = update();
    expect(await all()).toEqual(idle);
    expect([net.calls, t.mail]).toEqual([[], []]);
    over();
    net.pages.set(HOME, { status: 503 });
    expect((await all())[2]).toEqual({ message: '1 site watched, 1 page broke' });
  });

  it.each([
    ['marketing-sitemaps', 'sitemaps', `${HOME}robots.txt`, 'read'],
    ['marketing-checks', 'checks', `${HOME}robots.txt`, 'checked'],
    ['marketing-watch', 'top pages', /^https:\/\/example\.com\/$/, 'watched'],
  ] as const)('busy with one that begins during a look: that ends, says nothing, and is done once the update is over: %s', async (key, kind, at, done) => {
    const { t, world, net, m, site, task, update } = await setUp();
    const kept = () => [m.row(site.id), world.db.select().from(mktWatch).all()];
    // Due for its update as well, whenever it was last watched.
    m.watchDue.add(site.id);
    for (const when of ['while it waits for another look to end', 'while its first request is out']) {
      const before = kept();
      net.calls.length = 0;
      let over = () => undefined as void;
      if (when.includes('waits')) {
        let end = () => undefined as void;
        const other = m.lookAt(kind, site, () => new Promise<void>((resolve) => (end = resolve)));
        const look = task(key);
        await new Promise((resolve) => setTimeout(resolve, 20));
        over = update();
        end();
        expect([await look, await other, net.calls.length], when).toEqual([{ idle: true }, undefined, 0]);
      } else {
        const { reached, release } = net.holdFirst(at);
        const look = task(key);
        await reached;
        over = update();
        release();
        expect([await look, net.calls.length], when).toEqual([{ idle: true }, 1]);
      }
      expect([kept(), t.mail], when).toEqual([before, []]);
      expect(m.watchDue.has(site.id), when).toBe(true);
      over();
    }
    expect(await task(key)).toEqual({ message: `1 site ${done}` });
    expect(t.mail).toEqual([]);
  });
});

describe('Marketing: pages in Google', () => {
  async function linked() {
    const t = await marketingPanel();
    const site = addSite(t.world, 'acme', ['example.com']);
    t.m.update(site.id, { setUpAt: 1 });
    const today = pacificDay(start);
    /** What was counted `ago` days before today, and what the alert makes of it. */
    const count = async (ago: number, indexed: number, notIndexed: number, unchecked: number) => {
      const values = { siteId: site.id, day: addDays(today, -ago), indexed, notIndexed, unchecked };
      t.world.db.insert(mktIndexDaily).values(values).onConflictDoUpdate({ target: [mktIndexDaily.siteId, mktIndexDaily.day], set: values }).run();
      await indexedAlert(t.m, site);
      return subjects(t);
    };
    return { t, site, count };
  }

  it('takes none for missing that Google was not asked about yet, and is over only once it is well back', async () => {
    const { count } = await linked();
    await count(6, 100, 0, 0);
    // Every address changed: not asked about yet is not "not in Google".
    expect(await count(5, 0, 5, 95)).toEqual([]);
    expect(await count(4, 40, 60, 0)).toEqual(['Site acme: fewer pages in Google']);
    // Around the line nothing is said, whichever side of it.
    expect(await count(3, 82, 18, 0)).toHaveLength(1);
    expect(await count(2, 79, 21, 0)).toHaveLength(1);
    expect(await count(1, 60, 0, 40)).toHaveLength(1);
    expect(await count(0, 92, 8, 0)).toEqual(['Site acme: fewer pages in Google', 'Site acme: pages in Google steady again']);
  });

  it('compares with the four weeks before only, however few of their days were counted', async () => {
    const { t, site, count } = await linked();
    await count(85, 100, 0, 0);
    expect(await count(14, 60, 40, 0)).toEqual([]);
    expect(await count(0, 60, 40, 0)).toEqual([]);
    // Four weeks back counts, a day more does not.
    t.world.db.delete(mktIndexDaily).run();
    await count(29, 100, 0, 0);
    expect(await count(0, 60, 40, 0)).toEqual([]);
    await count(28, 100, 0, 0);
    expect(await count(0, 60, 40, 0)).toEqual(['Site acme: fewer pages in Google']);
    // The trend on the page is of days too.
    await count(89, 7, 0, 0);
    await count(90, 8, 0, 0);
    const { days } = (await t.call('GET', '/api/sites/acme/marketing/google/pages?state=all')).json();
    expect(days.map((d: { indexed: number }) => d.indexed)).toEqual([7, 100, 100, 60]);
    expect(standing(t.world, alertKey('indexed', site.id))).toBeTruthy();
  });

  it('does not compare a site that moved with its old address', async () => {
    const { t, site, count } = await linked();
    await count(6, 100, 0, 0);
    vi.setSystemTime(start - 5 * DAY);
    await t.world.core.hooks.emitAndWait('site.domainsChanged', { siteId: site.id, slug: 'acme', before: ['example.com'], after: ['example.org'] });
    vi.setSystemTime(start);
    // Google finds the new addresses in time.
    expect(await count(4, 0, 100, 0)).toEqual([]);
    expect(await count(3, 60, 40, 0)).toEqual([]);
    // From then on it is compared with itself.
    expect(await count(2, 20, 80, 0)).toEqual(['Site acme: fewer pages in Google']);
  });
});

describe('Marketing: a speed around the line', () => {
  const SLOW = "Site acme turned slow for Chrome's users";
  const OVER = 'Site acme is no longer slow';

  /** A site whose readings are these LCPs, day after day; null: no data from that device that day. */
  async function readings(phone: (number | null)[], desktop: (number | null)[]) {
    const t = await marketingPanel();
    const site: SiteRow = addSite(t.world, 'acme', ['example.com']);
    t.m.update(site.id, { setUpAt: 1 });
    await t.call('PUT', '/api/marketing/keys/google', { key: GOOGLE_KEY });
    const said: string[][] = [];
    for (const [i, lcp] of phone.entries()) {
      const before = t.mail.length;
      const d = desktop[i] ?? null;
      t.net.crux.PHONE = lcp === null ? null : cruxRecord('PHONE', lcp, 150, 0.05);
      t.net.crux.DESKTOP = d === null ? null : cruxRecord('DESKTOP', d, 150, 0.05);
      await fetchField(t.m, site);
      said.push(subjects(t).slice(before));
    }
    return { said, t };
  }

  it('is said once while it hovers there, and is over once it is well below', async () => {
    const { said, t } = await readings([3990, 4010, 3990, 4010, 3700, 3500], []);
    expect(said).toEqual([[], [SLOW], [], [], [], [OVER]]);
    expect(t.mail[0]!.body).toContain('Google rates its Core Web Vitals on phones Poor now');
  });

  it('is that of phones: no data from them says nothing, and desktops never answer for them', async () => {
    // A site with few visitors: Google has its phone data one day, and not the next.
    const { said } = await readings([null, 5000, null, 5000, null, null, 5000], Array(7).fill(1500));
    expect(said.flat()).toEqual([]);
    const later = await readings([2000, 5000, null, null, 5000, 2000], Array(6).fill(1500));
    expect(later.said).toEqual([[], [SLOW], [], [], [], [OVER]]);
  });

  it('is that of desktops for a site Google has no phone data of', async () => {
    const { said, t } = await readings([null, null, null], [1500, 5000, 1500]);
    expect(said).toEqual([[], [SLOW], [OVER]]);
    expect(t.mail[0]!.body).toContain('on desktops Poor now');
    // A site with both is rated by its phones.
    expect((await readings([2000, 2000], [1500, 5000])).said).toEqual([[], []]);
  });
});
