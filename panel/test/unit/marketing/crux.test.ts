/**
 * The Chrome UX Report client (modules/marketing/google/crux.ts) against a fake Google, and the
 * shared call it gives the module's other Google clients: the key in its header and in no message,
 * Google's errors in plain words, Google's thresholds and the Core Web Vitals assessment.
 */
import { describe, expect, it } from 'vitest';
import type { FetchFn } from '../../../src/modules/api.js';
import {
  CRUX,
  GoogleApiError,
  queryCrux,
  queryCruxHistory,
  rateMetric,
  rateOrigin,
  type CruxRecord,
} from '../../../src/modules/marketing/google/crux.js';

const KEY = 'AIzaSyD-test-only-key-0123456789abcdef';

type Answer = { status?: number; body: unknown } | Error;

/** Google, answering from a queue; every request is kept. */
function fakeGoogle(...answers: Answer[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl: FetchFn = async (url, init = {}) => {
    calls.push({ url, init });
    const next = answers.shift();
    if (!next) throw new Error(`No answer queued for ${url}`);
    if (next instanceof Error) throw next;
    // A string is sent as it is: an error page that is not JSON.
    const text = typeof next.body === 'string' ? next.body : JSON.stringify(next.body);
    return new Response(text, { status: next.status ?? 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetchImpl, calls };
}

const headersOf = (init: RequestInit) => init.headers as Record<string, string>;
const bodyOf = (init: RequestInit) => JSON.parse(init.body as string) as Record<string, unknown>;

/** Shaped as the example on developer.chrome.com/docs/crux/api, whose LCP numbers these are; CLS as Google writes it, in strings. */
const RECORD_ANSWER = {
  record: {
    key: { formFactor: 'PHONE', origin: 'https://example.com' },
    metrics: {
      cumulative_layout_shift: {
        histogram: [
          { start: '0.00', end: '0.10', density: 0.8912 },
          { start: '0.10', end: '0.25', density: 0.0688 },
          { start: '0.25', density: 0.04 },
        ],
        percentiles: { p75: '0.05' },
      },
      experimental_time_to_first_byte: {
        histogram: [
          { start: 0, end: 800, density: 0.6631 },
          { start: 800, end: 1800, density: 0.2717 },
          { start: 1800, density: 0.0652 },
        ],
        percentiles: { p75: 912 },
      },
      first_contentful_paint: {
        histogram: [
          { start: 0, end: 1800, density: 0.8148 },
          { start: 1800, end: 3000, density: 0.1213 },
          { start: 3000, density: 0.0639 },
        ],
        percentiles: { p75: 1544 },
      },
      interaction_to_next_paint: {
        histogram: [
          { start: 0, end: 200, density: 0.7385 },
          { start: 200, end: 500, density: 0.2034 },
          { start: 500, density: 0.0581 },
        ],
        percentiles: { p75: 213 },
      },
      largest_contentful_paint: {
        histogram: [
          { start: 0, end: 2500, density: 0.9815 },
          { start: 2500, end: 4000, density: 0.0108 },
          { start: 4000, density: 0.0077 },
        ],
        percentiles: { p75: 651 },
      },
    },
    collectionPeriod: { firstDate: { year: 2026, month: 11, day: 20 }, lastDate: { year: 2026, month: 12, day: 17 } },
  },
};

/** From developer.chrome.com/docs/crux/history-api: its LCP numbers and dates, the second week without data. */
const HISTORY_ANSWER = {
  record: {
    key: { origin: 'https://example.com', formFactor: 'DESKTOP' },
    metrics: {
      largest_contentful_paint: {
        histogramTimeseries: [
          { start: 0, end: 2500, densities: [0.919, 'NaN', 0.9194] },
          { start: 2500, end: 4000, densities: [0.0521, 'NaN', 0.0518] },
          { start: 4000, densities: [0.0288, 'NaN', 0.0286] },
        ],
        percentilesTimeseries: { p75s: [1362, null, 1344] },
      },
      cumulative_layout_shift: {
        histogramTimeseries: [
          { start: '0.00', end: '0.10', densities: [0.9011, 'NaN', 0.8834] },
          { start: '0.10', end: '0.25', densities: [0.0612, 'NaN', 0.0703] },
          { start: '0.25', densities: [0.0377, 'NaN', 0.0463] },
        ],
        percentilesTimeseries: { p75s: ['0.05', 'NaN', '0.12'] },
      },
    },
    collectionPeriods: [
      { firstDate: { year: 2022, month: 7, day: 10 }, lastDate: { year: 2022, month: 8, day: 6 } },
      { firstDate: { year: 2022, month: 7, day: 17 }, lastDate: { year: 2022, month: 8, day: 13 } },
      { firstDate: { year: 2022, month: 7, day: 24 }, lastDate: { year: 2022, month: 8, day: 20 } },
    ],
  },
};

/** developer.chrome.com/docs/crux/guides/crux-api, "Errors". */
const NOT_FOUND = { status: 404, body: { error: { code: 404, message: 'chrome ux report data not found', status: 'NOT_FOUND' } } };

/** Google's answer to a wrong key, as chromeuxreport.googleapis.com gave it on 2026-12-21. */
const KEY_INVALID = {
  status: 400,
  body: {
    error: {
      code: 400,
      message: 'API key not valid. Please pass a valid API key.',
      status: 'INVALID_ARGUMENT',
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason: 'API_KEY_INVALID',
          domain: 'googleapis.com',
          metadata: { service: 'chromeuxreport.googleapis.com' },
        },
        { '@type': 'type.googleapis.com/google.rpc.LocalizedMessage', locale: 'en-US', message: 'API key not valid. Please pass a valid API key.' },
      ],
    },
  },
};

/** The API turned off in the key's project: ErrorInfo as in google/api/error_reason.proto, the words as Google writes them for any API. */
const SERVICE_DISABLED = {
  status: 403,
  body: {
    error: {
      code: 403,
      message:
        'Chrome UX Report API has not been used in project 123456789012 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/chromeuxreport.googleapis.com/overview?project=123456789012 then retry. If you enabled this API recently, wait a few minutes for the action to propagate to our systems and retry.',
      status: 'PERMISSION_DENIED',
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason: 'SERVICE_DISABLED',
          domain: 'googleapis.com',
          metadata: {
            consumer: 'projects/123456789012',
            service: 'chromeuxreport.googleapis.com',
            activationUrl: 'https://console.developers.google.com/apis/api/chromeuxreport.googleapis.com/overview?project=123456789012',
          },
        },
      ],
    },
  },
};

/** A quota answer in the shape pagespeedonline.googleapis.com gave on 2026-12-21, for this API's per-minute limit. */
const QUOTA = {
  status: 429,
  body: {
    error: {
      code: 429,
      message:
        "Quota exceeded for quota metric 'Queries' and limit 'Queries per minute' of service 'chromeuxreport.googleapis.com' for consumer 'project_number:123456789012'.",
      status: 'RESOURCE_EXHAUSTED',
      details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'RATE_LIMIT_EXCEEDED', domain: 'googleapis.com' }],
    },
  },
};

describe('CrUX: the last 28 days', () => {
  it("asks for the origin's five metrics with the key in its header, and reads Google's record", async () => {
    const google = fakeGoogle({ body: RECORD_ANSWER });
    const record = await queryCrux(google.fetchImpl, KEY, { origin: 'https://Example.com/blog/?utm_source=x', formFactor: 'PHONE' });

    expect(google.calls).toHaveLength(1);
    const { url, init } = google.calls[0]!;
    expect(url).toBe(CRUX.record);
    expect(url).not.toContain(KEY);
    expect(init.method).toBe('POST');
    expect(headersOf(init)).toMatchObject({ 'x-goog-api-key': KEY, 'content-type': 'application/json' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(bodyOf(init)).toEqual({
      origin: 'https://example.com',
      formFactor: 'PHONE',
      metrics: ['largest_contentful_paint', 'interaction_to_next_paint', 'cumulative_layout_shift', 'first_contentful_paint', 'experimental_time_to_first_byte'],
    });

    expect(record).toEqual({
      formFactor: 'PHONE',
      period: { from: '2026-11-20', to: '2026-12-17' },
      metrics: {
        lcp: { p75: 651, good: 0.9815, poor: 0.0077 },
        inp: { p75: 213, good: 0.7385, poor: 0.0581 },
        cls: { p75: 0.05, good: 0.8912, poor: 0.04 },
        fcp: { p75: 1544, good: 0.8148, poor: 0.0639 },
        ttfb: { p75: 912, good: 0.6631, poor: 0.0652 },
      },
    } satisfies CruxRecord);
  });

  it('leaves out a metric Google has too little data for, and says null for an origin it has none for', async () => {
    const { interaction_to_next_paint: _inp, ...withoutInp } = RECORD_ANSWER.record.metrics;
    const google = fakeGoogle({ body: { record: { ...RECORD_ANSWER.record, metrics: withoutInp } } }, NOT_FOUND);
    const record = await queryCrux(google.fetchImpl, KEY, { origin: 'https://example.com', formFactor: 'DESKTOP' });
    expect(record?.formFactor).toBe('DESKTOP');
    expect(Object.keys(record!.metrics).sort()).toEqual(['cls', 'fcp', 'lcp', 'ttfb']);
    expect(await queryCrux(google.fetchImpl, KEY, { origin: 'https://example.com', formFactor: 'DESKTOP' })).toBeNull();
  });

  it('asks Google nothing without a key or a web address', async () => {
    const google = fakeGoogle();
    await expect(queryCrux(google.fetchImpl, '  ', { origin: 'https://example.com', formFactor: 'PHONE' })).rejects.toMatchObject({
      statusCode: 409,
      message: 'No Google API key is set.',
    });
    await expect(queryCrux(google.fetchImpl, KEY, { origin: 'ftp://example.com', formFactor: 'PHONE' })).rejects.toMatchObject({
      statusCode: 400,
      message: 'ftp://example.com is not a web address.',
    });
    expect(google.calls).toEqual([]);
  });
});

describe("CrUX: Google's errors in plain words", () => {
  const ask = (answer: Answer) => queryCrux(fakeGoogle(answer).fetchImpl, KEY, { origin: 'https://example.com', formFactor: 'PHONE' });

  it('says the key is wrong', async () => {
    const err = await ask(KEY_INVALID).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleApiError);
    expect(err).toMatchObject({
      statusCode: 502,
      googleStatus: 400,
      reason: 'API_KEY_INVALID',
      message: 'Google does not accept the API key. Check that it was pasted whole, and that it still exists in the Google Cloud console.',
    });
  });

  it('says the API is off in the Google Cloud project, and where to turn it on', async () => {
    await expect(ask(SERVICE_DISABLED)).rejects.toMatchObject({
      googleStatus: 403,
      reason: 'SERVICE_DISABLED',
      message:
        "The Chrome UX Report API is not turned on in the API key's Google Cloud project. Turn it on at https://console.developers.google.com/apis/api/chromeuxreport.googleapis.com/overview?project=123456789012, then try again in a few minutes.",
    });
  });

  it("says the limit is used up, in Google's words too", async () => {
    await expect(ask(QUOTA)).rejects.toMatchObject({
      googleStatus: 429,
      reason: 'RATE_LIMIT_EXCEEDED',
      message: expect.stringMatching(/^Google's limit for the Chrome UX Report API is used up for now\. Google: Quota exceeded .*'Queries per minute'/),
    });
  });

  it('says Google did not answer, in time or at all, and never names the key', async () => {
    const late = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    await expect(ask(late)).rejects.toMatchObject({
      googleStatus: 0,
      reason: 'timeout',
      message: 'The Chrome UX Report API did not answer within 20 s.',
    });

    // A stand-in for an HTTP client whose error repeats the request's headers.
    const failed = new TypeError('fetch failed', { cause: new Error(`connect ECONNREFUSED 192.0.2.10:443, x-goog-api-key: ${KEY}`) });
    const err = (await ask(failed).catch((e: unknown) => e)) as GoogleApiError;
    expect(err).toMatchObject({ googleStatus: 0, reason: 'unreachable' });
    expect(err.message).toBe('The Chrome UX Report API did not answer: fetch failed (connect ECONNREFUSED 192.0.2.10:443, x-goog-api-key: [hidden])');

    // An error page that is not JSON.
    await expect(ask({ status: 503, body: 'Service Unavailable' })).rejects.toMatchObject({ googleStatus: 503, message: 'Google answered HTTP 503.' });
  });
});

describe('CrUX: week by week', () => {
  it("asks for all 40 weeks Google keeps, and gives each week's p75s, null for a week without data", async () => {
    const google = fakeGoogle({ body: HISTORY_ANSWER });
    const history = await queryCruxHistory(google.fetchImpl, KEY, { origin: 'https://example.com', formFactor: 'DESKTOP' });
    expect(google.calls[0]!.url).toBe(CRUX.history);
    expect(bodyOf(google.calls[0]!.init)).toMatchObject({ origin: 'https://example.com', formFactor: 'DESKTOP', collectionPeriodCount: 40 });
    // INP is not in the answer at all: no week has it, so it is left out rather than null.
    expect(history).toEqual({
      formFactor: 'DESKTOP',
      periods: [
        { from: '2022-07-10', to: '2022-08-06', p75: { lcp: 1362, cls: 0.05 } },
        { from: '2022-07-17', to: '2022-08-13', p75: { lcp: null, cls: null } },
        { from: '2022-07-24', to: '2022-08-20', p75: { lcp: 1344, cls: 0.12 } },
      ],
    });
  });

  it('keeps the weeks asked for between 1 and 40, and says null for an origin Google has no data for', async () => {
    const google = fakeGoogle({ body: HISTORY_ANSWER }, { body: HISTORY_ANSWER }, NOT_FOUND);
    await queryCruxHistory(google.fetchImpl, KEY, { origin: 'https://example.com', formFactor: 'PHONE', weeks: 99 });
    await queryCruxHistory(google.fetchImpl, KEY, { origin: 'https://example.com', formFactor: 'PHONE', weeks: 0 });
    expect(google.calls.map((c) => bodyOf(c.init).collectionPeriodCount)).toEqual([40, 1]);
    expect(await queryCruxHistory(google.fetchImpl, KEY, { origin: 'https://example.com', formFactor: 'PHONE', weeks: 12 })).toBeNull();
    expect(bodyOf(google.calls[2]!.init).collectionPeriodCount).toBe(12);
  });
});

describe("CrUX: Google's ratings", () => {
  it('rates a p75 with both thresholds on the better side', () => {
    const cases: [Parameters<typeof rateMetric>[0], number, ReturnType<typeof rateMetric>][] = [
      ['lcp', 2500, 'good'],
      ['lcp', 2501, 'needs-improvement'],
      ['lcp', 4000, 'needs-improvement'],
      ['lcp', 4001, 'poor'],
      ['inp', 200, 'good'],
      ['inp', 500, 'needs-improvement'],
      ['inp', 501, 'poor'],
      ['cls', 0.1, 'good'],
      ['cls', 0.11, 'needs-improvement'],
      ['cls', 0.25, 'needs-improvement'],
      ['cls', 0.26, 'poor'],
      ['fcp', 1800, 'good'],
      ['fcp', 3000, 'needs-improvement'],
      ['fcp', 3001, 'poor'],
      ['ttfb', 800, 'good'],
      ['ttfb', 1800, 'needs-improvement'],
      ['ttfb', 1801, 'poor'],
    ];
    for (const [metric, p75, rating] of cases) expect([metric, p75, rateMetric(metric, p75)]).toEqual([metric, p75, rating]);
  });

  it('assesses the Core Web Vitals as PageSpeed Insights does, without INP when there is too little of it', () => {
    const m = (p75: number) => ({ p75, good: 0.8, poor: 0.05 });
    expect(rateOrigin({ metrics: { lcp: m(2000), inp: m(150), cls: m(0.05) } })).toBe('good');
    expect(rateOrigin({ metrics: { lcp: m(2000), inp: m(250), cls: m(0.05) } })).toBe('needs-improvement');
    expect(rateOrigin({ metrics: { lcp: m(4500), inp: m(250), cls: m(0.05) } })).toBe('poor');
    // FCP and TTFB are not Core Web Vitals: they do not count.
    expect(rateOrigin({ metrics: { lcp: m(2000), inp: m(150), cls: m(0.05), fcp: m(5000), ttfb: m(3000) } })).toBe('good');
    expect(rateOrigin({ metrics: { lcp: m(2000), cls: m(0.05) } })).toBe('good');
    expect(rateOrigin({ metrics: { lcp: m(2000), cls: m(0.3) } })).toBe('poor');
    expect(rateOrigin({ metrics: { inp: m(150), cls: m(0.05) } })).toBeNull();
    expect(rateOrigin({ metrics: { lcp: m(2000), inp: m(150) } })).toBeNull();
  });
});
