/**
 * PageSpeed Insights: Google runs Lighthouse on a page, from its own servers, while the request
 * waits. The lab numbers (one load, in a simulated phone or desktop) and, when asked, the
 * experimental Agentic Browsing checks: how well an AI agent can read and use the page. The field
 * data PSI also answers is left out: Google plans to stop including it, and points to the CrUX API
 * (crux.ts) instead.
 *
 * Checked 2026-12-21:
 * - https://pagespeedonline.googleapis.com/$discovery/rest?version=v5 (revision 20261218):
 *   `GET pagespeedonline/v5/runPagespeed`, `strategy` DESKTOP or MOBILE (desktop when not given),
 *   `category` repeated, one of them `AGENTIC_BROWSING`; its result is
 *   `lighthouseResult.categories["agentic-browsing"]`, the performance score
 *   `lighthouseResult.categories.performance.score` (0-1, can be null).
 * - https://developers.google.com/speed/docs/insights/v5/get-started (updated 2025-08-28): the plan
 *   to stop including field data. It says a key is optional; without one Google answered 429 with
 *   a daily quota of 0 (2026-12-21), so the panel always sends one. Google's docs give no quota
 *   figure; the project's Quotas page in the Cloud console has it.
 * - https://developer.chrome.com/docs/lighthouse/agentic-browsing/scoring (updated 2026-05-05):
 *   the category is experimental, and shown as a fraction of checks passed, not a 0-100 score.
 * - Lighthouse's source (github.com/GoogleChrome/lighthouse, main on 2026-12-21):
 *   core/config/agentic-browsing-config.js (the category's seven checks, weight 1 each, display
 *   mode "fraction"), report/renderer/report-utils.js (how the fraction counts: a check passes at
 *   a score of 0.9; not applicable, manual and informative ones count neither way; an error fails),
 *   core/lib/lh-error.js (the error codes and their words).
 */
// @docs marketing/speed, security/privacy
import type { FetchFn } from '../../api.js';
import { arr, callGoogle, GoogleApiError, keyHeaders, num, obj, str, time, webAddress } from './crux.js';

export const PAGESPEED_URL = 'https://pagespeedonline.googleapis.com/pagespeedonline/v5/runPagespeed';
/** Google loads and tests the page while the request waits; a slow page takes it a while. */
export const PAGESPEED_TIMEOUT_MS = 90_000;
const PSI_API = 'the PageSpeed Insights API';

/** Lighthouse's pass mark for a check (shared/util.js, `PASS_THRESHOLD`). */
const PASS_SCORE = 0.9;

export type PageSpeedStrategy = 'mobile' | 'desktop';

export interface AgenticAudit {
  id: string;
  /** Lighthouse's title, which already says whether the check passed ("llms.txt does not follow recommendations"). */
  title: string;
  /** null: not applicable to the page, or only informative. */
  passed: boolean | null;
}

export interface PageSpeedResult {
  /** The page tested, after redirects. */
  url: string;
  strategy: PageSpeedStrategy;
  fetchedAt: number;
  /** Lighthouse's performance score, 0-100. */
  performance: number | null;
  /** One lab load: ms, and CLS as a score. */
  lab: { lcp: number | null; cls: number | null; tbt: number | null; fcp: number | null; si: number | null };
  /** Not asked for, or not in Google's answer (a warning says which). */
  agentic: { score: number | null; audits: AgenticAudit[] } | null;
  /** Lighthouse's own warnings about the run: results that may be off. */
  warnings: string[];
}

/** Lighthouse's audits for the lab numbers. */
const LAB_AUDITS = {
  lcp: 'largest-contentful-paint',
  cls: 'cumulative-layout-shift',
  tbt: 'total-blocking-time',
  fcp: 'first-contentful-paint',
  si: 'speed-index',
} as const;

const score100 = (v: unknown): number | null => {
  const n = num(v);
  return n === null ? null : Math.round(n * 100);
};

/** Whether a check passed, as Lighthouse's report counts it for the category's fraction. */
function passedOf(audit: Record<string, unknown> | null): boolean | null {
  const mode = str(audit?.scoreDisplayMode);
  if (!audit || mode === 'notApplicable' || mode === 'manual' || mode === 'informative') return null;
  if (mode === 'error') return false;
  const score = num(audit.score);
  return score === null ? null : score >= PASS_SCORE;
}

/**
 * The Agentic Browsing checks, in Lighthouse's order, and the share of them that passed, 0-100:
 * the fraction PageSpeed Insights shows ("2/3"), as this category has no weighted score.
 */
function agenticOf(category: Record<string, unknown>, audits: Record<string, unknown>): NonNullable<PageSpeedResult['agentic']> {
  const list = arr(category.auditRefs).flatMap((r): AgenticAudit[] => {
    const ref = obj(r);
    const id = str(ref?.id);
    if (!id || ref?.group === 'hidden') return [];
    const audit = obj(audits[id]);
    return [{ id, title: str(audit?.title) ?? id, passed: passedOf(audit) }];
  });
  const counted = list.filter((a) => a.passed !== null);
  const passed = counted.filter((a) => a.passed).length;
  return { score: counted.length ? Math.round((100 * passed) / counted.length) : null, audits: list };
}

/**
 * Google's answer to a page it could not test, in plain words. PSI words it "Lighthouse returned
 * error: FAILED_DOCUMENT_REQUEST. Lighthouse was unable to reliably load the page you requested.
 * … (Details: net::ERR_CONNECTION_REFUSED)": Lighthouse's sentence is kept, as it says what
 * happened (a firewall that blocked Google, a 404, a certificate), and its code is the reason.
 */
function lighthouseFailure(err: GoogleApiError, url: string): GoogleApiError {
  const m = /^Lighthouse returned error: ([A-Z0-9_]+)\.?\s*([\s\S]*)$/.exec(err.said ?? '');
  if (!m) return err;
  const [, code = '', words = ''] = m;
  return new GoogleApiError(`Google could not test ${url} (${code})${words ? `: ${words}` : '.'}`, err.googleStatus, code, err.said);
}

/**
 * Test a page with Lighthouse at Google: its performance and lab numbers, and with `agentic` the
 * Agentic Browsing checks too. Takes many seconds: Google loads the page as the request waits.
 */
export async function runPageSpeed(
  fetchImpl: FetchFn,
  apiKey: string,
  q: { url: string; strategy: PageSpeedStrategy; agentic?: boolean },
): Promise<PageSpeedResult> {
  const target = webAddress(q.url).href;
  const params = new URLSearchParams({ url: target, strategy: q.strategy === 'mobile' ? 'MOBILE' : 'DESKTOP' });
  params.append('category', 'PERFORMANCE');
  if (q.agentic) params.append('category', 'AGENTIC_BROWSING');
  let answer: Record<string, unknown> | null;
  try {
    answer = obj(
      await callGoogle(fetchImpl, `${PAGESPEED_URL}?${params.toString()}`, { method: 'GET', headers: keyHeaders(apiKey) }, {
        api: PSI_API,
        timeoutMs: PAGESPEED_TIMEOUT_MS,
        secret: apiKey,
      }),
    );
  } catch (err) {
    throw err instanceof GoogleApiError ? lighthouseFailure(err, target) : err;
  }
  const lh = obj(answer?.lighthouseResult);
  if (!lh) throw new GoogleApiError(`Google's answer had no test result for ${target}.`, 200, 'no_result');
  // Older answers carry `NO_ERROR` here; a real one means the run's numbers are not to be trusted.
  const runtime = obj(lh.runtimeError);
  const code = str(runtime?.code);
  if (code && code !== 'NO_ERROR') {
    const words = str(runtime?.message);
    throw new GoogleApiError(`Google could not test ${target} (${code})${words ? `: ${words}` : '.'}`, 200, code, words);
  }

  const audits = obj(lh.audits) ?? {};
  const categories = obj(lh.categories) ?? {};
  const lab = (id: string) => num(obj(audits[id])?.numericValue);
  const warnings = arr(lh.runWarnings)
    .map(str)
    .filter((w): w is string => w !== null);
  let agentic: PageSpeedResult['agentic'] = null;
  if (q.agentic) {
    const category = obj(categories['agentic-browsing']);
    if (category) agentic = agenticOf(category, audits);
    // Experimental: Google may run it for some pages and not others, or drop it.
    else warnings.push('Google did not run the Agentic Browsing checks.');
  }
  return {
    url: str(lh.mainDocumentUrl) ?? str(lh.finalDisplayedUrl) ?? str(lh.finalUrl) ?? str(answer?.id) ?? target,
    strategy: q.strategy,
    fetchedAt: time(lh.fetchTime) ?? time(answer?.analysisUTCTimestamp) ?? Date.now(),
    performance: score100(obj(categories.performance)?.score),
    lab: {
      lcp: lab(LAB_AUDITS.lcp),
      cls: lab(LAB_AUDITS.cls),
      tbt: lab(LAB_AUDITS.tbt),
      fcp: lab(LAB_AUDITS.fcp),
      si: lab(LAB_AUDITS.si),
    },
    agentic,
    warnings,
  };
}
