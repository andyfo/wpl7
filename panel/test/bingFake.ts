import type { FetchFn } from '../src/modules/api.js';

/**
 * Bing Webmaster Tools' API, as far as the Marketing module's client goes
 * (src/modules/marketing/bing/client.ts): the JSON endpoint at ssl.bing.com, its API key check, and
 * per site its verification, sitemaps, numbers, crawl findings, inbound links and URL quota. It
 * answers as Bing does: every answer in `{"d": ...}`, dates as `\/Date(ms)\/` (1601 for never), a
 * refusal as HTTP 400 `{"ErrorCode": n, "Message": "ERROR!!! Name"}`, a method it does not have as
 * a 404, a GET of a POST method as a 405. Hand `fake.fetch` to the client; every call is recorded
 * in `calls`.
 */

/** A key in Bing's shape: 32 hex digits. */
export const FAKE_BING_KEY = '0123456789ABCDEF0123456789ABCDEF';

export interface FakeBingCall {
  method: string;
  url: string;
  body: string | null;
}

export interface FakeBingSite {
  /** As it was added: how GetUserSites lists it. */
  url: string;
  verified: boolean;
  authenticationCode: string;
  dnsVerificationCode: string;
}

export interface FakeBingFeed {
  url: string;
  type: string;
  status: string;
  /** ms, or null for never: Bing writes 1 January 1601. */
  submitted: number | null;
  lastCrawled: number | null;
  urlCount: number;
}

/** A row of GetQueryStats or GetPageStats. Positions are -1 for none, as Bing has them. */
export interface FakeBingStatsRow {
  key: string;
  day: string;
  clicks: number;
  impressions: number;
  position?: number;
  clickPosition?: number;
}

export interface FakeBingCrawlDay {
  day: string;
  crawledPages?: number;
  crawlErrors?: number;
  inIndex?: number;
  inLinks?: number;
  blockedByRobotsTxt?: number;
  containsMalware?: number;
  code2xx?: number;
  code301?: number;
  code302?: number;
  code4xx?: number;
  code5xx?: number;
  allOtherCodes?: number;
  dnsFailures?: number;
  connectionTimeout?: number;
}

export interface FakeBingCrawlIssue {
  url: string;
  httpCode: number;
  /** CrawlIssues flags: 4 Code4xx, 16 BlockedByRobotsTxt, 32 ContainsMalware ... */
  issues: number;
  inLinks: number;
}

const ERROR_NAMES: Record<number, string> = {
  1: 'InternalError',
  2: 'UnknownError',
  3: 'InvalidApiKey',
  4: 'ThrottleUser',
  5: 'ThrottleHost',
  6: 'UserBlocked',
  7: 'InvalidUrl',
  8: 'InvalidParameter',
  9: 'TooManySites',
  10: 'UserNotFound',
  11: 'NotFound',
  12: 'AlreadyExists',
  13: 'NotAllowed',
  14: 'NotAuthorized',
  15: 'UnexpectedState',
  16: 'Deprecated',
};

/** Bing's methods, by lower-cased name (it matches names in any case), and the verb each takes. */
const METHODS: Record<string, 'GET' | 'POST'> = {
  getusersites: 'GET',
  addsite: 'POST',
  verifysite: 'POST',
  submitfeed: 'POST',
  getfeeds: 'GET',
  submiturlbatch: 'POST',
  geturlsubmissionquota: 'GET',
  getrankandtrafficstats: 'GET',
  getquerystats: 'GET',
  getpagestats: 'GET',
  getcrawlstats: 'GET',
  getcrawlissues: 'GET',
  getlinkcounts: 'GET',
  geturllinks: 'GET',
};

const NEVER = -11644473600000;
const PREFIX = '/webmaster/api.svc/json/';
const T = (name: string) => `${name}:#Microsoft.Bing.Webmaster.Api`;

/** A site's address as Bing matches it: any case, with or without the trailing slash. */
const norm = (url: string) => url.trim().toLowerCase().replace(/\/+$/, '');

export class FakeBing {
  calls: FakeBingCall[] = [];
  /** The one key Bing takes; any other, or none, is InvalidApiKey. */
  apiKey = FAKE_BING_KEY;
  /** The account's sites, by `norm(url)`. */
  sites = new Map<string, FakeBingSite>();
  /** Sites whose BingSiteAuth.xml (or meta tag, or CNAME) Bing finds: VerifySite verifies them. */
  verifiable = new Set<string>();
  feeds = new Map<string, FakeBingFeed[]>();
  traffic = new Map<string, { day: string; clicks: number; impressions: number }[]>();
  queries = new Map<string, FakeBingStatsRow[]>();
  pages = new Map<string, FakeBingStatsRow[]>();
  crawlStats = new Map<string, FakeBingCrawlDay[]>();
  crawlIssues = new Map<string, FakeBingCrawlIssue[]>();
  /** GetLinkCounts' list, by site. */
  linkCounts = new Map<string, { url: string; count: number }[]>();
  /** GetUrlLinks' list, by `norm(page)`. */
  urlLinks = new Map<string, { url: string; anchorText: string }[]>();
  /** What is left of each site's URL quota; a site without an entry starts with `allowance`. */
  quota = new Map<string, { daily: number; monthly: number }>();
  allowance = { daily: 100, monthly: 2700 };
  /** The addresses SubmitUrlBatch took, by site. */
  submitted = new Map<string, string[]>();
  /** Rows per page of GetLinkCounts and GetUrlLinks. */
  linksPerPage = 10;
  /**
   * How dates are written: null as live answers have them (`/Date(ms)/`, days at UTC midnight), or
   * an offset like the docs' samples (`-0700`: days at that zone's midnight, with the offset).
   */
  dateOffset: string | null = null;
  /** Sites Bing has trouble with, by `norm(url)`: a call about one of them is an InternalError. */
  failing = new Set<string>();
  /** Every call with the right key answered with this refusal (4 for ThrottleUser, say) until set back to null. */
  refusal: { code: number; message?: string } | null = null;
  now = () => Date.now();
  private seq = 0;

  /** A site in the account, verified unless said otherwise. */
  addSite(url: string, verified = true): FakeBingSite {
    const code = (++this.seq).toString(16).toUpperCase().padStart(32, '0');
    const site: FakeBingSite = { url, verified, authenticationCode: code, dnsVerificationCode: `${code.toLowerCase()}.${new URL(url).hostname}` };
    this.sites.set(norm(url), site);
    return site;
  }

  /** The JSON bodies of the POSTs to a method. */
  bodiesOf(method: string): Record<string, unknown>[] {
    return this.calls
      .filter((c) => c.method === 'POST' && c.url.toLowerCase().includes(`${PREFIX}${method.toLowerCase()}?`) && c.body)
      .map((c) => JSON.parse(c.body!) as Record<string, unknown>);
  }

  fetch: FetchFn = async (url, init = {}) => {
    const method = (init.method ?? 'GET').toUpperCase();
    const body = typeof init.body === 'string' ? init.body : null;
    this.calls.push({ method, url, body });
    const u = new URL(url);
    if (u.hostname !== 'ssl.bing.com' || !u.pathname.startsWith(PREFIX)) throw new Error(`FakeBing: nothing answers ${method} ${url}`);
    const name = u.pathname.slice(PREFIX.length).toLowerCase();
    const verb = METHODS[name];
    if (!verb) return new Response('', { status: 404 });
    if (verb !== method) return new Response('', { status: 405 });
    if (u.searchParams.get('apikey') !== this.apiKey) return this.fail(3);
    if (this.refusal) return this.fail(this.refusal.code, this.refusal.message);
    const args: Record<string, unknown> = verb === 'POST' ? (JSON.parse(body ?? '{}') as Record<string, unknown>) : Object.fromEntries(u.searchParams);
    return this.answer(name, args);
  };

  private answer(name: string, args: Record<string, unknown>): Response {
    if (name === 'getusersites') {
      return this.ok(
        [...this.sites.values()].map((s) => ({
          __type: T('Site'),
          AuthenticationCode: s.authenticationCode,
          DnsVerificationCode: s.dnsVerificationCode,
          IsVerified: s.verified,
          Url: s.url,
        })),
      );
    }
    const siteUrl = typeof args.siteUrl === 'string' ? args.siteUrl : '';
    if (name === 'addsite') {
      if (!/^https?:\/\/[^\s/]+/.test(siteUrl)) return this.fail(7);
      // One already there is no error.
      if (!this.sites.has(norm(siteUrl))) this.addSite(siteUrl, false);
      return this.ok(null);
    }
    const site = this.sites.get(norm(siteUrl));
    if (!site) return this.fail(14, 'ERROR!!! NotAuthorized');
    const key = norm(site.url);
    if (name === 'verifysite') {
      if (this.verifiable.has(key)) site.verified = true;
      return this.ok(site.verified);
    }
    if (!site.verified) return this.fail(14, 'ERROR!!! NotAuthorized');
    if (this.failing.has(key)) return this.fail(1);
    const host = new URL(site.url).hostname;
    const onSite = (u: unknown) => typeof u === 'string' && /^https?:/.test(u) && new URL(u).hostname === host;

    switch (name) {
      case 'submitfeed': {
        if (!onSite(args.feedUrl)) return this.fail(7);
        const list = (this.feeds.get(key) ?? []).filter((f) => f.url !== args.feedUrl);
        list.push({ url: args.feedUrl as string, type: 'Sitemap', status: 'Pending', submitted: this.now(), lastCrawled: null, urlCount: 0 });
        this.feeds.set(key, list);
        return this.ok(null);
      }
      case 'getfeeds':
        return this.ok(
          (this.feeds.get(key) ?? []).map((f) => ({
            __type: T('Feed'),
            Compressed: false,
            FileSize: 0,
            LastCrawled: this.instant(f.lastCrawled),
            Status: f.status,
            Submitted: this.instant(f.submitted),
            Type: f.type,
            Url: f.url,
            UrlCount: f.urlCount,
          })),
        );
      case 'submiturlbatch': {
        const urls = args.urlList;
        if (!Array.isArray(urls) || urls.length === 0 || urls.length > 500) return this.fail(8);
        if (!urls.every(onSite)) return this.fail(7);
        const left = this.quota.get(key) ?? { ...this.allowance };
        if (urls.length > left.daily) return this.fail(2, `ERROR!!! You have exceeded your daily url submission quota : ${this.allowance.daily}`);
        if (urls.length > left.monthly) return this.fail(2, `ERROR!!! You have exceeded your monthly url submission quota : ${this.allowance.monthly}`);
        this.quota.set(key, { daily: left.daily - urls.length, monthly: left.monthly - urls.length });
        this.submitted.set(key, [...(this.submitted.get(key) ?? []), ...(urls as string[])]);
        return this.ok(null);
      }
      case 'geturlsubmissionquota': {
        const left = this.quota.get(key) ?? this.allowance;
        return this.ok({ __type: T('UrlSubmissionQuota'), DailyQuota: left.daily, MonthlyQuota: left.monthly });
      }
      case 'getrankandtrafficstats':
        return this.ok((this.traffic.get(key) ?? []).map((r) => ({ __type: T('RankAndTrafficStats'), Clicks: r.clicks, Date: this.day(r.day), Impressions: r.impressions })));
      case 'getquerystats':
      case 'getpagestats':
        return this.ok(
          ((name === 'getquerystats' ? this.queries : this.pages).get(key) ?? []).map((r) => ({
            __type: T('QueryStats'),
            AvgClickPosition: r.clickPosition ?? -1,
            AvgImpressionPosition: r.position ?? -1,
            Clicks: r.clicks,
            Date: this.day(r.day),
            Impressions: r.impressions,
            Query: r.key,
          })),
        );
      case 'getcrawlstats':
        return this.ok(
          (this.crawlStats.get(key) ?? []).map((r) => ({
            __type: T('CrawlStats'),
            AllOtherCodes: r.allOtherCodes ?? 0,
            BlockedByRobotsTxt: r.blockedByRobotsTxt ?? 0,
            Code2xx: r.code2xx ?? 0,
            Code301: r.code301 ?? 0,
            Code302: r.code302 ?? 0,
            Code4xx: r.code4xx ?? 0,
            Code5xx: r.code5xx ?? 0,
            ConnectionTimeout: r.connectionTimeout ?? 0,
            ContainsMalware: r.containsMalware ?? 0,
            CrawledPages: r.crawledPages ?? 0,
            CrawlErrors: r.crawlErrors ?? 0,
            Date: this.day(r.day),
            DnsFailures: r.dnsFailures ?? 0,
            InIndex: r.inIndex ?? 0,
            InLinks: r.inLinks ?? 0,
          })),
        );
      case 'getcrawlissues':
        return this.ok((this.crawlIssues.get(key) ?? []).map((r) => ({ __type: T('UrlWithCrawlIssues'), HttpCode: r.httpCode, Issues: r.issues, Url: r.url, InLinks: r.inLinks })));
      case 'getlinkcounts': {
        const page = this.page(args.page);
        if (page === null) return this.fail(8);
        const all = this.linkCounts.get(key) ?? [];
        return this.ok({
          __type: T('LinkCounts'),
          Links: this.slice(all, page).map((l) => ({ __type: T('LinkCount'), Count: l.count, Url: l.url })),
          TotalPages: Math.ceil(all.length / this.linksPerPage),
        });
      }
      case 'geturllinks': {
        const page = this.page(args.page);
        if (page === null || typeof args.link !== 'string') return this.fail(8);
        // The docs' sample sends the link as a JSON string ("..."); Bing takes it bare too.
        const link = args.link.startsWith('"') ? (JSON.parse(args.link) as string) : args.link;
        const all = this.urlLinks.get(norm(link)) ?? [];
        return this.ok({
          __type: T('LinkDetails'),
          Details: this.slice(all, page).map((l) => ({ __type: T('LinkDetail'), AnchorText: l.anchorText, Url: l.url })),
          TotalPages: Math.ceil(all.length / this.linksPerPage),
        });
      }
    }
    return this.fail(1);
  }

  /** Bing's answer: `{"d": ...}`, its dates' slashes escaped as WCF writes them. */
  private ok(d: unknown): Response {
    const text = JSON.stringify({ d }).replace(/"\/Date\((-?\d+(?:[+-]\d{4})?)\)\/"/g, '"\\/Date($1)\\/"');
    return new Response(text, { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } });
  }

  private fail(code: number, message = `ERROR!!! ${ERROR_NAMES[code] ?? 'UnknownError'}`): Response {
    return new Response(JSON.stringify({ ErrorCode: code, Message: message }), { status: 400, headers: { 'content-type': 'application/json; charset=utf-8' } });
  }

  private offsetMinutes(): number {
    const m = /^([+-])(\d{2})(\d{2})$/.exec(this.dateOffset ?? '');
    return m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
  }

  /** A day, YYYY-MM-DD, as Bing writes it: that day's midnight on its clock. */
  private day(day: string): string {
    const [y, mo, d] = day.split('-').map(Number) as [number, number, number];
    return `/Date(${Date.UTC(y, mo - 1, d) - this.offsetMinutes() * 60_000}${this.dateOffset ?? ''})/`;
  }

  private instant(ms: number | null): string {
    return `/Date(${ms ?? NEVER}${this.dateOffset ?? ''})/`;
  }

  private page(v: unknown): number | null {
    const n = Number(v ?? 0);
    return Number.isInteger(n) && n >= 0 && n <= 32767 ? n : null;
  }

  private slice<T>(all: T[], page: number): T[] {
    return all.slice(page * this.linksPerPage, (page + 1) * this.linksPerPage);
  }
}
