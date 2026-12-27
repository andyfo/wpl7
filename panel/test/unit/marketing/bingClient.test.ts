/**
 * The Marketing module's Bing Webmaster client (src/modules/marketing/bing/client.ts) against a fake
 * Bing (test/bingFake.ts): what each call sends, how Bing's answers read, its dates, and its refusals.
 */
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  BING_BATCH_MAX,
  BingClient,
  BingError,
  bingDay,
  crawlIssueNames,
  parseBingDate,
} from '../../../src/modules/marketing/bing/client.js';
import { FAKE_BING_KEY, FakeBing } from '../../bingFake.js';

const SITE = 'https://example.com/';
const API = 'https://ssl.bing.com/webmaster/api.svc/json';

function world() {
  const bing = new FakeBing();
  return { bing, client: new BingClient(FAKE_BING_KEY, bing.fetch) };
}

/** The BingError a call ends in. */
async function failure(p: Promise<unknown>): Promise<BingError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(BingError);
  return err as BingError;
}

describe('Bing dates', () => {
  it("reads the docs' sample as midnight on the server's clock", () => {
    // The XML sample of the same answer says 2011-09-16T00:00:00-07:00.
    expect(parseBingDate('/Date(1316156400000-0700)/')).toBe(1316156400000);
    expect(bingDay('/Date(1316156400000-0700)/')).toBe('2011-09-16');
  });

  it('names the day on the clock of the offset, not the UTC date', () => {
    // 00:00 UTC on 21 December is 17:00 on the 20th at -07:00.
    expect(parseBingDate('/Date(1734739200000-0700)/')).toBe(Date.UTC(2024, 11, 21));
    expect(bingDay('/Date(1734739200000-0700)/')).toBe('2024-12-20');
    // Midnight of the 21st at +01:00 is 23:00 UTC on the 20th.
    expect(bingDay('/Date(1734735600000+0100)/')).toBe('2024-12-21');
  });

  it('reads live answers, which have no offset, as UTC days', () => {
    expect(parseBingDate('/Date(1778630400000)/')).toBe(Date.UTC(2026, 4, 13));
    expect(bingDay('/Date(1778630400000)/')).toBe('2026-05-13');
  });

  it("takes Bing's never (1601, 0001) and anything not a Bing date as none", () => {
    for (const value of ['/Date(-11644473600000)/', '/Date(-11644473600000-0700)/', '/Date(-62135596800000)/', '/Date(0)/', '2026-05-13', '/Date(abc)/', '', null, 1778630400000]) {
      expect(parseBingDate(value)).toBeNull();
      expect(bingDay(value)).toBeNull();
    }
  });
});

describe('Bing sites', () => {
  it("lists the account's sites with what verifying them takes", async () => {
    const { bing, client } = world();
    const site = bing.addSite(SITE, false);
    expect(await client.getUserSites()).toEqual([
      { url: SITE, verified: false, authenticationCode: site.authenticationCode, dnsVerificationCode: `${site.authenticationCode.toLowerCase()}.example.com` },
    ]);
    expect(bing.calls).toEqual([{ method: 'GET', url: `${API}/GetUserSites?apikey=${FAKE_BING_KEY}`, body: null }]);
  });

  it('adds a site, and verifies it once Bing finds its file', async () => {
    const { bing, client } = world();
    await client.addSite('https://www.example.com/');
    // Adding it again is no error.
    await client.addSite('https://www.example.com/');
    expect(bing.bodiesOf('AddSite')).toEqual([{ siteUrl: 'https://www.example.com/' }, { siteUrl: 'https://www.example.com/' }]);
    const [listed] = await client.getUserSites();
    expect(listed).toMatchObject({ url: 'https://www.example.com/', verified: false });
    expect(listed!.authenticationCode).toMatch(/^[0-9A-F]{32}$/);

    expect(await client.verifySite('https://www.example.com/')).toBe(false);
    bing.verifiable.add('https://www.example.com');
    expect(await client.verifySite('https://www.example.com/')).toBe(true);
    expect((await client.getUserSites())[0]!.verified).toBe(true);
  });

  it('sends POSTs as JSON, with the key in the address as Bing wants it', async () => {
    const { bing } = world();
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const client = new BingClient(FAKE_BING_KEY, (url, init) => {
      seen.push({ url, init });
      return bing.fetch(url, init);
    });
    await client.addSite(SITE);
    await client.getUserSites();
    expect(seen[0]!.url).toBe(`${API}/AddSite?apikey=${FAKE_BING_KEY}`);
    expect(seen[0]!.init).toMatchObject({ method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' } });
    expect(seen[1]!.init).toMatchObject({ method: 'GET', body: undefined });
  });

  it('says a site the account does not have is not its to use', async () => {
    const { client } = world();
    const err = await failure(client.verifySite('https://elsewhere.example/'));
    expect(err).toMatchObject({ reason: 'not-authorized', errorCode: 14, errorName: 'NotAuthorized', httpStatus: 400, keyRefused: false, method: 'VerifySite' });
    expect(err.message).toMatch(/not among the key's verified sites/);
  });
});

describe('Bing sitemaps', () => {
  it('submits a sitemap with SubmitFeed and lists it with GetFeeds', async () => {
    const { bing, client } = world();
    bing.addSite(SITE);
    bing.now = () => 1_790_000_000_000;
    await client.submitSitemap(SITE, 'https://example.com/wp-sitemap.xml');
    expect(bing.bodiesOf('SubmitFeed')).toEqual([{ siteUrl: SITE, feedUrl: 'https://example.com/wp-sitemap.xml' }]);
    bing.feeds.get('https://example.com')!.push({
      url: 'https://example.com/sitemap.xml',
      type: 'Sitemap Index',
      status: 'Success',
      // Found by Bing itself: never submitted.
      submitted: null,
      lastCrawled: 1_789_000_000_000,
      urlCount: 37,
    });
    expect(await client.getSitemaps(SITE)).toEqual([
      { url: 'https://example.com/wp-sitemap.xml', type: 'Sitemap', status: 'Pending', submitted: 1_790_000_000_000, lastCrawled: null, urlCount: 0 },
      { url: 'https://example.com/sitemap.xml', type: 'Sitemap Index', status: 'Success', submitted: null, lastCrawled: 1_789_000_000_000, urlCount: 37 },
    ]);
  });

  it('passes on what Bing says of a sitemap that is not on the site', async () => {
    const { bing, client } = world();
    bing.addSite(SITE);
    const err = await failure(client.submitSitemap(SITE, 'https://elsewhere.example/sitemap.xml'));
    expect(err).toMatchObject({ reason: 'invalid', errorName: 'InvalidUrl', message: 'Bing did not take the address.' });
  });
});

describe('Bing URL submission', () => {
  it('submits a batch and counts the quota down', async () => {
    const { bing, client } = world();
    bing.addSite(SITE);
    expect(await client.getUrlSubmissionQuota(SITE)).toEqual({ daily: 100, monthly: 2700 });
    await client.submitUrlBatch(SITE, ['https://example.com/a/', 'https://example.com/b/', ' https://example.com/a/ ']);
    expect(bing.bodiesOf('SubmitUrlBatch')).toEqual([{ siteUrl: SITE, urlList: ['https://example.com/a/', 'https://example.com/b/'] }]);
    expect(await client.getUrlSubmissionQuota(SITE)).toEqual({ daily: 98, monthly: 2698 });
  });

  it('refuses more than 500 addresses, none, or one that is not a web address, without asking Bing', async () => {
    const { bing, client } = world();
    bing.addSite(SITE);
    const many = Array.from({ length: BING_BATCH_MAX + 1 }, (_, i) => `https://example.com/p/${i}/`);
    await expect(client.submitUrlBatch(SITE, many)).rejects.toMatchObject({ statusCode: 400, message: /at most 500/ });
    await expect(client.submitUrlBatch(SITE, [])).rejects.toMatchObject({ statusCode: 400 });
    await expect(client.submitUrlBatch(SITE, ['ftp://example.com/file'])).rejects.toMatchObject({ statusCode: 400 });
    expect(bing.calls).toHaveLength(0);
    // 500 is fine.
    await client.submitUrlBatch(SITE, many.slice(0, 50));
    expect(bing.calls).toHaveLength(1);
  });

  it('says when the quota is used up', async () => {
    const { bing, client } = world();
    bing.addSite(SITE);
    bing.quota.set('https://example.com', { daily: 2, monthly: 100 });
    const err = await failure(client.submitUrlBatch(SITE, ['https://example.com/1/', 'https://example.com/2/', 'https://example.com/3/']));
    expect(err).toMatchObject({ reason: 'quota', errorCode: 2, errorName: 'UnknownError', keyRefused: false });
    expect(err.message).toBe("Bing's URL quota for this site is used up for today (100 a day).");
    expect(err.said).toBe('You have exceeded your daily url submission quota : 100');
  });
});

describe('Bing numbers', () => {
  it('lists clicks and impressions by day, oldest first, whichever way Bing writes its dates', async () => {
    for (const offset of [null, '-0700', '-0800', '+0100', '+0530']) {
      const { bing, client } = world();
      bing.addSite(SITE);
      bing.dateOffset = offset;
      bing.traffic.set('https://example.com', [
        { day: '2026-12-02', clicks: 3, impressions: 40 },
        { day: '2026-12-01', clicks: 1, impressions: 10 },
      ]);
      expect(await client.getRankAndTrafficStats(SITE)).toEqual([
        { day: '2026-12-01', clicks: 1, impressions: 10 },
        { day: '2026-12-02', clicks: 3, impressions: 40 },
      ]);
    }
  });

  it("lists top searches and pages, Bing's -1 position as none", async () => {
    const { bing, client } = world();
    bing.addSite(SITE);
    bing.queries.set('https://example.com', [
      { key: 'example search', day: '2026-12-14', clicks: 5, impressions: 50, position: 3.4 },
      { key: 'another search', day: '2026-12-14', clicks: 0, impressions: 9 },
    ]);
    bing.pages.set('https://example.com', [{ key: 'https://example.com/about/', day: '2026-12-14', clicks: 7, impressions: 70, position: 2 }]);
    expect(await client.getQueryStats(SITE)).toEqual([
      { key: 'example search', clicks: 5, impressions: 50, position: 3.4, day: '2026-12-14' },
      { key: 'another search', clicks: 0, impressions: 9, position: null, day: '2026-12-14' },
    ]);
    expect(await client.getPageStats(SITE)).toEqual([{ key: 'https://example.com/about/', clicks: 7, impressions: 70, position: 2, day: '2026-12-14' }]);
  });

  it('lists crawl numbers by day', async () => {
    const { bing, client } = world();
    bing.addSite(SITE);
    bing.crawlStats.set('https://example.com', [
      { day: '2026-12-11', crawledPages: 52, inIndex: 40, code2xx: 50, code4xx: 2, crawlErrors: 2, blockedByRobotsTxt: 1 },
      { day: '2026-12-10', crawledPages: 11, inIndex: 39, code2xx: 11, dnsFailures: 1, connectionTimeout: 2 },
    ]);
    const days = await client.getCrawlStats(SITE);
    expect(days.map((d) => d.day)).toEqual(['2026-12-10', '2026-12-11']);
    expect(days[1]).toEqual({
      day: '2026-12-11',
      crawledPages: 52,
      crawlErrors: 2,
      inIndex: 40,
      inLinks: 0,
      blockedByRobots: 1,
      containsMalware: 0,
      code2xx: 50,
      code301: 0,
      code302: 0,
      code4xx: 2,
      code5xx: 0,
      allOtherCodes: 0,
      dnsFailures: 0,
      connectionTimeouts: 0,
    });
    expect(days[0]).toMatchObject({ dnsFailures: 1, connectionTimeouts: 2 });
  });

  it("decodes each crawl issue's flags", async () => {
    const { bing, client } = world();
    bing.addSite(SITE);
    bing.crawlIssues.set('https://example.com', [
      { url: 'https://example.com/gone/', httpCode: 404, issues: 4 | 16, inLinks: 3 },
      { url: 'https://example.com/bad/', httpCode: 200, issues: 32, inLinks: 0 },
      { url: 'https://example.com/odd/', httpCode: 0, issues: 8 | 512, inLinks: 1 },
    ]);
    expect(await client.getCrawlIssues(SITE)).toEqual([
      { url: 'https://example.com/gone/', httpCode: 404, inLinks: 3, issues: ['Code4xx', 'BlockedByRobotsTxt'] },
      { url: 'https://example.com/bad/', httpCode: 200, inLinks: 0, issues: ['ContainsMalware'] },
      { url: 'https://example.com/odd/', httpCode: null, inLinks: 1, issues: ['Code5xx', 'Unknown 512'] },
    ]);
    // The XML form names them.
    expect(crawlIssueNames('Code4xx, BlockedByRobotsTxt')).toEqual(['Code4xx', 'BlockedByRobotsTxt']);
    expect(crawlIssueNames(0)).toEqual([]);
  });

  it('pages through the inbound links', async () => {
    const { bing, client } = world();
    bing.addSite(SITE);
    bing.linkCounts.set(
      'https://example.com',
      Array.from({ length: 25 }, (_, i) => ({ url: `https://example.com/p/${i}/`, count: 25 - i })),
    );
    const first = await client.getLinkCounts(SITE);
    expect(first.totalPages).toBe(3);
    expect(first.links[0]).toEqual({ url: 'https://example.com/p/0/', count: 25 });
    const last = await client.getLinkCounts(SITE, 2);
    expect(last.links).toHaveLength(5);
    expect(new URL(bing.calls.at(-1)!.url).searchParams.get('page')).toBe('2');
    await expect(client.getLinkCounts(SITE, -1)).rejects.toMatchObject({ statusCode: 400 });
    expect(bing.calls).toHaveLength(2);
  });

  it('lists who links to a page', async () => {
    const { bing, client } = world();
    bing.addSite(SITE);
    bing.urlLinks.set('https://example.com/about', [
      { url: 'https://news.example/story/', anchorText: 'About Example' },
      { url: 'https://blog.example/post/', anchorText: '' },
    ]);
    expect(await client.getUrlLinks(SITE, 'https://example.com/about/')).toEqual({
      links: [
        { url: 'https://news.example/story/', anchorText: 'About Example' },
        { url: 'https://blog.example/post/', anchorText: null },
      ],
      totalPages: 1,
    });
    expect(Object.fromEntries(new URL(bing.calls[0]!.url).searchParams)).toEqual({
      siteUrl: SITE,
      link: 'https://example.com/about/',
      page: '0',
      apikey: FAKE_BING_KEY,
    });
  });

  it("gets Bing's NotAuthorized for a site Bing has not verified", async () => {
    const { bing, client } = world();
    bing.addSite(SITE, false);
    await expect(client.getRankAndTrafficStats(SITE)).rejects.toMatchObject({ reason: 'not-authorized' });
  });
});

describe('Bing refusals', () => {
  it('says plainly that Bing refused the key, and never repeats it', async () => {
    const bing = new FakeBing();
    const wrong = 'FEDCBA9876543210FEDCBA9876543210';
    const err = await failure(new BingClient(wrong, bing.fetch).getUserSites());
    expect(err).toMatchObject({ reason: 'key', keyRefused: true, errorCode: 3, errorName: 'InvalidApiKey', httpStatus: 400, statusCode: 502, said: 'InvalidApiKey' });
    expect(err.message).toMatch(/^Bing refused the API key\./);
    expect(JSON.stringify({ ...err, message: err.message })).not.toContain(wrong);
  });

  it('says when Bing asks to slow down, the throttles the docs do not list too', async () => {
    const { bing, client } = world();
    bing.addSite(SITE);
    bing.refusal = { code: 4 };
    expect(await failure(client.getCrawlStats(SITE))).toMatchObject({ reason: 'throttled', errorName: 'ThrottleUser', message: expect.stringMatching(/too many requests with this API key/) });
    bing.refusal = { code: 5 };
    expect(await failure(client.getCrawlStats(SITE))).toMatchObject({ reason: 'throttled', message: expect.stringMatching(/for this site/) });
    bing.refusal = { code: 17, message: 'ERROR!!! ThrottleIP' };
    expect(await failure(client.getCrawlStats(SITE))).toMatchObject({
      reason: 'throttled',
      errorCode: 17,
      errorName: null,
      message: 'Bing asked to slow down (ThrottleIP). Try again later.',
    });
  });

  it("puts the rest in Bing's words, or plain ones for a bare name", async () => {
    const { bing, client } = world();
    bing.addSite(SITE);
    bing.refusal = { code: 1 };
    expect(await failure(client.getSitemaps(SITE))).toMatchObject({ reason: 'bing', message: 'Bing had an internal error. Try again later.' });
    bing.refusal = { code: 12, message: 'ERROR!!! Site already exists' };
    expect(await failure(client.getSitemaps(SITE))).toMatchObject({ reason: 'bing', message: 'Bing: Site already exists (AlreadyExists)' });
    bing.refusal = { code: 16 };
    expect(await failure(client.getSitemaps(SITE))).toMatchObject({ reason: 'retired', message: 'Bing has retired GetFeeds.' });
  });

  it('says what came back when it is not one of Bing’s answers', async () => {
    const answer = (res: () => Response) => new BingClient(FAKE_BING_KEY, async () => res());
    expect(await failure(answer(() => new Response('', { status: 404 })).getUserSites())).toMatchObject({
      reason: 'retired',
      message: 'Bing does not have GetUserSites (HTTP 404): it may have been retired.',
    });
    expect(await failure(answer(() => new Response('<html>Service Unavailable</html>', { status: 503 })).getUserSites())).toMatchObject({
      reason: 'bing',
      httpStatus: 503,
      message: 'Bing answered HTTP 503.',
    });
    expect(await failure(answer(() => new Response('{}', { status: 429 })).getUserSites())).toMatchObject({ reason: 'throttled' });
    expect(await failure(answer(() => new Response('not json', { status: 200 })).getUserSites())).toMatchObject({ message: 'Bing sent an answer that is not JSON.' });
  });

  it('says Bing could not be reached, without the key the address held', async () => {
    const client = new BingClient(FAKE_BING_KEY, async (url) => {
      throw new TypeError('fetch failed', { cause: new Error(`connect ECONNREFUSED while fetching ${url}`) });
    });
    const err = await failure(client.getUserSites());
    expect(err).toMatchObject({ reason: 'unreachable', httpStatus: 0 });
    expect(err.message).toMatch(/^Bing could not be reached: fetch failed \(connect ECONNREFUSED while fetching .*apikey=\[key\]\)$/);
    expect(err.message).not.toContain(FAKE_BING_KEY);
  });

  it('gives up when Bing does not answer in time', async () => {
    const client = new BingClient(FAKE_BING_KEY, () => new Promise<Response>(() => undefined), { timeoutMs: 50 });
    expect(await failure(client.getUserSites())).toMatchObject({ reason: 'timeout', httpStatus: 0, message: 'Bing did not answer within 50 ms.' });
  });

  it('keeps the key out of what the client shows of itself, and wants one', () => {
    const { client } = world();
    expect(JSON.stringify(client)).not.toContain(FAKE_BING_KEY);
    expect(inspect(client, { depth: 5 })).not.toContain(FAKE_BING_KEY);
    expect(() => new BingClient('  ', async () => new Response('{}'))).toThrow(/No Bing API key/);
  });
});
