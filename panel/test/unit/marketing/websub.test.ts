/**
 * WebSub (src/modules/marketing/websub.ts): which feeds of a WordPress site are pinged, and how a
 * publish goes to Google's hub and to others - against a stand-in hub.
 */
import { describe, expect, it } from 'vitest';
import { GOOGLE_HUB, feedTopicsFor, publishWebSub } from '../../../src/modules/marketing/websub.js';

interface Sent {
  url: string;
  init: RequestInit;
}

/** A hub answering every publish with `answer`; what was sent lands in `sent`. */
function hub(answer: (form: URLSearchParams) => Response | Promise<Response> = () => new Response(null, { status: 204 })) {
  const sent: Sent[] = [];
  const fetch = async (url: string, init: RequestInit = {}) => {
    sent.push({ url, init });
    return answer(new URLSearchParams(init.body as string));
  };
  return { sent, fetch, forms: () => sent.map((s) => new URLSearchParams(s.init.body as string)) };
}

describe('WebSub feeds of a WordPress site', () => {
  it("is the posts feed, under the site's home", () => {
    expect(feedTopicsFor('https://example.com')).toEqual(['https://example.com/feed/']);
    expect(feedTopicsFor('https://example.com/')).toEqual(['https://example.com/feed/']);
    expect(feedTopicsFor('https://example.com/blog')).toEqual(['https://example.com/blog/feed/']);
  });

  it('is ?feed=rss2 without pretty permalinks', () => {
    expect(feedTopicsFor('https://example.com', { plainPermalinks: true })).toEqual(['https://example.com/?feed=rss2']);
  });
});

describe('WebSub publish', () => {
  it("tells Google's hub about every feed in one request", async () => {
    const { sent, fetch, forms } = hub();
    const answers = await publishWebSub(fetch, { topics: ['https://example.com/feed/', 'https://example.com/comments/feed/', 'https://example.com/feed/'] });
    expect(answers).toEqual([
      { topic: 'https://example.com/feed/', status: 204, ok: true, message: 'The hub took the update.' },
      { topic: 'https://example.com/comments/feed/', status: 204, ok: true, message: 'The hub took the update.' },
    ]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe(GOOGLE_HUB);
    expect(sent[0]!.init).toMatchObject({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    expect(forms()[0]!.get('hub.mode')).toBe('publish');
    expect(forms()[0]!.getAll('hub.url')).toEqual(['https://example.com/feed/', 'https://example.com/comments/feed/']);
  });

  it('sends a hub other than Google’s one request per feed', async () => {
    const { sent, fetch, forms } = hub(() => new Response('', { status: 202 }));
    const answers = await publishWebSub(fetch, { hub: 'https://hub.example/', topics: ['https://example.com/feed/', 'https://example.com/feed/atom/'] });
    expect(answers.map((a) => [a.topic, a.status, a.ok])).toEqual([
      ['https://example.com/feed/', 202, true],
      ['https://example.com/feed/atom/', 202, true],
    ]);
    expect(sent.map((s) => s.url)).toEqual(['https://hub.example/', 'https://hub.example/']);
    expect(forms().map((f) => f.getAll('hub.url'))).toEqual([['https://example.com/feed/'], ['https://example.com/feed/atom/']]);
  });

  it("does not send an address the hub would refuse, so it cannot fail the others", async () => {
    const { fetch, forms } = hub();
    const answers = await publishWebSub(fetch, { topics: ['ftp://example.com/feed/', 'https://example.com/feed/#x', 'not a url', 'https://example.com/feed/'] });
    expect(answers).toEqual([
      { topic: 'ftp://example.com/feed/', status: null, ok: false, message: 'Not an http or https address.' },
      { topic: 'https://example.com/feed/#x', status: null, ok: false, message: 'A feed address has no #fragment.' },
      { topic: 'not a url', status: null, ok: false, message: 'Not a web address.' },
      { topic: 'https://example.com/feed/', status: 204, ok: true, message: 'The hub took the update.' },
    ]);
    expect(forms().map((f) => f.getAll('hub.url'))).toEqual([['https://example.com/feed/']]);
  });

  it("passes on the hub's refusal in its words, for every feed of the request", async () => {
    const { fetch } = hub((form) => new Response(`hub.url invalid: ${form.getAll('hub.url')[0]}`, { status: 400, headers: { 'content-type': 'text/plain' } }));
    const answers = await publishWebSub(fetch, { topics: ['https://example.com:8443/feed/', 'https://example.com/feed/'] });
    for (const a of answers) {
      expect(a).toMatchObject({ status: 400, ok: false, message: 'The hub refused the update (HTTP 400): hub.url invalid: https://example.com:8443/feed/' });
    }
    const down = hub(() => new Response('<html>oops</html>', { status: 503 }));
    expect((await publishWebSub(down.fetch, { topics: ['https://example.com/feed/'] }))[0]!.message).toBe('The hub had a problem (HTTP 503).');
  });

  it('answers, rather than throws, when the hub cannot be reached or is too slow', async () => {
    const unreachable = async () => {
      throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') });
    };
    expect(await publishWebSub(unreachable, { topics: ['https://example.com/feed/'] })).toEqual([
      { topic: 'https://example.com/feed/', status: null, ok: false, message: 'The hub could not be reached: fetch failed (connect ECONNREFUSED)' },
    ]);
    const slow = () => new Promise<Response>(() => undefined);
    expect(await publishWebSub(slow, { topics: ['https://example.com/feed/'] }, { timeoutMs: 50 })).toEqual([
      { topic: 'https://example.com/feed/', status: null, ok: false, message: 'The hub did not answer within 50 ms.' },
    ]);
  });

  it('sends nothing for no feeds, and refuses a hub that is not a web address', async () => {
    const { sent, fetch } = hub();
    expect(await publishWebSub(fetch, { topics: [] })).toEqual([]);
    expect(await publishWebSub(fetch, { topics: ['  '] })).toEqual([]);
    await expect(publishWebSub(fetch, { hub: 'mailto:hub@example.com', topics: ['https://example.com/feed/'] })).rejects.toMatchObject({ statusCode: 400 });
    expect(sent).toHaveLength(0);
  });
});
