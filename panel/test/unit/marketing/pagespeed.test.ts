/**
 * PageSpeed Insights (modules/marketing/google/pagespeed.ts) against a fake Google: what is asked
 * for, the lab numbers and Agentic Browsing checks read from Lighthouse's result, and a page Google
 * could not test in plain words.
 */
import { describe, expect, it } from 'vitest';
import type { FetchFn } from '../../../src/modules/api.js';
import { GoogleApiError } from '../../../src/modules/marketing/google/crux.js';
import { PAGESPEED_URL, runPageSpeed, type PageSpeedResult } from '../../../src/modules/marketing/google/pagespeed.js';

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
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetchImpl, calls };
}

/**
 * A trimmed runPagespeed answer: the fields as the v5 discovery document (revision 20261218) and
 * the get-started page's example have them; the Agentic Browsing category as Lighthouse builds it
 * (core/config/agentic-browsing-config.js, with weight 0 for the checks that did not count) for a
 * site without WebMCP whose llms.txt is an HTML page.
 */
function psiAnswer() {
  const audit = (id: string, title: string, score: number | null, scoreDisplayMode: string, extra: Record<string, unknown> = {}) => ({
    id,
    title,
    score,
    scoreDisplayMode,
    ...extra,
  });
  return {
    captchaResult: 'CAPTCHA_NOT_NEEDED',
    kind: 'pagespeedonline#result',
    id: 'https://www.example.com/',
    analysisUTCTimestamp: '2026-12-21T10:15:31.408Z',
    lighthouseResult: {
      requestedUrl: 'https://example.com/',
      finalUrl: 'https://www.example.com/',
      mainDocumentUrl: 'https://www.example.com/',
      finalDisplayedUrl: 'https://www.example.com/',
      lighthouseVersion: '13.1.0',
      fetchTime: '2026-12-21T10:15:02.214Z',
      runWarnings: ['The page loaded too slowly to finish within the time limit. Results may be incomplete.'],
      configSettings: { emulatedFormFactor: 'mobile', formFactor: 'mobile', locale: 'en-US', onlyCategories: ['performance', 'agentic-browsing'] },
      audits: {
        'first-contentful-paint': audit('first-contentful-paint', 'First Contentful Paint', 0.82, 'numeric', { numericValue: 1834.5, numericUnit: 'millisecond', displayValue: '1.8 s' }),
        'largest-contentful-paint': audit('largest-contentful-paint', 'Largest Contentful Paint', 0.71, 'numeric', { numericValue: 3012.25, numericUnit: 'millisecond', displayValue: '3.0 s' }),
        'total-blocking-time': audit('total-blocking-time', 'Total Blocking Time', 0.93, 'numeric', { numericValue: 152, numericUnit: 'millisecond', displayValue: '150 ms' }),
        'cumulative-layout-shift': audit('cumulative-layout-shift', 'Cumulative Layout Shift', 0.99, 'numeric', { numericValue: 0.0213, numericUnit: 'unitless', displayValue: '0.021' }),
        'speed-index': audit('speed-index', 'Speed Index', 0.78, 'numeric', { numericValue: 3840.7, numericUnit: 'millisecond', displayValue: '3.8 s' }),
        'agent-accessibility-tree': audit('agent-accessibility-tree', 'Accessibility tree is well-formed', 1, 'binary'),
        'webmcp-form-coverage': audit('webmcp-form-coverage', 'WebMCP form coverage', null, 'notApplicable'),
        'webmcp-registered-tools': audit('webmcp-registered-tools', 'WebMCP tools registered', null, 'informative'),
        'webmcp-schema-validity': audit('webmcp-schema-validity', 'WebMCP schemas are valid', null, 'notApplicable'),
        'llms-txt': audit('llms-txt', 'llms.txt does not follow recommendations', 0, 'binary', {
          explanation: 'The llms.txt file returned an HTML page instead of plain text or Markdown.',
        }),
        'ard-schema': audit('ard-schema', 'ARD manifest is valid', null, 'notApplicable'),
      },
      categories: {
        performance: {
          id: 'performance',
          title: 'Performance',
          score: 0.87,
          auditRefs: [
            { id: 'first-contentful-paint', weight: 10, group: 'metrics', acronym: 'FCP' },
            { id: 'largest-contentful-paint', weight: 25, group: 'metrics', acronym: 'LCP' },
            { id: 'total-blocking-time', weight: 30, group: 'metrics', acronym: 'TBT' },
            { id: 'cumulative-layout-shift', weight: 25, group: 'metrics', acronym: 'CLS' },
            { id: 'speed-index', weight: 10, group: 'metrics', acronym: 'SI' },
          ],
        },
        'agentic-browsing': {
          id: 'agentic-browsing',
          title: 'Agentic Browsing',
          // Lighthouse's weighted mean, (1 + 0.99 + 0) / 3: not what the report shows for this category.
          score: 0.66,
          categoryScoreDisplayMode: 'FRACTION',
          auditRefs: [
            { id: 'agent-accessibility-tree', weight: 1, group: 'agent-accessibility' },
            { id: 'webmcp-form-coverage', weight: 0, group: 'webmcp' },
            { id: 'webmcp-registered-tools', weight: 0, group: 'webmcp' },
            { id: 'webmcp-schema-validity', weight: 0, group: 'webmcp' },
            { id: 'cumulative-layout-shift', weight: 1, acronym: 'CLS' },
            { id: 'llms-txt', weight: 1, group: 'agent-discoverability' },
            { id: 'ard-schema', weight: 0, group: 'agent-discoverability' },
          ],
        },
      },
    },
  };
}

/**
 * A page Google could not load: Google's usual error JSON with `domain: lighthouse`, as PSI users
 * report it (Google's docs show none; the 500 is a stand-in, the code reads only the message). The
 * words are Lighthouse's own (core/lib/lh-error.js).
 */
const lighthouseError = (code: string, words: string) => ({
  status: 500,
  body: {
    error: {
      code: 500,
      message: `Lighthouse returned error: ${code}. ${words}`,
      errors: [{ message: `Lighthouse returned error: ${code}. ${words}`, domain: 'lighthouse', reason: 'lighthouseError' }],
    },
  },
});

describe('PageSpeed Insights', () => {
  it('asks for performance and the Agentic Browsing checks with the key in its header, and reads the result', async () => {
    const google = fakeGoogle({ body: psiAnswer() });
    const result = await runPageSpeed(google.fetchImpl, KEY, { url: 'https://example.com', strategy: 'mobile', agentic: true });

    const { url, init } = google.calls[0]!;
    const asked = new URL(url);
    expect(`${asked.origin}${asked.pathname}`).toBe(PAGESPEED_URL);
    expect(asked.searchParams.get('url')).toBe('https://example.com/');
    expect(asked.searchParams.get('strategy')).toBe('MOBILE');
    expect(asked.searchParams.getAll('category')).toEqual(['PERFORMANCE', 'AGENTIC_BROWSING']);
    expect(asked.searchParams.has('key')).toBe(false);
    expect(url).not.toContain(KEY);
    expect(init.method).toBe('GET');
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe(KEY);

    expect(result).toEqual({
      url: 'https://www.example.com/',
      strategy: 'mobile',
      fetchedAt: Date.parse('2026-12-21T10:15:02.214Z'),
      performance: 87,
      lab: { lcp: 3012.25, cls: 0.0213, tbt: 152, fcp: 1834.5, si: 3840.7 },
      agentic: {
        // Two of the three checks that count passed, as PageSpeed Insights shows it: 2/3.
        score: 67,
        audits: [
          { id: 'agent-accessibility-tree', title: 'Accessibility tree is well-formed', passed: true },
          { id: 'webmcp-form-coverage', title: 'WebMCP form coverage', passed: null },
          { id: 'webmcp-registered-tools', title: 'WebMCP tools registered', passed: null },
          { id: 'webmcp-schema-validity', title: 'WebMCP schemas are valid', passed: null },
          { id: 'cumulative-layout-shift', title: 'Cumulative Layout Shift', passed: true },
          { id: 'llms-txt', title: 'llms.txt does not follow recommendations', passed: false },
          { id: 'ard-schema', title: 'ARD manifest is valid', passed: null },
        ],
      },
      warnings: ['The page loaded too slowly to finish within the time limit. Results may be incomplete.'],
    } satisfies PageSpeedResult);
  });

  it('asks for performance only unless the agentic checks are wanted, and says when Google left them out', async () => {
    const plain = psiAnswer();
    plain.lighthouseResult.runWarnings = [];
    const { 'agentic-browsing': _agentic, ...performanceOnly } = plain.lighthouseResult.categories;
    const google = fakeGoogle({ body: { ...plain, lighthouseResult: { ...plain.lighthouseResult, categories: performanceOnly } } }, {
      body: { ...plain, lighthouseResult: { ...plain.lighthouseResult, categories: performanceOnly } },
    });

    const desktop = await runPageSpeed(google.fetchImpl, KEY, { url: 'https://example.com/shop/', strategy: 'desktop' });
    const asked = new URL(google.calls[0]!.url).searchParams;
    expect([asked.get('strategy'), asked.getAll('category')]).toEqual(['DESKTOP', ['PERFORMANCE']]);
    expect([desktop.strategy, desktop.agentic, desktop.warnings]).toEqual(['desktop', null, []]);

    const missing = await runPageSpeed(google.fetchImpl, KEY, { url: 'https://example.com/', strategy: 'mobile', agentic: true });
    expect(missing.agentic).toBeNull();
    expect(missing.warnings).toEqual(['Google did not run the Agentic Browsing checks.']);
  });

  it('leaves out what Lighthouse could not measure, and falls back to the address asked for', async () => {
    const google = fakeGoogle({
      body: {
        lighthouseResult: {
          fetchTime: '2026-12-21T10:15:02.214Z',
          audits: { 'largest-contentful-paint': { id: 'largest-contentful-paint', score: null, scoreDisplayMode: 'error', errorMessage: 'NO_LCP' } },
          categories: { performance: { id: 'performance', score: null, auditRefs: [] } },
          runWarnings: [],
        },
      },
    });
    const result = await runPageSpeed(google.fetchImpl, KEY, { url: 'https://example.com/', strategy: 'mobile' });
    expect(result).toMatchObject({
      url: 'https://example.com/',
      performance: null,
      lab: { lcp: null, cls: null, tbt: null, fcp: null, si: null },
    });
  });
});

describe('PageSpeed Insights: what went wrong', () => {
  const run = (answer: Answer) => runPageSpeed(fakeGoogle(answer).fetchImpl, KEY, { url: 'https://example.com', strategy: 'mobile' });

  it("says Google could not test the page, in Lighthouse's words, with its code as the reason", async () => {
    const err = await run(
      lighthouseError(
        'FAILED_DOCUMENT_REQUEST',
        'Lighthouse was unable to reliably load the page you requested. Make sure you are testing the correct URL and that the server is properly responding to all requests. (Details: net::ERR_CONNECTION_REFUSED)',
      ),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleApiError);
    expect(err).toMatchObject({
      statusCode: 502,
      googleStatus: 500,
      reason: 'FAILED_DOCUMENT_REQUEST',
      message:
        'Google could not test https://example.com/ (FAILED_DOCUMENT_REQUEST): Lighthouse was unable to reliably load the page you requested. Make sure you are testing the correct URL and that the server is properly responding to all requests. (Details: net::ERR_CONNECTION_REFUSED)',
    });

    // A firewall that turned Google away: Lighthouse says so.
    await expect(
      run(
        lighthouseError(
          'ERRORED_DOCUMENT_REQUEST',
          'Lighthouse was unable to reliably load the page you requested. The server appears to have blocked the request due to bot protection, a firewall (WAF), or rate limiting. (Status code: 403)',
        ),
      ),
    ).rejects.toMatchObject({
      reason: 'ERRORED_DOCUMENT_REQUEST',
      message: expect.stringMatching(/^Google could not test https:\/\/example\.com\/ \(ERRORED_DOCUMENT_REQUEST\): .*a firewall \(WAF\), or rate limiting\. \(Status code: 403\)$/),
    });
  });

  it('says so when a run Google answered had failed', async () => {
    await expect(
      run({
        body: {
          lighthouseResult: {
            runtimeError: {
              code: 'NO_FCP',
              message: 'The page did not paint any content. Please ensure you keep the browser window in the foreground during the load and try again. (NO_FCP)',
            },
          },
        },
      }),
    ).rejects.toMatchObject({ reason: 'NO_FCP', message: expect.stringMatching(/^Google could not test https:\/\/example\.com\/ \(NO_FCP\): The page did not paint/) });
  });

  it('says the limit is used up, and that Google took too long, without the key', async () => {
    // As Google answered a request without a key on 2026-12-21, the project number replaced.
    const quota = {
      status: 429,
      body: {
        error: {
          code: 429,
          message:
            "Quota exceeded for quota metric 'Queries' and limit 'Queries per day' of service 'pagespeedonline.googleapis.com' for consumer 'project_number:123456789012'.",
          errors: [{ message: 'Quota exceeded.', domain: 'global', reason: 'rateLimitExceeded' }],
          status: 'RESOURCE_EXHAUSTED',
          details: [
            {
              '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
              reason: 'RATE_LIMIT_EXCEEDED',
              domain: 'googleapis.com',
              metadata: { quota_limit: 'defaultPerDayPerProject', quota_unit: '1/d/{project}', service: 'pagespeedonline.googleapis.com' },
            },
            { '@type': 'type.googleapis.com/google.rpc.Help', links: [{ description: 'Request a higher quota limit.', url: 'https://cloud.google.com/docs/quotas/help/request_increase' }] },
          ],
        },
      },
    };
    const err = (await run(quota).catch((e: unknown) => e)) as GoogleApiError;
    expect(err).toMatchObject({ googleStatus: 429, reason: 'RATE_LIMIT_EXCEEDED' });
    expect(err.message).toBe(
      "Google's limit for the PageSpeed Insights API is used up for now. Google: Quota exceeded for quota metric 'Queries' and limit 'Queries per day' of service 'pagespeedonline.googleapis.com' for consumer 'project_number:123456789012'.",
    );
    expect(err.message).not.toContain(KEY);

    await expect(run(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))).rejects.toMatchObject({
      reason: 'timeout',
      message: 'The PageSpeed Insights API did not answer within 90 s.',
    });
  });

  it('asks nothing for an address that is not a web page', async () => {
    const google = fakeGoogle();
    await expect(runPageSpeed(google.fetchImpl, KEY, { url: 'example.com', strategy: 'mobile' })).rejects.toMatchObject({ statusCode: 400 });
    expect(google.calls).toEqual([]);
  });
});
