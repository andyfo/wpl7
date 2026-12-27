/**
 * Google Web Risk: whether an address is on Google's lists of unsafe sites - the lists behind the
 * red warning page Chrome and other browsers show. A hacked site lands there, and its visitors and
 * search traffic go with it.
 *
 * Checked 2026-12-21:
 * - https://cloud.google.com/web-risk/docs/reference/rest/v1/uris/search (updated 2025-05-03):
 *   `GET v1/uris:search?uri=…&threatTypes=…`, one `threatTypes` per list; the answer is
 *   `{ threat: { threatTypes, expireTime } }`, and empty when the address is on none.
 * - https://cloud.google.com/web-risk/docs/lookup-api (updated 2026-12-10): "If no results match
 *   your request, you will get an empty JSON response of {}".
 * - https://cloud.google.com/web-risk/docs/reference/rest/v1/ThreatType (updated 2026-05-11): the
 *   lists, MALWARE, SOCIAL_ENGINEERING, UNWANTED_SOFTWARE, SOCIAL_ENGINEERING_EXTENDED_COVERAGE.
 * - https://cloud.google.com/web-risk/docs/extended-coverage (updated 2026-12-10): the extended list
 *   brings "a small amount (<10%) of potential false positives", and its matches "might not trigger
 *   a red warning screen" in browsers: not asked for here.
 * - https://cloud.google.com/web-risk/pricing: `uris.search` is free up to 100,000 calls a month,
 *   then $0.50 per 1,000. Calling `threatLists.computeDiff` too prices every `uris.search` at $50
 *   per 1,000, so this module never calls it.
 * - https://cloud.google.com/web-risk/docs/detect-malicious-urls (updated 2026-12-10): setting up
 *   starts with "Verify that billing is enabled for your Google Cloud project".
 * - https://cloud.google.com/web-risk/quotas (updated 2026-12-16): 6,000 SearchUris a minute per project.
 */
// @docs security/privacy
import type { FetchFn } from '../../api.js';
import { arr, callGoogle, keyHeaders, obj, str, webAddress } from './crux.js';

export const WEB_RISK_URL = 'https://webrisk.googleapis.com/v1/uris:search';
const WEB_RISK_CALL = { api: 'the Web Risk API', timeoutMs: 20_000 } as const;

/** The lists browsers warn about. */
export const THREAT_TYPES = ['MALWARE', 'SOCIAL_ENGINEERING', 'UNWANTED_SOFTWARE'] as const;

/** One of the lists, or one newer than this code. */
export type WebRiskThreat = (typeof THREAT_TYPES)[number] | (string & {});

export interface WebRiskResult {
  /** The lists the address is on; none: Google knows nothing bad about it. */
  threats: WebRiskThreat[];
  /** Until when Google's match holds (RFC 3339): it must not be shown as current after that. Null without a match. */
  expireTime: string | null;
}

/**
 * Whether Google lists an address as unsafe. Needs the Web Risk API turned on, and billing, in
 * the API key's Google Cloud project; when either is off, the error says which.
 */
export async function searchWebRisk(fetchImpl: FetchFn, apiKey: string, uri: string): Promise<WebRiskResult> {
  const params = new URLSearchParams();
  for (const t of THREAT_TYPES) params.append('threatTypes', t);
  params.set('uri', webAddress(uri).href);
  const answer = obj(
    await callGoogle(fetchImpl, `${WEB_RISK_URL}?${params.toString()}`, { method: 'GET', headers: keyHeaders(apiKey) }, { ...WEB_RISK_CALL, secret: apiKey }),
  );
  const threat = obj(answer?.threat);
  const threats = [...new Set(arr(threat?.threatTypes).map(str))].filter((t): t is string => t !== null);
  return { threats, expireTime: threats.length > 0 ? str(threat?.expireTime) : null };
}

const LABELS = new Map<string, string>([
  ['MALWARE', 'Malware'],
  ['SOCIAL_ENGINEERING', 'Phishing or deceptive'],
  ['UNWANTED_SOFTWARE', 'Unwanted software'],
  // Not asked for (see the top of the file), but a match on it would read like this.
  ['SOCIAL_ENGINEERING_EXTENDED_COVERAGE', 'Possibly phishing or deceptive'],
]);

/** A list's name in short plain words; one newer than this code in its own words, made readable. */
export function threatLabel(t: WebRiskThreat): string {
  const known = LABELS.get(t);
  if (known) return known;
  const words = t.toLowerCase().replace(/_/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}
