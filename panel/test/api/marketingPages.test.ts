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
import { SITEMAP_LIMITS } from '../../src/modules/marketing/sitemaps.js';
import { FAKE_BING_KEY } from '../bingFake.js';
import { externalWorld, placeAt, siteRow } from '../connectWorld.js';
import { addSite, finished, KEY, marketingPanel } from '../marketingWorld.js';

type Panel = Awaited<ReturnType<typeof marketingPanel>>;

const queued = (t: Panel, site: SiteRow) =>
  t.world.db.select().from(mktQueue).where(eq(mktQueue.siteId, site.id)).all().map((q) => q.url).sort();
const known = (t: Panel, site: SiteRow) =>
  t.world.db.select().from(mktPages).where(eq(mktPages.siteId, site.id)).all().map((p) => p.url).sort();
const paths = (base: string, ...list: string[]) => list.map((p) => `${base}${p}`);
/** With so many pages read of a site at most, rather than 50,000. */
const withPages = async (maxUrls: number, work: () => Promise<unknown>) => {
  const limits = SITEMAP_LIMITS as { maxUrls: number };
  const usual = limits.maxUrls;
  limits.maxUrls = maxUrls;
  try {
    await work();
  } finally {
    limits.maxUrls = usual;
  }
};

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

  it.each(['wordpress', 'php'])('sends them too where it lists them at another address until then, as after a move: %s', async (app) => {
    const t = await marketingPanel();
    const site = addSite(t.world, 'app', ['app.example.com'], { app });
    t.m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    const base = 'https://app.example.com/';
    t.net.sitemap(`${base}sitemap.xml`, paths('https://old.example.net/', '', 'a/'), { robots: true });
    expect(await readSitePages(t.m, site, { send: 'none' })).toMatchObject({ pages: 0, error: null });
    for (let i = 0; i < 2; i++) await t.task('marketing-sitemaps', 'manual');
    expect(queued(t, site)).toEqual([]);
    t.net.sitemap(`${base}sitemap.xml`, paths(base, '', 'a/'));
    await t.task('marketing-sitemaps', 'manual');
    expect(queued(t, site)).toEqual(paths(base, '', 'a/'));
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

  /** Two sitemaps of undated pages, of which both list "post-2/". `read` is the next hour's, and what it queues. */
  async function setUp() {
    const t = await marketingPanel();
    const site = addSite(t.world, 'acme', ['example.com']);
    t.m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    t.net.pages.set(`${B}robots.txt`, { body: `User-agent: *\nAllow: /\nSitemap: ${B}pages.xml\nSitemap: ${B}posts.xml\n`, contentType: 'text/plain' });
    t.net.sitemap(`${B}posts.xml`, paths(B, 'post-1/', 'post-2/'));
    t.net.sitemap(`${B}pages.xml`, paths(B, 'page-1/', 'page-2/', 'post-2/'));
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
    const anHourLater = async () => {
      t.world.db.delete(mktQueue).run();
      t.m.sitemapsDue.set(site.id, { ...t.m.sitemapsDue.get(site.id)!, from: 0 });
      await t.task('marketing-sitemaps');
      return queued(t, site);
    };
    expect(await anHourLater()).toEqual(paths(B, 'new-1/', 'new-2/'));
    // Found there twice, it is the site's: the leftover one's page is gone, and no later read is waited for.
    expect(await anHourLater()).toEqual(paths(B, 'old/'));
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
      'the read after one that got only a part of the sitemap',
      async (t, site) => {
        t.net.sitemap(`${B}sitemap.xml`, paths(B, '', 'a/'), { robots: true });
        const page = t.net.pages.get(`${B}sitemap.xml`)!;
        t.net.pages.set(`${B}sitemap.xml`, { ...page, body: String(page.body).replace('</urlset>', '') });
        expect(await readSitePages(t.m, site, { send: 'none' })).toMatchObject({ pages: 2, error: expect.stringContaining('Not valid XML') });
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

  /** What a sitemap answers that gives no pages this time. */
  const silences = [
    ['does not answer', { status: 503 }],
    ['is not found', { status: 404 }],
    ['is a page', { body: '<html><head><title>Back soon</title></head></html>' }],
  ] as const;

  /** What one answers that leads to another of them for this once. */
  const elsewhere = { status: 302, location: 'https://app.example.com/posts.xml' };

  /** The same site with several sitemaps, `names` in its robots.txt. `read`: once, with `silent` in place of one of its files. */
  const several = async (app: 'wordpress' | 'php', ...names: string[]) => {
    const t = await setUp(app, 'Marketing');
    const { net, B, task, waiting } = t;
    const named = (...files: string[]) => net.pages.set(`${B}robots.txt`, { body: files.map((file) => `Sitemap: ${B}${file}\n`).join(''), contentType: 'text/plain' });
    named(...names);
    const silently = async <T>(silent: object, file: string, work: () => Promise<T>): Promise<T> => {
      const page = net.pages.get(`${B}${file}`)!;
      net.pages.set(`${B}${file}`, silent);
      const done = await work();
      net.pages.set(`${B}${file}`, page);
      return done;
    };
    const read = async (silent?: object, file = 'pages.xml') => {
      const once = () => task('marketing-sitemaps', 'manual');
      await (silent ? silently(silent, file, once) : once());
      return waiting();
    };
    return { ...t, named, silently, read };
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

  it.each(['never read', 'not found by a set-up either'])('sends the pages of a site whose sitemap was %s all the same', async (how) => {
    const { world, net, B, m, site, task, before, turn, waiting, setsUp } = await setUp('php', 'Marketing');
    world.db.delete(mktPages).run();
    m.update(site.id, { pagesReadAt: null, sitemapError: 'No sitemap found' });
    if (how !== 'never read') {
      const sitemap = net.pages.get(`${B}sitemap.xml`)!;
      net.pages.set(`${B}sitemap.xml`, { status: 503 });
      await setsUp();
      net.pages.set(`${B}sitemap.xml`, sitemap);
    }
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
    const { net, m, call, site, task, before, sitemap, cronRun, waiting, setsUp } = await setUp('wordpress', 'Marketing');
    await call('PUT', '/api/sites/app/marketing', { notify: false });
    await call('DELETE', '/api/sites/app/marketing/setup');
    await setsUp();
    expect([net.sent().length, m.row(site.id)!.notify]).toEqual([1, true]);
    // Noted before Stop, or after it while the plugin was still there.
    await cronRun({ changed: { 'a/': 60, 'new/': 0 } });
    expect(waiting()).toEqual(['new/ changed']);
    // Once a read had its turn after the set-up, what is new in the sitemap is for WordPress to say.
    for (const more of [{}, { 'later/': null }]) {
      sitemap({ ...before, ...more });
      await task('marketing-sitemaps', 'manual');
      expect(waiting()).toEqual([]);
    }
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

  it.each(['wordpress', 'php'] as const)('sends all of the pages of a site that moved to another domain, also those the set-up there did not find: %s', async (app) => {
    const { world, net, before, task, turn, waiting, setsUp } = await setUp(app, 'Send changed pages');
    for (const on of [false, true]) await turn(on);
    // Read since, at the old one.
    await task('marketing-sitemaps', 'manual');
    const B = 'https://new.example.com/';
    world.db.update(sites).set({ domains: JSON.stringify(['new.example.com']) }).run();
    net.pages.set(`${B}robots.txt`, { status: 503 });
    await setsUp();
    expect(net.sent().map((s) => s.urlList)).toEqual([[B]]);
    net.sitemap(`${B}sitemap.xml`, paths(B, ...Object.keys(before)), { robots: true });
    await task('marketing-sitemaps', 'manual');
    // As long as those of the old one: the pages themselves are what differs.
    expect(waiting().filter((page) => page !== ' changed')).toEqual(['a/ changed', 'gone/ changed', 'old/ changed']);
  });

  it.each(['wordpress', 'php'] as const)('sends them too where the old domain is still the site\'s as well, and its sitemap lists them there at first: %s', async (app) => {
    const { world, net, B: old, before, task, waiting, setsUp } = await setUp(app, 'Send changed pages');
    const B = 'https://new.example.com/';
    world.db.update(sites).set({ domains: JSON.stringify(['new.example.com', 'app.example.com']) }).run();
    const lists = (base: string) => net.sitemap(`${B}sitemap.xml`, paths(base, ...Object.keys(before)), { robots: true });
    lists(old);
    await setsUp();
    expect(net.sent().map((s) => s.urlList)).toEqual([[B]]);
    for (let i = 0; i < 2; i++) {
      await task('marketing-sitemaps', 'manual');
      expect(waiting()).toEqual([]);
    }
    lists(B);
    await task('marketing-sitemaps', 'manual');
    expect(waiting().filter((page) => page !== ' changed')).toEqual(['a/ changed', 'gone/ changed', 'old/ changed']);
  });

  it.each([
    ['robots.txt names it', true],
    ['it is at a usual address', false],
  ] as const)('sends all of the pages of a site hosted elsewhere that moved to another domain with its sitemap, and that nobody sets up there: %s', async (_where, robots) => {
    const t = await marketingPanel();
    const { net, m, world, task } = t;
    const { site: made, fake } = await externalWorld({ world });
    const at = (domain: string) => {
      fake.currentHome = `https://${domain}`;
      placeAt(world, made.id, fake.currentHome);
      net.sitemap(`https://${domain}/sitemap.xml`, paths(`https://${domain}/`, 'a/', 'b/'), { robots });
    };
    at('old.example.org');
    m.update(made.id, { setUpAt: 1, indexNowKey: KEY });
    const site = siteRow(world);
    await readSitePages(m, site, { send: 'none' });
    for (const on of [false, true]) await t.turn(on);
    await task('marketing-sitemaps', 'manual');
    expect(queued(t, site)).toEqual([]);
    at('new.example.org');
    await task('marketing-sitemaps', 'manual');
    expect(queued(t, site)).toEqual(paths('https://new.example.org/', 'a/', 'b/'));
  });

  it.each((['wordpress', 'php'] as const).flatMap((app) => silences.map(([what, silent]) => [app, what, silent] as const)))(
    'goes by each sitemap, where one of them gives no pages at first: %s, it %s',
    async (app, _what, silent) => {
      const { m, site, at, sitemap, turn, read } = await several(app, 'posts.xml', 'pages.xml');
      sitemap({ 'post/': null }, 'posts.xml');
      sitemap({ 'page/': at(-24 * HOUR) }, 'pages.xml');
      await readSitePages(m, site, { send: 'none' });
      await turn(false);
      await turn(true);
      const [posts, pages] = [{ 'post/': null, 'post-off/': null }, { 'page/': at(-HOUR), 'off/': at(-HOUR), 'undated/': null }];
      sitemap(posts, 'posts.xml');
      sitemap(pages, 'pages.xml');
      expect(await read(silent)).toEqual([]);
      // Read since, so what is new in this one is news, dated or not. A WordPress site says so itself.
      sitemap({ ...posts, 'post-new/': null }, 'posts.xml');
      expect(await read(silent)).toEqual(app === 'php' ? ['post-new/ changed'] : []);
      // Until it is turned off and on once more.
      await turn(false);
      sitemap({ ...posts, 'post-new/': null, 'post-off-again/': null }, 'posts.xml');
      await turn(true);
      expect(await read(silent)).toEqual([]);
      sitemap({ ...pages, 'new/': at(0) }, 'pages.xml');
      expect(await read()).toEqual(['new/ changed']);
      // Both were by now. From here on WordPress says itself what is new.
      sitemap({ ...pages, 'new/': at(0), 'next/': null }, 'pages.xml');
      expect(await read()).toEqual(app === 'php' ? ['new/ changed', 'next/ changed'] : []);
    },
  );

  it.each(silences)('tells of a page that is gone once a read since has listed it, though another sitemap %s at first', async (_what, silent) => {
    const t = await several('php', 'posts.xml', 'pages.xml');
    const { B, m, site, sitemap, turn, read } = t;
    sitemap({ 'post/': null, 'goes/': null, 'went/': null }, 'posts.xml');
    sitemap({ 'page/': null, 'unseen/': null }, 'pages.xml');
    await readSitePages(m, site, { send: 'none' });
    await turn(false);
    sitemap({ 'post/': null, 'goes/': null }, 'posts.xml');
    await turn(true);
    expect(await read(silent)).toEqual([]);
    sitemap({ 'post/': null }, 'posts.xml');
    sitemap({ 'page/': null }, 'pages.xml');
    // Only once all of them say so: it may be in the other one now.
    expect(await read(silent)).toEqual([]);
    // went/ went while it was off, and of unseen/ nobody can say when.
    expect(await read()).toEqual(['goes/ removed']);
    expect(known(t, site)).toEqual(paths(B, 'page/', 'post/'));
    sitemap({}, 'pages.xml');
    expect(await read()).toEqual(['page/ removed']);
  });

  it('goes by date in a sitemap that is named only once robots.txt answers again', async () => {
    const { m, site, at, sitemap, turn, named, read } = await several('php', 'posts.xml');
    sitemap({ 'post/': null }, 'posts.xml');
    await readSitePages(m, site, { send: 'none' });
    await turn(false);
    named('posts.xml', 'news.xml');
    const news = { 'off/': null, 'dated-off/': at(-HOUR) };
    sitemap(news, 'news.xml');
    await turn(true);
    // Read where it was, and its own changes are news from here on.
    expect(await read({ status: 503 }, 'robots.txt')).toEqual([]);
    sitemap({ 'post/': null, 'post-new/': null }, 'posts.xml');
    expect(await read({ status: 503 }, 'robots.txt')).toEqual(['post-new/ changed']);
    const now = { 'new/': at(0) };
    sitemap({ ...news, ...now }, 'news.xml');
    expect(await read()).toEqual(['new/ changed']);
    sitemap({ ...news, ...now, 'next/': null }, 'news.xml');
    expect(await read()).toEqual(['next/ changed']);
    // One named since is new, and so is all it lists.
    named('posts.xml', 'news.xml', 'more.xml');
    sitemap({ 'more/': '2024-01-01' }, 'more.xml');
    expect(await read()).toEqual(['more/ changed']);
  });

  it.each(silences.slice(1))('goes by date in the sitemap robots.txt names, where that %s at first and another is read', async (_what, silent) => {
    const { m, site, at, sitemap, turn, read } = await several('php', 'posts.xml');
    sitemap({ 'post/': null }, 'posts.xml');
    await readSitePages(m, site, { send: 'none' });
    await turn(false);
    const posts = { 'post/': null, 'off/': null };
    sitemap(posts, 'posts.xml');
    // At a usual address: it is read when robots.txt names none.
    sitemap({ 'post/': null }, 'sitemap.xml');
    await turn(true);
    expect(await read(silent, 'robots.txt')).toEqual([]);
    sitemap({ ...posts, 'new/': at(0) }, 'posts.xml');
    expect(await read()).toEqual(['new/ changed']);
    sitemap({ ...posts, 'next/': null }, 'posts.xml');
    expect(await read()).toEqual(['new/ removed', 'next/ changed']);
  });

  it.each([...silences, ['leads to another', elsewhere] as const])('goes by date in the sitemaps of an index that %s at first', async (_what, silent) => {
    const t = await several('php', 'posts.xml', 'index.xml');
    const { net, B, m, site, at, sitemap, turn, read } = t;
    const index = (...files: string[]) =>
      net.pages.set(`${B}index.xml`, {
        body: `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${files.map((file) => `<sitemap><loc>${B}${file}</loc></sitemap>`).join('')}</sitemapindex>`,
        contentType: 'application/xml',
      });
    sitemap({ 'post/': null }, 'posts.xml');
    sitemap({ 'page/': null }, 'pages.xml');
    index('pages.xml');
    await readSitePages(m, site, { send: 'none' });
    await turn(false);
    const pages = { 'page/': null, 'off/': null, 'dated-off/': at(-HOUR) };
    sitemap(pages, 'pages.xml');
    await turn(true);
    expect(await read(silent, 'index.xml')).toEqual([]);
    // It answers now, but one it lists does not yet.
    expect(await read(silent)).toEqual([]);
    expect(known(t, site)).toEqual(paths(B, 'page/', 'post/'));
    sitemap({ ...pages, 'new/': at(0) }, 'pages.xml');
    expect(await read()).toEqual(['new/ changed']);
    // One it lists since is new, and so is all in it.
    index('pages.xml', 'more.xml');
    sitemap({ 'more/': '2024-01-01' }, 'more.xml');
    expect(await read()).toEqual(['more/ changed']);
  });

  it('goes by the date of a page that no read has listed since, also where it turns up in another sitemap', async () => {
    const t = await several('php', 'posts.xml', 'pages.xml');
    const { B, m, site, at, sitemap, turn, read } = t;
    const old = at(-24 * HOUR);
    sitemap({ 'post/': null }, 'posts.xml');
    sitemap({ 'page/': null, 'off/': old, 'since/': old, 'went/': old }, 'pages.xml');
    await readSitePages(m, site, { send: 'none' });
    await turn(false);
    await turn(true);
    expect(await read({ status: 503 })).toEqual([]);
    sitemap({ 'post/': null, 'off/': at(-HOUR), 'since/': at(0) }, 'posts.xml');
    sitemap({ 'page/': null }, 'pages.xml');
    expect(await read({ status: 503 })).toEqual(['since/ changed']);
    // Both were listed now, so that they go is news.
    sitemap({ 'post/': null }, 'posts.xml');
    expect(await read()).toEqual(['off/ removed', 'since/ removed']);
    expect(known(t, site)).toEqual(paths(B, 'page/', 'post/'));
  });

  it('goes by that date also where its sitemap is empty for the moment', async () => {
    const t = await several('php', 'posts.xml', 'pages.xml');
    const { B, m, site, at, sitemap, turn, read } = t;
    const old = at(-24 * HOUR);
    sitemap({ 'post/': null }, 'posts.xml');
    sitemap({ 'off/': old, 'since/': old, 'went/': old }, 'pages.xml');
    await readSitePages(m, site, { send: 'none' });
    await turn(false);
    await turn(true);
    sitemap({}, 'pages.xml');
    expect(await read()).toEqual([]);
    // Some of its pages are in the other one by the next read. What it lists itself may have been there before, too.
    sitemap({ 'post/': null, 'off/': at(-HOUR), 'since/': at(0) }, 'posts.xml');
    sitemap({ 'undated/': null, 'dated/': at(0) }, 'pages.xml');
    expect(await read()).toEqual(['dated/ changed', 'since/ changed']);
    expect(known(t, site)).toEqual(paths(B, 'dated/', 'off/', 'post/', 'since/', 'undated/'));
    // From here on an empty one says that they are gone.
    sitemap({}, 'pages.xml');
    expect(await read()).toEqual(['dated/ removed', 'undated/ removed']);
  });

  it.each(['wordpress', 'php'] as const)('forgets the pages of sitemaps that are all empty twice in a row, and tells of none: %s', async (app) => {
    const t = await several(app, 'posts.xml', 'index.xml');
    const { net, B, m, site, sitemap, call, turn, read, waiting } = t;
    // An index that lists no sitemaps is empty as well.
    net.pages.set(`${B}index.xml`, { body: '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></sitemapindex>', contentType: 'application/xml' });
    sitemap({ 'post/': null, 'goes/': null }, 'posts.xml');
    await readSitePages(m, site, { send: 'none' });
    await turn(false);
    await turn(true);
    sitemap({}, 'posts.xml');
    const found = async () => {
      const { checks } = (await call('POST', '/api/sites/app/marketing/check')).json() as { checks: { id: string; title: string }[] };
      return checks.find((c) => c.id === 'sitemap')?.title;
    };
    // It may be so for a moment.
    expect(await found()).toBe('Sitemap lists 2 pages');
    expect(await found()).toBe('The sitemap lists no pages');
    expect(waiting()).toEqual([]);
    expect(known(t, site)).toEqual([]);
    // What it lists later was not there. On a WordPress site that one says so itself.
    sitemap({ 'first/': null }, 'posts.xml');
    expect(await read()).toEqual(app === 'php' ? ['first/ changed'] : []);
    // From here on an empty one says at once that they are gone.
    sitemap({}, 'posts.xml');
    expect(await read()).toEqual(app === 'php' ? ['first/ removed'] : []);
  });

  it.each(['wordpress', 'php'] as const)('sends the pages of a sitemap that was empty when the site was set up again, with the read that finds them: %s', async (app) => {
    const { m, site, sitemap, turn, read, setsUp } = await several(app, 'posts.xml', 'news.xml');
    const news = { 'news/': null };
    sitemap({ 'post/': null }, 'posts.xml');
    sitemap(news, 'news.xml');
    await readSitePages(m, site, { send: 'none' });
    for (const on of [false, true]) await turn(on);
    // For so long that it counts as read.
    sitemap({}, 'news.xml');
    for (let i = 0; i < 2; i++) expect(await read()).toEqual([]);
    await setsUp();
    for (let i = 0; i < 2; i++) expect(await read()).toEqual([]);
    sitemap(news, 'news.xml');
    expect(await read()).toEqual(['news/ changed']);
    // Read by now, and empty just then.
    sitemap({}, 'news.xml');
    await setsUp();
    sitemap(news, 'news.xml');
    expect(await read()).toEqual(['news/ changed']);
    // Empty at another time, it is taken at its word. A WordPress site says itself what is new.
    sitemap({}, 'news.xml');
    expect(await read()).toEqual(app === 'php' ? ['news/ removed'] : []);
    sitemap(news, 'news.xml');
    expect(await read()).toEqual(app === 'php' ? ['news/ changed'] : []);
  });

  it('sends those of an index that was empty then too, where no pages were ever found', async () => {
    const { world, net, B, m, site, sitemap, read, setsUp } = await several('wordpress', 'index.xml');
    const index = (...files: string[]) =>
      net.pages.set(`${B}index.xml`, { body: `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${files.map((file) => `<sitemap><loc>${B}${file}</loc></sitemap>`).join('')}</sitemapindex>`, contentType: 'application/xml' });
    world.db.delete(mktPages).run();
    m.update(site.id, { pagesReadAt: null, readsSince: null });
    index('down.xml');
    expect(await read()).toEqual([]);
    index();
    await setsUp();
    index('posts.xml');
    sitemap({ 'post/': null }, 'posts.xml');
    expect(await read()).toEqual(['post/ changed']);
  });

  it('sends one a set-up did not find that went out before sending was turned off and on, as it may have changed meanwhile, and none that went out since', async () => {
    const { m, site, sitemap, turn, cronRun, read, setsUp } = await several('wordpress', 'posts.xml', 'news.xml');
    sitemap({ 'post/': null }, 'posts.xml');
    sitemap({}, 'news.xml');
    await readSitePages(m, site, { send: 'none' });
    /** WordPress says that a page is new, and it goes out before a sitemap lists it. */
    const goesOut = async (path: string) => {
      await cronRun({ changed: { [path]: 0 } });
      expect(await m.sendQueued()).toMatchObject({ urls: 1, failed: 0 });
    };
    await goesOut('before/');
    for (const on of [false, true]) await turn(on);
    await setsUp();
    await goesOut('since/');
    sitemap({ 'before/': null, 'since/': null }, 'news.xml');
    expect(await read()).toEqual(['before/ changed']);
  });

  it('sends what a sitemap lists that was empty twice: nothing was in it before', async () => {
    const { m, site, sitemap, turn, read } = await several('php', 'posts.xml', 'news.xml');
    sitemap({ 'post/': null }, 'posts.xml');
    sitemap({}, 'news.xml');
    await readSitePages(m, site, { send: 'none' });
    await turn(false);
    await turn(true);
    for (let i = 0; i < 2; i++) expect(await read()).toEqual([]);
    sitemap({ 'first/': null }, 'news.xml');
    expect(await read()).toEqual(['first/ changed']);
  });

  it('goes by date in one that leads to another at first, and in no other when the first of two addresses fails', async () => {
    const t = await several('php', 'pages.xml', 'posts.xml');
    const { net, B, m, site, at, sitemap, turn, read } = t;
    sitemap({ 'post/': null }, 'posts.xml');
    sitemap({ 'page/': null }, 'pages.xml');
    await readSitePages(m, site, { send: 'none' });
    await turn(false);
    sitemap({ 'page/': null, 'off/': null }, 'pages.xml');
    await turn(true);
    expect(await read(elsewhere)).toEqual([]);
    sitemap({ 'page/': null, 'off/': null, 'new/': at(0) }, 'pages.xml');
    expect(await read()).toEqual(['new/ changed']);
    expect(known(t, site)).toEqual(paths(B, 'new/', 'off/', 'page/', 'post/'));
    // From here on it always leads there.
    net.pages.set(`${B}pages.xml`, elsewhere);
    for (let i = 0; i < 2; i++) await read();
    await turn(false);
    await turn(true);
    expect(await read({ status: 503 })).toEqual([]);
    sitemap({ 'post/': null, 'post-new/': null }, 'posts.xml');
    expect(await read()).toEqual(['post-new/ changed']);
  });

  it('takes a page for news that is new in a sitemap read before, though another one lists it too', async () => {
    const { m, site, sitemap, turn, read } = await several('php', 'news.xml', 'posts.xml');
    sitemap({ 'post/': null }, 'posts.xml');
    sitemap({}, 'news.xml');
    await readSitePages(m, site, { send: 'none' });
    await turn(false);
    await turn(true);
    expect(await read({ status: 503 }, 'news.xml')).toEqual([]);
    sitemap({ 'post/': null, 'new/': null }, 'posts.xml');
    sitemap({ 'new/': null, 'off/': null }, 'news.xml');
    expect(await read()).toEqual(['new/ changed']);
  });

  it('goes by date in one at a usual address, which is found only while robots.txt names none', async () => {
    const { m, site, at, sitemap, turn, read } = await several('php', 'posts.xml');
    sitemap({ 'post/': null }, 'posts.xml');
    await readSitePages(m, site, { send: 'none' });
    await turn(false);
    await turn(true);
    expect(await read()).toEqual([]);
    const missing = () => read({ status: 404 }, 'robots.txt');
    const leftover = { 'post/': null, 'leftover/': null, 'dated/': at(0) };
    sitemap(leftover, 'sitemap.xml');
    expect(await missing()).toEqual(['dated/ changed']);
    sitemap({ ...leftover, 'next/': null }, 'sitemap.xml');
    expect(await missing()).toEqual(['next/ changed']);
    // It stays read, also when robots.txt has named the other one in between.
    sitemap({ ...leftover, 'next/': null }, 'posts.xml');
    expect(await read()).toEqual([]);
    sitemap({ ...leftover, 'next/': null, 'last/': null }, 'sitemap.xml');
    expect(await missing()).toEqual(['last/ changed']);
  });

  it('knows what is new since the first read, though that found no pages', async () => {
    const { m, site, sitemap, turn, named, read } = await several('php', 'posts.xml');
    sitemap({ 'post/': null }, 'posts.xml');
    await readSitePages(m, site, { send: 'none' });
    await turn(false);
    await turn(true);
    expect(await read({ status: 503 }, 'posts.xml')).toEqual([]);
    // Named since robots.txt was read, so all it lists is news. What is in the other one may be older.
    named('posts.xml', 'news.xml');
    sitemap({ 'news/': null }, 'news.xml');
    sitemap({ 'post/': null, 'off/': null }, 'posts.xml');
    expect(await read()).toEqual(['news/ changed']);
  });

  it('goes by date after a read that was under way while it was turned off and on: what that got may be older', async () => {
    const { net, B, m, site, sitemap, call, task, waiting, read } = await several('php', 'posts.xml', 'pages.xml');
    sitemap({ 'post/': null }, 'posts.xml');
    sitemap({ 'page/': null }, 'pages.xml');
    await readSitePages(m, site, { send: 'none' });
    const { reached, release } = net.holdFirst(`${B}pages.xml`);
    const underWay = task('marketing-sitemaps', 'manual');
    await reached;
    const sends = (notify: boolean) => call('PUT', '/api/sites/app/marketing', { notify });
    await sends(false);
    // It has read this one already.
    sitemap({ 'post/': null, 'off/': null }, 'posts.xml');
    await sends(true);
    release();
    await underWay;
    expect(waiting()).toEqual([]);
    // It is read once more right after, though that one ended just now.
    expect(await task('marketing-sitemaps')).toEqual({ message: '1 site read' });
    expect(waiting()).toEqual([]);
    sitemap({ 'post/': null, 'off/': null, 'new/': null }, 'posts.xml');
    expect(await read()).toEqual(['new/ changed']);
  });

  it('knows at once which pages are gone where all of them list some, as Check now says how many there are', async () => {
    const t = await setUp('php', 'Send changed pages');
    const { net, B, call, before, site, sitemap, turn, waiting, setsUp } = t;
    const { 'gone/': _, ...left } = before;
    await turn(false);
    sitemap(left);
    await turn(true);
    const { checks } = (await call('POST', '/api/sites/app/marketing/check')).json();
    expect(checks).toContainEqual(expect.objectContaining({ id: 'sitemap', title: 'Sitemap lists 3 pages' }));
    expect(waiting()).toEqual([]);
    // Nor does a set-up send one that its own read finds gone.
    await turn(false);
    sitemap({ '': null, 'a/': null });
    await turn(true);
    await setsUp();
    expect(net.sent().map((s) => s.urlList)).toEqual([paths(B, '', 'a/')]);
    expect(known(t, site)).toEqual(paths(B, '', 'a/'));
  });

  it.each(silences)('sends and tells of all again after a set-up, also where a sitemap %s since', async (_what, silent) => {
    const { net, B, m, site, sitemap, turn, silently, read, setsUp } = await several('php', 'posts.xml', 'pages.xml');
    sitemap({ 'post/': null }, 'posts.xml');
    sitemap({ 'page/': null, 'goes/': null }, 'pages.xml');
    await readSitePages(m, site, { send: 'none' });
    await turn(false);
    await turn(true);
    expect(await read(silent)).toEqual([]);
    await silently(silent, 'pages.xml', setsUp);
    expect(net.sent().map((s) => s.urlList)).toEqual([paths(B, '', 'goes/', 'page/', 'post/')]);
    sitemap({ 'page/': null, 'undated/': null, 'backdated/': '2024-01-01' }, 'pages.xml');
    expect(await read()).toEqual(['backdated/ changed', 'goes/ removed', 'undated/ changed']);
  });

  it('keeps to what a set-up told, though someone looks at the site again while it runs', async () => {
    const { net, B, world, m, site, sitemap, call, turn, silently, read, setsUp } = await several('wordpress', 'posts.xml', 'pages.xml');
    sitemap({ 'post/': null }, 'posts.xml');
    sitemap({ 'page/': null }, 'pages.xml');
    await readSitePages(m, site, { send: 'none' });
    await turn(false);
    await turn(true);
    let look: Promise<unknown> | undefined;
    world.core.siteHooks.forget(site.id);
    // Right before its pages are sent: Check now, which waits for an answer meanwhile.
    world.core.servers.handleFor(1).siteFiles.putDropIn = async () => {
      if (look) return 'written';
      const { reached, release } = net.holdFirst(`${B}pages.xml`);
      look = call('POST', '/api/sites/app/marketing/check');
      await reached;
      setTimeout(release, 50);
      return 'written';
    };
    await silently({ status: 503 }, 'pages.xml', async () => {
      await setsUp();
      await look;
    });
    expect(look).toBeDefined();
    sitemap({ 'page/': null, 'undated/': null }, 'pages.xml');
    expect(await read()).toEqual(['undated/ changed']);
  });

  /** A set-up that is canceled right before it sends the pages, as it waits for Check now to end. */
  const cancelsSetUp = async ({ net, B, world, call, site }: Awaited<ReturnType<typeof several>>, meanwhile = () => {}) => {
    world.core.siteHooks.forget(site.id);
    const { id } = (await call('POST', '/api/sites/app/marketing/setup')).json().job;
    let look: Promise<unknown> | undefined;
    world.core.servers.handleFor(1).siteFiles.putDropIn = async () => {
      if (look) return 'written';
      meanwhile();
      const { reached, release } = net.holdFirst(`${B}posts.xml`);
      look = call('POST', '/api/sites/app/marketing/check');
      await reached;
      setTimeout(() => world.core.worker.cancel(id), 50);
      setTimeout(release, 100);
      return 'written';
    };
    world.worker.start();
    expect((await finished(world, id)).job.status).toBe('canceled');
    await world.worker.stop();
    await look;
    expect(net.sent()).toEqual([]);
  };

  it('still goes by date where a set-up is canceled that waits for the read before it to end', async () => {
    const t = await several('wordpress', 'posts.xml', 'pages.xml');
    const { m, site, at, sitemap, turn, silently, read } = t;
    sitemap({ 'post/': null }, 'posts.xml');
    sitemap({ 'page/': null }, 'pages.xml');
    await readSitePages(m, site, { send: 'none' });
    await turn(false);
    sitemap({ 'page/': null, 'off/': at(-HOUR) }, 'pages.xml');
    await turn(true);
    await silently({ status: 503 }, 'pages.xml', () => cancelsSetUp(t));
    expect(await read()).toEqual([]);
  });

  it('goes by what a first set-up read that is canceled then, not by a read before it', async () => {
    const t = await several('wordpress', 'posts.xml');
    const { net, B, at, sitemap, call, read } = t;
    sitemap({ 'post/': null }, 'posts.xml');
    await call('DELETE', '/api/sites/app/marketing/setup');
    await call('POST', '/api/sites/app/marketing/check');
    await cancelsSetUp(t, () => net.pages.set(`${B}posts.xml`, { status: 503 }));
    // What is new since is for its WordPress to say.
    sitemap({ 'post/': null, 'new/': at(0) }, 'posts.xml');
    expect(await read()).toEqual([]);
  });

  it('goes by date in what comes after a mistake in a sitemap at first, once that is put right', async () => {
    const { net, B, m, site, at, sitemap, turn, read } = await several('php', 'posts.xml');
    sitemap({ 'a/': null, 'b/': null, 'c/': '2024-01-01' }, 'posts.xml');
    await readSitePages(m, site, { send: 'none' });
    await turn(false);
    await turn(true);
    const rest = { 'b/': null, 'c/': at(-HOUR), 'off/': null };
    const upTo = async (pages: Record<string, string | null>) => {
      sitemap({ ...pages, ...rest }, 'posts.xml');
      const page = net.pages.get(`${B}posts.xml`)!;
      net.pages.set(`${B}posts.xml`, { ...page, body: String(page.body).replace(`${B}b/`, '&nope;') });
      return read();
    };
    expect(await upTo({ 'a/': null })).toEqual([]);
    // As far as it is read, what is new is news.
    const early = { 'a/': null, 'early/': null };
    expect(await upTo(early)).toEqual(['early/ changed']);
    const all = { ...early, ...rest, 'new/': at(0) };
    sitemap(all, 'posts.xml');
    expect(await read()).toEqual(['new/ changed']);
    sitemap({ ...all, 'next/': null }, 'posts.xml');
    expect(await read()).toEqual(['next/ changed']);
  });

  it('goes by date in what a limit kept from being read at first: the pages of a site', async () => {
    const t = await several('php', 'posts.xml', 'pages.xml', 'more.xml');
    const { B, m, site, at, sitemap, turn, read } = t;
    await withPages(4, async () => {
      sitemap({ 'post-1/': null, 'post-2/': null, 'post-3/': null }, 'posts.xml');
      sitemap({ 'page-1/': null }, 'pages.xml');
      sitemap({}, 'more.xml');
      await readSitePages(m, site, { send: 'none' });
      await turn(false);
      sitemap({ 'page-1/': null, 'off/': null, 'dated-off/': at(-HOUR) }, 'pages.xml');
      sitemap({ 'more-off/': null }, 'more.xml');
      await turn(true);
      expect(await read()).toEqual([]);
      expect(known(t, site)).toEqual(paths(B, 'page-1/', 'post-1/', 'post-2/', 'post-3/'));
      // A little further, and up to another limit: what comes within reach may have been there before.
      sitemap({ 'post-1/': null, 'post-2/': null, 'post-new/': null }, 'posts.xml');
      sitemap({ 'page-1/': null }, 'pages.xml');
    });
    const pages = { 'page-1/': null, 'off/': null, 'dated-off/': at(-HOUR), 'new/': at(0) };
    sitemap(pages, 'pages.xml');
    await withPages(6, async () => expect(await read()).toEqual(['post-new/ changed']));
    // All of it.
    expect(await read()).toEqual(['new/ changed', 'post-3/ removed']);
    expect(known(t, site)).toEqual(paths(B, 'dated-off/', 'more-off/', 'new/', 'off/', 'page-1/', 'post-1/', 'post-2/', 'post-new/'));
    sitemap({ ...pages, 'next/': null }, 'pages.xml');
    sitemap({ 'more-off/': null, 'more/': null }, 'more.xml');
    expect(await read()).toEqual(['more/ changed', 'next/ changed']);
  });

  it.each([
    ['whole', ''],
    ['up to a mistake that stays', '<sitemap><loc>&nope;</loc></sitemap>'],
  ])('goes by date in what a limit kept from being read at first: the files of a site, whose index is read %s', async (_how, end) => {
    const t = await several('php', 'index.xml');
    const { net, B, m, site, at, sitemap, turn, read } = t;
    const index = (from: number, to: number) => {
      const files = Array.from({ length: to - from }, (_, i) => `<sitemap><loc>${B}s${from + i}.xml</loc></sitemap>`);
      net.pages.set(`${B}index.xml`, { body: `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${files.join('')}${end}</sitemapindex>`, contentType: 'application/xml' });
    };
    // 200 at most are read: the index, and the first 199 it lists.
    for (let i = 0; i < 215; i++) sitemap({ [`p${i}/`]: null }, `s${i}.xml`);
    index(0, 1);
    await readSitePages(m, site, { send: 'none' });
    await turn(false);
    index(0, 215);
    await turn(true);
    expect(await read()).toEqual([]);
    expect(known(t, site).filter((url) => /\/p\d+\/$/.test(url))).toHaveLength(199);
    // Its first ones go, and others come within reach, though not all.
    sitemap({ 'p201/': null, 'new-201/': at(0) }, 's201.xml');
    index(5, 215);
    expect(await read()).toEqual(['new-201/ changed']);
    sitemap({ 'p20/': null, 'new-20/': null }, 's20.xml');
    index(12, 215);
    expect(await read()).toEqual(['new-20/ changed']);
    index(20, 215);
    expect((await read()).filter((page) => !page.endsWith(' removed'))).toEqual([]);
    // All of them are read now, so one it lists since is new.
    index(20, 216);
    sitemap({ 'p215/': null }, 's215.xml');
    expect(await read()).toEqual(['p215/ changed']);
  });

  it('takes a sitemap with a mistake in it, which is there every time, as read too', async () => {
    const { net, B, task, before, sitemap, turn, waiting } = await setUp('php', 'Marketing');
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
    expect(await read({ ...before, 'off/': null, 'new/': null })).toEqual(['new/ changed']);
  });
});

describe('Marketing: robots.txt, which names the sitemaps', () => {
  /** A PHP site with a page in each of two sitemaps, both named, and another sitemap at a usual address. `read`: what one queues. */
  const setUp = async () => {
    const t = await marketingPanel();
    const B = 'https://shop.example.com/';
    const site = addSite(t.world, 'shop', ['shop.example.com'], { app: 'php' });
    t.m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    const lists = (file: string, ...pages: string[]) => t.net.sitemap(`${B}${file}`, pages.map((page) => `${B}${page}`));
    lists('posts.xml', 'post/', 'goes/');
    lists('pages.xml', 'page/');
    lists('sitemap.xml', 'page/');
    const robots = { body: `Sitemap: ${B}posts.xml\nSitemap: ${B}pages.xml\n`, contentType: 'text/plain' };
    const read = async (answer: object = robots) => {
      t.net.pages.set(`${B}robots.txt`, answer);
      await readSitePages(t.m, site, { send: 'changes' });
      const list = t.world.db.select().from(mktQueue).all().map((q) => `${q.url.slice(B.length)} ${q.kind}`).sort();
      t.world.db.delete(mktQueue).run();
      return list;
    };
    expect(await read()).toEqual(['goes/ changed', 'page/ changed', 'post/ changed']);
    return { ...t, B, site, lists, read };
  };

  it.each([
    ['is not found', { status: 404 }],
    ['is a page', { body: '<html><head><title>Back soon</title></head></html>' }],
  ])('%s for once: the pages of the sitemaps it named are not gone for that', async (_what, answer) => {
    const t = await setUp();
    const { B, site, lists, read } = t;
    // Nor when it does not answer the next time: they are read where it named them.
    for (const silent of [answer, { status: 503 }]) {
      expect(await read(silent)).toEqual([]);
      expect(known(t, site)).toEqual(paths(B, 'goes/', 'page/', 'post/'));
    }
    lists('posts.xml', 'post/');
    expect(await read()).toEqual(['goes/ removed']);
    // They are once it stays that way.
    expect(await read(answer)).toEqual([]);
    expect(await read(answer)).toEqual(['post/ removed']);
  });

  it.each([
    ['and keeps the old one', ['new.example.com', 'old.example.com']],
    ['and leaves the old one', ['new.example.com']],
  ])('is not there, and the site moves to another domain %s: its pages are those at the new one', async (_what, domains) => {
    const t = await marketingPanel();
    const site = addSite(t.world, 'moves', ['old.example.com'], { app: 'php' });
    for (const host of ['old', 'new']) t.net.sitemap(`https://${host}.example.com/sitemap.xml`, [`https://${host}.example.com/page/`]);
    // Twice, so it is sure which its sitemaps are.
    for (let i = 0; i < 2; i++) await readSitePages(t.m, site, { send: 'none' });
    expect(known(t, site)).toEqual(['https://old.example.com/page/']);
    t.world.db.update(sites).set({ domains: JSON.stringify(domains) }).run();
    await readSitePages(t.m, site, { send: 'none' });
    expect(known(t, site)).toEqual(['https://new.example.com/page/']);
  });

  it('is not found for once, and another sitemap lists others: that those go again is no loss', async () => {
    const { mail, lists, read } = await setUp();
    const some = (name: string, n: number) => Array.from({ length: n }, (_, i) => `${name}-${i}/`);
    lists('posts.xml', ...some('post', 30));
    lists('sitemap.xml', ...some('old', 30));
    for (const answer of [undefined, { status: 404 }, undefined]) await read(answer);
    expect(mail).toEqual([]);
    lists('posts.xml', ...some('post', 10));
    await read();
    expect(mail.map((x) => x.subject)).toEqual([expect.stringContaining('the sitemap lost pages')]);
  });

  it.each([
    ['before it', ['pages.xml', 'posts.xml']],
    ['after it', ['posts.xml', 'pages.xml']],
  ])('names one that leads to another, %s: its own pages are gone once it does so twice', async (_where, files) => {
    const t = await setUp();
    const { net, B, site, lists } = t;
    const read = () => t.read({ body: files.map((file) => `Sitemap: ${B}${file}\n`).join(''), contentType: 'text/plain' });
    const pages = net.pages.get(`${B}pages.xml`)!;
    const leads = { status: 302, location: `${B}posts.xml` };
    for (const answer of [leads, pages, leads]) {
      net.pages.set(`${B}pages.xml`, answer);
      expect(await read()).toEqual([]);
      expect(known(t, site)).toEqual(paths(B, 'goes/', 'page/', 'post/'));
    }
    expect(await read()).toEqual(['page/ removed']);
    // From here on they are one sitemap, with two addresses.
    lists('posts.xml', 'post/');
    expect(await read()).toEqual(['goes/ removed']);
  });
});

describe('Marketing: one of the sitemaps did not answer the set-up', () => {
  const B = 'https://example.com/';
  const silences = [
    ['does not answer', { status: 503 }],
    ['is not found', { status: 404 }],
    ['is a page', { body: '<html><head><title>Back soon</title></head></html>' }],
  ] as const;

  /** A WordPress site, set up, whose robots.txt names these. `read`: what one queues. */
  const setUp = async (...names: string[]) => {
    const t = await marketingPanel();
    const site = addSite(t.world, 'acme', ['example.com']);
    t.m.update(site.id, { setUpAt: 1, indexNowKey: KEY });
    const lists = (file: string, ...pages: string[]) => t.net.sitemap(`${B}${file}`, paths(B, ...pages));
    const named = { body: names.map((file) => `Sitemap: ${B}${file}\n`).join(''), contentType: 'text/plain' };
    t.net.pages.set(`${B}robots.txt`, named);
    const read = async () => {
      await t.task('marketing-sitemaps', 'manual');
      const list = queued(t, site).map((url) => url.slice(B.length));
      t.world.db.delete(mktQueue).run();
      return list;
    };
    return { ...t, site, lists, named, read };
  };

  it.each(silences.flatMap(([what, answer]) => [0, 2].map((more) => [what, more, answer] as const)))(
    'as the robots.txt that names it %s, and at the next %i reads: its pages go with the read that finds them, for a WordPress site too',
    async (_what, more, answer) => {
      const { net, m, site, lists, named, read } = await setUp('sitemap.xml', 'shop.xml');
      net.pages.set(`${B}robots.txt`, answer);
      // One of the two is at a usual address: it is found all the same.
      lists('sitemap.xml', 'post/');
      lists('shop.xml', 'shop/');
      expect(await readSitePages(m, site, { send: 'none' })).toMatchObject({ pages: 1, error: null });
      for (let i = 0; i < more; i++) expect(await read()).toEqual([]);
      net.pages.set(`${B}robots.txt`, named);
      expect(await read()).toEqual(['shop/']);
      // From then on WordPress says itself what is new.
      lists('shop.xml', 'shop/', 'shop-2/');
      expect(await read()).toEqual([]);
    },
  );

  it.each(silences)('and another is read for a while, as the robots.txt %s: its pages go with the read that finds them', async (_what, answer) => {
    const { net, m, site, lists, named, read } = await setUp('posts.xml', 'shop.xml');
    lists('posts.xml', 'post/');
    lists('shop.xml', 'shop/');
    lists('sitemap.xml', 'post/');
    net.failing.set(`${B}shop.xml`, 1);
    expect(await readSitePages(m, site, { send: 'none' })).toMatchObject({ pages: 1, error: `${B}shop.xml: timed out` });
    // Where it named them, or at the usual address: nothing says any more that one did not answer.
    net.pages.set(`${B}robots.txt`, answer);
    net.failing.set(`${B}shop.xml`, 3);
    for (let i = 0; i < 3; i++) expect(await read()).toEqual([]);
    net.failing.delete(`${B}shop.xml`);
    net.pages.set(`${B}robots.txt`, named);
    expect(await read()).toEqual(['shop/']);
  });

  it('as it was empty then: its pages go with the read that finds some', async () => {
    const { m, site, lists, read } = await setUp('posts.xml', 'shop.xml');
    lists('posts.xml', 'post/');
    lists('shop.xml');
    expect(await readSitePages(m, site, { send: 'none' })).toMatchObject({ pages: 1, error: null });
    for (let i = 0; i < 2; i++) expect(await read()).toEqual([]);
    lists('shop.xml', 'shop/');
    expect(await read()).toEqual(['shop/']);
    lists('shop.xml', 'shop/', 'next/');
    expect(await read()).toEqual([]);
  });

  it('has its pages sent with the read that finds them, for a WordPress site too', async () => {
    const { net, m, site, lists, read } = await setUp('posts.xml', 'pages.xml');
    lists('posts.xml', 'post-1/');
    lists('pages.xml', 'page-1/');
    net.failing.set(`${B}pages.xml`, 2);
    expect(await readSitePages(m, site, { send: 'none' })).toMatchObject({ pages: 1, error: `${B}pages.xml: timed out` });
    // What is new in the other one WordPress says, and it went by then.
    lists('posts.xml', 'post-1/', 'post-2/');
    m.queue(site, [`${B}post-2/`], 'changed');
    expect(await m.sendQueued()).toMatchObject({ urls: 1, failed: 0 });
    expect(await read()).toEqual([]);
    expect(await read()).toEqual(['page-1/']);
    // So it is in this one from here on, also after it failed once more.
    lists('pages.xml', 'page-1/', 'page-2/');
    net.failing.set(`${B}pages.xml`, 1);
    for (let i = 0; i < 2; i++) expect(await read()).toEqual([]);
  });

  it.each([
    ['a sitemap', 'urlset', 'url'],
    ['the index', 'sitemapindex', 'sitemap'],
  ])('to its end, as there are two mistakes in %s: what comes after each goes once that is put right', async (_where, root, item) => {
    const { net, m, site, lists, read } = await setUp('sitemap.xml');
    const lines = (...names: string[]) => {
      const locs = names.map((name) => (name === '!' ? '&nope;' : `${B}${name}`)).map((loc) => `<${item}><loc>${loc}</loc></${item}>`);
      net.pages.set(`${B}sitemap.xml`, { body: `<${root} xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${locs.join('')}</${root}>`, contentType: 'application/xml' });
    };
    // The pages themselves, or a sitemap of each.
    for (const name of ['a', 'b', 'c']) lists(name, `${name}/`);
    const end = root === 'urlset' ? '/' : '';
    const [a, b, c] = ['a', 'b', 'c'].map((name) => `${name}${end}`) as [string, string, string];
    lines(a, '!', b, '!', c);
    expect(await readSitePages(m, site, { send: 'none' })).toMatchObject({ pages: 1 });
    expect(await read()).toEqual([]);
    lines(a, b, '!', c);
    expect(await read()).toEqual(['b/']);
    lines(a, b, c);
    expect(await read()).toEqual(['c/']);
  });

  it('as robots.txt named a wrong one: its pages go once that is put right', async () => {
    const { net, m, site, lists, read } = await setUp('wrong.xml');
    lists('sitemap.xml', 'post/', 'page/');
    expect(await readSitePages(m, site, { send: 'none' })).toMatchObject({ pages: 0 });
    expect(await read()).toEqual([]);
    net.pages.set(`${B}robots.txt`, { body: `Sitemap: ${B}sitemap.xml\n`, contentType: 'text/plain' });
    expect(await read()).toEqual(['page/', 'post/']);
  });

  it('and the index lists it by another name by the time it does: its pages go all the same', async () => {
    const { net, m, site, lists, read } = await setUp('index.xml');
    const index = (...files: string[]) =>
      net.pages.set(`${B}index.xml`, { body: `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${files.map((file) => `<sitemap><loc>${B}${file}</loc></sitemap>`).join('')}</sitemapindex>`, contentType: 'application/xml' });
    lists('posts.xml', 'post/');
    index('posts.xml', 'pages-1.xml');
    expect(await readSitePages(m, site, { send: 'none' })).toMatchObject({ pages: 1 });
    expect(await read()).toEqual([]);
    lists('pages-2.xml', 'page/');
    index('posts.xml', 'pages-2.xml');
    expect(await read()).toEqual(['page/']);
  });

  it('and WordPress said that a page is new, which went out: that one does not go a second time', async () => {
    const { net, m, site, lists, read } = await setUp('posts.xml', 'pages.xml');
    lists('posts.xml', 'post/');
    lists('pages.xml', 'page/', 'said/');
    net.failing.set(`${B}pages.xml`, 1);
    await readSitePages(m, site, { send: 'none' });
    m.queue(site, [`${B}said/`], 'changed');
    expect(await m.sendQueued()).toMatchObject({ urls: 1, failed: 0 });
    expect(await read()).toEqual(['page/']);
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

describe('Marketing: a site that lists other pages at every read, more than are read', () => {
  it('has as many kept of those not listed any more as a read may find, the oldest: a hacked site does so', async () => {
    const t = await marketingPanel();
    const site = addSite(t.world, 'acme', ['example.com']);
    const base = 'https://example.com/';
    const read = async (name: string) => {
      await new Promise((r) => setTimeout(r, 2));
      t.net.sitemap(`${base}sitemap.xml`, paths(base, `${name}1/`, `${name}2/`, `${name}3/`), { robots: true });
      await readSitePages(t.m, site, { send: 'none' });
      return known(t, site).map((url) => url.slice(base.length));
    };
    await withPages(2, async () => {
      expect(await read('own')).toEqual(['own1/', 'own2/']);
      expect(await read('b')).toEqual(['b1/', 'b2/', 'own1/', 'own2/']);
      expect(await read('c')).toEqual(['c1/', 'c2/', 'own1/', 'own2/']);
    });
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

  it('its own sitemap is not found, and does not answer the next time: a leftover one does not take its place', async () => {
    const t = await marketingPanel();
    const site = addSite(t.world, 'app', ['app.example.com'], { app: 'php' });
    t.net.sitemap(`${B}sitemap_index.xml`, many('', 200));
    t.net.sitemap(`${B}sitemap.xml`, many('', 2));
    const before = await setUp(t, site);
    const own = t.net.pages.get(`${B}sitemap_index.xml`)!;
    for (const answer of [{ status: 404 }, { status: 503 }, own]) {
      t.net.pages.set(`${B}sitemap_index.xml`, answer);
      await readSitePages(t.m, site, { send: 'changes' });
      untouched(t, site, before);
      expect(JSON.parse(t.m.row(site.id)!.sitemaps!)).toEqual([`${B}sitemap_index.xml`]);
    }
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
    // Nor when it is not found, and does not answer the next time.
    for (const status of [404, 503]) {
      t.net.pages.set(`${home}wp-sitemap.xml`, { status });
      await t.task('marketing-sitemaps', 'manual');
      untouched(t, site, before);
    }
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
