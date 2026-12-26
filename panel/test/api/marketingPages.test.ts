/**
 * The pages Marketing knows of each site, from its sitemaps, and which of them it sends: a first
 * read, a site set up again, one after WordPress lost count, one whose changes are sent again, a sitemap
 * cut short, two reads at once, one that does not answer, a site in a folder, and a very big one.
 */
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { servers, sites, type SiteRow } from '../../src/db/schema.js';
import { BING_API } from '../../src/modules/marketing/bing/client.js';
import { runChecks } from '../../src/modules/marketing/checks.js';
import { INDEXNOW_ENDPOINT } from '../../src/modules/marketing/indexnow.js';
import { readSitePages } from '../../src/modules/marketing/pages.js';
import { mktPages, mktQueue } from '../../src/modules/marketing/schema.js';
import { FAKE_BING_KEY } from '../bingFake.js';
import { externalWorld, placeAt, siteRow } from '../connectWorld.js';
import { addSite, finished, KEY, marketingPanel } from '../marketingWorld.js';

type Panel = Awaited<ReturnType<typeof marketingPanel>>;

const queued = (t: Panel, site: SiteRow) =>
  t.world.db.select().from(mktQueue).where(eq(mktQueue.siteId, site.id)).all().map((q) => q.url).sort();
const known = (t: Panel, site: SiteRow) =>
  t.world.db.select().from(mktPages).where(eq(mktPages.siteId, site.id)).all().map((p) => p.url).sort();
const paths = (base: string, ...list: string[]) => list.map((p) => `${base}${p}`);

describe('Marketing: a site whose sitemap comes later', () => {
  it('sends its pages with the first read that finds some, and from then on only what WordPress cannot say', async () => {
    const t = await marketingPanel();
    const { world, net, m, task } = t;
    const php = addSite(world, 'app', ['app.example.com'], { app: 'php' });
    const wp = addSite(world, 'blog', ['blog.example.com']);
    for (const site of [php, wp]) {
      const base = m.home(site)!;
      m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
      // As set-up reads it: nothing there yet, only the placeholder.
      expect(await readSitePages(m, site, { send: 'none' })).toMatchObject({ pages: 0, error: expect.stringContaining('No sitemap found') });
      net.sitemap(`${base}sitemap.xml`, paths(base, '', 'a/', 'b/'), { robots: true });
      await task('marketing-sitemaps', 'manual');
      expect(queued(t, site)).toEqual(paths(base, '', 'a/', 'b/'));
      world.db.delete(mktQueue).run();
      net.sitemap(`${base}sitemap.xml`, paths(base, '', 'a/', 'b/', 'c/'), { robots: true });
      await task('marketing-sitemaps', 'manual');
      // WordPress says itself what changed: the panel does not send it a second time.
      expect(queued(t, site)).toEqual(site === php ? paths(base, 'c/') : []);
      expect(known(t, site)).toHaveLength(4);
    }
  });

  it('does not send again what a set-up has sent', async () => {
    const t = await marketingPanel();
    const site = addSite(t.world, 'app', ['app.example.com'], { app: 'php' });
    t.m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    const base = 'https://app.example.com/';
    t.net.sitemap(`${base}sitemap.xml`, paths(base, '', 'a/'), { robots: true });
    await readSitePages(t.m, site, { send: 'none' });
    await t.task('marketing-sitemaps', 'manual');
    expect(queued(t, site)).toEqual([]);
  });
});

describe('Marketing: a site whose sitemaps say what changed, set up again', () => {
  const B = 'https://app.example.com/';

  /** Set up, and its pages known. Since then one changed, one is new and one is gone. */
  const setUp = async () => {
    const t = await marketingPanel();
    t.webRoots();
    const site = addSite(t.world, 'app', ['app.example.com'], { app: 'php' });
    t.m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    const sitemap = (changed: string, last: string) =>
      t.net.sitemap(`${B}sitemap.xml`, [{ loc: B, lastmod: '2026-12-01' }, { loc: `${B}changed/`, lastmod: changed }, { loc: `${B}${last}/`, lastmod: '2026-12-01' }], { robots: true });
    sitemap('2026-12-01', 'gone');
    await readSitePages(t.m, site, { send: 'none' });
    sitemap('2026-12-20', 'new');
    const waiting = () => t.world.db.select().from(mktQueue).all().map((q) => `${q.url.slice(B.length)} ${q.kind}`).sort();
    const sent = () => t.net.sent().map((s) => s.urlList.map((u) => u.slice(B.length)).sort());
    /** Set up again: how its job ended. `during` is done while `at` answers. */
    const again = async (at?: string, during?: (jobId: number) => Promise<unknown>) => {
      const hold = at ? t.net.holdFirst(at) : null;
      const { id } = (await t.call('POST', '/api/sites/app/marketing/setup')).json().job;
      t.world.worker.start();
      await hold?.reached;
      await during?.(id);
      hold?.release();
      const { job } = await finished(t.world, id);
      await t.world.worker.stop();
      return job.status;
    };
    return { ...t, site, waiting, sent, again };
  };

  it('tells of all its pages and the one that is gone, after which none waits', async () => {
    const { waiting, sent, again } = await setUp();
    expect(await again()).toBe('succeeded');
    expect([sent(), waiting()]).toEqual([[['', 'changed/', 'gone/', 'new/']], []]);
  });

  it('has what changed wait when the job is canceled before it gets to send', async () => {
    const { m, call, waiting, sent, again } = await setUp();
    // Bing comes after the sitemaps, and before the pages are sent.
    await call('PUT', '/api/marketing/keys/bing', { key: FAKE_BING_KEY });
    expect(await again(`${BING_API}/GetUserSites`, (id) => call('POST', `/api/jobs/${id}/cancel`))).toBe('canceled');
    expect([sent(), waiting()]).toEqual([[], ['changed/ changed', 'gone/ removed', 'new/ changed']]);
    expect(await m.sendQueued()).toEqual({ sites: 1, urls: 3, failed: 0 });
  });

  it('has what changed wait when IndexNow does not take it, and a page that changes on the way as well', async () => {
    const { net, m, site, waiting, sent, again } = await setUp();
    net.indexNow = { status: 503 };
    expect(await again()).toBe('succeeded');
    expect(waiting()).toEqual(['changed/ changed', 'gone/ removed', 'new/ changed']);
    net.indexNow = { status: 200 };
    await again(INDEXNOW_ENDPOINT, async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      m.queue(site, [`${B}new/`], 'changed');
    });
    expect([sent().at(-1), waiting()]).toEqual([['', 'changed/', 'gone/', 'new/'], ['new/ changed']]);
  });
});

describe('Marketing: more changed than WordPress kept a list of', () => {
  const setUp = async () => {
    const t = await marketingPanel();
    const site = addSite(t.world, 'acme', ['example.com']);
    t.m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    const overflow = () => t.world.core.hooks.emitAndWait('site.contentChanged', { siteId: site.id, slug: 'acme', changed: [], removed: [], overflow: true, searchEngines: true });
    return { t, site, overflow, base: 'https://example.com/' };
  };

  it('sends every page its sitemap cannot vouch for: those without a date, and those dated lately', async () => {
    const { t, site, overflow, base } = await setUp();
    const today = new Date().toISOString();
    t.net.sitemap(
      `${base}sitemap.xml`,
      [base, `${base}undated-1/`, `${base}undated-2/`, { loc: `${base}old/`, lastmod: '2024-01-01' }, { loc: `${base}today/`, lastmod: today }],
      { robots: true },
    );
    await readSitePages(t.m, site, { send: 'none' });
    await overflow();
    // The home page at once, the rest with the next tick, though nothing in the sitemap changed.
    expect(queued(t, site)).toEqual([base]);
    await t.task('marketing-sitemaps');
    expect(queued(t, site)).toEqual(paths(base, '', 'today/', 'undated-1/', 'undated-2/'));
    expect(t.m.sitemapsDue.size).toBe(0);
    // Once: the reads after it look for changes as before.
    t.world.db.delete(mktQueue).run();
    await t.task('marketing-sitemaps', 'manual');
    expect(queued(t, site)).toEqual([]);
  });

  it('is read again an hour later when the sitemap did not answer, for a day at most', async () => {
    const { t, site, overflow, base } = await setUp();
    await overflow();
    const before = Date.now();
    await t.task('marketing-sitemaps');
    const due = t.m.sitemapsDue.get(site.id)!;
    expect(due.from).toBeGreaterThan(before + 59 * 60_000);
    // Not before then.
    const asked = t.net.calls.length;
    expect(await t.task('marketing-sitemaps')).toEqual({ idle: true });
    expect(t.net.calls).toHaveLength(asked);
    t.m.sitemapsDue.set(site.id, { ...due, from: 0 });
    t.net.sitemap(`${base}sitemap.xml`, [base, `${base}a/`], { robots: true });
    await t.task('marketing-sitemaps');
    expect(queued(t, site)).toEqual(paths(base, '', 'a/'));
    expect(t.m.sitemapsDue.size).toBe(0);

    // The day is up: it is let go.
    t.net.pages.clear();
    t.m.sitemapsDue.set(site.id, { from: 0, until: Date.now() + 60_000 });
    await t.task('marketing-sitemaps');
    expect(t.m.sitemapsDue.size).toBe(0);
  });
});

describe('Marketing: more changed, and one of the sitemaps does not answer', () => {
  const B = 'https://example.com/';

  /** Two sitemaps of undated pages. `again` is the next hour's read, and what it queues. */
  async function setUp() {
    const t = await marketingPanel();
    const site = addSite(t.world, 'acme', ['example.com']);
    t.m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    t.net.pages.set(`${B}robots.txt`, { body: `User-agent: *\nAllow: /\nSitemap: ${B}posts.xml\nSitemap: ${B}pages.xml\n`, contentType: 'text/plain' });
    t.net.sitemap(`${B}posts.xml`, paths(B, 'post-1/', 'post-2/'));
    t.net.sitemap(`${B}pages.xml`, paths(B, 'page-1/', 'page-2/'));
    await readSitePages(t.m, site, { send: 'none' });
    const overflow = () => t.world.core.hooks.emitAndWait('site.contentChanged', { siteId: site.id, slug: 'acme', changed: [], removed: [], overflow: true, searchEngines: true });
    const read = async () => {
      t.world.db.delete(mktQueue).run();
      const due = t.m.sitemapsDue.get(site.id);
      if (due) t.m.sitemapsDue.set(site.id, { ...due, from: 0 });
      const result = await t.task('marketing-sitemaps');
      return [result, queued(t, site)];
    };
    return { t, site, overflow, read };
  }
  const failed = { outcome: 'failed', error: '1 site not read', message: null };

  it('sends the pages of that one once it is read, and not the others again', async () => {
    const { t, site, overflow, read } = await setUp();
    await overflow();
    t.net.failing.set(`${B}pages.xml`, 2);
    const before = Date.now();
    expect(await read()).toEqual([failed, paths(B, 'post-1/', 'post-2/')]);
    expect(t.m.sitemapsDue.get(site.id)!.from).toBeGreaterThan(before + 59 * 60_000);
    expect(await read()).toEqual([failed, []]);
    expect(await read()).toEqual([{ message: '1 site read' }, paths(B, 'page-1/', 'page-2/')]);
    expect(t.m.sitemapsDue.size).toBe(0);
    // WordPress lost count once more meanwhile: every page may have changed again.
    await overflow();
    t.net.pages.set(`${B}pages.xml`, { status: 503 });
    await read();
    await overflow();
    t.net.sitemap(`${B}pages.xml`, paths(B, 'page-1/', 'page-2/'));
    expect(await read()).toEqual([{ message: '1 site read' }, paths(B, 'page-1/', 'page-2/', 'post-1/', 'post-2/')]);
  });

  it.each([
    ['is not there', { status: 404 }],
    ['is cut short', { body: `<?xml version="1.0"?><urlset><url><loc>${B}page-1/</loc></url><url><lo`, contentType: 'application/xml', truncated: true }],
  ])('is not read again for one that %s: the next hour finds no more in it', async (_what, answer) => {
    const { t, overflow, read } = await setUp();
    await overflow();
    t.net.pages.set(`${B}pages.xml`, answer);
    expect((await read())[1]).toEqual(expect.arrayContaining(paths(B, 'post-1/', 'post-2/')));
    expect(t.m.sitemapsDue.size).toBe(0);
  });
});

describe('Marketing: more changed, and the first place a sitemap may be does not answer', () => {
  it('is read again an hour later, though a leftover one answers', async () => {
    const t = await marketingPanel();
    const site = addSite(t.world, 'acme', ['example.com']);
    const B = 'https://example.com/';
    t.m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    t.net.pages.set(`${B}wp-sitemap.xml`, { status: 503 });
    t.net.sitemap(`${B}sitemap.xml`, paths(B, 'old/'));
    await t.world.core.hooks.emitAndWait('site.contentChanged', { siteId: site.id, slug: 'acme', changed: [], removed: [], overflow: true, searchEngines: true });
    await t.task('marketing-sitemaps');
    const due = t.m.sitemapsDue.get(site.id)!;
    expect(due.from).toBeGreaterThan(Date.now() + 59 * 60_000);
    t.net.sitemap(`${B}wp-sitemap.xml`, paths(B, 'new-1/', 'new-2/'));
    t.m.sitemapsDue.set(site.id, { ...due, from: 0 });
    await t.task('marketing-sitemaps');
    expect(queued(t, site)).toEqual(expect.arrayContaining(paths(B, 'new-1/', 'new-2/')));
    expect(t.m.sitemapsDue.size).toBe(0);
  });
});

describe('Marketing: a WordPress site that keeps search engines out when its sitemaps are read', () => {
  const B = 'https://example.com/';
  const list = paths(B, '', 'a/', 'new/');

  /** One whose next read would send its new pages, each for another reason. */
  const cases: [string, (t: Panel, site: SiteRow) => Promise<unknown>][] = [
    ['the first read that finds pages', async () => undefined],
    [
      'the read after one that failed',
      async (t, site) => {
        t.net.sitemap(`${B}sitemap.xml`, paths(B, '', 'a/'), { robots: true });
        await readSitePages(t.m, site, { send: 'none' });
        t.net.pages.set(`${B}sitemap.xml`, { status: 503 });
        expect(await readSitePages(t.m, site, { send: 'none' })).toMatchObject({ error: expect.stringContaining('503') });
      },
    ],
    [
      'the read after more changed than WordPress kept a list of',
      async (t, site) => {
        t.net.sitemap(`${B}sitemap.xml`, paths(B, '', 'a/'), { robots: true });
        await readSitePages(t.m, site, { send: 'none' });
        t.m.queueAll(site);
        t.world.db.delete(mktQueue).run();
      },
    ],
  ];

  it.each(cases)('has its pages kept, and none sent, then or later: %s', async (_when, before) => {
    const t = await marketingPanel();
    const site = addSite(t.world, 'acme', ['example.com']);
    t.m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    await before(t, site);
    t.net.sitemap(`${B}sitemap.xml`, list, { robots: true });
    t.world.docker.blogPublic.set(site.containerName, '0');
    for (const read of [() => t.task('marketing-sitemaps', 'manual'), () => t.call('POST', '/api/sites/acme/marketing/check')]) {
      await read();
      expect([known(t, site), queued(t, site), t.m.sitemapsDue.size]).toEqual([list, [], 0]);
    }
    t.world.docker.blogPublic.clear();
    await t.task('marketing-sitemaps', 'manual');
    expect(await t.m.sendQueued()).toEqual({ sites: 0, urls: 0, failed: 0 });
    expect(t.net.sent()).toEqual([]);
  });

  it.each(cases)('has them sent when it lets them in: %s', async (_when, before) => {
    const t = await marketingPanel();
    const site = addSite(t.world, 'acme', ['example.com']);
    t.m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    await before(t, site);
    t.net.sitemap(`${B}sitemap.xml`, list, { robots: true });
    // Not said when they are read: they wait, and WordPress is asked again before they go.
    t.world.docker.blogPublic.set(site.containerName, null);
    await t.task('marketing-sitemaps', 'manual');
    expect(queued(t, site)).toContain(`${B}new/`);
    t.world.docker.blogPublic.clear();
    await t.m.sendQueued();
    expect(t.net.sent().flatMap((s) => s.urlList)).toContain(`${B}new/`);
  });

  it.each<[string, string, (net: Panel['net']) => void]>([
    // WordPress makes none while it keeps search engines out.
    ['it has no sitemap', 'No sitemap found', () => undefined],
    ['its robots.txt does not answer', 'HTTP 503', (net) => net.pages.set(`${B}robots.txt`, { status: 503 })],
    [
      'one of its sitemaps does not answer',
      `${B}pages.xml: `,
      (net) => {
        net.pages.set(`${B}robots.txt`, { body: `Sitemap: ${B}posts.xml\nSitemap: ${B}pages.xml\n`, contentType: 'text/plain' });
        net.sitemap(`${B}posts.xml`, list);
        net.pages.set(`${B}pages.xml`, { status: 503 });
      },
    ],
  ])('is not read again every hour for what changed before: %s', async (_how, error, there) => {
    const t = await marketingPanel();
    const site = addSite(t.world, 'acme', ['example.com']);
    t.m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    there(t.net);
    t.m.queueAll(site);
    // While it lets them in, it is.
    await t.task('marketing-sitemaps');
    const due = t.m.sitemapsDue.get(site.id)!;
    expect([t.m.row(site.id)!.sitemapError, due.from > Date.now()]).toEqual([expect.stringContaining(error), true]);
    t.world.docker.blogPublic.set(site.containerName, '0');
    t.m.sitemapsDue.set(site.id, { ...due, from: 0 });
    await t.task('marketing-sitemaps');
    expect(t.m.sitemapsDue.size).toBe(0);
  });
});

describe('Marketing: more changed on a site that does not send', () => {
  const B = 'https://example.com/';

  const setUp = async (row: { setUpAt: number | null; notify: boolean }) => {
    const t = await marketingPanel();
    const site = addSite(t.world, 'acme', ['example.com']);
    t.m.update(site.id, { ...row, indexNowKey: KEY });
    t.net.sitemap(`${B}sitemap.xml`, paths(B, '', 'a/'), { robots: true });
    await readSitePages(t.m, site, { send: 'none' });
    const overflow = () => t.world.core.hooks.emitAndWait('site.contentChanged', { siteId: site.id, slug: 'acme', changed: [], removed: [], overflow: true, searchEngines: true });
    const send = async (notify: boolean) => expect((await t.call('PUT', '/api/sites/acme/marketing', { notify })).statusCode).toBe(200);
    return { ...t, t, site, overflow, send };
  };

  it.each([
    ['Send changed pages is off', { setUpAt: 1, notify: false }],
    ['it is not set up', { setUpAt: null, notify: true }],
  ])('is not sent when it sends later: %s', async (_why, row) => {
    const { t, m, site, overflow, task } = await setUp(row);
    await overflow();
    expect(m.sitemapsDue.size).toBe(0);
    m.update(site.id, { setUpAt: 1, notify: true });
    await task('marketing-sitemaps', 'manual');
    expect(queued(t, site)).toEqual([]);
  });

  it('is waited for no more once sending is turned off, or the site stopped', async () => {
    const { t, m, call, site, overflow, send, task } = await setUp({ setUpAt: 1, notify: true });
    await overflow();
    expect([queued(t, site), m.sitemapsDue.size]).toEqual([[B], 1]);
    await send(false);
    expect([queued(t, site), m.sitemapsDue.size]).toEqual([[], 0]);
    await send(true);
    await overflow();
    expect((await call('DELETE', '/api/sites/acme/marketing/setup')).statusCode).toBe(200);
    expect([queued(t, site), m.sitemapsDue.size]).toEqual([[], 0]);
    m.update(site.id, { setUpAt: 1 });
    await task('marketing-sitemaps', 'manual');
    expect(queued(t, site)).toEqual([]);
  });

  it('nor when that is on again before the sitemaps are read', async () => {
    const { t, net, site, overflow, send, task } = await setUp({ setUpAt: 1, notify: true });
    await overflow();
    const { reached, release } = net.holdFirst(`${B}robots.txt`);
    const reading = task('marketing-sitemaps');
    await reached;
    await send(false);
    await send(true);
    release();
    await reading;
    expect(queued(t, site)).toEqual([]);
  });
});

describe('Marketing: what changed while it was not sent', () => {
  const HOUR = 3600_000;
  const switches = ['Send changed pages', 'Marketing'] as const;

  /** A site that sends its changes, its pages known: "a/", "old/" and "gone/". `how`: what is turned off and on again. */
  const setUp = async (app: 'wordpress' | 'php', how: (typeof switches)[number]) => {
    const t = await marketingPanel();
    t.webRoots();
    const placed: string[] = [];
    t.world.core.servers.handleFor(1).siteFiles.putDropIn = async (container, _name, content) => {
      placed.push(`${container}: ${content?.includes('after_invoke') ? 'notes' : 'does not note'}`);
      return 'written';
    };
    const B = 'https://app.example.com/';
    const site = addSite(t.world, 'app', ['app.example.com'], { app });
    t.m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    const at = (ms: number) => new Date(Date.now() + ms).toISOString();
    /** The sitemap: each page with its date, or none. `file`: one of several, which its robots.txt has to name. */
    const sitemap = (pages: Record<string, string | null>, file?: string) =>
      t.net.sitemap(`${B}${file ?? 'sitemap.xml'}`, Object.entries(pages).map(([path, lastmod]) => (lastmod ? { loc: `${B}${path}`, lastmod } : `${B}${path}`)), { robots: !file });
    const before = { '': null, 'a/': at(-24 * HOUR), 'old/': '2024-01-01', 'gone/': null };
    sitemap(before);
    await readSitePages(t.m, site, { send: 'none' });
    const turn = async (on: boolean) => {
      if (how === 'Marketing') return t.turn(on);
      expect((await t.call('PUT', '/api/sites/app/marketing', { notify: on })).statusCode).toBe(200);
    };
    /** What the plugin prints in the site's next cron run: each page with how many seconds ago it changed. */
    const cronRun = async (pages: { changed?: Record<string, number>; removed?: Record<string, number>; overflow?: number }) => {
      const urls = (list = {}) => Object.fromEntries(Object.entries(list).map(([path, ago]) => [`${B}${path}`, ago]));
      const said = { changed: urls(pages.changed), removed: urls(pages.removed), overflow: pages.overflow ?? null, searchEngines: true };
      t.world.core.siteHooks.fromCron(site, `WPL7-EVENT content ${JSON.stringify(said)}`);
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    /** What waits to be sent, which is forgotten. */
    const waiting = () => {
      const list = t.world.db.select().from(mktQueue).all().map((q) => `${q.url.slice(B.length)} ${q.kind}`).sort();
      t.world.db.delete(mktQueue).run();
      return list;
    };
    /** Set up by a person, to the job's end. */
    const setsUp = async () => {
      const { id } = (await t.call('POST', '/api/sites/app/marketing/setup')).json().job;
      t.world.worker.start();
      expect((await finished(t.world, id)).job.status).toBe('succeeded');
      await t.world.worker.stop();
    };
    return { ...t, B, site, at, before, sitemap, turn, cronRun, waiting, placed, setsUp };
  };

  it.each(switches)('leaves out what WordPress noted before it was sent again: %s', async (how) => {
    const { m, turn, cronRun, waiting, placed } = await setUp('wordpress', how);
    await cronRun({ changed: { 'now/': 0, 'lately/': 200 } });
    expect(waiting()).toEqual(['lately/ changed', 'now/ changed']);
    await turn(false);
    // Its plugin is there until the next cron run, and so is what it noted.
    await cronRun({ changed: { 'meanwhile/': 0 }, overflow: 0 });
    expect([waiting(), m.sitemapsDue.size]).toEqual([[], 0]);
    placed.length = 0;
    await turn(true);
    await cronRun({ changed: { 'meanwhile/': 60, 'again/': 0 }, removed: { 'gone-meanwhile/': 60, 'gone/': 0 } });
    expect(waiting()).toEqual(['again/ changed', 'gone/ removed']);
    await cronRun({ overflow: 60 });
    expect([waiting(), m.sitemapsDue.size]).toEqual([[], 0]);
    await cronRun({ overflow: 0 });
    expect([waiting(), m.sitemapsDue.size]).toEqual([[' changed'], 1]);
    // Its plugin is in place at once, as someone may change a page right after.
    expect(placed).toEqual(['wp-app: notes']);
  });

  it('puts the plugin back in every site that sends its changes, until Marketing is switched off again', async () => {
    const { world, m, turn, call, placed } = await setUp('wordpress', 'Marketing');
    for (const slug of ['two', 'three', 'quiet', 'new']) addSite(world, slug, [`${slug}.example.com`]);
    const id = (slug: string) => world.db.select().from(sites).all().find((s) => s.slug === slug)!.id;
    for (const slug of ['two', 'three', 'quiet']) m.update(id(slug), { setUpAt: 1, notify: slug !== 'quiet' });
    await turn(false);
    await turn(true);
    expect(placed).toEqual(['wp-app: notes', 'wp-two: notes', 'wp-three: notes']);
    await turn(false);
    placed.length = 0;
    // Off again while the first one is written: the others are left as they are.
    const { siteFiles } = world.core.servers.handleFor(1);
    const put = siteFiles.putDropIn;
    siteFiles.putDropIn = async (...args) => {
      await call('PUT', '/api/modules/marketing', { enabled: false });
      return put(...args);
    };
    await turn(true);
    expect(placed).toEqual(['wp-app: notes']);
  });

  it.each(switches)('has WordPress note its pages from the next cron run on, when the plugin could not be put in place at once: %s', async (how) => {
    const { world, site, turn, call, placed } = await setUp('wordpress', how);
    const { siteFiles } = world.core.servers.handleFor(1);
    const put = siteFiles.putDropIn;
    siteFiles.putDropIn = async () => {
      throw new Error('No such container');
    };
    await turn(false);
    await turn(true);
    siteFiles.putDropIn = put;
    // Not an hour later, as after a cron run that could not write it.
    expect(await world.core.siteHooks.ensure(world.core.servers.handleFor(1), site)).toBe('written');
    // Nor while a job works on the site, which may put another copy of it in place.
    placed.length = 0;
    const { id } = world.core.worker.enqueue('backup.create', { siteId: site.id, kind: 'manual' } as never, { id: site.id, slug: 'app', serverId: site.serverId });
    await turn(false);
    await turn(true);
    expect(placed).toEqual([]);
    world.core.worker.cancel(id);
    // Nor on a server known not to answer: whoever turns it on would wait for that.
    world.db.update(servers).set({ status: 'unreachable' }).run();
    await turn(false);
    await turn(true);
    expect(placed).toEqual([]);
    world.db.update(servers).set({ status: 'ok' }).run();
    // A stopped site takes no files, and one that is not set up gets none.
    for (const patch of [{ status: 'stopped' }, { status: 'running', app: 'php' }] as const) {
      world.db.update(sites).set(patch).run();
      await turn(false);
      await turn(true);
    }
    world.db.update(sites).set({ app: 'wordpress' }).run();
    await call('DELETE', '/api/sites/app/marketing/setup');
    await turn(false);
    await turn(true);
    expect(placed).toEqual([]);
  });

  it.each(switches)('leaves out what a sitemap does not date since then, and goes on from there: %s', async (how) => {
    const { task, at, before, sitemap, turn, waiting } = await setUp('php', how);
    await turn(false);
    await turn(true);
    const { 'gone/': _gone, ...left } = before;
    const now = { ...left, 'a/': at(-HOUR), 'old/': at(0), 'undated/': null, 'dated/': at(-HOUR), 'new/': at(0) };
    sitemap(now);
    // At once, rather than six hours after the last read: until then nobody can tell what changed since.
    expect(await task('marketing-sitemaps')).toEqual({ message: '1 site read' });
    expect(waiting()).toEqual(['new/ changed', 'old/ changed']);
    expect(await task('marketing-sitemaps')).toEqual({ idle: true });
    const { 'undated/': _undated, ...later } = now;
    sitemap({ ...later, 'a/': at(0), 'next/': null, 'backdated/': '2024-01-01' });
    await task('marketing-sitemaps', 'manual');
    expect(waiting()).toEqual(['a/ changed', 'backdated/ changed', 'next/ changed', 'undated/ removed']);
  });

  it.each([
    ['do not answer', { status: 503 }, { outcome: 'failed' }],
    ['are not found', { status: 404 }, { outcome: 'failed' }],
    ['are empty', null, { message: '1 site read' }],
  ])('does so with the first read that finds its pages, when the sitemaps %s before', async (_what, answer, said) => {
    const { net, B, task, at, before, sitemap, turn, waiting } = await setUp('php', 'Marketing');
    await turn(false);
    await turn(true);
    if (answer) for (const path of ['robots.txt', 'sitemap.xml']) net.pages.set(`${B}${path}`, answer);
    else sitemap({});
    expect(await task('marketing-sitemaps')).toMatchObject(said);
    // Tried once for it: a site that does not answer is asked no more often than others.
    expect(await task('marketing-sitemaps')).toEqual({ idle: true });
    sitemap({ ...before, 'undated/': null, 'new/': at(0) });
    await task('marketing-sitemaps', 'manual');
    expect(waiting()).toEqual(['new/ changed']);
  });

  it('sends the pages of a site whose sitemap was never read all the same', async () => {
    const { world, m, site, task, before, turn, waiting } = await setUp('php', 'Marketing');
    world.db.delete(mktPages).run();
    m.update(site.id, { pagesReadAt: null, sitemapError: 'No sitemap found' });
    await turn(false);
    await turn(true);
    await task('marketing-sitemaps');
    expect(waiting()).toEqual(Object.keys(before).map((path) => `${path} changed`).sort());
  });

  it('leaves those out as well where only its sitemaps can say: a WordPress site whose list was too long, or whose sitemap failed', async () => {
    const { m, site, task, at, before, sitemap, turn, cronRun, waiting } = await setUp('wordpress', 'Marketing');
    await turn(false);
    await turn(true);
    await cronRun({ overflow: 0 });
    // Pages without a date may have changed since, for all anybody knows.
    sitemap({ ...before, 'a/': at(-HOUR), 'undated/': null, 'new/': at(0) });
    // Nor when it happens again after that read, which goes by the last two days otherwise.
    for (let i = 0; i < 2; i++) {
      await task('marketing-sitemaps');
      expect(waiting()).toEqual([' changed', 'gone/ changed', 'new/ changed', 'undated/ changed']);
      await cronRun({ overflow: 0 });
    }
    m.dropWaiting(site.id);

    m.update(site.id, { sitemapError: 'One did not answer.' });
    await turn(false);
    await turn(true);
    sitemap({ ...before, 'dated/': at(-HOUR), 'latest/': at(0) });
    await task('marketing-sitemaps', 'manual');
    expect(waiting()).toEqual(['latest/ changed']);
  });

  it('begins anew with a set-up after Stop, which sends all of the pages', async () => {
    const { net, m, call, site, cronRun, waiting, setsUp } = await setUp('wordpress', 'Marketing');
    await call('PUT', '/api/sites/app/marketing', { notify: false });
    await call('DELETE', '/api/sites/app/marketing/setup');
    await setsUp();
    expect([net.sent().length, m.row(site.id)!.notify]).toEqual([1, true]);
    // Noted before Stop, or after it while the plugin was still there.
    await cronRun({ changed: { 'a/': 60, 'new/': 0 } });
    expect(waiting()).toEqual(['new/ changed']);
  });

  it.each([
    ['wordpress', 'Set up after Stop'],
    ['php', 'Set up after Stop'],
    ['wordpress', 'Set up again once it is sent again'],
    ['php', 'Set up again once it is sent again'],
  ] as const)('sends all of the pages with a set-up, those its sitemap did not say then with the read that finds them: %s, %s', async (app, how) => {
    const { net, B, call, task, at, before, sitemap, turn, waiting, setsUp } = await setUp(app, 'Send changed pages');
    if (how === 'Set up after Stop') await call('DELETE', '/api/sites/app/marketing/setup');
    else for (const on of [false, true]) await turn(on);
    const silent = () => ['robots.txt', 'sitemap.xml'].forEach((file) => net.pages.set(`${B}${file}`, { status: 503 }));
    silent();
    await setsUp();
    expect(net.sent().map((s) => s.urlList)).toEqual([paths(B, ...Object.keys(before).sort())]);
    const now = { ...before, 'dated/': at(-HOUR), 'undated/': null };
    sitemap(now);
    await task('marketing-sitemaps', 'manual');
    expect(waiting()).toEqual(['dated/ changed', 'undated/ changed']);
    // Turned off and on again before that read, what changed meanwhile is left out as ever.
    silent();
    await setsUp();
    for (const on of [false, true]) await turn(on);
    sitemap({ ...now, 'off/': at(-HOUR), 'new/': at(0) });
    await task('marketing-sitemaps', 'manual');
    expect(waiting()).toEqual(['new/ changed']);
  });

  it.each(['wordpress', 'php'] as const)('goes by each sitemap, where one of them does not answer at first: %s', async (app) => {
    const { net, B, m, site, task, at, sitemap, turn, waiting } = await setUp(app, 'Marketing');
    net.pages.set(`${B}robots.txt`, { body: `Sitemap: ${B}posts.xml\nSitemap: ${B}pages.xml\n`, contentType: 'text/plain' });
    sitemap({ 'post/': null }, 'posts.xml');
    sitemap({ 'page/': at(-24 * HOUR) }, 'pages.xml');
    await readSitePages(m, site, { send: 'none' });
    await turn(false);
    await turn(true);
    const read = async (failing: number) => {
      net.failing.set(`${B}pages.xml`, failing);
      await task('marketing-sitemaps', 'manual');
      return waiting();
    };
    const [posts, pages] = [{ 'post/': null, 'post-off/': null }, { 'page/': at(-HOUR), 'off/': at(-HOUR), 'undated/': null }];
    sitemap(posts, 'posts.xml');
    sitemap(pages, 'pages.xml');
    expect(await read(1)).toEqual([]);
    // Read since, so what is new in this one is news, dated or not.
    sitemap({ ...posts, 'post-new/': null }, 'posts.xml');
    expect(await read(1)).toEqual(['post-new/ changed']);
    // Until it is turned off and on once more.
    await turn(false);
    sitemap({ ...posts, 'post-new/': null, 'post-off-again/': null }, 'posts.xml');
    await turn(true);
    expect(await read(1)).toEqual([]);
    sitemap({ ...pages, 'new/': at(0) }, 'pages.xml');
    expect(await read(0)).toEqual(['new/ changed']);
    // Both were by now. From here on WordPress says itself what is new.
    sitemap({ ...pages, 'new/': at(0), 'next/': null }, 'pages.xml');
    expect(await read(0)).toEqual(app === 'php' ? ['new/ changed', 'next/ changed'] : []);
  });

  it('takes a sitemap with a mistake in it, which is there every time, as read too', async () => {
    const { net, B, m, task, before, sitemap, turn, waiting } = await setUp('php', 'Marketing');
    await turn(false);
    await turn(true);
    const read = async (pages: Record<string, string | null>) => {
      sitemap(pages);
      const page = net.pages.get(`${B}sitemap.xml`)!;
      net.pages.set(`${B}sitemap.xml`, { ...page, body: String(page.body).replace('</urlset>', '<url><loc>&nope;</loc></url></urlset>') });
      expect(await task('marketing-sitemaps', 'manual')).toMatchObject({ outcome: 'failed' });
      return waiting();
    };
    expect(await read({ ...before, 'off/': null })).toEqual([]);
    // As after a restart of the panel, which does not keep which of several were read.
    m.readSince.clear();
    expect(await read({ ...before, 'off/': null, 'new/': null })).toEqual(['new/ changed']);
  });
});

describe('Marketing: one of the sitemaps did not answer the set-up', () => {
  it('has its pages sent with the read that finds them, for a WordPress site too', async () => {
    const t = await marketingPanel();
    const site = addSite(t.world, 'acme', ['example.com']);
    const B = 'https://example.com/';
    t.m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    t.net.pages.set(`${B}robots.txt`, { body: `Sitemap: ${B}posts.xml\nSitemap: ${B}pages.xml\n`, contentType: 'text/plain' });
    t.net.sitemap(`${B}posts.xml`, paths(B, 'post-1/'));
    t.net.sitemap(`${B}pages.xml`, paths(B, 'page-1/'));
    t.net.failing.set(`${B}pages.xml`, 1);
    expect(await readSitePages(t.m, site, { send: 'none' })).toMatchObject({ pages: 1, error: `${B}pages.xml: timed out` });
    await t.task('marketing-sitemaps', 'manual');
    expect(queued(t, site)).toEqual([`${B}page-1/`]);
    // From then on WordPress says itself what is new.
    t.world.db.delete(mktQueue).run();
    t.net.sitemap(`${B}pages.xml`, paths(B, 'page-1/', 'page-2/'));
    await t.task('marketing-sitemaps', 'manual');
    expect(queued(t, site)).toEqual([]);
    // One fails again. A page WordPress said was new went out meanwhile, and does not go a second time.
    t.net.failing.set(`${B}posts.xml`, 1);
    await t.task('marketing-sitemaps', 'manual');
    t.m.queue(site, [`${B}post-2/`], 'changed');
    expect(await t.m.sendQueued()).toMatchObject({ urls: 1, failed: 0 });
    t.net.sitemap(`${B}posts.xml`, paths(B, 'post-1/', 'post-2/', 'post-3/'));
    await t.task('marketing-sitemaps', 'manual');
    expect(queued(t, site)).toEqual([`${B}post-3/`]);
  });
});

describe('Marketing: a page that goes out before its sitemap lists it', () => {
  it('keeps when that was, for the day it is listed, and is none of its pages until then', async () => {
    const t = await marketingPanel();
    const { world, net, m } = t;
    const site = addSite(world, 'acme', ['example.com']);
    const other = addSite(world, 'shop', ['shop.example.com']);
    const B = 'https://example.com/';
    for (const s of [site, other]) m.update(s.id, { setUpAt: 1, indexNowKey: KEY });
    net.sitemap(`${B}sitemap.xml`, [B], { robots: true });
    await readSitePages(m, site, { send: 'none' });
    // As WordPress has them: not every address the way a sitemap's is read.
    m.queue(site, [`${B}new/`, `${B}über-uns/`, 'https://EXAMPLE.com/caps/'], 'changed');
    m.queue(site, [`${B}gone/`], 'removed');
    const before = Date.now();
    expect(await m.sendQueued()).toMatchObject({ urls: 4, failed: 0 });
    expect(known(t, site)).toEqual([B]);
    const sentAt = () => Object.fromEntries(world.db.select().from(mktPages).where(eq(mktPages.siteId, site.id)).all().map((p) => [p.url.slice(B.length), p.sentAt]));
    net.sitemap(`${B}sitemap.xml`, [B, `${B}new/`, `${B}über-uns/`, `${B}caps/`, `${B}never-sent/`], { robots: true });
    await readSitePages(m, site, { send: 'none' });
    const kept = sentAt();
    for (const page of ['new/', '%C3%BCber-uns/', 'caps/']) expect(kept[page], page).toBeGreaterThanOrEqual(before);
    expect(kept).toMatchObject({ '': null, 'never-sent/': null });
    expect(Object.keys(kept)).toHaveLength(5);

    // Read, listed and sent once more: the newer time counts.
    world.db.update(mktPages).set({ sentAt: 5 }).run();
    await readSitePages(m, site, { send: 'none' });
    expect(sentAt()['new/']).toBe(5);
    // The one that is gone never comes: it is let go of after a month.
    const waiting = () => (world.db.$client.prepare('SELECT url FROM mkt_sent_pages').all() as { url: string }[]).map((r) => r.url);
    expect(waiting()).toEqual([`${B}gone/`]);
    m.prune(Date.now() + 20 * 86_400_000);
    expect(waiting()).toHaveLength(1);
    m.prune(Date.now() + 40 * 86_400_000);
    expect(waiting()).toEqual([]);
  });
});

describe('Marketing: a sitemap cut short', () => {
  it('takes no page for gone that it did not get to, nor half an address for a page', async () => {
    const t = await marketingPanel();
    const site = addSite(t.world, 'acme', ['example.com']);
    t.m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    const base = 'https://example.com/';
    const all = paths(base, 'a/', 'b/', 'c/', 'd/');
    t.net.pages.set(`${base}robots.txt`, { body: `Sitemap: ${base}sitemap.txt\n`, contentType: 'text/plain' });
    t.net.pages.set(`${base}sitemap.txt`, { body: all.join('\n'), contentType: 'text/plain' });
    await readSitePages(t.m, site, { send: 'none' });
    t.world.db.update(mktPages).set({ indexState: 'indexed', inspectedAt: 1 }).run();

    // The file grew past what the panel reads: it stops in the middle of the third address.
    t.net.pages.set(`${base}sitemap.txt`, { body: `${base}a/\n${base}b/\n${base}lon`, contentType: 'text/plain', truncated: true });
    const read = await readSitePages(t.m, site, { send: 'changes' });
    expect(read).toMatchObject({ pages: 2, added: [], removed: [], error: expect.stringContaining('only its start was read') });
    expect(known(t, site)).toEqual(all);
    expect(t.world.db.select().from(mktPages).all().every((p) => p.indexState === 'indexed' && p.inspectedAt === 1)).toBe(true);
    expect(queued(t, site)).toEqual([]);
    expect(t.mail).toEqual([]);
  });
});

describe('Marketing: two reads of a site at the same time', () => {
  it('keep and send a page published in between: the older one never takes it for gone', async () => {
    const t = await marketingPanel();
    const site = addSite(t.world, 'app', ['app.example.com'], { app: 'php' });
    t.m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    const base = 'https://app.example.com/';
    t.net.sitemap(`${base}sitemap.xml`, paths(base, '', 'a/'), { robots: true });
    await readSitePages(t.m, site, { send: 'none' });
    const { reached, release } = t.net.holdFirst(`${base}sitemap.xml`);
    const scheduled = t.task('marketing-sitemaps', 'manual');
    await reached;
    t.net.sitemap(`${base}sitemap.xml`, paths(base, '', 'a/', 'new/'), { robots: true });
    const checking = t.call('POST', '/api/sites/app/marketing/check');
    // As far as it gets while the older read is out.
    await Promise.race([checking, new Promise((resolve) => setTimeout(resolve, 100))]);
    release();
    expect([await scheduled, (await checking).statusCode]).toEqual([{ message: '1 site read' }, 200]);
    expect(known(t, site)).toEqual(paths(base, '', 'a/', 'new/'));
    expect(t.world.db.select().from(mktQueue).all().map((q) => [q.url, q.kind])).toEqual([[`${base}new/`, 'changed']]);
  });
});

describe('Marketing: something that does not answer when the sitemaps are read', () => {
  const B = 'https://app.example.com/';
  const many = (folder: string, n: number) => Array.from({ length: n }, (_, i) => `${B}${folder}${i}/`);
  const names = (...files: string[]) => ({ body: `User-agent: *\nAllow: /\n${files.map((f) => `Sitemap: ${B}${f}\n`).join('')}`, contentType: 'text/plain' });

  /** Set up, with what its sitemaps list known and checked by Google. */
  async function setUp(t: Panel, site: SiteRow) {
    t.m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    await readSitePages(t.m, site, { send: 'none' });
    t.world.db.update(mktPages).set({ indexState: 'indexed', inspectedAt: 1, sentAt: 1 }).run();
    return known(t, site);
  }
  /** As before: every page with what Google said of it, nothing to send, no email. */
  function untouched(t: Panel, site: SiteRow, before: string[]) {
    expect(known(t, site)).toEqual(before);
    expect(t.world.db.select().from(mktPages).all().every((p) => p.indexState === 'indexed')).toBe(true);
    expect(queued(t, site)).toEqual([]);
    expect(t.mail).toEqual([]);
  }

  it.each([
    ['an error', { status: 503 }],
    ['too many requests', { status: 429 }],
    ['a refusal, as of a firewall', { status: 403, body: 'Forbidden' }],
    ['a redirect elsewhere', { status: 302, location: 'https://login.example.net/' }],
    ['nothing', null],
  ])('robots.txt answers with %s: the sitemaps it named are read where they were', async (_what, answer) => {
    const t = await marketingPanel();
    const site = addSite(t.world, 'app', ['app.example.com'], { app: 'php' });
    // One of the two is at a usual address: alone it would be all the site has.
    t.net.pages.set(`${B}robots.txt`, names('sitemap.xml', 'shop-sitemap.xml'));
    t.net.sitemap(`${B}sitemap.xml`, many('blog/', 50));
    t.net.sitemap(`${B}shop-sitemap.xml`, many('shop/', 300));
    const before = await setUp(t, site);
    expect(before).toHaveLength(350);

    if (answer) t.net.pages.set(`${B}robots.txt`, answer);
    else t.net.failing.set(`${B}robots.txt`, 99);
    expect(await t.task('marketing-sitemaps', 'manual')).toEqual({ message: '1 site read' });
    untouched(t, site, before);

    // What really changed in them is still found, page by page.
    t.net.sitemap(`${B}shop-sitemap.xml`, [...many('shop/', 299), `${B}shop/new/`]);
    expect(await readSitePages(t.m, site, { send: 'changes' })).toMatchObject({ added: [`${B}shop/new/`], removed: [`${B}shop/299/`], error: null });
    expect(queued(t, site)).toEqual([`${B}shop/299/`, `${B}shop/new/`]);
  });

  it('its own sitemap fails: a leftover one at the next usual address does not take its place', async () => {
    const t = await marketingPanel();
    const site = addSite(t.world, 'app', ['app.example.com'], { app: 'php' });
    t.net.sitemap(`${B}sitemap_index.xml`, many('', 200));
    t.net.sitemap(`${B}sitemap.xml`, [B, `${B}old/`]);
    const before = await setUp(t, site);
    t.net.failing.set(`${B}sitemap_index.xml`, 1);
    expect(await readSitePages(t.m, site, { send: 'changes' })).toMatchObject({ pages: 0, added: [], removed: [], error: `${B}sitemap_index.xml: timed out` });
    untouched(t, site, before);
    // It says so, and is read there again the next time.
    expect(JSON.parse(t.m.row(site.id)!.sitemaps!)).toEqual([`${B}sitemap_index.xml`]);
    expect((await runChecks(t.m, site)).find((c) => c.id === 'sitemap')).toMatchObject({ state: 'warn', title: 'A sitemap could not be read', detail: `${B}sitemap_index.xml: timed out` });
    expect(await readSitePages(t.m, site, { send: 'changes' })).toMatchObject({ sitemaps: [`${B}sitemap_index.xml`], pages: 200, added: [], removed: [], error: null });
    untouched(t, site, before);
  });

  it('the address that leads to its sitemap fails: that one is still read, and not a leftover one', async () => {
    const t = await marketingPanel();
    const site = addSite(t.world, 'app', ['app.example.com'], { app: 'php' });
    t.net.pages.set(`${B}wp-sitemap.xml`, { status: 301, location: `${B}all.xml` });
    t.net.sitemap(`${B}all.xml`, many('', 200));
    t.net.sitemap(`${B}sitemap.xml`, [B, `${B}old/`]);
    const before = await setUp(t, site);
    expect(before).toHaveLength(200);
    const sitemaps = [`${B}all.xml`];
    // Hour after hour, and also when the sitemap itself fails for one of them.
    t.net.pages.set(`${B}wp-sitemap.xml`, { status: 503 });
    for (let i = 0; i < 2; i++) expect(await readSitePages(t.m, site, { send: 'changes' })).toMatchObject({ sitemaps, pages: 200, added: [], removed: [], error: null });
    t.net.failing.set(`${B}all.xml`, 1);
    expect(await readSitePages(t.m, site, { send: 'changes' })).toMatchObject({ sitemaps, added: [], removed: [], error: `${B}all.xml: timed out` });
    untouched(t, site, before);
    // What changes in it is found meanwhile.
    t.net.sitemap(`${B}all.xml`, [...many('', 199), `${B}new/`]);
    expect(await readSitePages(t.m, site, { send: 'changes' })).toMatchObject({ sitemaps, added: [`${B}new/`], removed: [`${B}199/`] });
    // It is gone itself: only then is it looked for elsewhere, and what is not there is gone at the second read.
    t.net.pages.delete(`${B}all.xml`);
    expect(await readSitePages(t.m, site, { send: 'changes' })).toMatchObject({ sitemaps: [`${B}sitemap.xml`], added: [B, `${B}old/`], removed: [] });
    expect((await readSitePages(t.m, site, { send: 'changes' })).removed).toHaveLength(200);
  });

  it.each([
    ['is its sitemap', 'wp-sitemap.xml'],
    ['leads to it', 'all.xml'],
  ])('a page of a site being worked on at the address that %s: a leftover sitemap does not take its place', async (_what, file) => {
    const t = await marketingPanel();
    const site = addSite(t.world, 'app', ['app.example.com'], { app: 'php' });
    if (file === 'all.xml') t.net.pages.set(`${B}wp-sitemap.xml`, { status: 301, location: `${B}all.xml` });
    t.net.sitemap(`${B}${file}`, many('', 200));
    t.net.sitemap(`${B}sitemap.xml`, [B, `${B}old/`]);
    const before = await setUp(t, site);
    const sitemaps = [`${B}${file}`];
    const soon = { body: '<!DOCTYPE html><html><head><title>Coming soon</title></head></html>' };
    for (const path of ['robots.txt', 'wp-sitemap.xml', 'sitemap_index.xml', 'all.xml']) t.net.pages.set(`${B}${path}`, soon);
    const error = `${B}${file}: Not a sitemap: the file is <html>, not <urlset> or <sitemapindex>.`;
    for (let i = 0; i < 2; i++) expect(await readSitePages(t.m, site, { send: 'changes' })).toMatchObject({ sitemaps, added: [], removed: [], error });
    untouched(t, site, before);
    // The page is taken off again.
    t.net.sitemap(`${B}${file}`, [...many('', 200), `${B}new/`]);
    expect(await readSitePages(t.m, site, { send: 'changes' })).toMatchObject({ sitemaps, added: [`${B}new/`], removed: [], error: null });
  });

  it('a site that shows a page for any address it does not have: its sitemap is found, and what is gone from it', async () => {
    const t = await marketingPanel();
    const site = addSite(t.world, 'app', ['app.example.com'], { app: 'php' });
    const home = { body: '<!DOCTYPE html><html><head><title>Home</title></head></html>' };
    for (const path of ['robots.txt', 'wp-sitemap.xml', 'sitemap_index.xml', 'sitemap.xml']) t.net.pages.set(`${B}${path}`, home);
    expect(await readSitePages(t.m, site, { send: 'none' })).toMatchObject({ pages: 0, error: expect.stringContaining('No sitemap found') });
    t.net.sitemap(`${B}sitemap.xml`, many('', 5));
    expect(await readSitePages(t.m, site, { send: 'none' })).toMatchObject({ sitemaps: [`${B}sitemap.xml`], pages: 5, error: null });
    t.net.sitemap(`${B}sitemap.xml`, many('', 4));
    expect(await readSitePages(t.m, site, { send: 'changes' })).toMatchObject({ pages: 4, removed: [`${B}4/`], error: null });
  });

  it('a site in a folder, whose own sitemap fails, is not taken for the few of its pages the host lists', async () => {
    const t = await marketingPanel();
    const { site: made, fake } = await externalWorld({ world: t.world });
    fake.currentHome = 'https://example.org/blog';
    placeAt(t.world, made.id, fake.currentHome);
    const site = siteRow(t.world);
    const home = 'https://example.org/blog/';
    t.net.sitemap('https://example.org/sitemap.xml', ['https://example.org/', home], { robots: true });
    t.net.sitemap(`${home}wp-sitemap.xml`, [home, ...Array.from({ length: 60 }, (_, i) => `${home}post-${i}/`)]);
    const before = await setUp(t, site);
    expect(before).toHaveLength(61);
    t.net.failing.set(`${home}wp-sitemap.xml`, 1);
    await t.task('marketing-sitemaps', 'manual');
    untouched(t, site, before);
  });

  it('finds the sitemaps where they moved to while robots.txt cannot say, and only then what is gone', async () => {
    const t = await marketingPanel();
    const site = addSite(t.world, 'app', ['app.example.com'], { app: 'php' });
    t.net.pages.set(`${B}robots.txt`, names('news.xml'));
    t.net.sitemap(`${B}news.xml`, many('', 30));
    await setUp(t, site);
    // Another SEO plugin: the old sitemap is gone, the new one is at a usual address.
    t.net.pages.set(`${B}robots.txt`, { status: 403 });
    t.net.pages.delete(`${B}news.xml`);
    t.net.sitemap(`${B}sitemap.xml`, [...many('', 29), `${B}new/`]);
    expect(await readSitePages(t.m, site, { send: 'changes' })).toMatchObject({ sitemaps: [`${B}sitemap.xml`], added: [`${B}new/`], removed: [], error: null });
    expect(known(t, site)).toHaveLength(31);
    // Read there again, it is the site's.
    expect(await readSitePages(t.m, site, { send: 'changes' })).toMatchObject({ added: [], removed: [`${B}29/`], error: null });
    expect(known(t, site)).toHaveLength(30);
  });
});

describe('Marketing: a site in a folder', () => {
  const HOST = 'https://example.org/';
  const HOME = `${HOST}blog/`;

  async function inFolder() {
    const t = await marketingPanel();
    const { site, fake } = await externalWorld({ world: t.world });
    fake.currentHome = 'https://example.org/blog';
    placeAt(t.world, site.id, fake.currentHome);
    t.m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    return { ...t, t, site: siteRow(t.world) };
  }

  it("reads the sitemap in its folder, not the root site's, and keeps to its own pages", async () => {
    const { t, net, m, call, site } = await inFolder();
    // The host's robots.txt is the root site's, and names that one's sitemap.
    net.sitemap(`${HOST}sitemap.xml`, paths(HOST, '', 'about/'), { robots: true });
    net.sitemap(`${HOME}wp-sitemap.xml`, [HOME, `${HOME}post/`, `${HOST}about/`]);
    expect(await readSitePages(m, site, { send: 'changes' })).toMatchObject({ sitemaps: [`${HOME}wp-sitemap.xml`], pages: 2, error: null });
    expect(known(t, site)).toEqual([HOME, `${HOME}post/`]);
    expect(queued(t, site)).toEqual([HOME, `${HOME}post/`]);
    expect(net.to(`${HOST}sitemap.xml`)).toEqual([]);

    // Only what the key file in its folder vouches for goes out.
    m.queue(site, [`${HOST}about/`, `${HOST}blogroll/`], 'changed');
    await m.sendQueued();
    expect(net.sent()).toEqual([{ host: 'example.org', key: KEY, keyLocation: `${HOME}${KEY}.txt`, urlList: [HOME, `${HOME}post/`] }]);
    const refused = await call('POST', '/api/sites/shop/marketing/submit', { urls: [`${HOST}about/`] });
    expect([refused.statusCode, refused.json().error.message]).toEqual([409, `${HOST}about/ is not under ${HOME}.`]);
  });

  it("finds its pages in the host's sitemap when it has none of its own", async () => {
    const { t, net, m, site } = await inFolder();
    net.sitemap(`${HOST}sitemap.xml`, [HOST, `${HOST}about/`, HOME, `${HOME}post/`], { robots: true });
    expect(await readSitePages(m, site, { send: 'none' })).toMatchObject({ sitemaps: [`${HOST}sitemap.xml`], pages: 2, error: null });
    expect(known(t, site)).toEqual([HOME, `${HOME}post/`]);
    // One that fails says so, and stays the one it is.
    net.failing.set(`${HOST}sitemap.xml`, 1);
    expect(await readSitePages(m, site, { send: 'none' })).toMatchObject({ sitemaps: [`${HOST}sitemap.xml`], error: `${HOST}sitemap.xml: timed out` });
    // One that lists none of them is not its sitemap.
    net.sitemap(`${HOST}sitemap.xml`, [HOST, `${HOST}about/`], { robots: true });
    expect(await readSitePages(m, site, { send: 'none' })).toMatchObject({ sitemaps: [], error: expect.stringContaining('No sitemap found: robots.txt names none for this site') });
    expect(known(t, site)).toHaveLength(2);
  });
});

describe('Marketing: a very big sitemap', () => {
  it('writes only what changed, in batches the rest of the panel gets its turn between', async () => {
    const t = await marketingPanel();
    const site = addSite(t.world, 'acme', ['example.com']);
    t.m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    const base = 'https://example.com/';
    const pages = Array.from({ length: 2600 }, (_, i) => `${base}p${i}/`);
    t.net.sitemap(`${base}sitemap.xml`, pages, { robots: true });
    const written = () => (t.world.db.$client.prepare('SELECT total_changes() AS n').get() as { n: number }).n;

    // The fake internet answers without giving anything else a turn: every one counted is the write's.
    let turns = 0;
    let counting = true;
    const count = () => {
      turns++;
      if (counting) setImmediate(count);
    };
    setImmediate(count);
    expect(await readSitePages(t.m, site, { send: 'changes' })).toMatchObject({ pages: 2600 });
    counting = false;
    expect(turns).toBeGreaterThanOrEqual(5);
    expect(known(t, site)).toHaveLength(2600);
    expect(queued(t, site)).toHaveLength(2600);
    expect(await t.m.sendQueued()).toMatchObject({ urls: 2600, failed: 0 });
    expect(queued(t, site)).toEqual([]);

    // Nothing changed: next to nothing is written.
    let before = written();
    await readSitePages(t.m, site, { send: 'changes' });
    expect(written() - before).toBeLessThan(5);
    // 700 gone and one new: those, and no others.
    t.net.sitemap(`${base}sitemap.xml`, [...pages.slice(700), `${base}new/`], { robots: true });
    before = written();
    expect(await readSitePages(t.m, site, { send: 'none' })).toMatchObject({ pages: 1901, added: [`${base}new/`] });
    expect(written() - before).toBeLessThan(710);
    expect(known(t, site)).toHaveLength(1901);
  });
});
