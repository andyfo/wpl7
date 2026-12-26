// @docs marketing/bing
/**
 * A site's numbers from Bing Webmaster Tools: clicks and impressions by day (all of Bing, Copilot
 * included), the crawl by day, and who links to it. The daily numbers and the links are fetched
 * in the background (tasks.ts) and kept; the top searches, sitemaps and crawl problems are asked
 * of Bing when the view opens, and kept an hour.
 */
import { and, asc, desc, eq, gte, lt, max, min } from 'drizzle-orm';
import type { BacklinkDto, SiteBingDto } from '../../../../shared/marketing/types.js';
import type { SiteRow } from '../../api.js';
import { during } from '../runtime.js';
import { mktBacklinks, mktBingDaily } from '../schema.js';
import type { KeyInUse, MarketingService } from '../service.js';
import { BingClient, CRAWL_ISSUE_WORDS } from './client.js';

const DAY = 86_400_000;
export const BING_SYNC_EVERY_MS = 6 * 3600_000;
export const LINKS_EVERY_MS = 7 * DAY;
const LIVE_CACHE_MS = 3600_000;
/** Pages whose linking pages are read: the most linked-to first. */
const LINK_TARGETS = 5;
/** Bing gives its lists of links in pages: read this many of each at most. */
const LIST_PAGES = 10;
/** A link not seen for this long is no longer kept as lost. */
const LOST_KEEP_MS = 90 * DAY;
const FRESH_MS = 30 * DAY;

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The site as Bing has it, verified: what every call wants; null when Bing cannot be asked. */
function bingSiteOf(m: MarketingService, site: SiteRow): { client: BingClient; site: string; key: KeyInUse } | null {
  const key = m.keyInUse('bing');
  const at = m.atBing(site);
  return key && at?.verified ? { client: new BingClient(key.key, key.fetch), site: at.url, key } : null;
}

/** What Bing is asked of a site ends at the next request once the site is not to be there any more, and nothing of it is kept. */
const whileInBing = <T>(m: MarketingService, site: SiteRow, work: () => Promise<T>): Promise<T> => during(() => m.uses('bing', site), work);

/** Fetch the site's daily numbers and crawl from Bing, and keep them. */
export const syncBing = (m: MarketingService, site: SiteRow): Promise<boolean> => whileInBing(m, site, () => syncNumbers(m, site));

async function syncNumbers(m: MarketingService, site: SiteRow): Promise<boolean> {
  const bing = bingSiteOf(m, site);
  if (!bing) return false;
  try {
    const [traffic, crawl] = await Promise.all([bing.client.getRankAndTrafficStats(bing.site), bing.client.getCrawlStats(bing.site)]);
    m.assertOn();
    const db = m.core.db;
    db.transaction((tx) => {
      for (const t of traffic) {
        const set = { clicks: t.clicks, impressions: t.impressions };
        tx.insert(mktBingDaily).values({ siteId: site.id, day: t.day, ...set }).onConflictDoUpdate({ target: [mktBingDaily.siteId, mktBingDaily.day], set }).run();
      }
      for (const c of crawl) {
        const set = { inIndex: c.inIndex, crawled: c.crawledPages, crawlErrors: c.crawlErrors, blocked: c.blockedByRobots };
        tx.insert(mktBingDaily).values({ siteId: site.id, day: c.day, ...set }).onConflictDoUpdate({ target: [mktBingDaily.siteId, mktBingDaily.day], set }).run();
      }
    });
    m.update(site.id, { bingSyncedAt: Date.now(), bingSyncError: null });
    bing.key.note(null);
    return true;
  } catch (err) {
    // Refused by a switch-off or Stop, or said of a key that is gone: nothing about the site.
    if (!m.isOn || !bing.key.stands()) throw err;
    m.update(site.id, { bingSyncError: errMsg(err) });
    await m.heedBing(bing.key, err);
    throw err;
  }
}

/** One of Bing's lists from its first page on. `whole`: it ended within LIST_PAGES. */
async function wholeList<T>(read: (page: number) => Promise<{ links: T[]; totalPages: number }>): Promise<{ links: T[]; whole: boolean }> {
  const links: T[] = [];
  let pages = 1;
  for (let page = 0; page < Math.min(pages, LIST_PAGES); page++) {
    const part = await read(page);
    links.push(...part.links);
    pages = part.totalPages;
  }
  return { links, whole: pages <= LIST_PAGES };
}

/**
 * Read who links to the site's most linked-to pages, and keep it once all of it is read: a link
 * seen for the first time is new, one of a page read again that is gone is lost. For a page with more
 * links than are read neither can be told, as Bing may give others next time: such a read makes none
 * of its links new or lost. Up to 60 requests: one that fails, or is refused, ends it, and nothing is kept.
 */
export const readBacklinks = (m: MarketingService, site: SiteRow): Promise<number> => whileInBing(m, site, () => readLinks(m, site));

async function readLinks(m: MarketingService, site: SiteRow): Promise<number> {
  const bing = bingSiteOf(m, site);
  if (!bing) return 0;
  const sweep = Date.now();
  try {
    const counts = await wholeList((page) => bing.client.getLinkCounts(bing.site, page));
    const targets = counts.links.sort((a, b) => b.count - a.count).slice(0, LINK_TARGETS);
    const read: { target: string; links: { url: string; anchorText: string | null }[]; whole: boolean }[] = [];
    for (const { url } of targets) read.push({ target: url, ...(await wholeList((page) => bing.client.getUrlLinks(bing.site, url, page))) });
    m.assertOn();
    m.core.db.transaction((tx) => {
      for (const { target, links, whole } of read) {
        const ofTarget = and(eq(mktBacklinks.siteId, site.id), eq(mktBacklinks.target, target));
        // Not all of them read: the ones there at its last read count as seen, and the others as old as
        // the oldest known.
        const known = whole ? undefined : tx.select({ first: min(mktBacklinks.firstSeenAt), last: max(mktBacklinks.lastSeenAt) }).from(mktBacklinks).where(ofTarget).get();
        if (known?.last) tx.update(mktBacklinks).set({ lastSeenAt: sweep }).where(and(ofTarget, eq(mktBacklinks.lastSeenAt, known.last))).run();
        for (const l of links) {
          tx.insert(mktBacklinks)
            .values({ siteId: site.id, target, source: l.url, anchor: l.anchorText, firstSeenAt: known?.first ?? sweep, lastSeenAt: sweep })
            .onConflictDoUpdate({ target: [mktBacklinks.siteId, mktBacklinks.target, mktBacklinks.source], set: { anchor: l.anchorText, lastSeenAt: sweep } })
            .run();
        }
      }
      tx.delete(mktBacklinks).where(and(eq(mktBacklinks.siteId, site.id), lt(mktBacklinks.lastSeenAt, sweep - LOST_KEEP_MS))).run();
    });
    m.update(site.id, { linksReadAt: sweep });
    return read.reduce((n, r) => n + r.links.length, 0);
  } catch (err) {
    await m.heedBing(bing.key, err);
    throw err;
  }
}

/** What is asked of Bing when the view opens; `MarketingService.bingLive` keeps it an hour. */
export type BingLive = Pick<SiteBingDto, 'queries' | 'sitemaps' | 'issues' | 'linkedPages' | 'liveError'>;

async function liveOf(m: MarketingService, site: SiteRow): Promise<BingLive> {
  const empty = { queries: null, sitemaps: null, issues: null, linkedPages: null, liveError: null };
  const bing = bingSiteOf(m, site);
  if (!bing) return empty;
  const hit = m.bingLive.get(site.id);
  if (hit?.url === bing.site && hit.at > Date.now() - LIVE_CACHE_MS) return hit.value;
  const [queries, sitemaps, issues, counts] = await Promise.allSettled([
    bing.client.getQueryStats(bing.site),
    bing.client.getSitemaps(bing.site),
    bing.client.getCrawlIssues(bing.site),
    wholeList((page) => bing.client.getLinkCounts(bing.site, page)),
  ]);
  const failed = [queries, sitemaps, issues, counts].find((r) => r.status === 'rejected');
  if (failed) await m.heedBing(bing.key, failed.reason);
  if (!m.isOn) return empty;
  // Bing gives a row per week a search had numbers in: one row per search, summed.
  const bySearch = new Map<string, { key: string; clicks: number; impressions: number; weighted: number; positioned: number }>();
  for (const r of queries.status === 'fulfilled' ? queries.value : []) {
    const q = bySearch.get(r.key) ?? { key: r.key, clicks: 0, impressions: 0, weighted: 0, positioned: 0 };
    q.clicks += r.clicks;
    q.impressions += r.impressions;
    if (r.position !== null) {
      q.weighted += r.position * r.impressions;
      q.positioned += r.impressions;
    }
    bySearch.set(r.key, q);
  }
  const value = {
    queries:
      queries.status === 'fulfilled'
        ? [...bySearch.values()]
            .sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions)
            .slice(0, 10)
            .map((q) => ({ key: q.key, clicks: q.clicks, impressions: q.impressions, position: q.positioned > 0 ? q.weighted / q.positioned : null }))
        : null,
    sitemaps:
      sitemaps.status === 'fulfilled'
        ? sitemaps.value.map((s) => ({ url: s.url, status: s.status, lastCrawled: s.lastCrawled, submitted: s.submitted, urlCount: s.urlCount }))
        : null,
    issues:
      issues.status === 'fulfilled'
        ? issues.value.slice(0, 50).map((i) => ({ url: i.url, httpCode: i.httpCode, issues: i.issues.map((name) => CRAWL_ISSUE_WORDS[name] ?? name) }))
        : null,
    linkedPages: counts.status === 'fulfilled' ? counts.value.links.sort((a, b) => b.count - a.count).slice(0, 10) : null,
    liveError: failed ? errMsg(failed.reason) : null,
  };
  if (bing.key.stands()) m.bingLive.set(site.id, { at: Date.now(), url: bing.site, value });
  return value;
}

export async function bingView(m: MarketingService, site: SiteRow): Promise<SiteBingDto> {
  // First: what Bing answers now may say that the site is not verified any more.
  const live = await whileInBing(m, site, () => liveOf(m, site));
  const row = m.row(site.id);
  const at = m.atBing(site, row);
  const db = m.core.db;
  const since = new Date(Date.now() - 90 * DAY).toISOString().slice(0, 10);
  const days = db
    .select()
    .from(mktBingDaily)
    .where(and(eq(mktBingDaily.siteId, site.id), gte(mktBingDaily.day, since)))
    .orderBy(asc(mktBingDaily.day))
    .all();
  // Bing's last 28 days: from its newest day back.
  const newest = days.filter((d) => d.impressions !== null).at(-1)?.day;
  const from = newest ? new Date(Date.parse(`${newest}T00:00:00Z`) - 27 * DAY).toISOString().slice(0, 10) : null;
  const recent = from ? days.filter((d) => d.day >= from && d.day <= newest!) : [];
  const readAt = row?.linksReadAt ?? null;
  const link = (r: typeof mktBacklinks.$inferSelect): BacklinkDto => ({ source: r.source, target: r.target, anchor: r.anchor, firstSeenAt: r.firstSeenAt, lastSeenAt: r.lastSeenAt });
  let fresh: BacklinkDto[] = [];
  let lost: BacklinkDto[] = [];
  if (readAt) {
    const all = db.select().from(mktBacklinks).where(eq(mktBacklinks.siteId, site.id)).orderBy(desc(mktBacklinks.firstSeenAt)).all();
    // Lost only where the page was read again: a page that dropped out of the top ones was not looked at.
    const readTargets = new Set(all.filter((r) => r.lastSeenAt === readAt).map((r) => r.target));
    // The first read of a page finds all its links "new": none of those is.
    const first = new Map<string, number>();
    for (const r of all) first.set(r.target, Math.min(r.firstSeenAt, first.get(r.target) ?? Infinity));
    fresh = all.filter((r) => r.lastSeenAt === readAt && r.firstSeenAt > readAt - FRESH_MS && r.firstSeenAt !== first.get(r.target)).slice(0, 50).map(link);
    lost = all.filter((r) => r.lastSeenAt < readAt && readTargets.has(r.target)).slice(0, 50).map(link);
  }
  return {
    keySet: m.settings.key('bing') !== '',
    keyProblem: m.settings.problem('bing'),
    used: m.uses('bing', site, row),
    site: at?.url ?? null,
    verified: at?.verified ?? false,
    syncedAt: row?.bingSyncedAt ?? null,
    syncError: row?.bingSyncError ?? null,
    totals: { clicks: recent.reduce((n, d) => n + (d.clicks ?? 0), 0), impressions: recent.reduce((n, d) => n + (d.impressions ?? 0), 0) },
    days: days.map((d) => ({ day: d.day, clicks: d.clicks, impressions: d.impressions, inIndex: d.inIndex, crawled: d.crawled, crawlErrors: d.crawlErrors, blocked: d.blocked })),
    ...live,
    links: { readAt, fresh, lost },
  };
}

