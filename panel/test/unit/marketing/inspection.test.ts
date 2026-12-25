/**
 * Search Console's URL Inspection (modules/marketing/google/inspection.ts) against a fake Google:
 * the request, the answer, a used-up limit as its own error, the token in no message; whether a
 * page is indexed; and which pages to inspect with what is left of the day's limit.
 */
import { describe, expect, it } from 'vitest';
import type { FetchFn } from '../../../src/modules/api.js';
import { GoogleApiError } from '../../../src/modules/marketing/google/crux.js';
import {
  indexState,
  INSPECT_URL,
  InspectionQuotaError,
  inspectUrl,
  pickToInspect,
  type IndexState,
  type Inspection,
  type PageToInspect,
} from '../../../src/modules/marketing/google/inspection.js';

const TOKEN = 'ya29.a0AfH6SM-test-only-token-0123456789abcdef';
const PROPERTY = 'sc-domain:example.com';
const PAGE = 'https://example.com/shop/';

type Answer = { status?: number; body: unknown } | Error;

/** Google, answering from a queue; every request is kept. */
function fakeGoogle(...answers: Answer[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl: FetchFn = async (url, init = {}) => {
    // Built as fetch builds it: a header value fetch refuses throws here, in fetch's words.
    new Request(url, init);
    calls.push({ url, init });
    const next = answers.shift();
    if (!next) throw new Error(`No answer queued for ${url}`);
    if (next instanceof Error) throw next;
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetchImpl, calls };
}

const headersOf = (init: RequestInit) => init.headers as Record<string, string>;
const bodyOf = (init: RequestInit) => JSON.parse(init.body as string) as Record<string, unknown>;

/** The example in Google's announcement (developers.google.com/search/blog/2022/01/url-inspection-api), moved to example.com. */
const INDEXED = {
  inspectionResult: {
    inspectionResultLink: 'https://search.google.com/search-console/inspect?resource_id=sc-domain:example.com&id=odaUL5Dqq3q8n0EicQzawg&utm_medium=link',
    indexStatusResult: {
      verdict: 'PASS',
      coverageState: 'Indexed, not submitted in sitemap',
      robotsTxtState: 'ALLOWED',
      indexingState: 'INDEXING_ALLOWED',
      lastCrawlTime: '2026-12-19T08:39:51Z',
      pageFetchState: 'SUCCESSFUL',
      googleCanonical: 'https://example.com/shop/',
      userCanonical: 'https://example.com/shop/',
      referringUrls: ['https://example.com/', 'https://example.com/blog/'],
      crawledAs: 'MOBILE',
    },
    mobileUsabilityResult: { verdict: 'PASS' },
    richResultsResult: { verdict: 'PASS', detectedItems: [{ richResultType: 'Breadcrumbs', items: [{ name: 'Unnamed item' }] }] },
  },
};

/**
 * A page Google has not seen, in Search Console's words "URL is unknown to Google". A stand-in:
 * the docs show no such answer. Per the reference, the crawl time and canonicals are absent, and
 * the enums say unknown.
 */
const UNKNOWN = {
  inspectionResult: {
    inspectionResultLink: 'https://search.google.com/search-console/inspect?resource_id=sc-domain:example.com&id=Zm9vYmFyYmF6cXV4&utm_medium=link',
    indexStatusResult: {
      verdict: 'NEUTRAL',
      coverageState: 'URL is unknown to Google',
      robotsTxtState: 'ROBOTS_TXT_STATE_UNSPECIFIED',
      indexingState: 'INDEXING_STATE_UNSPECIFIED',
      pageFetchState: 'PAGE_FETCH_STATE_UNSPECIFIED',
    },
  },
};

/** Google's answer to a token it does not accept, from the live API on 2026-12-21. */
const UNAUTHENTICATED = {
  status: 401,
  body: {
    error: {
      code: 401,
      message:
        'Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential. See https://developers.google.com/identity/sign-in/web/devconsole-project.',
      status: 'UNAUTHENTICATED',
    },
  },
};

/** Stand-ins: the docs give no example of these. The 403's words are those users report for a page outside the property. */
const QUOTA = { status: 429, body: { error: { code: 429, message: 'Quota exceeded.', status: 'RESOURCE_EXHAUSTED' } } };
const RATE_LIMIT_403 = {
  status: 403,
  body: { error: { code: 403, message: 'Rate Limit Exceeded', errors: [{ message: 'Rate Limit Exceeded', domain: 'usageLimits', reason: 'rateLimitExceeded' }], status: 'PERMISSION_DENIED' } },
};
const NOT_OWNER = {
  status: 403,
  body: { error: { code: 403, message: 'You do not own this site, or the inspected URL is not part of this property.', status: 'PERMISSION_DENIED' } },
};

const NOTHING_KNOWN = {
  coverageState: null,
  indexingState: null,
  robotsTxtState: null,
  pageFetchState: null,
  lastCrawlTime: null,
  googleCanonical: null,
  userCanonical: null,
};

describe('URL Inspection', () => {
  const inspect = (answer: Answer, q: { property?: string; url?: string; languageCode?: string } = {}) =>
    inspectUrl(fakeGoogle(answer).fetchImpl, TOKEN, { property: PROPERTY, url: PAGE, ...q });

  it('asks for the page in its property with the access token, and reads the answer', async () => {
    const google = fakeGoogle({ body: INDEXED }, { body: INDEXED });
    const inspection = await inspectUrl(google.fetchImpl, TOKEN, { property: PROPERTY, url: PAGE });
    expect(inspection).toEqual({
      verdict: 'PASS',
      coverageState: 'Indexed, not submitted in sitemap',
      indexingState: 'INDEXING_ALLOWED',
      robotsTxtState: 'ALLOWED',
      pageFetchState: 'SUCCESSFUL',
      lastCrawlTime: Date.parse('2026-12-19T08:39:51Z'),
      googleCanonical: 'https://example.com/shop/',
      userCanonical: 'https://example.com/shop/',
      link: INDEXED.inspectionResult.inspectionResultLink,
    } satisfies Inspection);
    expect(indexState(inspection)).toBe('indexed');

    const call = google.calls[0]!;
    expect(call.url).toBe(INSPECT_URL);
    expect(call.init.method).toBe('POST');
    expect(headersOf(call.init)).toMatchObject({ authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' });
    expect(bodyOf(call.init)).toEqual({ inspectionUrl: PAGE, siteUrl: PROPERTY });

    // A URL-prefix property, and Search Console's words in another language.
    await inspectUrl(google.fetchImpl, TOKEN, { property: 'https://www.example.com/', url: 'https://www.example.com/a', languageCode: 'de-DE' });
    expect(bodyOf(google.calls[1]!.init)).toEqual({ inspectionUrl: 'https://www.example.com/a', siteUrl: 'https://www.example.com/', languageCode: 'de-DE' });
  });

  it("reads a page Google does not know, with Google's unknowns as null", async () => {
    const inspection = await inspect({ body: UNKNOWN }, { url: 'https://example.com/new-post/' });
    expect(inspection).toEqual({
      ...NOTHING_KNOWN,
      verdict: 'NEUTRAL',
      coverageState: 'URL is unknown to Google',
      link: UNKNOWN.inspectionResult.inspectionResultLink,
    });
    expect(indexState(inspection)).toBe('not-indexed');

    const empty = await inspect({ body: {} });
    expect(empty).toEqual({ ...NOTHING_KNOWN, verdict: 'VERDICT_UNSPECIFIED', link: null });
    expect(indexState(empty)).toBe('unknown');
  });

  it("makes a used-up limit its own error, under Google's 429 or a limit's reason under another status", async () => {
    const err = await inspect(QUOTA).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InspectionQuotaError);
    expect(err).toBeInstanceOf(GoogleApiError);
    expect(err).toMatchObject({
      googleStatus: 429,
      reason: 'RESOURCE_EXHAUSTED',
      said: 'Quota exceeded.',
      message: "Google's limit on URL inspections for sc-domain:example.com is used up: 2,000 a day and 600 a minute. Google: Quota exceeded.",
    });

    const older = await inspect(RATE_LIMIT_403).catch((e: unknown) => e);
    expect(older).toBeInstanceOf(InspectionQuotaError);
    expect(older).toMatchObject({ googleStatus: 403, reason: 'rateLimitExceeded' });
  });

  it('says when the token is no longer accepted, and passes on what else Google says', async () => {
    const expired = await inspect(UNAUTHENTICATED).catch((e: unknown) => e);
    expect(expired).not.toBeInstanceOf(InspectionQuotaError);
    expect(expired).toMatchObject({
      googleStatus: 401,
      reason: 'UNAUTHENTICATED',
      message: 'Google no longer accepts the access token: it expired, or the access was removed.',
    });
    await expect(inspect(NOT_OWNER)).rejects.toMatchObject({
      googleStatus: 403,
      reason: 'PERMISSION_DENIED',
      message: 'Google: You do not own this site, or the inspected URL is not part of this property.',
    });
  });

  it('keeps the access token out of its messages', async () => {
    // fetch refuses a header value with a line break in it, and quotes the value when it says so.
    const broken = `${TOKEN.slice(0, 20)}\n${TOKEN.slice(20)}`;
    const err = await inspectUrl(fakeGoogle().fetchImpl, broken, { property: PROPERTY, url: PAGE }).catch((e: unknown) => e);
    expect(err).toMatchObject({ googleStatus: 0, reason: 'unreachable' });
    const message = (err as GoogleApiError).message;
    expect(message).toMatch(/^Search Console's URL Inspection API did not answer: .*Bearer \[hidden\]/s);
    expect(message).not.toContain(TOKEN.slice(0, 20));

    const late = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    await expect(inspect(late)).rejects.toMatchObject({ reason: 'timeout', message: "Search Console's URL Inspection API did not answer within 20 s." });
  });
});

describe('Indexed or not', () => {
  it("goes by the verdict, else by Search Console's words", () => {
    const cases: [Pick<Inspection, 'verdict' | 'coverageState'>, IndexState][] = [
      [{ verdict: 'PASS', coverageState: 'Submitted and indexed' }, 'indexed'],
      [{ verdict: 'PARTIAL', coverageState: null }, 'indexed'],
      [{ verdict: 'NEUTRAL', coverageState: 'Crawled - currently not indexed' }, 'not-indexed'],
      [{ verdict: 'NEUTRAL', coverageState: 'Alternate page with proper canonical tag' }, 'not-indexed'],
      [{ verdict: 'FAIL', coverageState: 'Server error (5xx)' }, 'not-indexed'],
      [{ verdict: 'VERDICT_UNSPECIFIED', coverageState: 'Indexed, though blocked by robots.txt' }, 'indexed'],
      [{ verdict: 'VERDICT_UNSPECIFIED', coverageState: 'Page indexed without content' }, 'indexed'],
      [{ verdict: 'VERDICT_UNSPECIFIED', coverageState: 'Discovered - currently not indexed' }, 'not-indexed'],
      [{ verdict: 'VERDICT_UNSPECIFIED', coverageState: 'URL is unknown to Google' }, 'not-indexed'],
      [{ verdict: 'VERDICT_UNSPECIFIED', coverageState: 'Seite ist indexiert' }, 'unknown'],
      [{ verdict: 'VERDICT_UNSPECIFIED', coverageState: null }, 'unknown'],
    ];
    for (const [inspection, state] of cases) expect(indexState(inspection), inspection.coverageState ?? inspection.verdict).toBe(state);
  });
});

describe('Which pages to inspect', () => {
  const now = Date.UTC(2026, 11, 21, 12);
  const H = 3600_000;
  const D = 24 * H;
  const page = (url: string, p: Partial<Omit<PageToInspect, 'url'>> = {}): PageToInspect => ({
    url,
    sentAt: null,
    inspectedAt: null,
    state: null,
    ...p,
  });

  const PAGES: PageToInspect[] = [
    page('d'), // never sent, never inspected
    page('j', { inspectedAt: now - 7 * D, state: 'unknown' }), // due today: unknown is re-checked as not indexed
    page('a', { sentAt: now - 3 * D }), // sent 3 days ago, not inspected since
    page('c', { sentAt: now - 5 * H }), // sent 5 hours ago: waits for its day
    page('f', { inspectedAt: now - 31 * D, state: 'indexed' }), // indexed, due after 30 days
    page('b', { sentAt: now - 2 * D, inspectedAt: now - 10 * D, state: 'indexed' }), // sent after its inspection
    page('g', { inspectedAt: now - 29 * D, state: 'indexed' }), // indexed, not due yet
    page('h', { inspectedAt: now - 8 * D, state: 'not-indexed' }), // not indexed, due after 7 days
    page('n', { sentAt: now - 3 * D }), // sent with a: after it, as given
    page('i', { inspectedAt: now - 6 * D, state: 'not-indexed' }), // not due yet
    page('e'), // never sent, never inspected
    page('k', { inspectedAt: now - 40 * D }), // inspected, state lost: as not indexed
    page('l', { sentAt: now - 4 * D, inspectedAt: now - 3 * D, state: 'indexed' }), // inspected since it was sent
    page('m', { sentAt: now - 2 * H, inspectedAt: now - 40 * D, state: 'indexed' }), // due, but sent 2 hours ago
  ];

  it('takes pages sent a day ago, then pages never inspected, then the oldest re-checks that are due', () => {
    expect(pickToInspect(PAGES, now, 2000)).toEqual(['a', 'n', 'b', 'd', 'e', 'k', 'f', 'h', 'j']);
  });

  it('takes no more than the budget, in whole inspections', () => {
    expect(pickToInspect(PAGES, now, 4)).toEqual(['a', 'n', 'b', 'd']);
    expect(pickToInspect(PAGES, now, 2.7)).toEqual(['a', 'n']);
    for (const budget of [0, 0.5, -3, Number.NaN]) expect(pickToInspect(PAGES, now, budget)).toEqual([]);
  });

  it('changes nothing it is given, and takes a page given twice once', () => {
    const frozen = Object.freeze(PAGES.map((p) => Object.freeze({ ...p })));
    expect(pickToInspect(frozen, now, 2000)).toEqual(pickToInspect(PAGES, now, 2000));
    expect(pickToInspect([page('x', { sentAt: now - 2 * D }), page('x'), page('y')], now, 2)).toEqual(['x', 'y']);
  });
});
