// @docs marketing/alerts, security/privacy
/**
 * The monthly report (Settings -> Marketing -> Monthly report): one email to the alert address on
 * the 3rd of each month - when Google's numbers for the month before are final - with a few lines
 * for each site that is set up or linked to Search Console. Everything in it is already stored.
 */
import { and, count, desc, eq, gte, isNotNull, lt, lte, sql } from 'drizzle-orm';
import type { MarketingCheckDto, SpeedRating } from '../../../shared/marketing/types.js';
import { panelUrl, type SiteRow } from '../api.js';
import { mktAiRuns, mktBingDaily, mktIndexDaily, mktSites, mktWatch, siteSearchConsole, siteSearchDaily } from './schema.js';
import type { MarketingService } from './service.js';
import { ratingOf, speedRow } from './speed.js';

/** The month reported last, `YYYY-MM`: one email a month, however often the task runs. */
export const REPORT_SENT_KEY = 'marketing.reportSent';
/** The day of the month it goes: Google's numbers lag two or three days. */
export const REPORT_DAY = 3;

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const fmt = (n: number) => Math.round(n).toLocaleString('en-US');
const pad = (n: number) => String(n).padStart(2, '0');

/** The month to report on now, `YYYY-MM`, or null when none is due. */
export function reportDue(now: number, sent: string | null): string | null {
  const d = new Date(now);
  if (d.getUTCDate() < REPORT_DAY) return null;
  const prev = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1));
  const month = `${prev.getUTCFullYear()}-${pad(prev.getUTCMonth() + 1)}`;
  return sent === month ? null : month;
}

/** The first and last day of a month, and of the month before it. */
function bounds(month: string) {
  const [y, mo] = month.split('-').map(Number) as [number, number];
  const day = (date: Date) => date.toISOString().slice(0, 10);
  return {
    from: day(new Date(Date.UTC(y, mo - 1, 1))),
    to: day(new Date(Date.UTC(y, mo, 0))),
    prevFrom: day(new Date(Date.UTC(y, mo - 2, 1))),
    prevTo: day(new Date(Date.UTC(y, mo - 1, 0))),
    startMs: Date.UTC(y, mo - 1, 1),
    endMs: Date.UTC(y, mo, 1),
    name: `${MONTHS[mo - 1]} ${y}`,
  };
}

function change(now: number, before: number): string {
  if (before === 0) return '';
  const pct = Math.round(((now - before) / before) * 100);
  return pct === 0 ? ' (as the month before)' : ` (${pct > 0 ? '+' : ''}${pct}% on the month before)`;
}

const RATING: Record<SpeedRating, string> = { good: 'Good', 'needs-improvement': 'Needs improvement', poor: 'Poor' };

/** The lines of one site. */
export function siteLines(m: MarketingService, site: SiteRow, month: string): string[] {
  const db = m.core.db;
  const b = bounds(month);
  const lines: string[] = [`${site.title} - ${m.home(site) ?? site.slug}`];
  const google = (from: string, to: string) =>
    db
      .select({
        clicks: sql<number>`coalesce(sum(${siteSearchDaily.clicks}), 0)`,
        impressions: sql<number>`coalesce(sum(${siteSearchDaily.impressions}), 0)`,
        position: sql<number | null>`sum(${siteSearchDaily.position} * ${siteSearchDaily.impressions}) / nullif(sum(${siteSearchDaily.impressions}), 0)`,
      })
      .from(siteSearchDaily)
      .where(and(eq(siteSearchDaily.siteId, site.id), gte(siteSearchDaily.day, from), lte(siteSearchDaily.day, to)))
      .get();
  if (db.select({ siteId: siteSearchConsole.siteId }).from(siteSearchConsole).where(eq(siteSearchConsole.siteId, site.id)).get()) {
    const now = google(b.from, b.to);
    const before = google(b.prevFrom, b.prevTo);
    if (now) {
      lines.push(
        `  Google: ${fmt(now.clicks)} clicks${change(now.clicks, before?.clicks ?? 0)}, ${fmt(now.impressions)} impressions${
          now.position !== null ? `, average position ${now.position.toFixed(1)}` : ''
        }`,
      );
    }
  }
  const bing = db
    .select({ clicks: sql<number | null>`sum(${mktBingDaily.clicks})`, impressions: sql<number | null>`sum(${mktBingDaily.impressions})` })
    .from(mktBingDaily)
    .where(and(eq(mktBingDaily.siteId, site.id), gte(mktBingDaily.day, b.from), lte(mktBingDaily.day, b.to)))
    .get();
  if (bing?.clicks !== null && bing?.clicks !== undefined) lines.push(`  Bing: ${fmt(bing.clicks)} clicks, ${fmt(bing.impressions ?? 0)} impressions`);
  const indexed = db
    .select({ indexed: mktIndexDaily.indexed })
    .from(mktIndexDaily)
    .where(and(eq(mktIndexDaily.siteId, site.id), lte(mktIndexDaily.day, b.to)))
    .orderBy(desc(mktIndexDaily.day))
    .limit(1)
    .get();
  if (indexed) lines.push(`  Pages in Google: ${fmt(indexed.indexed)}`);
  const ai = db
    .select({ asked: count(), cited: sql<number>`coalesce(sum(${mktAiRuns.cited}), 0)` })
    .from(mktAiRuns)
    .where(and(eq(mktAiRuns.siteId, site.id), gte(mktAiRuns.askedAt, b.startMs), lt(mktAiRuns.askedAt, b.endMs), sql`${mktAiRuns.error} is null`))
    .get();
  if (ai && ai.asked > 0) lines.push(`  AI answers: cited the site in ${fmt(ai.cited)} of ${fmt(ai.asked)}`);
  const speed = speedRow(m, site.id);
  const rating = speed?.field ? ratingOf(JSON.parse(speed.field) as Parameters<typeof ratingOf>[0]) : null;
  if (rating) lines.push(`  Speed (Chrome's users): ${RATING[rating]}`);
  const row = m.row(site.id);
  const problems = (row?.checks ? (JSON.parse(row.checks) as MarketingCheckDto[]) : []).filter((c) => c.state === 'fail' || c.state === 'warn');
  const broken = db.select({ n: count() }).from(mktWatch).where(and(eq(mktWatch.siteId, site.id), isNotNull(mktWatch.problem))).get()?.n ?? 0;
  for (const c of problems.slice(0, 5)) lines.push(`  ! ${c.title}`);
  if (broken > 0) lines.push(`  ! ${broken === 1 ? '1 top page has' : `${broken} top pages have`} a problem`);
  if (lines.length === 1) lines.push('  Nothing measured yet.');
  return lines;
}

/** Send the report when one is due and wanted. Returns what happened, for the task's line. */
export async function sendMonthlyReport(m: MarketingService, now = Date.now()): Promise<'sent' | 'not-due' | 'no-sites' | 'no-address' | 'failed'> {
  if (!m.settings.get().monthlyReport) return 'not-due';
  const sentRaw = m.core.settings.getRaw(REPORT_SENT_KEY);
  const month = reportDue(now, typeof sentRaw === 'string' ? sentRaw : null);
  if (!month) return 'not-due';
  if (!(m.core.settings.get('alertEmail') ?? '').trim()) return 'no-address';
  const db = m.core.db;
  const ids = new Set([
    ...db.select({ siteId: mktSites.siteId }).from(mktSites).where(isNotNull(mktSites.setUpAt)).all().map((r) => r.siteId),
    ...db.select({ siteId: siteSearchConsole.siteId }).from(siteSearchConsole).all().map((r) => r.siteId),
  ]);
  const sites = [...ids].map((id) => m.site(id)).filter((s): s is SiteRow => !!s && s.status !== 'deleting').sort((a, b) => a.title.localeCompare(b.title));
  if (sites.length === 0) {
    m.core.settings.setRaw(REPORT_SENT_KEY, month);
    return 'no-sites';
  }
  const b = bounds(month);
  const base = panelUrl(m.core.config);
  const body = [`Your sites in search, ${b.name}.`, '', ...sites.flatMap((s) => [...siteLines(m, s, month), '']), base ? `${base}/marketing` : 'Sites → Marketing'].join('\n');
  try {
    const ok = await m.core.mail.notifyOperator(`Marketing report: ${b.name}`, body);
    if (!ok) return 'failed';
  } catch (err) {
    m.log.warn(`Marketing: the monthly report was not sent: ${err instanceof Error ? err.message : String(err)}`);
    return 'failed';
  }
  m.core.settings.setRaw(REPORT_SENT_KEY, month);
  return 'sent';
}
