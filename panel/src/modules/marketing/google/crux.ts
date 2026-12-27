/**
 * The Chrome UX Report (CrUX): how real Chrome users found a site over the last 28 days, and how
 * that moved week by week - the field data behind Google's Core Web Vitals. Free with an API key,
 * and where Google now sends people for field data: PageSpeed Insights plans to stop carrying it.
 *
 * This file also holds what the module's other Google clients (pagespeed.ts, webRisk.ts,
 * statusFeed.ts, inspection.ts) share: the call, its error, and reading Google's JSON.
 *
 * Checked 2026-12-21:
 * - https://developer.chrome.com/docs/crux/api (updated 2026-11-11): `records:queryRecord`, the
 *   metric names, CLS's p75 as a string, 150 queries a minute per Google Cloud project, free, and
 *   no more to be had for money.
 * - https://developer.chrome.com/docs/crux/history-api (updated 2025-04-11): `records:queryHistoryRecord`,
 *   40 weekly periods kept, 25 answered unless `collectionPeriodCount` (1-40) says otherwise, updated
 *   on Mondays; a week without enough data has `"NaN"` densities and null percentiles. The 150 a
 *   minute are shared with `queryRecord`.
 * - https://developer.chrome.com/docs/crux/guides/crux-api: an origin without data is a 404,
 *   "chrome ux report data not found".
 * - https://developers.google.com/speed/docs/insights/v5/about (updated 2024-10-21) and
 *   https://web.dev/articles/vitals, /lcp, /inp, /cls, /fcp, /ttfb: the thresholds, and the Core
 *   Web Vitals assessment.
 * - https://cloud.google.com/docs/authentication/api-keys-use (updated 2026-12-16): the API key goes
 *   in the `x-goog-api-key` header, not the URL, where it ends up in logs. CrUX, PageSpeed Insights
 *   and Web Risk all read it there (a wrong key in it got API_KEY_INVALID from each, 2026-12-21).
 * - https://github.com/googleapis/googleapis/blob/master/google/api/error_reason.proto: the reasons
 *   in Google's error answers (`SERVICE_DISABLED`, `BILLING_DISABLED`, `API_KEY_INVALID` ...).
 */
// @docs marketing/speed, security/privacy
import { AppError, badRequest, conflict, type FetchFn } from '../../api.js';

// ------------------------------------------------------------ calling Google (shared by the module's Google clients)

/**
 * An answer of Google's other than success, in plain words, or no answer at all. The message never
 * holds the API key or access token the call was made with: it is shown, and logged.
 */
export class GoogleApiError extends AppError {
  constructor(
    message: string,
    /** Google's HTTP status; 0 when nothing came back. */
    readonly googleStatus: number,
    /**
     * Why, as Google put it: the ErrorInfo reason (`SERVICE_DISABLED`, `API_KEY_INVALID`,
     * `RATE_LIMIT_EXCEEDED`), else its status (`PERMISSION_DENIED`); a Lighthouse error code from
     * PageSpeed Insights; `timeout` or `unreachable` when nothing came back.
     */
    readonly reason: string | null,
    /** Google's own words, when it gave any: for a caller that puts a case of its own in plainer ones. */
    readonly said: string | null = null,
  ) {
    super('bad_gateway', 502, message);
    this.name = 'GoogleApiError';
  }
}

/** What a call to Google is, for its messages. */
export interface GoogleCall {
  /** What the messages call the service: "the Web Risk API". */
  api: string;
  timeoutMs: number;
  /** The API key or access token, kept out of every message. */
  secret?: string;
  /** Whose Google Cloud project an API is turned on in. "the API key's Google Cloud project" when not said. */
  project?: string;
}

/** A finite number, or a string of one: Google writes CLS, and 64-bit numbers, as strings. */
export function num(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : null;
}
/** An object of Google's JSON, which the module takes as unknown. */
export const obj = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
export const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
/** A string with something in it, trimmed. */
export const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);
/** A time Google wrote as RFC 3339 text, in ms. */
export function time(v: unknown): number | null {
  const s = str(v);
  const ms = s === null ? Number.NaN : Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const clip = (s: string, max = 400) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** The text without the secret, as typed or as a URL carries it. Too short to be a real key or token, it is nobody's secret. */
function hide(text: string, secret: string | undefined): string {
  const s = secret?.trim();
  if (!s || s.length < 8) return text;
  let out = text;
  for (const form of new Set([s, encodeURIComponent(s)])) out = out.split(form).join('[hidden]');
  return out;
}

/** The API key, in the header Google reads it from: in the URL it would end up in logs. */
export function keyHeaders(apiKey: string): Record<string, string> {
  const key = apiKey.trim();
  if (!key) throw conflict('No Google API key is set.');
  return { 'x-goog-api-key': key, accept: 'application/json' };
}

/** An http(s) address, or a 400 that says it is not one. */
export function webAddress(url: string): URL {
  let parsed: URL | null = null;
  try {
    parsed = new URL(url.trim());
  } catch {
    // Said below.
  }
  if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) {
    throw badRequest(`${clip(url, 200)} is not a web address.`);
  }
  return parsed;
}

/**
 * One request to Google, and its JSON. No answer within `timeoutMs` (the body's time included),
 * an error status, or an answer that is not JSON, is a GoogleApiError in plain words.
 */
export async function callGoogle(fetchImpl: FetchFn, url: string, init: RequestInit, call: GoogleCall): Promise<unknown> {
  let status: number;
  let ok: boolean;
  let text: string;
  try {
    const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(call.timeoutMs) });
    status = res.status;
    ok = res.ok;
    text = await res.text();
  } catch (err) {
    throw noAnswer(err, call);
  }
  if (!ok) throw googleFailure(status, text, call);
  if (!text.trim()) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new GoogleApiError(`The answer from ${call.api} was not JSON.`, status, 'not_json');
  }
}

function noAnswer(err: unknown, call: GoogleCall): GoogleApiError {
  // fetch rejects with the signal's DOMException, whether the headers or the body were late.
  const name = err !== null && typeof err === 'object' && 'name' in err ? String(err.name) : '';
  if (name === 'TimeoutError' || name === 'AbortError') {
    return new GoogleApiError(`${capital(call.api)} did not answer within ${Math.round(call.timeoutMs / 1000)} s.`, 0, 'timeout');
  }
  // fetch says only "fetch failed"; what failed is its cause.
  let why = String(err);
  if (err instanceof Error) {
    const cause = err.cause instanceof Error ? err.cause.message : '';
    why = cause && !err.message.includes(cause) ? `${err.message} (${cause})` : err.message;
  }
  return new GoogleApiError(hide(`${capital(call.api)} did not answer: ${clip(why)}`, call.secret), 0, 'unreachable');
}

const QUOTA_REASONS = new Set([
  'RATE_LIMIT_EXCEEDED',
  'RESOURCE_QUOTA_EXCEEDED',
  'RESOURCE_EXHAUSTED',
  // The older APIs' words for it, in `errors[].reason`.
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'dailyLimitExceeded',
  'quotaExceeded',
]);

/** A limit used up: Google's 429, or one of its reasons for that under another status. */
export function isQuota(status: number, reason: string | null): boolean {
  return status === 429 || (reason !== null && QUOTA_REASONS.has(reason));
}

/** A link into the Cloud console from Google's answer, where an API or billing is turned on. Nothing else is passed on. */
function consoleLink(url: string | null): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && /^console\.(developers|cloud)\.google\.com$/.test(u.hostname) ? u.href : null;
  } catch {
    return null;
  }
}

/**
 * Google's error answer in plain words. Its JSON is `{ error: { code, message, status, details } }`,
 * the details holding a google.rpc.ErrorInfo with the reason, and for an API or billing that is off,
 * a link to where it is turned on; without JSON, the status says it.
 */
export function googleFailure(status: number, text: string, call: GoogleCall): GoogleApiError {
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON: the status says it.
  }
  const error = obj(obj(body)?.error);
  const details = arr(error?.details).map(obj);
  const info = details.find((d) => str(d?.['@type'])?.endsWith('google.rpc.ErrorInfo'));
  const reason = str(info?.reason) ?? str(obj(arr(error?.errors)[0])?.reason) ?? str(error?.status);
  const message = str(error?.message);
  const said = message ? hide(clip(message), call.secret) : null;
  const help = details.find((d) => str(d?.['@type'])?.endsWith('google.rpc.Help'));
  const link = consoleLink(str(obj(info?.metadata)?.activationUrl)) ?? consoleLink(str(obj(arr(help?.links)[0])?.url));
  return new GoogleApiError(hide(plainWords(status, reason, said, link, call), call.secret), status, reason, said);
}

function plainWords(status: number, reason: string | null, said: string | null, link: string | null, call: GoogleCall): string {
  const google = said ? `Google: ${said}` : `Google answered HTTP ${status}.`;
  const project = call.project ?? "the API key's Google Cloud project";
  const turnOn = `Turn it on ${link ? `at ${link}` : 'in the Google Cloud console'}, then try again in a few minutes.`;
  switch (reason) {
    case 'SERVICE_DISABLED':
      return `${capital(call.api)} is not turned on in ${project}. ${turnOn}`;
    case 'BILLING_DISABLED':
      return `${capital(call.api)} needs billing turned on in ${project}. ${turnOn}`;
    case 'API_KEY_INVALID':
      return 'Google does not accept the API key. Check that it was pasted whole, and that it still exists in the Google Cloud console.';
    case 'API_KEY_SERVICE_BLOCKED':
      return `The API key is not allowed to call ${call.api}. Add it to the key's API restrictions in the Google Cloud console.`;
    case 'API_KEY_HTTP_REFERRER_BLOCKED':
      return 'The API key only works from websites, and the panel calls Google from its server. Restrict the key by IP address, or to its APIs only.';
    case 'API_KEY_IP_ADDRESS_BLOCKED':
      return "The API key only works from other IP addresses. Add this server's address to the key's restrictions.";
  }
  if (isQuota(status, reason)) return `Google's limit for ${call.api} is used up for now. ${google}`;
  // Only an access token gets a 401: an API key that is wrong is a 400.
  if (status === 401) return 'Google no longer accepts the access token: it expired, or the access was removed.';
  return google;
}

// ------------------------------------------------------------ the Chrome UX Report

export const CRUX = {
  record: 'https://chromeuxreport.googleapis.com/v1/records:queryRecord',
  history: 'https://chromeuxreport.googleapis.com/v1/records:queryHistoryRecord',
} as const;

const CRUX_CALL = { api: 'the Chrome UX Report API', timeoutMs: 20_000 } as const;

export type CwvMetric = 'lcp' | 'inp' | 'cls' | 'fcp' | 'ttfb';
export type CruxFormFactor = 'PHONE' | 'DESKTOP';
export type Rating = 'good' | 'needs-improvement' | 'poor';

const METRICS: readonly CwvMetric[] = ['lcp', 'inp', 'cls', 'fcp', 'ttfb'];

/** Google's names. TTFB is still "experimental" in CrUX, though web.dev gives it thresholds like the rest. */
const GOOGLE_NAMES: Record<CwvMetric, string> = {
  lcp: 'largest_contentful_paint',
  inp: 'interaction_to_next_paint',
  cls: 'cumulative_layout_shift',
  fcp: 'first_contentful_paint',
  ttfb: 'experimental_time_to_first_byte',
};

/** A metric over the period: ms, or for CLS a score. */
export interface CruxMetric {
  /** What 75% of page loads were at or under: the number Google rates. */
  p75: number;
  /** The shares of page loads (0-1) in Google's good and poor ranges; the rest needed improvement. */
  good: number;
  poor: number;
}

export interface CruxRecord {
  formFactor: CruxFormFactor;
  /** The 28 days the numbers are for, YYYY-MM-DD. */
  period: { from: string; to: string };
  /** The metrics Google had enough data for. */
  metrics: Partial<Record<CwvMetric, CruxMetric>>;
}

export interface CruxHistory {
  formFactor: CruxFormFactor;
  /**
   * Oldest first, a week apart, each the 28 days to its end, so they overlap. A metric Google has
   * no week of is left out; a week without enough data for it is null.
   */
  periods: { from: string; to: string; p75: Partial<Record<CwvMetric, number | null>> }[];
}

/** Every week Google keeps (it answers 25 unless asked): the same one query either way. */
export const CRUX_HISTORY_WEEKS = 40;

/** CrUX keys data by origin: scheme, host and port, without a path or a trailing slash. */
function originOf(origin: string): string {
  return webAddress(origin).origin;
}

/** Google's `{ year, month, day }` as YYYY-MM-DD. */
function dayOf(v: unknown): string | null {
  const d = obj(v);
  const year = num(d?.year);
  const month = num(d?.month);
  const day = num(d?.day);
  if (year === null || month === null || day === null) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** A metric's p75 and its histogram's first (good) and last (poor) bins; null without them. */
function metricOf(v: unknown): CruxMetric | null {
  const m = obj(v);
  const p75 = num(obj(m?.percentiles)?.p75);
  const densities = arr(m?.histogram).map((bin) => num(obj(bin)?.density));
  if (p75 === null || densities.length < 2 || densities.some((d) => d === null)) return null;
  return { p75, good: densities[0] ?? 0, poor: densities.at(-1) ?? 0 };
}

/** The record Google has, or null when it has none: too few Chrome users visited. */
async function askCrux(fetchImpl: FetchFn, apiKey: string, url: string, body: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  const init: RequestInit = {
    method: 'POST',
    headers: { ...keyHeaders(apiKey), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
  try {
    return obj(obj(await callGoogle(fetchImpl, url, init, { ...CRUX_CALL, secret: apiKey }))?.record);
  } catch (err) {
    // "chrome ux report data not found": not an error, a site Google cannot say anything about yet.
    if (err instanceof GoogleApiError && err.googleStatus === 404) return null;
    throw err;
  }
}

/** The last 28 days of an origin on phones or desktops. Null when Google has too little data for it. */
export async function queryCrux(
  fetchImpl: FetchFn,
  apiKey: string,
  q: { origin: string; formFactor: CruxFormFactor },
): Promise<CruxRecord | null> {
  const record = await askCrux(fetchImpl, apiKey, CRUX.record, {
    origin: originOf(q.origin),
    formFactor: q.formFactor,
    metrics: METRICS.map((m) => GOOGLE_NAMES[m]),
  });
  if (!record) return null;
  const given = obj(record.metrics);
  const metrics: Partial<Record<CwvMetric, CruxMetric>> = {};
  for (const m of METRICS) {
    const value = metricOf(given?.[GOOGLE_NAMES[m]]);
    if (value) metrics[m] = value;
  }
  const period = obj(record.collectionPeriod);
  return { formFactor: q.formFactor, period: { from: dayOf(period?.firstDate) ?? '', to: dayOf(period?.lastDate) ?? '' }, metrics };
}

/**
 * An origin's p75s week by week: by default all 40 weeks Google keeps, about ten months. Google
 * adds a week each Monday. Null when Google has too little data for the origin.
 */
export async function queryCruxHistory(
  fetchImpl: FetchFn,
  apiKey: string,
  q: { origin: string; formFactor: CruxFormFactor; weeks?: number },
): Promise<CruxHistory | null> {
  const weeks = q.weeks !== undefined && Number.isFinite(q.weeks) ? Math.min(CRUX_HISTORY_WEEKS, Math.max(1, Math.round(q.weeks))) : CRUX_HISTORY_WEEKS;
  const record = await askCrux(fetchImpl, apiKey, CRUX.history, {
    origin: originOf(q.origin),
    formFactor: q.formFactor,
    metrics: METRICS.map((m) => GOOGLE_NAMES[m]),
    collectionPeriodCount: weeks,
  });
  if (!record) return null;
  const given = obj(record.metrics);
  const series = METRICS.flatMap((metric) => {
    const m = obj(given?.[GOOGLE_NAMES[metric]]);
    return m ? [{ metric, p75s: arr(obj(m.percentilesTimeseries)?.p75s) }] : [];
  });
  return {
    formFactor: q.formFactor,
    periods: arr(record.collectionPeriods).map((p, i) => {
      const p75: Partial<Record<CwvMetric, number | null>> = {};
      // A week without enough data: null, and "NaN" would be too.
      for (const s of series) p75[s.metric] = num(s.p75s[i]);
      return { from: dayOf(obj(p)?.firstDate) ?? '', to: dayOf(obj(p)?.lastDate) ?? '', p75 };
    }),
  };
}

/** Google's thresholds for a p75: good up to the first, needs improvement up to the second, poor above. */
export const THRESHOLDS: Record<CwvMetric, readonly [good: number, poor: number]> = {
  lcp: [2500, 4000],
  inp: [200, 500],
  cls: [0.1, 0.25],
  fcp: [1800, 3000],
  ttfb: [800, 1800],
};

/** Good, needs improvement or poor, as PageSpeed Insights and web.dev rate a p75: both ends belong to the better side. */
export function rateMetric(metric: CwvMetric, p75: number): Rating {
  const [good, poor] = THRESHOLDS[metric];
  return p75 <= good ? 'good' : p75 <= poor ? 'needs-improvement' : 'poor';
}

/**
 * The Core Web Vitals assessment of LCP, INP and CLS: poor if one is poor, good if all are good,
 * otherwise needs improvement. As PageSpeed Insights does it, an origin without enough INP data is
 * assessed on LCP and CLS - a site whose visitors rarely click has no INP - and one without LCP or
 * CLS is not assessed: null.
 */
export function rateOrigin(record: Pick<CruxRecord, 'metrics'>): Rating | null {
  const { lcp, inp, cls } = record.metrics;
  if (!lcp || !cls) return null;
  const ratings = [rateMetric('lcp', lcp.p75), rateMetric('cls', cls.p75), ...(inp ? [rateMetric('inp', inp.p75)] : [])];
  if (ratings.includes('poor')) return 'poor';
  return ratings.every((r) => r === 'good') ? 'good' : 'needs-improvement';
}
