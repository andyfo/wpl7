/**
 * Marketing beyond Search Console (searchConsole.ts): two sites set up, with what the module keeps
 * of them - pages sent, checks, Google's other numbers, followed searches, the pages in Google,
 * Bing's numbers and links, speed, the top pages, AI questions - and Bing itself (test/bingFake.ts)
 * for what the Bing view asks it live. No key here is real.
 */
import { pacificDay, addDays } from '../../src/modules/marketing/google/searchConsole.js';
import {
  mktAiPrompts,
  mktAiRuns,
  mktBacklinks,
  mktBingDaily,
  mktGoogleDaily,
  mktIndexDaily,
  mktMarks,
  mktPages,
  mktSends,
  mktSites,
  mktSpeed,
  mktTracked,
  mktTrackedDaily,
  mktVerifications,
  mktWatch,
} from '../../src/modules/marketing/schema.js';
import type { WatchSnapshotDto } from '../../shared/marketing/types.js';
import { FAKE_BING_KEY, FakeBing } from '../../test/bingFake.js';
import type { TestWorld } from '../../test/helpers.js';
import { DAY, HOUR, MINUTE, ago } from './clock.js';
import { ADMIN_USER, rng, seedOf } from './data.js';
import { siteIds } from './sites.js';

/** Bing for the demo (world.ts hands it the panel's calls to ssl.bing.com). */
export const demoBing = new FakeBing();

const BAKERY = 'https://northwindbakery.example';
const PRESS = 'https://pixelpress.example';

const MARKS_RANKING = {
  at: ago(3 * HOUR),
  list: [
    { id: 'demo-core-2026-08', begin: ago(52 * DAY), end: ago(36 * DAY), title: 'August 2026 core update', url: 'https://status.search.google.com/incidents/demo-core' },
    { id: 'demo-spam-2026-09', begin: ago(21 * DAY), end: ago(19 * DAY), title: 'September 2026 spam update', url: 'https://status.search.google.com/incidents/demo-spam' },
  ],
};

/** The fake keys its maps by the site's address as Bing compares them: lower case, no trailing slash. */
function seedBing(): void {
  demoBing.addSite(`${BAKERY}/`, true);
  const today = pacificDay(Date.now());
  demoBing.queries.set(BAKERY, [
    ['northwind bakery', 31, 410, 1.4],
    ['sourdough starter guide', 12, 380, 4.2],
    ['bakery near me', 7, 520, 8.9],
    ['custom birthday cakes', 5, 210, 6.1],
    ['croissant order online', 3, 96, 5.5],
  ].map(([key, clicks, impressions, position]) => ({ key: key as string, day: today, clicks: clicks as number, impressions: impressions as number, position: position as number })));
  demoBing.feeds.set(BAKERY, [
    { url: `${BAKERY}/wp-sitemap.xml`, type: 'Sitemap', status: 'Success', submitted: ago(41 * DAY), lastCrawled: ago(2 * DAY), urlCount: 46 },
  ]);
  demoBing.crawlIssues.set(BAKERY, [{ url: `${BAKERY}/old-menu/`, httpCode: 404, issues: 4, inLinks: 2 }]);
  demoBing.linkCounts.set(BAKERY, [
    { url: `${BAKERY}/blog/sourdough-starter-guide/`, count: 38 },
    { url: `${BAKERY}/`, count: 21 },
    { url: `${BAKERY}/cakes/`, count: 6 },
  ]);
}

export function seedMarketing(world: TestWorld): void {
  const db = world.core.db;
  const settings = world.core.settings;
  const bakery = siteIds.get('northwind-bakery')!;
  const press = siteIds.get('pixel-press')!;
  const today = pacificDay(Date.now());
  const day = (back: number) => addDays(today, -back);
  const random = rng(seedOf('marketing'));

  // Settings -> Marketing: Bing and Google keys saved, ChatGPT and Perplexity for the AI questions.
  settings.setRaw('marketing.key.bing', FAKE_BING_KEY);
  settings.setRaw('marketing.key.google', 'demo-google-api-key-not-real');
  settings.setRaw('marketing.key.openai', 'demo-openai-key-not-real');
  settings.setRaw('marketing.key.perplexity', 'demo-perplexity-key-not-real');
  settings.setRaw('marketing.rankingUpdates', MARKS_RANKING);
  seedBing();

  const checks = (extra: { id: string; state: string; title: string; detail: string | null }[] = []) =>
    JSON.stringify([
      { id: 'robots-search', state: 'ok', title: 'Search engines may crawl the site', detail: null },
      { id: 'robots-ai-search', state: 'ok', title: 'AI assistants may read the site for their answers', detail: null },
      { id: 'robots-training', state: 'info', title: 'AI companies may train on the site', detail: null },
      { id: 'home', state: 'ok', title: 'Home page can be indexed', detail: null },
      { id: 'sitemap', state: 'ok', title: 'Sitemap lists 46 pages', detail: null },
      { id: 'indexnow', state: 'ok', title: 'IndexNow can read its key file', detail: null },
      { id: 'bing', state: 'ok', title: 'In Bing Webmaster Tools', detail: null },
      { id: 'google', state: 'ok', title: 'In Google Search Console', detail: null },
      { id: 'safe-browsing', state: 'ok', title: "Not on Google's lists of unsafe sites", detail: null },
      ...extra,
    ]);

  db.insert(mktSites)
    .values([
      {
        siteId: bakery,
        setUpAt: ago(41 * DAY),
        setUpBy: ADMIN_USER,
        notify: true,
        indexNowKey: '5f1d0e7a9b3c4d2e8f6a1b0c9d8e7f60',
        bingSite: `${BAKERY}/`,
        bingVerified: true,
        sitemaps: JSON.stringify([`${BAKERY}/wp-sitemap.xml`]),
        sitemapsReadAt: ago(5 * HOUR),
        checks: checks(),
        checkedAt: ago(4 * HOUR),
        bingSyncedAt: ago(3 * HOUR),
        linksReadAt: ago(2 * DAY),
        aiAskedAt: ago(3 * DAY),
        watchedAt: ago(6 * HOUR),
      },
      {
        siteId: press,
        setUpAt: ago(30 * DAY),
        setUpBy: null,
        notify: true,
        indexNowKey: '0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d',
        sitemaps: JSON.stringify([`${PRESS}/sitemap_index.xml`]),
        sitemapsReadAt: ago(2 * HOUR),
        checks: checks([
          {
            id: 'sitemap',
            state: 'warn',
            title: '12 pages in the sitemap use http',
            detail: 'Their addresses should start with https.',
          },
        ]).replace('{"id":"sitemap","state":"ok","title":"Sitemap lists 46 pages","detail":null},', ''),
        checkedAt: ago(7 * HOUR),
        watchedAt: ago(9 * HOUR),
      },
    ])
    .run();

  // What went out.
  const sends: (typeof mktSends.$inferInsert)[] = [
    { siteId: bakery, service: 'indexnow', at: ago(41 * DAY), urls: 46, ok: true, status: 200, message: null, sample: `${BAKERY}/` },
    { siteId: bakery, service: 'google-sitemap', at: ago(41 * DAY), urls: 1, ok: true, status: 200, message: null, sample: `${BAKERY}/wp-sitemap.xml` },
    { siteId: bakery, service: 'indexnow', at: ago(9 * DAY), urls: 1, ok: true, status: 202, message: null, sample: `${BAKERY}/blog/autumn-loaves/` },
    { siteId: bakery, service: 'websub', at: ago(9 * DAY), urls: 2, ok: true, status: 204, message: null, sample: `${BAKERY}/feed/` },
    { siteId: bakery, service: 'indexnow', at: ago(2 * DAY + 3 * HOUR), urls: 1, ok: false, status: 429, message: 'IndexNow: too many requests. Tried again later.', sample: `${BAKERY}/menu/` },
    { siteId: bakery, service: 'indexnow', at: ago(2 * DAY + 2 * HOUR), urls: 2, ok: true, status: 200, message: null, sample: `${BAKERY}/menu/` },
    { siteId: press, service: 'indexnow', at: ago(30 * DAY), urls: 312, ok: true, status: 200, message: null, sample: `${PRESS}/` },
    { siteId: press, service: 'indexnow', at: ago(3 * HOUR), urls: 1, ok: true, status: 200, message: null, sample: `${PRESS}/2026/10/04/the-quiet-return-of-film-cameras/` },
  ];
  db.insert(mktSends).values(sends).run();

  // Google's other numbers: AI answers, images, video, news, Discover, branded and not, for 16 months.
  const kinds: [string, number, number][] = [
    ['ai', 0.05, 0.11],
    ['image', 0.02, 0.4],
    ['video', 0.004, 0.02],
    ['discover', 0.03, 0.05],
    ['branded', 0.38, 0.12],
    ['nonBranded', 0.62, 0.88],
  ];
  db.transaction((tx) => {
    for (let back = 486; back >= 1; back--) {
      const growth = 0.35 + 0.65 * ((486 - back) / 486);
      const clicksDay = 96 * growth;
      for (const [kind, clickShare, impShare] of kinds) {
        // AI answers only since Google counted them.
        if (kind === 'ai' && back > 200) continue;
        const clicks = Math.round(clicksDay * clickShare * (0.7 + 0.6 * random()));
        const impressions = Math.round((clicksDay / 0.041) * impShare * (0.7 + 0.6 * random()));
        tx.insert(mktGoogleDaily).values({ siteId: bakery, day: day(back), kind, clicks, impressions }).run();
      }
    }
  });

  // Followed searches.
  const followed: [string, number, number][] = [
    ['sourdough starter guide', 6.8, 4.1],
    ['custom birthday cakes', 12.5, 9.2],
    ['bakery near me', 15.1, 14.6],
  ];
  db.transaction((tx) => {
    for (const [query, from, to] of followed) {
      tx.insert(mktTracked).values({ siteId: bakery, query, addedAt: ago(40 * DAY) }).run();
      for (let back = 120; back >= 1; back--) {
        const position = Math.round((to + (from - to) * (back / 120) + (random() - 0.5)) * 10) / 10;
        const impressions = Math.round(40 + 30 * random());
        tx.insert(mktTrackedDaily).values({ siteId: bakery, query, day: day(back), clicks: Math.round(impressions * (position < 5 ? 0.12 : 0.03)), impressions, position }).run();
      }
    }
  });

  // The sitemap's pages, and what Google's URL Inspection said of each.
  const paths = ['/', '/menu/', '/cakes/', '/order-online/', '/wholesale/', '/visit/', '/our-story/', '/careers/', '/contact/', '/blog/'];
  for (let i = 1; i <= 36; i++) paths.push(`/blog/post-${i}/`);
  const states = paths.map((p, i) => (i < 38 ? 'indexed' : i < 42 ? 'not-indexed' : i < 44 ? 'unknown' : null));
  db.transaction((tx) => {
    paths.forEach((p, i) => {
      const state = states[i]!;
      tx.insert(mktPages)
        .values({
          siteId: bakery,
          url: `${BAKERY}${p}`,
          lastmod: new Date(ago((i + 2) * DAY)).toISOString(),
          firstSeenAt: ago(41 * DAY),
          sentAt: ago(41 * DAY),
          indexState: state,
          indexDetail: state === 'indexed' ? 'Submitted and indexed' : state === 'not-indexed' ? 'Crawled - currently not indexed' : state === 'unknown' ? 'URL is unknown to Google' : null,
          indexInfo: state
            ? JSON.stringify({
                fetch: state === 'unknown' ? null : 'SUCCESSFUL',
                robots: 'ALLOWED',
                indexing: 'INDEXING_ALLOWED',
                googleCanonical: state === 'indexed' ? `${BAKERY}${p}` : null,
                userCanonical: `${BAKERY}${p}`,
                link: null,
              })
            : null,
          lastCrawlAt: state && state !== 'unknown' ? ago((i % 9) * DAY + 4 * HOUR) : null,
          inspectedAt: state ? ago((i % 5) * DAY + HOUR) : null,
        })
        .run();
    });
    for (let back = 30; back >= 0; back--) {
      const indexed = Math.min(38, 20 + Math.round((30 - back) * 0.7));
      tx.insert(mktIndexDaily).values({ siteId: bakery, day: day(back), indexed, notIndexed: 4, unchecked: Math.max(2, 46 - indexed - 6) }).run();
    }
  });

  // Bing's numbers and the links it knows.
  db.transaction((tx) => {
    for (let back = 90; back >= 1; back--) {
      const clicks = Math.round(9 * (0.6 + 0.8 * random()));
      tx.insert(mktBingDaily)
        .values({ siteId: bakery, day: day(back), clicks, impressions: Math.round(clicks * 38 * (0.8 + 0.4 * random())), inIndex: 41, crawled: Math.round(12 * random()), crawlErrors: back === 12 ? 3 : 0, blocked: 0 })
        .run();
    }
    const links: [string, string, string, number][] = [
      ['https://cityguide.example/best-bakeries/', '/', 'Northwind Bakery', 3],
      ['https://breadforum.example/threads/starters/', '/blog/sourdough-starter-guide/', 'this guide', 1],
      ['https://weddings.example/vendors/cakes/', '/cakes/', 'cakes', 40],
      ['https://localnews.example/food/autumn/', '/', 'the bakery on Main Street', 70],
    ];
    for (const [source, path, anchor, firstDays] of links) {
      tx.insert(mktBacklinks)
        .values({ siteId: bakery, target: `${BAKERY}${path}`, source, anchor, firstSeenAt: ago(firstDays * DAY), lastSeenAt: source.includes('localnews') ? ago(16 * DAY) : ago(2 * DAY) })
        .run();
    }
  });

  // Speed: Chrome's users over 28 days and 25 weeks, and Google's last test.
  const field = (formFactor: 'PHONE' | 'DESKTOP', lcp: number, inp: number, cls: number) => ({
    formFactor,
    period: { from: day(30), to: day(2) },
    metrics: {
      lcp: { p75: lcp, good: 0.71, poor: 0.08 },
      inp: { p75: inp, good: 0.83, poor: 0.04 },
      cls: { p75: cls, good: 0.9, poor: 0.03 },
      fcp: { p75: lcp * 0.62, good: 0.77, poor: 0.06 },
      ttfb: { p75: 690, good: 0.79, poor: 0.05 },
    },
    rating: lcp > 2500 ? 'needs-improvement' : 'good',
  });
  const periods = Array.from({ length: 25 }, (_, i) => ({
    from: day((25 - i) * 7 + 28),
    to: day((25 - i) * 7),
    p75: { lcp: Math.round(3400 - i * 28 + 120 * random()), inp: Math.round(240 - i * 2 + 10 * random()), cls: Math.round((0.12 - i * 0.002) * 100) / 100 },
  }));
  db.insert(mktSpeed)
    .values({
      siteId: bakery,
      field: JSON.stringify({ phone: field('PHONE', 2700, 170, 0.06), desktop: field('DESKTOP', 1600, 90, 0.02) }),
      fieldAt: ago(5 * HOUR),
      history: JSON.stringify({ phone: { formFactor: 'PHONE', periods }, desktop: null }),
      historyAt: ago(2 * DAY),
      lab: JSON.stringify({
        mobile: {
          url: `${BAKERY}/`,
          strategy: 'mobile',
          fetchedAt: ago(26 * HOUR),
          performance: 78,
          lab: { lcp: 3100, cls: 0.05, tbt: 180, fcp: 1700, si: 3300 },
          agentic: {
            score: 71,
            audits: [
              { id: 'agentic-accessible-names', title: 'Buttons and links have names', passed: true },
              { id: 'agentic-form-labels', title: 'Form fields have labels', passed: false },
              { id: 'agentic-llms-txt', title: 'The site has an llms.txt', passed: false },
            ],
          },
          warnings: [],
        },
        desktop: {
          url: `${BAKERY}/`,
          strategy: 'desktop',
          fetchedAt: ago(26 * HOUR),
          performance: 94,
          lab: { lcp: 1200, cls: 0.01, tbt: 30, fcp: 600, si: 1100 },
          agentic: null,
          warnings: [],
        },
      }),
      labAt: ago(26 * HOUR),
    })
    .run();

  // The top pages, one of them changed by the last update.
  const snap = (title: string, extra: Partial<WatchSnapshotDto> = {}) =>
    JSON.stringify({
      status: 200,
      location: null,
      noindex: false,
      canonical: null,
      title,
      description: `${title}: fresh bread and pastries, baked every morning.`,
      ogTitle: title,
      ogImage: `${BAKERY}/wp-content/uploads/share.jpg`,
      ogImageOk: true,
      type: 'text/html',
      error: null,
      ...extra,
    } satisfies WatchSnapshotDto);
  const top: [string, string][] = [
    ['/', 'Northwind Bakery – Bread, cakes and coffee'],
    ['/blog/sourdough-starter-guide/', 'A sourdough starter guide – Northwind Bakery'],
    ['/menu/', 'Menu – Northwind Bakery'],
    ['/cakes/', 'Custom cakes – Northwind Bakery'],
    ['/order-online/', 'Order online – Northwind Bakery'],
    ['/visit/', 'Visit us – Northwind Bakery'],
  ];
  db.transaction((tx) => {
    for (const [path, title] of top) {
      const url = `${BAKERY}${path}`;
      const broken = path === '/order-online/';
      tx.insert(mktWatch)
        .values({
          siteId: bakery,
          url,
          snapshot: broken ? snap(title, { canonical: `${BAKERY}/shop/`, description: null }) : snap(title, { canonical: url }),
          previous: broken ? snap(title, { canonical: url }) : null,
          checkedAt: ago(6 * HOUR),
          problem: null,
        })
        .run();
    }
  });

  db.insert(mktVerifications)
    .values({ siteId: bakery, method: 'meta', name: 'yandex-verification', value: '4f8c2a19be03d7e5', label: 'Yandex', createdAt: ago(20 * DAY), placedAt: ago(20 * DAY) })
    .run();

  // AI questions, asked weekly for twelve weeks.
  const prompts: [string, number][] = [
    ['best bakery in Northwind for sourdough', 0.7],
    ['where to order a custom birthday cake nearby', 0.3],
  ];
  for (const [prompt, rate] of prompts) {
    const promptId = db.insert(mktAiPrompts).values({ siteId: bakery, prompt, createdAt: ago(90 * DAY) }).returning().get().id;
    db.transaction((tx) => {
      for (let week = 12; week >= 1; week--) {
        for (const provider of ['openai', 'perplexity']) {
          const cited = random() < rate;
          tx.insert(mktAiRuns)
            .values({
              promptId,
              siteId: bakery,
              provider,
              model: provider === 'openai' ? 'gpt-5-mini' : 'sonar',
              askedAt: ago(week * 7 * DAY - 3 * DAY + (provider === 'openai' ? 0 : 2 * MINUTE)),
              cited,
              position: cited ? 1 + Math.floor(random() * 3) : null,
              mentioned: cited || random() < 0.3,
              links: JSON.stringify(cited ? [`${BAKERY}/`] : []),
              others: JSON.stringify(['cityguide.example', 'breadforum.example', 'yelp.example'].slice(0, cited ? 2 : 3)),
              error: null,
              cost: provider === 'openai' ? 0.012 : 0.006,
            })
            .run();
        }
      }
    });
  }

  // What happened to the site, for the charts' marks.
  db.insert(mktMarks)
    .values([
      { siteId: bakery, kind: 'update', at: ago(64 * DAY), label: 'WordPress updated' },
      { siteId: bakery, kind: 'outage', at: ago(27 * DAY + 3 * HOUR), until: ago(27 * DAY + HOUR), label: 'Down' },
      { siteId: bakery, kind: 'update', at: ago(6 * DAY), label: '3 WordPress updates' },
    ])
    .run();
}
