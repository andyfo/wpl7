/**
 * Google's ranking updates from the Search Status Dashboard (modules/marketing/google/statusFeed.ts):
 * the Ranking service's incidents only, newest first, from a trimmed copy of the live feed.
 */
import { describe, expect, it } from 'vitest';
import type { FetchFn } from '../../../src/modules/api.js';
import { GoogleApiError } from '../../../src/modules/marketing/google/crux.js';
import { fetchRankingUpdates, parseRankingUpdates, STATUS_FEED_URL } from '../../../src/modules/marketing/google/statusFeed.js';

const RANKING = { service_key: 'rGHU1u87FJnkP6W2GwMi', service_name: 'Ranking', affected_products: [{ title: 'Ranking', id: 'rGHU1u87FJnkP6W2GwMi' }] };
const SERVING = { service_key: 'pKUD9XkLn3TBLquSpQMD', service_name: 'Serving', affected_products: [{ title: 'Serving', id: 'pKUD9XkLn3TBLquSpQMD' }] };

/**
 * https://status.search.google.com/incidents.json as fetched on 2026-12-21, trimmed: four of its
 * thirteen incidents, each with its latest update only. The first is an announcement, still open.
 */
const FEED = [
  {
    id: 'fU879N8NogSGvAqh2dqp',
    number: '17963337876287681655',
    begin: '2026-12-16T18:00:00+00:00',
    created: '2026-12-16T22:51:05+00:00',
    modified: '2026-12-16T22:51:06+00:00',
    external_desc: 'January 2027 core update',
    updates: [
      {
        created: '2026-12-16T22:51:05+00:00',
        modified: '2026-12-16T22:51:06+00:00',
        when: '2026-12-16T22:51:05+00:00',
        text: 'Preannounced the January 2027 core update [...] This update is scheduled to be released in January 2027.',
        status: 'SERVICE_INFORMATION',
      },
    ],
    status_impact: 'SERVICE_INFORMATION',
    severity: 'low',
    ...RANKING,
    uri: 'incidents/fU879N8NogSGvAqh2dqp',
  },
  {
    id: 'heo3hA3QQ3rnMjqxFW5z',
    number: '7918336713067335046',
    begin: '2026-12-08T08:29:00+00:00',
    created: '2026-12-08T08:29:34+00:00',
    end: '2026-12-09T12:45:00+00:00',
    modified: '2026-12-09T12:43:26+00:00',
    external_desc: 'December 2026 spam update',
    updates: [
      {
        created: '2026-12-09T12:43:06+00:00',
        modified: '2026-12-09T12:43:26+00:00',
        when: '2026-12-09T12:43:06+00:00',
        text: 'The rollout was complete as of December 9, 2026.',
        status: 'AVAILABLE',
      },
    ],
    status_impact: 'SERVICE_INFORMATION',
    severity: 'low',
    ...RANKING,
    uri: 'incidents/heo3hA3QQ3rnMjqxFW5z',
  },
  {
    id: 'TZF4pLmbzFdoBPP6o3iv',
    begin: '2026-02-25T03:55:00+00:00',
    end: '2026-02-25T04:10:00+00:00',
    external_desc: 'Serving was experiencing an issue',
    status_impact: 'SERVICE_DISRUPTION',
    severity: 'medium',
    ...SERVING,
    uri: 'incidents/TZF4pLmbzFdoBPP6o3iv',
  },
  {
    id: 'AXrqxXXdtSjj3672ux7X',
    begin: '2026-11-24T15:02:00+00:00',
    end: '2026-12-18T10:10:00+00:00',
    external_desc: 'December 2026 core update',
    status_impact: 'SERVICE_INFORMATION',
    severity: 'low',
    ...RANKING,
    uri: 'incidents/AXrqxXXdtSjj3672ux7X',
  },
];

const EXPECTED = [
  {
    id: 'fU879N8NogSGvAqh2dqp',
    begin: Date.parse('2026-12-16T18:00:00Z'),
    end: null,
    title: 'January 2027 core update',
    url: 'https://status.search.google.com/incidents/fU879N8NogSGvAqh2dqp',
  },
  {
    id: 'heo3hA3QQ3rnMjqxFW5z',
    begin: Date.parse('2026-12-08T08:29:00Z'),
    end: Date.parse('2026-12-09T12:45:00Z'),
    title: 'December 2026 spam update',
    url: 'https://status.search.google.com/incidents/heo3hA3QQ3rnMjqxFW5z',
  },
  {
    id: 'AXrqxXXdtSjj3672ux7X',
    begin: Date.parse('2026-11-24T15:02:00Z'),
    end: Date.parse('2026-12-18T10:10:00Z'),
    title: 'December 2026 core update',
    url: 'https://status.search.google.com/incidents/AXrqxXXdtSjj3672ux7X',
  },
];

describe('Ranking updates', () => {
  it("keeps the Ranking service's incidents, newest first, whatever order the feed is in", () => {
    expect(parseRankingUpdates(FEED)).toEqual(EXPECTED);
    expect(parseRankingUpdates([...FEED].reverse())).toEqual(EXPECTED);
  });

  it('knows Ranking by its key or product when the name changes, and leaves out what it cannot place in time', () => {
    const renamed = { ...FEED[1], service_name: 'Search ranking' };
    const byProduct = { ...FEED[3], service_key: 'another-key', service_name: 'Ranking and Discover' };
    const odd = [
      { ...FEED[0], id: '' },
      { ...FEED[0], id: 'no-start', begin: 'soon' },
      { ...FEED[0], id: 'elsewhere', uri: 'https://status.example.com/incidents/elsewhere' },
      { ...FEED[0], id: 'untitled', external_desc: '  ', uri: undefined },
      'not an incident',
      null,
    ];
    expect(parseRankingUpdates([renamed, byProduct, ...odd])).toEqual([
      // The same start: by id.
      { ...EXPECTED[0], id: 'elsewhere', url: null },
      { ...EXPECTED[0], id: 'untitled', title: 'Ranking update', url: null },
      EXPECTED[1],
      EXPECTED[2],
    ]);
  });

  it('refuses a feed that is not a list: its format has changed', () => {
    for (const json of [{}, null, 'incidents', { incidents: FEED }]) {
      expect(() => parseRankingUpdates(json)).toThrow(GoogleApiError);
    }
    expect(() => parseRankingUpdates({})).toThrow(/not a list of incidents/);
  });

  it('fetches the feed without a key, and says when the dashboard does not answer', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const answers: Response[] = [
      new Response(JSON.stringify(FEED), { status: 200, headers: { 'content-type': 'application/json' } }),
      new Response('<html><body>Service Unavailable</body></html>', { status: 503, headers: { 'content-type': 'text/html' } }),
    ];
    const fetchImpl: FetchFn = async (url, init = {}) => {
      calls.push({ url, init });
      return answers.shift()!;
    };
    expect(await fetchRankingUpdates(fetchImpl)).toEqual(EXPECTED);
    expect(calls[0]!.url).toBe(STATUS_FEED_URL);
    expect(calls[0]!.init).toMatchObject({ method: 'GET', headers: { accept: 'application/json' } });
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);

    await expect(fetchRankingUpdates(fetchImpl)).rejects.toMatchObject({ googleStatus: 503, message: 'Google answered HTTP 503.' });
    const late: FetchFn = async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    };
    await expect(fetchRankingUpdates(late)).rejects.toMatchObject({ reason: 'timeout', message: "Google Search's status page did not answer within 20 s." });
  });
});
