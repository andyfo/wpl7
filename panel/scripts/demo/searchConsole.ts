/**
 * Google Search Console: a connected Google account, two sites linked to a property with sixteen
 * months of daily numbers, and Google itself (test/googleFake.ts) for what the tab asks it live:
 * the top searches and pages, the sitemaps, the properties that cover a site not linked yet.
 */
import { siteSearchConsole, siteSearchDaily } from '../../src/modules/marketing/schema.js';
import { addDays, pacificDay } from '../../src/modules/marketing/google/searchConsole.js';
import { FAKE_CLIENT_ID, FAKE_CLIENT_SECRET, FakeGoogle, type FakeRow } from '../../test/googleFake.js';
import type { TestWorld } from '../../test/helpers.js';
import { DAY, HOUR, ago } from './clock.js';
import { ADMIN_EMAIL, ADMIN_USER, rng, seedOf } from './data.js';
import { siteIds } from './sites.js';

/** What makeWorld hands the panel as Google (world.ts). */
export const demoGoogle = new FakeGoogle();

const REFRESH = 'demo-refresh-token';

interface Linked {
  slug: string;
  property: string;
  /** Clicks on an ordinary day now; a year and a half ago it was a third of that. */
  clicks: number;
  ctr: number;
  position: number;
  queries: [string, number][];
  pages: string[];
}

const LINKED: Linked[] = [
  {
    slug: 'northwind-bakery',
    property: 'sc-domain:northwindbakery.example',
    clicks: 96,
    ctr: 0.041,
    position: 11.8,
    queries: [
      ['northwind bakery', 0.3],
      ['sourdough starter guide', 0.12],
      ['bakery near me', 0.09],
      ['custom birthday cakes', 0.07],
      ['northwind bakery menu', 0.06],
      ['wholesale bread supplier', 0.04],
      ['how to feed a sourdough starter', 0.04],
      ['croissant order online', 0.03],
      ['gluten free bakery', 0.02],
      ['northwind bakery careers', 0.01],
    ],
    pages: ['/', '/blog/sourdough-starter-guide/', '/menu/', '/cakes/', '/order-online/', '/wholesale/', '/visit/', '/our-story/', '/careers/', '/contact/'],
  },
  {
    slug: 'pixel-press',
    property: 'https://pixelpress.example/',
    clicks: 640,
    ctr: 0.032,
    position: 14.2,
    queries: [
      ['pixel press magazine', 0.18],
      ['film cameras 2026', 0.09],
      ['type foundry', 0.07],
      ['designer desk setups', 0.05],
      ['print magazine design', 0.04],
      ['best film camera for beginners', 0.04],
      ['typography magazine', 0.03],
      ['pixel press review', 0.03],
      ['analog photography revival', 0.02],
      ['magazine layout ideas', 0.02],
    ],
    pages: [
      '/',
      '/2026/10/04/the-quiet-return-of-film-cameras/',
      '/2026/10/02/inside-a-type-foundry/',
      '/reviews/',
      '/2026/09/29/ten-desks-ten-designers/',
      '/2026/09/26/the-print-issue/',
      '/newsletter/',
      '/about/',
      '/advertise/',
      '/contact/',
    ],
  },
];

/** Sixteen months of days: growing slowly, quieter at weekends, with Google's last days still coming in. */
function days(site: Linked): FakeRow[] {
  const random = rng(seedOf(`search-${site.slug}`));
  const today = pacificDay(Date.now());
  const rows: FakeRow[] = [];
  const span = 486;
  // Google's newest day is yesterday: `dataState: 'all'` gives the days it has not made final too.
  for (let back = span; back >= 1; back--) {
    const day = addDays(today, -back);
    const growth = 0.35 + 0.65 * ((span - back) / span);
    const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
    const weekend = weekday === 0 || weekday === 6 ? 0.72 : 1;
    const clicks = Math.max(0, Math.round(site.clicks * growth * weekend * (0.8 + 0.4 * random())));
    const ctr = site.ctr * (0.85 + 0.3 * random());
    const impressions = Math.max(clicks, Math.round(clicks / ctr));
    const position = Math.round((site.position + 2.4 * (1 - growth) + (random() - 0.5)) * 10) / 10;
    rows.push({ keys: [day], clicks, impressions, ctr: impressions ? clicks / impressions : 0, position });
  }
  return rows;
}

function top(site: Linked, rows: FakeRow[]): { query: FakeRow[]; page: FakeRow[] } {
  const last28 = rows.slice(-28);
  const clicks = last28.reduce((sum, r) => sum + r.clicks, 0);
  const impressions = last28.reduce((sum, r) => sum + r.impressions, 0);
  const random = rng(seedOf(`search-top-${site.slug}`));
  const row = (key: string, share: number, i: number): FakeRow => {
    const c = Math.round(clicks * share);
    const shown = Math.round(impressions * share * (0.6 + 0.8 * random()));
    return { keys: [key], clicks: c, impressions: Math.max(c, shown), ctr: shown ? c / shown : 0, position: Math.round((1.4 + i * 1.3 + random()) * 10) / 10 };
  };
  const origin = site.property.startsWith('sc-domain:') ? `https://${site.property.slice('sc-domain:'.length)}` : site.property.replace(/\/$/, '');
  const pageShares = [0.34, 0.17, 0.12, 0.08, 0.06, 0.05, 0.04, 0.03, 0.02, 0.01];
  return {
    query: site.queries.map(([q, share], i) => row(q, share, i)),
    page: site.pages.map((path, i) => row(`${origin}${path}`, pageShares[i] ?? 0.01, i)),
  };
}

export function seedSearchConsole(world: TestWorld): void {
  const { settings } = world.core;
  settings.setRaw('searchConsole.clientId', FAKE_CLIENT_ID);
  settings.setRaw('searchConsole.clientSecret', FAKE_CLIENT_SECRET);
  settings.setRaw('searchConsole.refreshToken', REFRESH);
  settings.setRaw('searchConsole.account', {
    email: ADMIN_EMAIL,
    connectedAt: ago(41 * DAY),
    connectedBy: ADMIN_USER,
    scopes: ['openid', 'email', 'https://www.googleapis.com/auth/webmasters', 'https://www.googleapis.com/auth/siteverification.verify_only'],
    expiresAt: null,
  });
  demoGoogle.refreshTokens.add(REFRESH);

  // The account's properties: the two linked, one covering a site not linked yet, and one of no site here.
  demoGoogle.properties.set('https://alpinedental.example/', { permission: 'siteOwner' });
  demoGoogle.properties.set('sc-domain:northwind-agency.example', { permission: 'siteOwner' });
  demoGoogle.properties.set('http://www.alpinedental.example/', { permission: 'siteFullUser' });

  for (const site of LINKED) {
    const siteId = siteIds.get(site.slug)!;
    const rows = days(site);
    demoGoogle.properties.set(site.property, { permission: 'siteOwner' });
    demoGoogle.daily.set(site.property, rows);
    demoGoogle.topBy.set(site.property, top(site, rows));
    world.db
      .insert(siteSearchConsole)
      .values({
        siteId,
        property: site.property,
        linkedBy: ADMIN_USER,
        linkedAt: ago(41 * DAY),
        syncedAt: ago(2 * HOUR),
        syncError: null,
        incompleteFrom: rows.at(-2)!.keys[0]!,
      })
      .run();
    world.db.transaction((tx) => {
      for (const r of rows) {
        tx.insert(siteSearchDaily).values({ siteId, day: r.keys[0]!, clicks: r.clicks, impressions: r.impressions, position: r.position }).run();
      }
    });
  }
  demoGoogle.firstIncompleteDate = addDays(pacificDay(Date.now()), -3);

  demoGoogle.robots.set('northwindbakery.example', 'User-agent: *\nDisallow: /wp-admin/\nSitemap: https://northwindbakery.example/wp-sitemap.xml\n');
  demoGoogle.sitemaps.set('sc-domain:northwindbakery.example', [
    {
      path: 'https://northwindbakery.example/wp-sitemap.xml',
      lastSubmitted: new Date(ago(41 * DAY)).toISOString(),
      lastDownloaded: new Date(ago(9 * HOUR)).toISOString(),
      isPending: false,
      isSitemapsIndex: true,
      warnings: '0',
      errors: '0',
      contents: [
        { type: 'web', submitted: '46' },
        { type: 'image', submitted: '112' },
      ],
    },
  ]);
}
