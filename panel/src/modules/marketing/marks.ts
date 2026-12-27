// @docs marketing/google
/**
 * Marks on the Marketing charts: what happened to a site (going live, a domain change, an outage,
 * an update), when pages went out in bulk, and Google's ranking updates. The site's own are kept
 * from the panel's events (mkt_marks); Google's come from its Search Status Dashboard, daily.
 */
import { and, eq, gte, isNull, like, lt, lte, max } from 'drizzle-orm';
import type { ChartMarkDto } from '../../../shared/marketing/types.js';
import { isExternal, jobs, type Db, type Hooks, type PanelEvents } from '../api.js';
import { pacificDay } from './google/searchConsole.js';
import { fetchRankingUpdates, type RankingUpdate } from './google/statusFeed.js';
import { MODULE_ID } from './runtime.js';
import { mktMarks, mktSends } from './schema.js';
import type { MarketingService } from './service.js';

const DAY = 86_400_000;
/** Marks older than this go; the charts show 16 months at most. */
const KEEP_MS = 500 * DAY;
/** A send of this many pages or more is a mark: a setup, or a site-wide change. */
const BULK_SEND = 20;
const RANKING_KEY = 'marketing.rankingUpdates';
export const RANKING_EVERY_MS = DAY;

/** The jobs that change what a site serves. */
export const SITE_CHANGES = ['wp.coreUpdate', 'wp.pluginTask', 'wp.themeTask', 'wp.bulkTask', 'site.changePhp'];

/** A change's mark: label by type, and for a task, by its action. */
function updateLabel(type: string, payload: Record<string, unknown>): string | null {
  const name = typeof payload.name === 'string' ? ` ${payload.name}` : '';
  switch (type) {
    case 'wp.coreUpdate':
      return 'WordPress updated';
    case 'wp.pluginTask':
      return payload.action === 'update' ? `Plugin${name} updated` : null;
    case 'wp.themeTask':
      return payload.action === 'update' ? `Theme${name} updated` : null;
    case 'wp.bulkTask':
      return Array.isArray(payload.ops) ? `${payload.ops.length === 1 ? '1 WordPress update' : `${payload.ops.length} WordPress updates`}` : 'Scheduled WordPress updates';
    case 'site.changePhp':
      return typeof payload.phpVersion === 'string' ? `PHP ${payload.phpVersion}` : 'PHP changed';
    default:
      return null;
  }
}

/** What the mark of a site's new address starts with. */
const MOVED = 'Moved to ';

/** The address a domain change moved the site to; null when its first domain stayed (an alias came or went). */
export function movedTo(m: MarketingService, e: PanelEvents['site.domainsChanged']): string | null {
  const site = m.site(e.siteId);
  // A connected site's whole address counts: http or https, and the folder it is in.
  if (site && isExternal(site)) return m.home(site);
  return e.before[0] === e.after[0] ? null : (e.after[0] ?? null);
}

/** When the site last moved to another domain, since `since`; null when it did not, or Marketing was off. */
export function lastMove(db: Db, siteId: number, since: number): number | null {
  return (
    db
      .select({ at: max(mktMarks.at) })
      .from(mktMarks)
      .where(and(eq(mktMarks.siteId, siteId), eq(mktMarks.kind, 'domains'), gte(mktMarks.at, since), like(mktMarks.label, `${MOVED}%`)))
      .get()?.at ?? null
  );
}

/** Keep the site's events as marks while Marketing is on. */
export function listenForMarks(hooks: Hooks, m: MarketingService): void {
  const db = m.core.db;
  const add = (siteId: number, kind: string, label: string, at = Date.now()): void => {
    db.insert(mktMarks).values({ siteId, kind, at, label }).run();
  };
  hooks.on('site.wentLive', MODULE_ID, (e) => add(e.siteId, 'live', `Went live as ${e.domains[0] ?? e.slug}`));
  hooks.on('site.domainsChanged', MODULE_ID, (e) => {
    const to = movedTo(m, e);
    add(e.siteId, 'domains', to ? `${MOVED}${to}` : 'Domains changed');
  });
  hooks.on('site.down', MODULE_ID, (e) => add(e.siteId, 'outage', 'Down', e.since));
  hooks.on('site.up', MODULE_ID, (e) => {
    db.update(mktMarks)
      .set({ until: Date.now() })
      .where(and(eq(mktMarks.siteId, e.siteId), eq(mktMarks.kind, 'outage'), isNull(mktMarks.until)))
      .run();
  });
  hooks.on('job.finished', MODULE_ID, (e) => {
    if (e.siteId === null || e.status !== 'succeeded') return;
    if (!SITE_CHANGES.includes(e.type)) return;
    const job = db.select({ payload: jobs.payload }).from(jobs).where(eq(jobs.id, e.id)).get();
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(job?.payload ?? '{}') as Record<string, unknown>;
    } catch {
      // A label without the name.
    }
    const label = updateLabel(e.type, payload);
    if (label) add(e.siteId, 'update', label);
  });
}

export function pruneMarks(m: MarketingService): void {
  m.core.db.delete(mktMarks).where(lt(mktMarks.at, Date.now() - KEEP_MS)).run();
}

// ------------------------------------------------------------ Google's ranking updates

interface StoredUpdates {
  at: number;
  list: RankingUpdate[];
}

export function rankingUpdates(m: MarketingService): StoredUpdates | null {
  const raw = m.core.settings.getRaw(RANKING_KEY);
  return raw && typeof raw === 'object' && Array.isArray((raw as StoredUpdates).list) ? (raw as StoredUpdates) : null;
}

/** Google's ranking updates, fetched once a day: the same for every site. */
export async function refreshRankingUpdates(m: MarketingService, force = false): Promise<boolean> {
  const stored = rankingUpdates(m);
  if (!force && stored && stored.at > Date.now() - RANKING_EVERY_MS) return false;
  const list = await fetchRankingUpdates(m.fetch);
  m.core.settings.setRaw(RANKING_KEY, { at: Date.now(), list } satisfies StoredUpdates);
  return true;
}

export const RANKING_SETTINGS_KEY = RANKING_KEY;

// ------------------------------------------------------------ the marks a chart shows

/** The marks between two days (YYYY-MM-DD, Pacific Time as Search Console's days), oldest first. */
export function marksFor(m: MarketingService, siteId: number, from: string, to: string): ChartMarkDto[] {
  const db = m.core.db;
  // A day either side: the days are Pacific, the times UTC.
  const since = Date.parse(`${from}T00:00:00Z`) - DAY;
  const until = Date.parse(`${to}T00:00:00Z`) + 2 * DAY;
  const inRange = (day: string) => day >= from && day <= to;
  const out: ChartMarkDto[] = [];
  for (const r of db
    .select()
    .from(mktMarks)
    .where(and(eq(mktMarks.siteId, siteId), lte(mktMarks.at, until)))
    .all()) {
    const day = pacificDay(r.at);
    const end = r.until ? pacificDay(r.until) : r.kind === 'outage' ? pacificDay(Date.now()) : null;
    // An outage that began before the range and ended in it still shows.
    if (!inRange(day) && !(end && end >= from && day <= to)) continue;
    out.push({ from: day < from ? from : day, to: end && end !== day ? (end > to ? to : end) : null, kind: r.kind as ChartMarkDto['kind'], label: r.label });
  }
  const sends = db
    .select({ at: mktSends.at, urls: mktSends.urls, service: mktSends.service })
    .from(mktSends)
    .where(and(eq(mktSends.siteId, siteId), eq(mktSends.ok, true), gte(mktSends.at, since), lte(mktSends.at, until), gte(mktSends.urls, BULK_SEND)))
    .all();
  for (const s of sends) {
    const day = pacificDay(s.at);
    if (inRange(day)) out.push({ from: day, to: null, kind: 'sent', label: `${s.urls.toLocaleString('en-US')} pages sent` });
  }
  for (const u of rankingUpdates(m)?.list ?? []) {
    const day = pacificDay(u.begin);
    const end = u.end ? pacificDay(u.end) : pacificDay(Date.now());
    if (end < from || day > to) continue;
    out.push({ from: day < from ? from : day, to: end > to ? to : end, kind: 'ranking', label: u.title });
  }
  // One per kind and day: ten plugin updates on a day are one mark.
  const seen = new Set<string>();
  return out
    .sort((a, b) => a.from.localeCompare(b.from))
    .filter((mark) => {
      const key = `${mark.kind}|${mark.from}|${mark.kind === 'update' ? '' : mark.label}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}
