// @docs marketing/alerts
/**
 * Marketing's alerts, emailed to the alert address in Settings through the core's AlertService:
 * once while the trouble stands, and once more when it is over. Each looks at what the module has
 * already read - the checks, Google's daily numbers, the sitemap, the speed, the top pages - and
 * asks nothing of the internet itself. Settings -> Marketing -> Alerts turns them all off.
 */
import { and, desc, eq, gt, gte, lte, sql } from 'drizzle-orm';
import type { MarketingCheckDto, SpeedFieldDto, SpeedRating } from '../../../shared/marketing/types.js';
import { panelUrl, type SiteRow } from '../api.js';
import { THRESHOLDS } from './google/crux.js';
import { addDays, pacificDay, type SearchConsoleLink } from './google/searchConsole.js';
import { lastMove } from './marks.js';
import { mktIndexDaily, siteSearchConsole, siteSearchDaily } from './schema.js';
import type { MarketingService } from './service.js';
import type { BrokenPage } from './watch.js';

/** Those of a site that is set up. */
export const SET_UP_ALERTS = ['indexable', 'unsafe', 'indexed', 'sitemap', 'speed', 'speed-desktop', 'watch'] as const;
/** Those that come from the property a site is linked to. */
export const PROPERTY_ALERTS = ['clicks', 'indexed'] as const;
const ALERT_KINDS = ['clicks', ...SET_UP_ALERTS] as const;
export type MarketingAlertKind = (typeof ALERT_KINDS)[number];

export const alertKey = (kind: MarketingAlertKind, siteId: number) => `marketing:${kind}:${siteId}`;

/** Checks that keep a site out of search results (checks.ts ids). */
const BLOCKING = new Set(['robots', 'robots-search', 'noindex']);
/** Clicks a site needs in the four weeks before for a drop to mean something. */
export const CLICKS_MIN = 100;
/** Pages a site needs in Google's index, or in its sitemap, for a drop to mean something. */
export const PAGES_MIN = 20;

const fmt = (n: number) => Math.round(n).toLocaleString('en-US');

function pageOf(m: MarketingService, site: SiteRow, view?: string): string {
  const base = panelUrl(m.core.config);
  const path = `/sites/${site.slug}?tab=marketing${view ? `&view=${view}` : ''}`;
  return base ? `${base}${path}` : `Sites → ${site.slug} → Marketing`;
}

const on = (m: MarketingService) => m.settings.get().alerts;

/** Raise the alert while `lines` says what is wrong, clear it once nothing is. */
async function standOrClear(
  m: MarketingService,
  site: SiteRow,
  kind: MarketingAlertKind,
  wrong: { subject: string; lines: string[] } | null,
  over: { subject: string; lines: string[] } | null,
): Promise<void> {
  // Switched off while what this looks at was fetched: nothing is said, and what stands stays.
  if (!m.isOn) return;
  const key = alertKey(kind, site.id);
  if (wrong) {
    await m.core.alerts.raise(key, site.id, on(m), () => [wrong.subject, wrong.lines]);
  } else if (m.core.alerts.standing(key)) {
    await m.core.alerts.clear(key, on(m), over ? () => [over.subject, over.lines] : undefined);
  }
}

/**
 * What these alerts are about is not looked at any more (the site was stopped, or unlinked from Google;
 * the data was deleted): they end without an email, so the same trouble found later is said again.
 */
export async function endAlerts(m: MarketingService, siteId: number, kinds: readonly MarketingAlertKind[] = ALERT_KINDS): Promise<void> {
  for (const kind of kinds) await m.core.alerts.clear(alertKey(kind, siteId), false);
}

/** After the checks: a site search engines are kept out of, and one Google lists as unsafe. */
export async function checksAlerts(m: MarketingService, site: SiteRow, checks: MarketingCheckDto[]): Promise<void> {
  // A site that is down already has its own alert: the checks failing with it say nothing new.
  if (m.core.alerts.standing(`down:${site.id}`)) return;
  const blocking = checks.filter((c) => c.state === 'fail' && BLOCKING.has(c.id));
  // Over once robots.txt and the home page were both seen to let them in. One that did not answer, or
  // sends elsewhere, says neither.
  const open = ['robots-search', 'home'].every((id) => checks.some((c) => c.id === id && c.state === 'ok'));
  if (blocking.length > 0 || open) {
    await standOrClear(
      m,
      site,
      'indexable',
      blocking.length > 0
        ? {
            subject: `${site.title} is kept out of search results`,
            lines: [...blocking.flatMap((c) => [`${c.title}.`, ...(c.detail ? [c.detail] : []), '']), 'Fix it, then press Check now on the Marketing tab.', '', pageOf(m, site)],
          }
        : null,
      { subject: `Search engines can index ${site.title} again`, lines: ['Its robots.txt and home page let them in.', '', pageOf(m, site)] },
    );
  }
  const unsafe = checks.find((c) => c.id === 'safe-browsing');
  if (!unsafe || unsafe.state === 'info') return;
  await standOrClear(
    m,
    site,
    'unsafe',
    unsafe.state === 'fail'
      ? {
          subject: `Google lists ${site.title} as unsafe`,
          lines: [
            `${unsafe.title}.`,
            ...(unsafe.detail ? [unsafe.detail] : []),
            '',
            'Browsers warn visitors away from it. Clean the site (Security → Scan), then ask Google to review it: Search Console → Security issues.',
            '',
            pageOf(m, site),
          ],
        }
      : null,
    { subject: `Google no longer lists ${site.title} as unsafe`, lines: ['Browsers stop warning its visitors.', '', pageOf(m, site)] },
  );
}

/** Without a word from Google on which days may still change, the days before these are taken for final. */
const FINAL_AFTER_DAYS = 3;

/**
 * The last day of a linked site's numbers that Google calls final, as of the last fetch that worked;
 * null before the first. Never judged by the last day kept: Google gives no row for a day without
 * impressions, so a site that lost all of them would stay at its last good day.
 */
function lastFinalDay(link: SearchConsoleLink): string | null {
  if (link.syncedAt === null) return null;
  return link.incompleteFrom ? addDays(link.incompleteFrom, -1) : addDays(pacificDay(link.syncedAt), -FINAL_AFTER_DAYS);
}

function clicksBetween(m: MarketingService, siteId: number, from: string, to: string): number {
  return (
    m.core.db
      .select({ clicks: sql<number>`coalesce(sum(${siteSearchDaily.clicks}), 0)` })
      .from(siteSearchDaily)
      .where(and(eq(siteSearchDaily.siteId, siteId), gte(siteSearchDaily.day, from), lte(siteSearchDaily.day, to)))
      .get()?.clicks ?? 0
  );
}

/** Google clicks of the last 7 final days against a week of the 4 weeks before; a day without a row had none. */
export function clicksDrop(m: MarketingService, siteId: number): { week: number; before: number; end: string } | null {
  const link = m.core.db.select().from(siteSearchConsole).where(eq(siteSearchConsole.siteId, siteId)).get();
  const end = link && lastFinalDay(link);
  if (!end) return null;
  const start = addDays(end, -34);
  // The site moved to another property since: the days before are of the other one.
  if (link.fromDay && link.fromDay > start) return null;
  const week = clicksBetween(m, siteId, addDays(end, -6), end);
  const fourWeeks = clicksBetween(m, siteId, start, addDays(end, -7));
  return { week, before: fourWeeks / 4, end };
}

/** After Google's numbers are fetched: clicks that halved. */
export async function clicksAlert(m: MarketingService, site: SiteRow): Promise<void> {
  const d = clicksDrop(m, site.id);
  if (!d) return;
  const key = alertKey('clicks', site.id);
  // Halved to raise; back over three quarters to clear: a week either side of the line says nothing
  // twice. Neither against four weeks of next to nothing, as after a site lost all its clicks.
  const enough = d.before * 4 >= CLICKS_MIN;
  const dropped = enough && d.week < d.before / 2;
  const back = enough && d.week >= d.before * 0.75;
  if (!dropped && !(back && m.core.alerts.standing(key))) return;
  await standOrClear(
    m,
    site,
    'clicks',
    dropped
      ? {
          subject: `${site.title}: Google clicks halved`,
          lines: [
            `${fmt(d.week)} clicks from Google in the 7 days to ${d.end}, against ${fmt(d.before)} a week in the 4 weeks before.`,
            "The Google view shows which pages and searches lost them; its chart marks the site's updates and Google's ranking updates.",
            '',
            pageOf(m, site, 'google'),
          ],
        }
      : null,
    {
      subject: `${site.title}: Google clicks steady again`,
      lines: [`${fmt(d.week)} clicks in the 7 days to ${d.end}, about as many as a week in the 4 weeks before.`, '', pageOf(m, site, 'google')],
    },
  );
}

/**
 * After a day's pages are counted (google/inspect.ts): the pages in Google's index fell by a fifth, against
 * the most of the four weeks before; a day without pages to ask about has no count. Those Google was not
 * asked about yet may be in it. Over once it is back within a tenth: around the line, nothing is said twice.
 */
export async function indexedAlert(m: MarketingService, site: SiteRow): Promise<void> {
  // Before the site moved to another domain its pages were others: Google finds the new ones in time.
  const moved = lastMove(m.core.db, site.id, 0);
  const [now, ...earlier] = m.core.db
    .select({ day: mktIndexDaily.day, indexed: mktIndexDaily.indexed, unchecked: mktIndexDaily.unchecked })
    .from(mktIndexDaily)
    .where(and(eq(mktIndexDaily.siteId, site.id), moved ? gt(mktIndexDaily.day, pacificDay(moved)) : undefined))
    .orderBy(desc(mktIndexDaily.day))
    .limit(29)
    .all();
  const before = now ? earlier.filter((r) => r.day >= addDays(now.day, -28)) : [];
  if (!now || before.length === 0) return;
  const peak = before.reduce((a, r) => (r.indexed > a.indexed ? r : a), before[0]!);
  const dropped = peak.indexed >= PAGES_MIN && now.indexed + now.unchecked < peak.indexed * 0.8;
  const back = now.indexed >= peak.indexed * 0.9;
  const key = alertKey('indexed', site.id);
  if (!dropped && !(back && m.core.alerts.standing(key))) return;
  await standOrClear(
    m,
    site,
    'indexed',
    dropped
      ? {
          subject: `${site.title}: fewer pages in Google`,
          lines: [
            `${fmt(peak.indexed)} of its pages were in Google's index on ${peak.day}; ${fmt(now.indexed)} are now.`,
            'The Google view lists the pages Google left out, and why.',
            '',
            pageOf(m, site, 'google'),
          ],
        }
      : null,
    {
      subject: `${site.title}: pages in Google steady again`,
      lines: [`${fmt(now.indexed)} pages are in Google's index, about as many as in the 4 weeks before.`, '', pageOf(m, site, 'google')],
    },
  );
}

/**
 * After a sitemap read that found every sitemap (pages.ts): one that lists a fifth fewer pages than
 * the read before - a plugin update, a setting, a sitemap that broke. Said once: the next read that
 * does not shrink again ends it without an email, as the pages may have gone on purpose.
 */
export async function sitemapAlert(m: MarketingService, site: SiteRow, before: number, now: number): Promise<void> {
  if (!m.isOn) return;
  const key = alertKey('sitemap', site.id);
  if (before >= PAGES_MIN && now < before * 0.8) {
    await m.core.alerts.raise(key, site.id, on(m), () => [
      `${site.title}: the sitemap lost pages`,
      [
        `It listed ${fmt(before)} pages and lists ${fmt(now)} now.`,
        'Search engines may drop the pages it left out. If they were not removed on purpose, check the sitemap setting of the SEO plugin.',
        '',
        pageOf(m, site),
      ],
    ]);
  } else if (m.core.alerts.standing(key)) {
    await m.core.alerts.clear(key, on(m));
  }
}

const RATING: Record<SpeedRating, string> = { good: 'Good', 'needs-improvement': 'Needs improvement', poor: 'Poor' };

/** A reading of a site's speed, by the devices Google has data from. */
type SpeedReading = Record<'phone' | 'desktop', SpeedFieldDto | null>;

/** Whether each measure is a tenth below where Poor begins: around the line, nothing is said twice. */
const wellBelowPoor = (f: SpeedFieldDto) => (['lcp', 'inp', 'cls'] as const).every((k) => (f.metrics[k]?.p75 ?? 0) <= THRESHOLDS[k][1] * 0.9);

/**
 * After a speed reading: the Core Web Vitals turned Poor. A site Poor from its first reading never turned.
 * Phones count, as Google indexes for phones, and desktops for a site it has no phone data of. Each is
 * compared with itself, and one without data this time says nothing: for a site with few visitors it
 * comes and goes.
 */
export async function speedAlert(m: MarketingService, site: SiteRow, before: SpeedReading | null, after: SpeedReading): Promise<void> {
  for (const device of ['phone', 'desktop'] as const) {
    const now = after[device];
    if (!now?.rating) continue;
    const was = before?.[device]?.rating ?? null;
    const kind = device === 'phone' ? 'speed' : 'speed-desktop';
    const stands = m.core.alerts.standing(alertKey(kind, site.id)) !== null;
    const counts = device === 'phone' || (!before?.phone && !after.phone);
    const poor = now.rating === 'poor' && (stands || (counts && was !== null && was !== 'poor'));
    if (!poor && !(stands && wellBelowPoor(now))) continue;
    await standOrClear(
      m,
      site,
      kind,
      poor
        ? {
            subject: `${site.title} turned slow for Chrome's users`,
            lines: [
              `Google rates its Core Web Vitals on ${device}s Poor now, from the last 28 days of Chrome's users.`,
              'The Speed view shows which measure, and Test now looks for why.',
              '',
              pageOf(m, site, 'speed'),
            ],
          }
        : null,
      { subject: `${site.title} is no longer slow`, lines: [`Google rates its Core Web Vitals on ${device}s ${RATING[now.rating]} again.`, '', pageOf(m, site, 'speed')] },
    );
  }
}

/**
 * After the top pages watch (watch.ts): the pages that broke and are not fine again. `fixed`: some were
 * fine again at this look; without one, the last that broke is just not watched any more, and the alert
 * ends without an email.
 */
export async function watchAlert(m: MarketingService, site: SiteRow, broken: BrokenPage[], fixed: boolean): Promise<void> {
  if (!m.isOn || m.core.alerts.standing(`down:${site.id}`)) return;
  const key = alertKey('watch', site.id);
  const stood = m.core.alerts.standing(key);
  // Another page broke since the email: said again, with all of them.
  if (stood && broken.some((p) => p.brokeAt > stood.since)) await m.core.alerts.clear(key, false);
  const shown = broken.slice(0, 10);
  await standOrClear(
    m,
    site,
    'watch',
    broken.length > 0
      ? {
          subject: broken.length === 1 ? `${site.title}: a top page broke` : `${site.title}: ${broken.length} top pages broke`,
          lines: [
            ...shown.map((p) => `${p.url}: ${p.problem}`),
            ...(broken.length > shown.length ? [`And ${broken.length - shown.length} more.`] : []),
            '',
            'These pages bring the site most of its visits.',
            '',
            pageOf(m, site),
          ],
        }
      : null,
    fixed ? { subject: `${site.title}: its top pages work again`, lines: ['', pageOf(m, site)] } : null,
  );
}
