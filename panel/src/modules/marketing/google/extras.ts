// @docs marketing/google
/**
 * The Google view's numbers beyond the Search Console report (searchConsole.ts): AI Overviews and
 * AI Mode, the other result types, branded searches, the searches a site follows, and the marks on
 * its chart. All from what the daily fetch kept.
 */
import { and, asc, eq, gte, lte } from 'drizzle-orm';
import type { SearchPeriod } from '../../../../shared/marketing/schemas.js';
import { GOOGLE_EXTRA_KINDS, type SiteGoogleExtrasDto, type TrackedSearchDto } from '../../../../shared/marketing/types.js';
import { conflict, type SiteRow } from '../../api.js';
import { marksFor } from '../marks.js';
import { mktGoogleDaily, mktTracked, mktTrackedDaily } from '../schema.js';
import type { MarketingService } from '../service.js';
import { addDays, type SearchConsoleService } from './searchConsole.js';

/** Searches a site may follow. Each is in one regular expression Google takes 4,096 characters of. */
export const MAX_TRACKED = 20;

const dayCount = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;

/** A search as Search Console spells it: lower case, single spaces. */
export function normalQuery(q: string): string {
  return q.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function googleExtras(m: MarketingService, sc: SearchConsoleService, site: SiteRow, period: SearchPeriod): SiteGoogleExtrasDto {
  const out: SiteGoogleExtrasDto = { totals: {}, aiDays: [], marks: [], tracked: [] };
  const days = sc.periodOf(site.id, period);
  if (!days) return { ...out, tracked: trackedOnly(m, site.id) };
  const { from, to } = days;
  const db = m.core.db;
  const rows = db
    .select()
    .from(mktGoogleDaily)
    .where(and(eq(mktGoogleDaily.siteId, site.id), gte(mktGoogleDaily.day, from), lte(mktGoogleDaily.day, to)))
    .all();
  const ai = new Map<string, { clicks: number; impressions: number }>();
  for (const r of rows) {
    const kind = r.kind as (typeof GOOGLE_EXTRA_KINDS)[number];
    if (!GOOGLE_EXTRA_KINDS.includes(kind)) continue;
    const t = (out.totals[kind] ??= { clicks: 0, impressions: 0 });
    t.clicks += r.clicks;
    t.impressions += r.impressions;
    if (kind === 'ai') ai.set(r.day, { clicks: r.clicks, impressions: r.impressions });
  }
  // Fetched kinds only: one Google never answered for is missing, not zero. AI: zero on quiet days.
  if (out.totals.ai) {
    for (let day = from; day <= to; day = addDays(day, 1)) out.aiDays.push({ day, ...(ai.get(day) ?? { clicks: 0, impressions: 0 }) });
  }
  out.marks = marksFor(m, site.id, from, to);
  out.tracked = tracked(m, site.id, from, to);
  return out;
}

/** The searches the site follows, with their numbers over the days, and the position the same number of days before. */
function tracked(m: MarketingService, siteId: number, from: string, to: string): TrackedSearchDto[] {
  const db = m.core.db;
  const span = dayCount(from, to);
  const beforeFrom = addDays(from, -span);
  const list = db.select().from(mktTracked).where(eq(mktTracked.siteId, siteId)).orderBy(asc(mktTracked.addedAt)).all();
  if (list.length === 0) return [];
  const rows = db
    .select()
    .from(mktTrackedDaily)
    .where(and(eq(mktTrackedDaily.siteId, siteId), gte(mktTrackedDaily.day, beforeFrom), lte(mktTrackedDaily.day, to)))
    .all();
  return list.map((t) => {
    const mine = rows.filter((r) => r.query === t.query);
    const now = mine.filter((r) => r.day >= from);
    const before = mine.filter((r) => r.day < from);
    const weighted = (list: typeof mine) => {
      const impressions = list.reduce((n, r) => n + r.impressions, 0);
      return impressions > 0 ? list.reduce((n, r) => n + r.position * r.impressions, 0) / impressions : null;
    };
    const byDay = new Map(now.map((r) => [r.day, r]));
    const days: TrackedSearchDto['days'] = [];
    for (let day = from; day <= to; day = addDays(day, 1)) {
      const r = byDay.get(day);
      days.push({ day, clicks: r?.clicks ?? 0, impressions: r?.impressions ?? 0, position: r && r.impressions > 0 ? r.position : null });
    }
    return {
      query: t.query,
      addedAt: t.addedAt,
      clicks: now.reduce((n, r) => n + r.clicks, 0),
      impressions: now.reduce((n, r) => n + r.impressions, 0),
      position: weighted(now),
      positionBefore: weighted(before),
      days,
    };
  });
}

/** The followed searches of a site with no numbers yet. */
function trackedOnly(m: MarketingService, siteId: number): TrackedSearchDto[] {
  return m.core.db
    .select()
    .from(mktTracked)
    .where(eq(mktTracked.siteId, siteId))
    .orderBy(asc(mktTracked.addedAt))
    .all()
    .map((t) => ({ query: t.query, addedAt: t.addedAt, clicks: 0, impressions: 0, position: null, positionBefore: null, days: [] }));
}

/** Follow a search: its history comes at once, as far as Google has it. */
export async function trackSearch(m: MarketingService, sc: SearchConsoleService, site: SiteRow, raw: string): Promise<string> {
  const query = normalQuery(raw);
  const db = m.core.db;
  const count = db.select().from(mktTracked).where(eq(mktTracked.siteId, site.id)).all();
  if (count.some((t) => t.query === query)) return query;
  if (count.length >= MAX_TRACKED) throw conflict(`A site follows ${MAX_TRACKED} searches at most. Stop following one first.`);
  db.insert(mktTracked).values({ siteId: site.id, query, addedAt: Date.now() }).onConflictDoNothing().run();
  // Best effort: the daily fetch gets its numbers anyway.
  await sc.backfillTracked(site, query).catch(() => undefined);
  return query;
}

/**
 * Stop following a search. Its daily numbers stay, so following it again shows them at once; they
 * go with the site's other Google numbers (unlink, Delete Marketing data, the site).
 */
export function untrackSearch(m: MarketingService, site: SiteRow, raw: string): boolean {
  const query = normalQuery(raw);
  return m.core.db.delete(mktTracked).where(and(eq(mktTracked.siteId, site.id), eq(mktTracked.query, query))).run().changes > 0;
}
