// @docs marketing/speed
/**
 * A site's speed as Google measures it: Chrome's field data for its origin (CrUX: real visitors,
 * the last 28 days, fetched daily, with ten months of weekly history), and a lab test of its home
 * page at Google (PageSpeed Insights), run by hand. Both need the Google API key in Settings ->
 * Marketing; without it the Speed view says so and nothing is fetched.
 */
import { speedAlert } from './alerts.js';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { SiteSpeedDto, SpeedFieldDto, SpeedHistoryDto, SpeedLabDto, SpeedRating } from '../../../shared/marketing/types.js';
import { loadSite, type CoreServices, type JobContext, type SiteRow } from '../api.js';
import { GoogleApiError, queryCrux, queryCruxHistory, rateOrigin, type CruxFormFactor, type CruxHistory, type CruxRecord } from './google/crux.js';
import { runPageSpeed, type PageSpeedResult } from './google/pagespeed.js';
import { checkpoint, marketingOf } from './runtime.js';
import { mktSpeed } from './schema.js';
import type { MarketingService } from './service.js';

const DAY = 86_400_000;
/** CrUX moves a day at a time, and its history a week at a time (on Mondays). */
export const FIELD_EVERY_MS = DAY;
export const HISTORY_EVERY_MS = 7 * DAY;

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));
const parse = <T>(text: string | null | undefined): T | null => {
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
};

/** A key Google says is wrong, or not allowed for the API: Settings shows it on the key. */
export function keyProblemOf(err: unknown): string | null {
  return err instanceof GoogleApiError && err.reason !== null && err.reason.startsWith('API_KEY_') ? err.message : null;
}

function fieldDto(r: CruxRecord | null): SpeedFieldDto | null {
  return r ? { formFactor: r.formFactor, period: r.period, metrics: r.metrics, rating: rateOrigin(r) } : null;
}

const historyDto = (h: CruxHistory | null): SpeedHistoryDto | null => (h ? { formFactor: h.formFactor, periods: h.periods } : null);

const labDto = (r: PageSpeedResult | null): SpeedLabDto | null => r;

type Pair<T> = { phone: T | null; desktop: T | null };

/** The site's rating as Google's Core Web Vitals assessment gives it: phones first, as Google indexes for phones. */
export function ratingOf(field: Pair<SpeedFieldDto> | null): SpeedRating | null {
  return field?.phone?.rating ?? field?.desktop?.rating ?? null;
}

export function speedRow(m: MarketingService, siteId: number) {
  return m.core.db.select().from(mktSpeed).where(eq(mktSpeed.siteId, siteId)).get();
}

function putSpeed(m: MarketingService, siteId: number, patch: Partial<typeof mktSpeed.$inferInsert>): void {
  m.core.db
    .insert(mktSpeed)
    .values({ siteId, ...patch })
    .onConflictDoUpdate({ target: mktSpeed.siteId, set: patch })
    .run();
}

/**
 * Fetch the site's field data, and its history once a week. Phones and desktops each: a site with
 * few Chrome visitors has data for one, or neither ("not enough data" is not an error). Returns the
 * rating before and after. One fetch for a site at a time: what turned slow is told from the one before.
 */
export function fetchField(m: MarketingService, site: SiteRow): Promise<Rated> {
  return m.lookAt('speed', site, (now) => fetchRated(m, now));
}

interface Rated {
  before: SpeedRating | null;
  after: SpeedRating | null;
}

async function fetchRated(m: MarketingService, site: SiteRow): Promise<Rated> {
  const google = m.keyInUse('google');
  const origin = m.origin(site);
  const row = speedRow(m, site.id);
  const last = parse<Pair<SpeedFieldDto>>(row?.field);
  const before = ratingOf(last);
  if (!google || !origin) return { before, after: before };
  const now = Date.now();
  try {
    const ask = (formFactor: CruxFormFactor) => queryCrux(google.fetch, google.key, { origin, formFactor });
    const [phone, desktop] = await Promise.all([ask('PHONE'), ask('DESKTOP')]);
    const field: Pair<SpeedFieldDto> = { phone: fieldDto(phone), desktop: fieldDto(desktop) };
    const patch: Partial<typeof mktSpeed.$inferInsert> = { field: JSON.stringify(field), fieldAt: now, fieldError: null };
    if (!row?.historyAt || row.historyAt <= now - HISTORY_EVERY_MS) {
      const past = (formFactor: CruxFormFactor) => queryCruxHistory(google.fetch, google.key, { origin, formFactor });
      const [phoneH, desktopH] = await Promise.all([past('PHONE'), past('DESKTOP')]);
      patch.history = JSON.stringify({ phone: historyDto(phoneH), desktop: historyDto(desktopH) } satisfies Pair<SpeedHistoryDto>);
      patch.historyAt = now;
    }
    // Stopped while the last of it was asked: no alert goes about the site.
    m.assertOn();
    putSpeed(m, site.id, patch);
    google.note(null);
    const after = ratingOf(field);
    if (m.row(site.id)?.setUpAt) await speedAlert(m, site, last, field).catch((err: unknown) => m.log.warn(`Marketing: alert for ${site.slug} not sent: ${errMsg(err)}`));
    return { before, after };
  } catch (err) {
    // Refused by a switch-off or Stop, or said of a key that is gone: nothing about the site.
    if (!m.isOn || !google.stands()) throw err;
    putSpeed(m, site.id, { fieldAt: now, fieldError: errMsg(err) });
    const problem = keyProblemOf(err);
    if (problem) google.note(problem);
    throw err;
  }
}

export function speedDto(m: MarketingService, site: SiteRow): SiteSpeedDto {
  const row = speedRow(m, site.id);
  const field = parse<Pair<SpeedFieldDto>>(row?.field);
  return {
    keySet: m.settings.key('google') !== '',
    keyProblem: m.settings.problem('google'),
    origin: m.origin(site),
    field,
    rating: ratingOf(field),
    fieldAt: row?.fieldAt ?? null,
    fieldError: row?.fieldError ?? null,
    history: parse<Pair<SpeedHistoryDto>>(row?.history),
    lab: parse<{ mobile: SpeedLabDto | null; desktop: SpeedLabDto | null }>(row?.lab),
    labAt: row?.labAt ?? null,
    labError: row?.labError ?? null,
  };
}

// ------------------------------------------------------------ the lab test (a job: Google takes up to a minute and a half)

export const marketingSpeedTestPayload = z.object({ siteId: z.number().int() });

/** Test the site's home page at Google, on a phone and on a desktop, with the Agentic Browsing checks. */
export async function marketingSpeedTest(ctx: JobContext<z.infer<typeof marketingSpeedTestPayload>>, s: CoreServices): Promise<void> {
  const m = marketingOf(s).marketing;
  const site = loadSite(s.db, ctx.payload.siteId, { kinds: 'any' });
  const google = m.keyInUse('google');
  if (!google) throw new Error('No Google API key is set. Add one in Settings → Marketing.');
  const home = m.home(site);
  if (!home) throw new Error(m.noAddress(site) ?? 'The site has no address.');
  ctx.info(`Testing ${home} at Google, as a phone and as a desktop. This takes up to a minute and a half.`);
  const test = (strategy: 'mobile' | 'desktop') => runPageSpeed(google.fetch, google.key, { url: home, strategy, agentic: true });
  const [mobile, desktop] = await Promise.allSettled([test('mobile'), test('desktop')]);
  // Canceled, or switched off, while Google tested: the results from before stay, whatever came of these.
  checkpoint(ctx, m);
  const value = (r: PromiseSettledResult<PageSpeedResult>) => (r.status === 'fulfilled' ? labDto(r.value) : null);
  const failed = [mobile, desktop].flatMap((r) => (r.status === 'rejected' ? [errMsg(r.reason)] : []));
  const problem = [mobile, desktop].map((r) => (r.status === 'rejected' ? keyProblemOf(r.reason) : null)).find(Boolean);
  if (problem) google.note(problem);
  const lab = { mobile: value(mobile), desktop: value(desktop) };
  if (!lab.mobile && !lab.desktop) {
    putSpeed(m, site.id, { labError: failed[0] ?? 'Google did not answer.' });
    throw new Error(failed[0] ?? 'Google did not answer.');
  }
  putSpeed(m, site.id, { lab: JSON.stringify(lab), labAt: Date.now(), labError: failed[0] ?? null });
  for (const r of [lab.mobile, lab.desktop]) {
    if (!r) continue;
    ctx.info(`${r.strategy === 'mobile' ? 'Phone' : 'Desktop'}: performance ${r.performance ?? '-'} of 100${r.agentic?.score != null ? `, agent-ready checks ${r.agentic.score}% passed` : ''}.`);
  }
  for (const f of failed) ctx.warn(f);
}
