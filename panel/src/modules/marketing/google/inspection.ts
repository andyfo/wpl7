/**
 * Search Console's URL Inspection: whether Google has a page in its index, and why not - Search
 * Console's own verdict for one URL, with the Google account's access token (the Search Console
 * connection's, scope `webmasters` or `webmasters.readonly`).
 *
 * Checked 2026-12-21:
 * - https://developers.google.com/webmaster-tools/v1/urlInspection.index/inspect (updated
 *   2024-07-23): `POST https://searchconsole.googleapis.com/v1/urlInspection/index:inspect` with
 *   `inspectionUrl`, `siteUrl` (the property: `sc-domain:example.com` or `https://example.com/`)
 *   and `languageCode` (default en-US, for "translated issue messages"); only the indexed version
 *   can be inspected, not the live page.
 * - https://developers.google.com/webmaster-tools/v1/urlInspection.index/UrlInspectionResult
 *   (updated 2025-01-21) and the discovery document (revision 20261216): `inspectionResultLink`,
 *   `indexStatusResult` with `verdict` PASS ("Valid"), NEUTRAL ("Excluded"), FAIL ("Error"),
 *   PARTIAL ("Reserved, no longer in use"), VERDICT_UNSPECIFIED; `coverageState` is free text
 *   ("Submitted and indexed"); `lastCrawlTime` and `googleCanonical` are absent when Google never
 *   crawled or indexed the page.
 * - https://developers.google.com/webmaster-tools/limits (updated 2025-08-28): per property 2,000
 *   inspections a day and 600 a minute; per project 10,000,000 a day and 15,000 a minute.
 * - https://developers.google.com/search/blog/2022/01/url-inspection-api: the answer's example.
 */
// @docs marketing/google
import type { FetchFn } from '../../api.js';
import { callGoogle, GoogleApiError, isQuota, obj, str, time } from './crux.js';

export const INSPECT_URL = 'https://searchconsole.googleapis.com/v1/urlInspection/index:inspect';
const INSPECTION_CALL = {
  api: "Search Console's URL Inspection API",
  timeoutMs: 20_000,
  project: "the Google Cloud project of the panel's Google client",
} as const;

/** Google's limits per property. */
export const INSPECTIONS_PER_DAY = 2000;
export const INSPECTIONS_PER_MINUTE = 600;

/**
 * Google's limit on inspections is used up. With one inspection at a time the 600 a minute are
 * out of reach, so it is the property's 2,000 a day: stop until tomorrow.
 */
export class InspectionQuotaError extends GoogleApiError {
  constructor(message: string, googleStatus: number, reason: string | null, said: string | null) {
    super(message, googleStatus, reason, said);
    this.name = 'InspectionQuotaError';
  }
}

export type IndexState = 'indexed' | 'not-indexed' | 'unknown';

export interface Inspection {
  /** Search Console's verdict on the indexed version: PASS is indexed, NEUTRAL excluded, FAIL an error. */
  verdict: 'PASS' | 'NEUTRAL' | 'FAIL' | 'PARTIAL' | 'VERDICT_UNSPECIFIED' | (string & {});
  /** Search Console's words: "Submitted and indexed", "Crawled - currently not indexed". */
  coverageState: string | null;
  /** INDEXING_ALLOWED, or BLOCKED_BY_META_TAG / BLOCKED_BY_HTTP_HEADER: a noindex. Null: unknown. */
  indexingState: string | null;
  /** ALLOWED or DISALLOWED. Null: unknown, as when Google never fetched the page. */
  robotsTxtState: string | null;
  /** SUCCESSFUL, NOT_FOUND, SERVER_ERROR, SOFT_404, REDIRECT_ERROR... Null: unknown. */
  pageFetchState: string | null;
  /** ms; null when Google never crawled it. */
  lastCrawlTime: number | null;
  /** The address Google chose as the page's own; null when it is not indexed. */
  googleCanonical: string | null;
  /** The address the page names as its own, if it names one. */
  userCanonical: string | null;
  /** The page's inspection in Search Console. */
  link: string | null;
}

/** One of Google's values; its `..._UNSPECIFIED`, which the reference calls unknown, is null like a missing one. */
function known(v: unknown): string | null {
  const s = str(v);
  return s === null || s.endsWith('_UNSPECIFIED') ? null : s;
}

/** Inspect a page of a Search Console property, as Google has it in its index. */
export async function inspectUrl(
  fetchImpl: FetchFn,
  accessToken: string,
  q: { property: string; url: string; languageCode?: string },
): Promise<Inspection> {
  const init: RequestInit = {
    method: 'POST',
    headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ inspectionUrl: q.url, siteUrl: q.property, ...(q.languageCode ? { languageCode: q.languageCode } : {}) }),
  };
  let answer: unknown;
  try {
    answer = await callGoogle(fetchImpl, INSPECT_URL, init, { ...INSPECTION_CALL, secret: accessToken });
  } catch (err) {
    if (err instanceof GoogleApiError && isQuota(err.googleStatus, err.reason)) {
      throw new InspectionQuotaError(
        `Google's limit on URL inspections for ${q.property} is used up: ${INSPECTIONS_PER_DAY.toLocaleString('en-US')} a day and ${INSPECTIONS_PER_MINUTE} a minute.${err.said ? ` Google: ${err.said}` : ''}`,
        err.googleStatus,
        err.reason,
        err.said,
      );
    }
    throw err;
  }
  const result = obj(obj(answer)?.inspectionResult);
  const index = obj(result?.indexStatusResult);
  return {
    verdict: str(index?.verdict) ?? 'VERDICT_UNSPECIFIED',
    coverageState: str(index?.coverageState),
    indexingState: known(index?.indexingState),
    robotsTxtState: known(index?.robotsTxtState),
    pageFetchState: known(index?.pageFetchState),
    lastCrawlTime: time(index?.lastCrawlTime),
    googleCanonical: str(index?.googleCanonical),
    userCanonical: str(index?.userCanonical),
    link: str(result?.inspectionResultLink),
  };
}

/**
 * Whether Google has the page in its index. The verdict says it; PARTIAL, no longer used, meant
 * valid with warnings: indexed. Without a verdict, Search Console's English words, when they say.
 */
export function indexState(i: Pick<Inspection, 'verdict' | 'coverageState'>): IndexState {
  switch (i.verdict) {
    case 'PASS':
    case 'PARTIAL':
      return 'indexed';
    case 'NEUTRAL':
    case 'FAIL':
      return 'not-indexed';
  }
  const words = i.coverageState?.toLowerCase() ?? '';
  if (/\bnot indexed\b|unknown to google/.test(words)) return 'not-indexed';
  if (/\bindexed\b/.test(words)) return 'indexed';
  return 'unknown';
}

/** Google needs a while to crawl a page it was sent; inspected sooner, it is "unknown to Google" still. */
export const SENT_SETTLE_MS = 24 * 3600_000;
/** How long an inspection holds: a page not (or not yet) indexed is asked about again sooner. */
export const RECHECK_NOT_INDEXED_MS = 7 * 86_400_000;
export const RECHECK_INDEXED_MS = 30 * 86_400_000;

export interface PageToInspect {
  url: string;
  /** When the page was last sent to search engines. */
  sentAt: number | null;
  inspectedAt: number | null;
  /** What the last inspection found. */
  state: IndexState | null;
}

/**
 * The pages to inspect now, at most `budget` (a property's 2,000 a day, less what was spent):
 * 1. pages sent to search engines at least a day ago and not inspected since, the longest-sent first;
 * 2. pages never inspected, in the order given;
 * 3. re-checks that are due, the oldest inspection first: 7 days after the last for a page not
 *    indexed (or whose state is unknown), 30 for an indexed one.
 * A page sent less than a day ago waits for its day, even when a re-check is due: inspected now,
 * its inspection would count as the one after the send.
 */
export function pickToInspect(pages: readonly PageToInspect[], now: number, budget: number): string[] {
  const limit = Math.floor(budget);
  if (!(limit > 0)) return [];
  const sent: { url: string; at: number }[] = [];
  const never: string[] = [];
  const due: { url: string; at: number }[] = [];
  for (const p of pages) {
    if (p.sentAt !== null && (p.inspectedAt === null || p.inspectedAt < p.sentAt)) {
      if (now - p.sentAt >= SENT_SETTLE_MS) sent.push({ url: p.url, at: p.sentAt });
    } else if (p.inspectedAt === null) {
      never.push(p.url);
    } else if (now - p.inspectedAt >= (p.state === 'indexed' ? RECHECK_INDEXED_MS : RECHECK_NOT_INDEXED_MS)) {
      due.push({ url: p.url, at: p.inspectedAt });
    }
  }
  // Array sort is stable: equal times keep the order given.
  const oldestFirst = (list: { url: string; at: number }[]) => list.sort((a, b) => a.at - b.at).map((x) => x.url);
  const picked = new Set<string>();
  for (const url of [...oldestFirst(sent), ...never, ...oldestFirst(due)]) {
    if (picked.size >= limit) break;
    picked.add(url);
  }
  return [...picked];
}
