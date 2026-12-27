// @docs marketing/google, security/privacy
/**
 * Whether Google has a site's pages in its index, page by page: Search Console's URL Inspection,
 * asked about the pages the site's sitemaps list (mkt_pages). Google allows 2,000 a day per
 * property; the panel asks at most Settings -> Marketing's number per site, spread over the day,
 * the pages sent to search engines a day earlier first (inspection.ts says the order).
 */
import { indexedAlert } from '../alerts.js';
import { and, asc, count, desc, eq, gt, gte, isNotNull, isNull, sql } from 'drizzle-orm';
import type { PageIndexDto, PageIndexInfo, PageIndexState, SiteIndexDto } from '../../../../shared/marketing/types.js';
import type { SiteRow } from '../../api.js';
import { during } from '../runtime.js';
import { mktIndexDaily, mktPages, mktSites } from '../schema.js';
import type { MarketingService } from '../service.js';
import { indexState, inspectUrl, InspectionQuotaError, pickToInspect } from './inspection.js';
import { addDays, inProperty, linkPaused, pacificDay, type SearchConsoleService } from './searchConsole.js';

const DAY = 86_400_000;
/** At most this many per site in one tick (every 10 minutes), so a day's allowance is spread out. */
const PER_TICK = 25;
/** Failures in a row after which a site's pages wait for the next day: something is wrong with all of them. */
const MAX_FAILS_IN_A_ROW = 3;
/** The trend kept. */
const KEEP_DAYS = 400;
/** Pages in one answer of the view, and the days of its trend. */
const VIEW_ROWS = 200;
const VIEW_DAYS = 90;

const parse = <T>(text: string | null): T | null => {
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
};

/** Why the site's pages cannot be asked about now; null when they can. */
export function inspectProblem(m: MarketingService, sc: SearchConsoleService, site: SiteRow): string | null {
  if (!sc.connected()) return 'Connect a Google account in Settings → Marketing.';
  if (!sc.linkRow(site.id)) return 'Link the site to Search Console first.';
  if (!m.row(site.id)?.setUpAt) return 'Set the site up first: its pages come from its sitemaps.';
  return null;
}

/**
 * Ask Google about the pages that are due, for every set-up site linked to Search Console. Stops
 * for a property whose allowance Google says is used up, a site stopped or unlinked meanwhile, an
 * account Google no longer takes, and once Marketing is switched off.
 */
export async function inspectDue(m: MarketingService, sc: SearchConsoleService, opts: { manual?: boolean } = {}): Promise<{ asked: number; failed: number }> {
  if (!sc.connected()) return { asked: 0, failed: 0 };
  const perDay = m.settings.get().inspectPerDay;
  if (perDay <= 0) return { asked: 0, failed: 0 };
  const db = m.core.db;
  const now = Date.now();
  const today = pacificDay(now);
  let asked = 0;
  let failed = 0;
  for (const { siteId } of db.select({ siteId: mktSites.siteId }).from(mktSites).where(isNotNull(mktSites.setUpAt)).all()) {
    const link = sc.linkRow(siteId);
    const site = m.site(siteId);
    // Its link stays when a site is stopped. Unlinked, or linked to another property, Google's answers
    // would be about one the site is not in.
    const follows = () => !!link && sc.stands(link) && !!m.row(siteId)?.setUpAt;
    if (!link || !site || !follows() || m.inspectSpent.get(link.property) === today || linkPaused(link.property, site)) continue;
    const used = db
      .select({ n: count() })
      .from(mktPages)
      .where(and(eq(mktPages.siteId, siteId), gt(mktPages.inspectedAt, now - DAY)))
      .get()?.n ?? 0;
    const budget = Math.min(perDay - used, opts.manual ? perDay : PER_TICK);
    if (budget <= 0) continue;
    const pages = db
      .select({ url: mktPages.url, sentAt: mktPages.sentAt, inspectedAt: mktPages.inspectedAt, state: mktPages.indexState })
      .from(mktPages)
      .where(eq(mktPages.siteId, siteId))
      .orderBy(asc(mktPages.firstSeenAt))
      .all();
    const picked = pickToInspect(
      pages.map((p) => ({ url: p.url, sentAt: p.sentAt, inspectedAt: p.inspectedAt, state: (p.state as PageIndexState | null) ?? null })),
      now,
      budget,
    );
    const stateOf = new Map(pages.map((p) => [p.url, p.state]));
    /** A page Google did not answer about waits for its next turn, and says why while it has no state. */
    const passOver = (url: string, why: string) =>
      db.update(mktPages)
        .set({ inspectedAt: Date.now(), ...(stateOf.get(url) ? {} : { indexDetail: why }) })
        .where(and(eq(mktPages.siteId, siteId), eq(mktPages.url, url)))
        .run();
    let failsInARow = 0;
    for (const [i, url] of picked.entries()) {
      if (!m.isOn) return { asked, failed };
      // Settings may allow fewer a day by now, or none.
      const allowed = () => used + i < m.settings.get().inspectPerDay;
      if (!allowed()) break;
      if (!inProperty(link.property, url)) {
        passOver(url, 'Not in the linked Search Console property.');
        continue;
      }
      try {
        // Two requests when the account's access has to be renewed first.
        const said = await during(
          () => follows() && allowed(),
          () => sc.withAccess((token) => inspectUrl(m.fetch, token, { property: link.property, url })),
        );
        if (!follows()) break;
        const info: PageIndexInfo = {
          fetch: said.pageFetchState,
          robots: said.robotsTxtState,
          indexing: said.indexingState,
          googleCanonical: said.googleCanonical,
          userCanonical: said.userCanonical,
          link: said.link,
        };
        db.update(mktPages)
          .set({ indexState: indexState(said), indexDetail: said.coverageState, indexInfo: JSON.stringify(info), lastCrawlAt: said.lastCrawlTime, inspectedAt: Date.now() })
          .where(and(eq(mktPages.siteId, siteId), eq(mktPages.url, url)))
          .run();
        asked++;
        failsInARow = 0;
      } catch (err) {
        if (!m.isOn) return { asked, failed };
        if (!follows() || !allowed()) break;
        failed++;
        if (err instanceof InspectionQuotaError) {
          m.inspectSpent.set(link.property, today);
          break;
        }
        const message = err instanceof Error ? err.message : String(err);
        m.log.warn(`Marketing: Google could not inspect ${url}: ${message}`);
        if (!sc.connected()) return { asked, failed };
        // The page waits for its next turn, so one Google will not answer about never holds up the rest.
        passOver(url, `Google could not check it: ${message}`);
        if (++failsInARow >= MAX_FAILS_IN_A_ROW) {
          m.inspectSpent.set(link.property, today);
          break;
        }
      }
    }
    if (picked.length > 0 && follows()) {
      countIndexed(m, siteId);
      await indexedAlert(m, site).catch((err: unknown) => m.log.warn(`Marketing: alert for ${site.slug} not sent: ${err instanceof Error ? err.message : String(err)}`));
    }
  }
  return { asked, failed };
}

/** Today's counts of the site's pages by what Google said, for the trend. */
export function countIndexed(m: MarketingService, siteId: number, now = Date.now()): void {
  const db = m.core.db;
  const rows = db
    .select({ state: mktPages.indexState, n: count() })
    .from(mktPages)
    .where(eq(mktPages.siteId, siteId))
    .groupBy(mktPages.indexState)
    .all();
  const n = (state: string | null) => rows.find((r) => r.state === state)?.n ?? 0;
  const day = pacificDay(now);
  const values = { indexed: n('indexed'), notIndexed: n('not-indexed') + n('unknown'), unchecked: n(null) };
  db.insert(mktIndexDaily)
    .values({ siteId, day, ...values })
    .onConflictDoUpdate({ target: [mktIndexDaily.siteId, mktIndexDaily.day], set: values })
    .run();
  db.delete(mktIndexDaily)
    .where(and(eq(mktIndexDaily.siteId, siteId), sql`${mktIndexDaily.day} < ${pacificDay(now - KEEP_DAYS * DAY)}`))
    .run();
}

export type IndexFilter = PageIndexState | 'unchecked' | 'all';

/** The Google view's Pages card: counts, the trend, and the pages asked for. */
export function indexView(m: MarketingService, sc: SearchConsoleService, site: SiteRow, q: { state: IndexFilter; search?: string }): SiteIndexDto {
  const db = m.core.db;
  const states = db
    .select({ state: mktPages.indexState, n: count() })
    .from(mktPages)
    .where(eq(mktPages.siteId, site.id))
    .groupBy(mktPages.indexState)
    .all();
  const n = (state: string | null) => states.find((r) => r.state === state)?.n ?? 0;
  const where = and(
    eq(mktPages.siteId, site.id),
    q.state === 'all' ? undefined : q.state === 'unchecked' ? isNull(mktPages.indexState) : eq(mktPages.indexState, q.state),
    q.search ? sql`instr(lower(${mktPages.url}), ${q.search.toLowerCase()}) > 0` : undefined,
  );
  const total = db.select({ n: count() }).from(mktPages).where(where).get()?.n ?? 0;
  const pages: PageIndexDto[] = db
    .select()
    .from(mktPages)
    .where(where)
    // The newest news first: what was sent last, then what Google last looked at.
    .orderBy(desc(mktPages.sentAt), desc(mktPages.inspectedAt), asc(mktPages.url))
    .limit(VIEW_ROWS)
    .all()
    .map((p) => {
      const info = parse<PageIndexInfo>(p.indexInfo);
      return {
        url: p.url,
        state: (p.indexState as PageIndexState | null) ?? null,
        detail: p.indexDetail,
        inspectedAt: p.inspectedAt,
        lastCrawlAt: p.lastCrawlAt,
        sentAt: p.sentAt,
        fetch: info?.fetch ?? null,
        robots: info?.robots ?? null,
        indexing: info?.indexing ?? null,
        googleCanonical: info?.googleCanonical ?? null,
        userCanonical: info?.userCanonical ?? null,
        link: info?.link ?? null,
      };
    });
  const days = db
    .select()
    .from(mktIndexDaily)
    .where(and(eq(mktIndexDaily.siteId, site.id), gte(mktIndexDaily.day, addDays(pacificDay(Date.now()), 1 - VIEW_DAYS))))
    .orderBy(asc(mktIndexDaily.day))
    .all()
    .map((d) => ({ day: d.day, indexed: d.indexed, notIndexed: d.notIndexed, unchecked: d.unchecked }));
  return {
    problem: inspectProblem(m, sc, site),
    counts: { indexed: n('indexed'), notIndexed: n('not-indexed'), unknown: n('unknown'), unchecked: n(null) },
    days,
    pages,
    total,
    perDay: m.settings.get().inspectPerDay,
  };
}
