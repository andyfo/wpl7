/**
 * IndexNow (src/modules/marketing/indexnow.ts): its keys and key file, what a send carries, and how
 * each of IndexNow's answers reads - against a stand-in for api.indexnow.org.
 */
import { describe, expect, it } from 'vitest';
import {
  INDEXNOW_ENDPOINT,
  MAX_URLS,
  isValidIndexNowKey,
  keyFileUrl,
  newIndexNowKey,
  retryAfterMs,
  submitIndexNow,
} from '../../../src/modules/marketing/indexnow.js';

const KEY = '0123456789abcdef0123456789abcdef';

interface Sent {
  url: string;
  init: RequestInit;
}

/** IndexNow answering every send with `answer`; what was sent lands in `sent`. */
function indexNow(answer: () => Response | Promise<Response> = () => new Response('', { status: 200 })) {
  const sent: Sent[] = [];
  const fetch = async (url: string, init: RequestInit = {}) => {
    sent.push({ url, init });
    return answer();
  };
  return { sent, fetch, bodies: () => sent.map((s) => JSON.parse(s.init.body as string) as Record<string, unknown>) };
}

describe('IndexNow keys', () => {
  it('makes keys of 32 lowercase hex digits, a new one each time', () => {
    const a = newIndexNowKey();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(newIndexNowKey()).not.toBe(a);
    expect(isValidIndexNowKey(a)).toBe(true);
  });

  it('takes 8 to 128 letters, digits and dashes, and nothing else', () => {
    for (const ok of ['abcd1234', 'ABCD-1234-efgh', 'a'.repeat(128)]) expect(isValidIndexNowKey(ok)).toBe(true);
    for (const bad of ['abc1234', 'a'.repeat(129), 'abcd_1234', 'abcd 1234', '../../etc/passwd', '', null, 12345678]) {
      expect(isValidIndexNowKey(bad)).toBe(false);
    }
  });

  it('puts the key file at the root', () => {
    expect(keyFileUrl('https://example.com', KEY)).toBe(`https://example.com/${KEY}.txt`);
    expect(keyFileUrl('https://example.com/', KEY)).toBe(`https://example.com/${KEY}.txt`);
    expect(() => keyFileUrl('https://example.com', '../x')).toThrow(/8 to 128/);
  });
});

describe('IndexNow sends', () => {
  it('POSTs the host, key, key file and URLs as JSON to the shared endpoint', async () => {
    const { sent, fetch, bodies } = indexNow();
    const res = await submitIndexNow(fetch, {
      host: 'Example.com',
      key: KEY,
      keyLocation: `https://example.com/${KEY}.txt`,
      urls: ['https://example.com/', 'http://example.com/a/#top', 'https://example.com/a/', 'https://example.com/a/'],
    });
    expect(res).toEqual({ status: 200, ok: true, message: 'IndexNow received the URLs.', retryAfterMs: null });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe(INDEXNOW_ENDPOINT);
    expect(INDEXNOW_ENDPOINT).toBe('https://api.indexnow.org/indexnow');
    expect(sent[0]!.init).toMatchObject({ method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' } });
    // http and https mixed, as IndexNow allows; no #fragment; each URL once.
    expect(bodies()[0]).toEqual({
      host: 'example.com',
      key: KEY,
      keyLocation: `https://example.com/${KEY}.txt`,
      urlList: ['https://example.com/', 'http://example.com/a/', 'https://example.com/a/'],
    });
  });

  it('leaves keyLocation out when there is none', async () => {
    const { fetch, bodies } = indexNow();
    await submitIndexNow(fetch, { host: 'example.com', key: KEY, urls: ['https://example.com/'] });
    expect(bodies()[0]).toEqual({ host: 'example.com', key: KEY, urlList: ['https://example.com/'] });
  });

  it('takes 202 as received, the key check to come', async () => {
    const { fetch } = indexNow(() => new Response('', { status: 202 }));
    expect(await submitIndexNow(fetch, { host: 'example.com', key: KEY, urls: ['https://example.com/'] })).toEqual({
      status: 202,
      ok: true,
      message: 'IndexNow received the URLs, and has yet to check the key file.',
      retryAfterMs: null,
    });
  });

  it('refuses too many URLs, another host, a bad key or nothing at all, without sending', async () => {
    const { sent, fetch } = indexNow();
    const many = Array.from({ length: MAX_URLS + 1 }, (_, i) => `https://example.com/p/${i}/`);
    await expect(submitIndexNow(fetch, { host: 'example.com', key: KEY, urls: many })).rejects.toMatchObject({ statusCode: 400, message: /at most 10,000/ });
    await expect(submitIndexNow(fetch, { host: 'example.com', key: KEY, urls: ['https://www.example.com/'] })).rejects.toMatchObject({
      statusCode: 400,
      message: 'Not on example.com: https://www.example.com/',
    });
    await expect(submitIndexNow(fetch, { host: 'example.com', key: KEY, urls: ['ftp://example.com/x'] })).rejects.toMatchObject({ statusCode: 400 });
    await expect(submitIndexNow(fetch, { host: 'example.com', key: 'short', urls: ['https://example.com/'] })).rejects.toMatchObject({ statusCode: 400 });
    await expect(submitIndexNow(fetch, { host: 'example.com', key: KEY, urls: [] })).rejects.toMatchObject({ statusCode: 400 });
    await expect(submitIndexNow(fetch, { host: 'example.com', key: KEY, keyLocation: 'https://cdn.example/key.txt', urls: ['https://example.com/'] })).rejects.toMatchObject({
      statusCode: 400,
    });
    await expect(submitIndexNow(fetch, { host: 'example.com/path', key: KEY, urls: ['https://example.com/'] })).rejects.toMatchObject({ statusCode: 400 });
    expect(sent).toHaveLength(0);
    // Exactly the limit is fine.
    expect((await submitIndexNow(fetch, { host: 'example.com', key: KEY, urls: many.slice(0, MAX_URLS) })).ok).toBe(true);
  });

  it("says what each refusal means, with IndexNow's own words", async () => {
    const answers: [number, string, RegExp][] = [
      [400, '', /^IndexNow could not read the request\.$/],
      [403, '', /^IndexNow could not read the key file, or the key in it does not match\.$/],
      [
        422,
        JSON.stringify({ errorCode: 'InvalidRequestParameters', message: 'Given key is not valid.', details: null }),
        /^IndexNow refused the URLs: they are not on the host, or the key does not fit the protocol\. IndexNow said: Given key is not valid\.$/,
      ],
      [503, '<html><body>Service Unavailable</body></html>', /^IndexNow had a problem \(HTTP 503\)\. Try again later\.$/],
      [418, 'teapot', /^IndexNow answered HTTP 418\. IndexNow said: teapot$/],
    ];
    for (const [status, body, message] of answers) {
      const { fetch } = indexNow(() => new Response(body, { status }));
      const res = await submitIndexNow(fetch, { host: 'example.com', key: KEY, urls: ['https://example.com/'] });
      expect(res).toMatchObject({ status, ok: false, retryAfterMs: null });
      expect(res.message).toMatch(message);
    }
  });

  it('says how long to wait after a 429', async () => {
    const { fetch } = indexNow(() => new Response('', { status: 429, headers: { 'retry-after': '120' } }));
    expect(await submitIndexNow(fetch, { host: 'example.com', key: KEY, urls: ['https://example.com/'] })).toEqual({
      status: 429,
      ok: false,
      message: 'Too many requests: IndexNow asked to wait 2 min before sending again.',
      retryAfterMs: 120_000,
    });
    const later = new Date(Date.now() + 3 * 3600_000).toUTCString();
    const dated = indexNow(() => new Response('', { status: 429, headers: { 'retry-after': later } }));
    const res = await submitIndexNow(dated.fetch, { host: 'example.com', key: KEY, urls: ['https://example.com/'] });
    expect(res.retryAfterMs).toBeGreaterThan(3 * 3600_000 - 5000);
    expect(res.retryAfterMs).toBeLessThanOrEqual(3 * 3600_000);
    const bare = indexNow(() => new Response('', { status: 429 }));
    expect((await submitIndexNow(bare.fetch, { host: 'example.com', key: KEY, urls: ['https://example.com/'] })).message).toBe(
      'Too many requests: IndexNow asked to wait before sending again.',
    );
  });

  it('reads Retry-After as seconds or a date', () => {
    const now = Date.UTC(2026, 11, 21, 12);
    expect(retryAfterMs('30', now)).toBe(30_000);
    expect(retryAfterMs('1.5', now)).toBe(1500);
    expect(retryAfterMs('Mon, 21 Dec 2026 12:10:00 GMT', now)).toBe(600_000);
    expect(retryAfterMs('Mon, 21 Dec 2026 11:00:00 GMT', now)).toBeNull();
    expect(retryAfterMs('0', now)).toBeNull();
    expect(retryAfterMs('soon', now)).toBeNull();
    expect(retryAfterMs(null, now)).toBeNull();
  });

  it('answers, rather than throws, when IndexNow cannot be reached or is too slow', async () => {
    const down = async () => {
      throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND api.indexnow.org') });
    };
    expect(await submitIndexNow(down, { host: 'example.com', key: KEY, urls: ['https://example.com/'] })).toEqual({
      status: null,
      ok: false,
      message: 'IndexNow could not be reached: fetch failed (getaddrinfo ENOTFOUND api.indexnow.org)',
      retryAfterMs: null,
    });
    const slow = () => new Promise<Response>(() => undefined);
    expect(await submitIndexNow(slow, { host: 'example.com', key: KEY, urls: ['https://example.com/'] }, { timeoutMs: 50 })).toEqual({
      status: null,
      ok: false,
      message: 'IndexNow did not answer within 50 ms.',
      retryAfterMs: null,
    });
  });

  it('sends to another endpoint when told', async () => {
    const { sent, fetch } = indexNow();
    await submitIndexNow(fetch, { host: 'example.com', key: KEY, urls: ['https://example.com/'] }, { endpoint: 'https://www.bing.com/indexnow' });
    expect(sent[0]!.url).toBe('https://www.bing.com/indexnow');
  });
});
