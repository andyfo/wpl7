/**
 * Google Web Risk (modules/marketing/google/webRisk.ts) against a fake Google: the three lists
 * browsers warn about, an empty answer as no threat, and an API or billing that is off in plain words.
 */
import { describe, expect, it } from 'vitest';
import type { FetchFn } from '../../../src/modules/api.js';
import { GoogleApiError } from '../../../src/modules/marketing/google/crux.js';
import { searchWebRisk, threatLabel, WEB_RISK_URL } from '../../../src/modules/marketing/google/webRisk.js';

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

/** The example answer on cloud.google.com/web-risk/docs/lookup-api. */
const MALWARE = { threat: { threatTypes: ['MALWARE'], expireTime: '2019-07-17T15:01:23.045123456Z' } };

/**
 * The API or billing off in the key's project. The ErrorInfo reasons and metadata as
 * google/api/error_reason.proto has them; the words as Google writes them for any API. The Help
 * link to billing is a stand-in: without one, the message names the Cloud console instead.
 */
const SERVICE_DISABLED = {
  status: 403,
  body: {
    error: {
      code: 403,
      message:
        'Web Risk API has not been used in project 123456789012 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/webrisk.googleapis.com/overview?project=123456789012 then retry. If you enabled this API recently, wait a few minutes for the action to propagate to our systems and retry.',
      status: 'PERMISSION_DENIED',
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason: 'SERVICE_DISABLED',
          domain: 'googleapis.com',
          metadata: {
            consumer: 'projects/123456789012',
            service: 'webrisk.googleapis.com',
            activationUrl: 'https://console.developers.google.com/apis/api/webrisk.googleapis.com/overview?project=123456789012',
          },
        },
      ],
    },
  },
};
const BILLING_DISABLED = {
  status: 403,
  body: {
    error: {
      code: 403,
      message:
        'This API method requires billing to be enabled. Please enable billing on project #123456789012 by visiting https://console.developers.google.com/billing/enable?project=123456789012 then retry. If you enabled billing for this project recently, wait a few minutes for the action to propagate to our systems and retry.',
      status: 'PERMISSION_DENIED',
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason: 'BILLING_DISABLED',
          domain: 'googleapis.com',
          metadata: { consumer: 'projects/123456789012', service: 'webrisk.googleapis.com' },
        },
        {
          '@type': 'type.googleapis.com/google.rpc.Help',
          links: [{ description: 'Google developers console billing', url: 'https://console.developers.google.com/billing/enable?project=123456789012' }],
        },
      ],
    },
  },
};

describe('Web Risk', () => {
  it('asks about the three lists browsers warn about, with the key in its header, and reads an empty answer as none', async () => {
    const google = fakeGoogle({ body: {} });
    expect(await searchWebRisk(google.fetchImpl, KEY, 'https://example.com/shop/?p=1')).toEqual({ threats: [], expireTime: null });

    const { url, init } = google.calls[0]!;
    expect(url).toBe(`${WEB_RISK_URL}?threatTypes=MALWARE&threatTypes=SOCIAL_ENGINEERING&threatTypes=UNWANTED_SOFTWARE&uri=https%3A%2F%2Fexample.com%2Fshop%2F%3Fp%3D1`);
    expect(url).not.toContain(KEY);
    expect(init.method).toBe('GET');
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe(KEY);
  });

  it('gives the lists an address is on, and until when the match holds', async () => {
    const google = fakeGoogle({ body: MALWARE }, { body: { threat: { threatTypes: ['SOCIAL_ENGINEERING', 'UNWANTED_SOFTWARE', 'SOCIAL_ENGINEERING'], expireTime: '2026-12-21T18:00:00Z' } } });
    expect(await searchWebRisk(google.fetchImpl, KEY, 'http://example.com/')).toEqual({ threats: ['MALWARE'], expireTime: '2019-07-17T15:01:23.045123456Z' });
    expect(await searchWebRisk(google.fetchImpl, KEY, 'http://example.com/')).toEqual({
      threats: ['SOCIAL_ENGINEERING', 'UNWANTED_SOFTWARE'],
      expireTime: '2026-12-21T18:00:00Z',
    });
  });

  it('says the API is off in the Google Cloud project, or billing is, and where to turn it on', async () => {
    const off = (await searchWebRisk(fakeGoogle(SERVICE_DISABLED).fetchImpl, KEY, 'https://example.com/').catch((e: unknown) => e)) as GoogleApiError;
    expect(off).toBeInstanceOf(GoogleApiError);
    expect(off).toMatchObject({
      googleStatus: 403,
      reason: 'SERVICE_DISABLED',
      message:
        "The Web Risk API is not turned on in the API key's Google Cloud project. Turn it on at https://console.developers.google.com/apis/api/webrisk.googleapis.com/overview?project=123456789012, then try again in a few minutes.",
    });

    const unpaid = (await searchWebRisk(fakeGoogle(BILLING_DISABLED).fetchImpl, KEY, 'https://example.com/').catch((e: unknown) => e)) as GoogleApiError;
    expect(unpaid).toMatchObject({
      googleStatus: 403,
      reason: 'BILLING_DISABLED',
      message:
        "The Web Risk API needs billing turned on in the API key's Google Cloud project. Turn it on at https://console.developers.google.com/billing/enable?project=123456789012, then try again in a few minutes.",
    });
    for (const err of [off, unpaid]) expect(err.message).not.toContain(KEY);

    const { details } = BILLING_DISABLED.body.error;
    const noLink = { status: 403, body: { error: { ...BILLING_DISABLED.body.error, details: [details[0]] } } };
    await expect(searchWebRisk(fakeGoogle(noLink).fetchImpl, KEY, 'https://example.com/')).rejects.toMatchObject({
      message: "The Web Risk API needs billing turned on in the API key's Google Cloud project. Turn it on in the Google Cloud console, then try again in a few minutes.",
    });
  });

  it("passes on Google's words when it gives no reason of its own", async () => {
    // As webrisk.googleapis.com answered a request without a key on 2026-12-21.
    const denied = {
      status: 403,
      body: {
        error: {
          code: 403,
          message: 'Permission denied on the service.',
          status: 'PERMISSION_DENIED',
          details: [
            { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'ACCESS_DENIED', domain: 'googleapis.com', metadata: { service: 'webrisk.googleapis.com' } },
            { '@type': 'type.googleapis.com/google.rpc.LocalizedMessage', locale: 'en-US', message: 'Permission denied on the service.' },
          ],
        },
      },
    };
    await expect(searchWebRisk(fakeGoogle(denied).fetchImpl, KEY, 'https://example.com/')).rejects.toMatchObject({
      reason: 'ACCESS_DENIED',
      message: 'Google: Permission denied on the service.',
    });
  });

  it('asks nothing for an address that is not a web page', async () => {
    const google = fakeGoogle();
    await expect(searchWebRisk(google.fetchImpl, KEY, 'javascript:alert(1)')).rejects.toMatchObject({ statusCode: 400 });
    expect(google.calls).toEqual([]);
  });

  it('names each list in plain words', () => {
    expect(threatLabel('MALWARE')).toBe('Malware');
    expect(threatLabel('SOCIAL_ENGINEERING')).toBe('Phishing or deceptive');
    expect(threatLabel('UNWANTED_SOFTWARE')).toBe('Unwanted software');
    expect(threatLabel('SOCIAL_ENGINEERING_EXTENDED_COVERAGE')).toBe('Possibly phishing or deceptive');
    expect(threatLabel('POTENTIALLY_HARMFUL_APPLICATION')).toBe('Potentially harmful application');
    expect(threatLabel('constructor')).toBe('Constructor');
  });
});
