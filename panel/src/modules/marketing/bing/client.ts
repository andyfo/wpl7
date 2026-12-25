/**
 * Bing Webmaster Tools' API with an API key: the sites of the Bing account the key belongs to,
 * adding and verifying one, its sitemaps, URL submission and its quota, and its numbers - clicks
 * and impressions by day, top searches and pages, crawl numbers and issues, inbound links.
 *
 * Checked 2026-12-21:
 * - https://learn.microsoft.com/en-us/bingwebmaster/getting-access (updated 2022-10-13): one API
 *   key per Bing user, "generated for a user and not a site", good for all the user's verified
 *   sites. OAuth is the other way in (learn.microsoft.com/en-us/bingwebmaster/oauth2, updated
 *   2026-08-07); it needs a client registered in Bing for each installation, so the panel uses the key.
 * - https://learn.microsoft.com/en-us/bingwebmaster/api-protocols (updated 2026-08-10): SOAP and
 *   POX were retired on 2026-08-31; JSON stays, as
 *   `GET|POST https://ssl.bing.com/webmaster/api.svc/json/<Method>?apikey=<key>&<param>=<value>`.
 * - https://learn.microsoft.com/en-us/bingwebmaster/getting-started (updated 2022-10-13): a refusal
 *   is HTTP 400 with `{"ErrorCode": 3, "Message": "InvalidApiKey"}`. Live, the message reads
 *   `ERROR!!! InvalidApiKey`: probed 2026-12-21, a wrong key or none gets exactly that, a method
 *   Bing does not have a 404 with no body, and a GET of a POST method a 405.
 * - https://learn.microsoft.com/en-us/dotnet/api/microsoft.bing.webmaster.api.interfaces.iwebmasterapi
 *   (updated 2023-11-14) and each method's page: names, parameters and verbs (GETs take them in the
 *   query, POSTs as a JSON object of the parameters), every answer wrapped in `{"d": ...}`, and
 *   dates written `/Date(1316156400000-0700)/`. The sitemap call is SubmitFeed (SubmitSiteMap does
 *   not exist: 404), and GetFeeds lists them. SubmitUrlBatch takes at most 500 URLs, and no more
 *   than GetUrlSubmissionQuota says. Every method used here answered 400 InvalidApiKey to a wrong
 *   key on 2026-12-21, so all of them exist.
 * - .../microsoft.bing.webmaster.api.interfaces.apierrorcode: the ErrorCode names, 0-16 (BING_ERROR_CODES).
 * - .../microsoft.bing.webmaster.api.interfaces.urlwithcrawlissues.crawlissues: the crawl issue flags.
 * - https://learn.microsoft.com/en-us/bingwebmaster/wordpress-plugin: Bing's own WordPress plugin
 *   submits URLs with the API key, so the key is enough for SubmitUrlBatch, though the OAuth page
 *   shows SubmitUrl with a bearer token.
 * - What live answers look like where the docs' samples are older, from answers another client
 *   captured (github.com/Canonry/canonry, packages/integration-bing/test/fixtures, MIT): dates come
 *   without an offset, at UTC midnight; 1 January 1601 (`/Date(-11644473600000)/`) stands for
 *   never; AvgClickPosition is -1 for none; GetPageStats puts the page in `Query`; GetUrlSubmissionQuota
 *   counts what is left. A used-up quota is ErrorCode 2 with "ERROR!!! You have exceeded your daily
 *   url submission quota : 10", and a throttled key ErrorCode 4 "ERROR!!! ThrottleUser".
 *
 * One request per call and no retries: Bing throttles a whole account, and more calls keep it
 * throttled, so waiting is for the caller to decide (BingError.reason).
 */
// @docs marketing/bing, security/privacy
import { AppError, badRequest, type FetchFn } from '../../api.js';

/** Bing's JSON endpoint: `${BING_API}/<Method>?apikey=<key>`. */
export const BING_API = 'https://ssl.bing.com/webmaster/api.svc/json';
/** The most URLs one SubmitUrlBatch takes; fewer when the site's quota has less left. */
export const BING_BATCH_MAX = 500;
const CALL_TIMEOUT_MS = 20_000;

/** Bing's ApiErrorCode names, the code being the index. A number past the end is one the docs do not list. */
export const BING_ERROR_CODES = [
  'None',
  'InternalError',
  'UnknownError',
  'InvalidApiKey',
  'ThrottleUser',
  'ThrottleHost',
  'UserBlocked',
  'InvalidUrl',
  'InvalidParameter',
  'TooManySites',
  'UserNotFound',
  'NotFound',
  'AlreadyExists',
  'NotAllowed',
  'NotAuthorized',
  'UnexpectedState',
  'Deprecated',
] as const;
export type BingErrorName = (typeof BING_ERROR_CODES)[number];

/**
 * What a BingError means for the caller: `key` - the key itself is refused (InvalidApiKey,
 * UserBlocked, UserNotFound), and no call works until it is replaced; `throttled` - too many
 * requests (ThrottleUser, ThrottleHost, HTTP 429): wait; `quota` - the site's URL quota is used up:
 * wait for the next day; `not-authorized` - the site is not among the key's verified sites;
 * `invalid` - Bing did not take an address or a value; `retired` - Bing no longer has the call;
 * `timeout` and `unreachable` - no answer; `bing` - anything else.
 */
export type BingErrorReason = 'key' | 'throttled' | 'quota' | 'not-authorized' | 'invalid' | 'retired' | 'timeout' | 'unreachable' | 'bing';

/**
 * An answer of Bing's other than success, or none at all, in plain words. Nothing in it holds the
 * API key: messages are shown and logged.
 */
export class BingError extends AppError {
  readonly reason: BingErrorReason;
  /** The method called: `SubmitFeed`. */
  readonly method: string;
  /** Bing's HTTP status; 0 when no answer came. `statusCode` is the panel's own (502). */
  readonly httpStatus: number;
  /** Bing's ErrorCode, when it sent one. */
  readonly errorCode: number | null;
  /** The ErrorCode's name (`InvalidApiKey`, `ThrottleUser`); null without one, or for a number the docs do not list. */
  readonly errorName: BingErrorName | null;
  /** Bing's own words, without its "ERROR!!! ". */
  readonly said: string | null;
  /** The key itself was refused: a reason to ask for a new one. */
  readonly keyRefused: boolean;

  constructor(
    message: string,
    info: { reason: BingErrorReason; method: string; httpStatus: number; errorCode?: number | null; said?: string | null },
  ) {
    super('bad_gateway', 502, message);
    this.name = 'BingError';
    this.reason = info.reason;
    this.method = info.method;
    this.httpStatus = info.httpStatus;
    this.errorCode = info.errorCode ?? null;
    this.errorName = this.errorCode === null ? null : (BING_ERROR_CODES[this.errorCode] ?? null);
    this.said = info.said ?? null;
    this.keyRefused = info.reason === 'key';
  }
}

/** Whether two addresses are one site at Bing: it lists a site with or without the trailing slash, and in whatever case it was added. */
export function sameSite(a: string, b: string): boolean {
  const norm = (u: string) => u.trim().toLowerCase().replace(/\/+$/, '');
  return norm(a) === norm(b);
}

/** A site of the key's account, as GetUserSites lists it. */
export interface BingSite {
  /** As it was added, which is how every other call wants it: `https://example.com/`. */
  url: string;
  verified: boolean;
  /** What BingSiteAuth.xml (`<users><user>CODE</user></users>`) and the msvalidate.01 meta tag hold. */
  authenticationCode: string | null;
  /** The name for the DNS way: a CNAME from it to verify.bing.com (`<code>.example.com`). */
  dnsVerificationCode: string | null;
}

/** A sitemap (or feed) of the site, as GetFeeds lists it. Times in ms; null for never. */
export interface BingSitemap {
  url: string;
  /** `Sitemap`, `Sitemap Index`, a feed's kind. */
  type: string | null;
  /** `Success`, or what went wrong reading it. */
  status: string | null;
  lastCrawled: number | null;
  /** Null for one Bing found itself. */
  submitted: number | null;
  urlCount: number | null;
}

export interface BingTrafficDay {
  /** YYYY-MM-DD, the day Bing counted. */
  day: string;
  clicks: number;
  impressions: number;
}

/** A search (GetQueryStats) or a page (GetPageStats) in one of Bing's buckets. */
export interface BingStatsRow {
  /** The search, or the page's address. */
  key: string;
  clicks: number;
  impressions: number;
  /** The average position it was shown at; null when Bing has none. */
  position: number | null;
  /**
   * The day Bing put on the row. Bing updates these "every week", and in live answers each row is a
   * week's bucket: the same key can come once for each week it had numbers in.
   */
  day: string;
}

/** One day of GetCrawlStats (Bing keeps the last six months). */
export interface BingCrawlDay {
  day: string;
  crawledPages: number;
  crawlErrors: number;
  /** Pages in Bing's index that day. */
  inIndex: number;
  inLinks: number;
  blockedByRobots: number;
  containsMalware: number;
  code2xx: number;
  code301: number;
  code302: number;
  code4xx: number;
  code5xx: number;
  allOtherCodes: number;
  dnsFailures: number;
  connectionTimeouts: number;
}

export interface BingCrawlIssue {
  url: string;
  httpCode: number | null;
  inLinks: number | null;
  /** Bing's flag names (CRAWL_ISSUE_FLAGS): `Code4xx`, `BlockedByRobotsTxt`. */
  issues: string[];
}

export interface BingLinkCounts {
  /** Pages of the site with links from elsewhere, and how many. */
  links: { url: string; count: number }[];
  totalPages: number;
}

export interface BingUrlLinks {
  /** The pages linking to the page asked about. */
  links: { url: string; anchorText: string | null }[];
  totalPages: number;
}

/** UrlWithCrawlIssues.CrawlIssues: a flags enum, sent as its number. */
export const CRAWL_ISSUE_FLAGS: readonly (readonly [number, string])[] = [
  [1, 'Code301'],
  [2, 'Code302'],
  [4, 'Code4xx'],
  [8, 'Code5xx'],
  [16, 'BlockedByRobotsTxt'],
  [32, 'ContainsMalware'],
  [64, 'ImportantUrlBlockedByRobotsTxt'],
  [128, 'DnsErrors'],
  [256, 'TimeOutErrors'],
];

/** Each crawl issue in plain words, for a page that lists them. */
export const CRAWL_ISSUE_WORDS: Readonly<Record<string, string>> = {
  Code301: 'Moved permanently (301)',
  Code302: 'Moved temporarily (302)',
  Code4xx: 'Not found or refused (4xx)',
  Code5xx: 'Server error (5xx)',
  BlockedByRobotsTxt: 'Blocked by robots.txt',
  ContainsMalware: 'Malware found',
  ImportantUrlBlockedByRobotsTxt: 'An important page blocked by robots.txt',
  DnsErrors: 'DNS errors',
  TimeOutErrors: 'Timed out',
};

/** The flags' names; a bit the docs do not list comes as `Unknown <n>`. A name list (the XML form) is taken as it is. */
export function crawlIssueNames(flags: unknown): string[] {
  if (typeof flags === 'string') return flags.split(/[\s,]+/).filter((f) => f !== '' && f !== 'None');
  const n = num(flags);
  if (n === null || n <= 0 || !Number.isInteger(n)) return [];
  const names = CRAWL_ISSUE_FLAGS.filter(([bit]) => (n & bit) !== 0).map(([, name]) => name);
  const rest = n & ~CRAWL_ISSUE_FLAGS.reduce((all, [bit]) => all | bit, 0);
  return rest ? [...names, `Unknown ${rest}`] : names;
}

// ------------------------------------------------------------ dates

/**
 * `/Date(1316156400000-0700)/`: WCF's JSON date. The number is the instant in ms since 1970 UTC;
 * the offset, when there is one, is the server's own at that instant, and says nothing about the
 * instant. Bing writes 1 January 1601 (Windows' zero) or 0001 (.NET's) for never: null, as is
 * anything at or before 1970.
 */
const BING_DATE = /^\/Date\((-?\d+)(?:([+-])(\d{2})(\d{2}))?\)\/$/;

function dateParts(value: unknown): { ms: number; offsetMin: number } | null {
  if (typeof value !== 'string') return null;
  const m = BING_DATE.exec(value.trim());
  if (!m) return null;
  const ms = Number(m[1]);
  if (!Number.isSafeInteger(ms) || ms <= 0) return null;
  const offsetMin = m[2] ? (m[2] === '-' ? -1 : 1) * (Number(m[3]) * 60 + Number(m[4])) : 0;
  return { ms, offsetMin };
}

/** The instant a Bing date names, in ms; null for none, never, or not a Bing date. */
export const parseBingDate = (value: unknown): number | null => dateParts(value)?.ms ?? null;

/**
 * The calendar day a Bing date names, YYYY-MM-DD: the date on the server's clock, the instant plus
 * its offset. The docs' `/Date(1316156400000-0700)/` is 07:00 UTC on 16 September 2011, which is
 * midnight of the 16th at -07:00 (the XML sample says `2011-09-16T00:00:00-07:00`). Midnight at a
 * plus offset is still the day before in UTC, so the UTC date would be a day early there. Live
 * answers carry no offset and stand at UTC midnight: the UTC date.
 */
export function bingDay(value: unknown): string | null {
  const p = dateParts(value);
  return p ? new Date(p.ms + p.offsetMin * 60_000).toISOString().slice(0, 10) : null;
}

// ------------------------------------------------------------ the client

/** One Bing account's API key, and the calls made with it. */
export class BingClient {
  /** Private for real: not in JSON.stringify, nor in what a log prints of the client. */
  readonly #apiKey: string;
  private readonly base: string;
  private readonly timeoutMs: number;

  constructor(
    apiKey: string,
    private readonly fetchImpl: FetchFn,
    opts: { base?: string; timeoutMs?: number } = {},
  ) {
    this.#apiKey = apiKey.trim();
    if (!this.#apiKey) throw badRequest('No Bing API key.');
    this.base = (opts.base ?? BING_API).replace(/\/+$/, '');
    this.timeoutMs = opts.timeoutMs ?? CALL_TIMEOUT_MS;
  }

  /** Every site of the key's account, verified or not. */
  async getUserSites(): Promise<BingSite[]> {
    return objs(await this.call('GetUserSites')).flatMap((s): BingSite[] => {
      const url = str(s.Url);
      if (!url) return [];
      return [{ url, verified: s.IsVerified === true, authenticationCode: str(s.AuthenticationCode), dnsVerificationCode: str(s.DnsVerificationCode) }];
    });
  }

  /** Add a site to the account, unverified: GetUserSites then has its codes. One already there is no error. */
  async addSite(siteUrl: string): Promise<void> {
    await this.call('AddSite', {}, { siteUrl: need(siteUrl) });
  }

  /** Ask Bing to check the site's verification (file, meta tag or CNAME) now: whether it is verified. */
  async verifySite(siteUrl: string): Promise<boolean> {
    return (await this.call('VerifySite', {}, { siteUrl: need(siteUrl) })) === true;
  }

  /** Submit a sitemap (SubmitFeed: a sitemap, sitemap index, RSS, Atom or text file). */
  async submitSitemap(siteUrl: string, feedUrl: string): Promise<void> {
    await this.call('SubmitFeed', {}, { siteUrl: need(siteUrl), feedUrl: need(feedUrl) });
  }

  /** The site's sitemaps, submitted or found by Bing (GetFeeds, the top level of each). */
  async getSitemaps(siteUrl: string): Promise<BingSitemap[]> {
    return objs(await this.call('GetFeeds', { siteUrl: need(siteUrl) })).flatMap((f): BingSitemap[] => {
      const url = str(f.Url);
      if (!url) return [];
      return [{ url, type: str(f.Type), status: str(f.Status), lastCrawled: parseBingDate(f.LastCrawled), submitted: parseBingDate(f.Submitted), urlCount: num(f.UrlCount) }];
    });
  }

  /**
   * Submit up to BING_BATCH_MAX addresses of the site. Bing takes no more than the site's quota has
   * left (getUrlSubmissionQuota); past it the whole batch is refused (reason `quota`). Bing's page
   * for this API (bing.com/webmasters/url-submission-api) now sends people to IndexNow instead.
   */
  async submitUrlBatch(siteUrl: string, urls: string[]): Promise<void> {
    const list = [...new Set(urls.map((u) => u.trim()).filter((u) => u !== ''))];
    if (list.length === 0) throw badRequest('No addresses to submit to Bing.');
    if (list.length > BING_BATCH_MAX) throw badRequest(`Bing takes at most ${BING_BATCH_MAX} addresses at a time, not ${list.length}.`);
    const bad = list.find((u) => !isHttpUrl(u));
    if (bad) throw badRequest(`Not a web address: ${bad.slice(0, 200)}`);
    await this.call('SubmitUrlBatch', {}, { siteUrl: need(siteUrl), urlList: list });
  }

  /** How many more addresses the site may submit today and this month (what is left, not the allowance). */
  async getUrlSubmissionQuota(siteUrl: string): Promise<{ daily: number; monthly: number }> {
    const q = obj(await this.call('GetUrlSubmissionQuota', { siteUrl: need(siteUrl) }));
    return { daily: count(q.DailyQuota), monthly: count(q.MonthlyQuota) };
  }

  /**
   * Clicks and impressions by day, oldest first, updated daily. Since 24 March 2023 they count every
   * vertical together: web, chat (Copilot), news, images, videos and the knowledge panel.
   */
  async getRankAndTrafficStats(siteUrl: string): Promise<BingTrafficDay[]> {
    return objs(await this.call('GetRankAndTrafficStats', { siteUrl: need(siteUrl) }))
      .flatMap((r): BingTrafficDay[] => {
        const day = bingDay(r.Date);
        return day ? [{ day, clicks: count(r.Clicks), impressions: count(r.Impressions) }] : [];
      })
      .sort((a, b) => a.day.localeCompare(b.day));
  }

  /** The top searches the site was shown for, in Bing's order. */
  async getQueryStats(siteUrl: string): Promise<BingStatsRow[]> {
    return statsRows(await this.call('GetQueryStats', { siteUrl: need(siteUrl) }));
  }

  /** The top pages, in Bing's order: the page's address is in Bing's `Query`. */
  async getPageStats(siteUrl: string): Promise<BingStatsRow[]> {
    return statsRows(await this.call('GetPageStats', { siteUrl: need(siteUrl) }));
  }

  /** Crawl numbers by day, oldest first. */
  async getCrawlStats(siteUrl: string): Promise<BingCrawlDay[]> {
    return objs(await this.call('GetCrawlStats', { siteUrl: need(siteUrl) }))
      .flatMap((r): BingCrawlDay[] => {
        const day = bingDay(r.Date);
        if (!day) return [];
        return [
          {
            day,
            crawledPages: count(r.CrawledPages),
            crawlErrors: count(r.CrawlErrors),
            inIndex: count(r.InIndex),
            inLinks: count(r.InLinks),
            blockedByRobots: count(r.BlockedByRobotsTxt),
            containsMalware: count(r.ContainsMalware),
            code2xx: count(r.Code2xx),
            code301: count(r.Code301),
            code302: count(r.Code302),
            code4xx: count(r.Code4xx),
            code5xx: count(r.Code5xx),
            allOtherCodes: count(r.AllOtherCodes),
            dnsFailures: count(r.DnsFailures),
            connectionTimeouts: count(r.ConnectionTimeout),
          },
        ];
      })
      .sort((a, b) => a.day.localeCompare(b.day));
  }

  /** Pages Bing had trouble with. A fixed one takes a few days to leave the list. */
  async getCrawlIssues(siteUrl: string): Promise<BingCrawlIssue[]> {
    return objs(await this.call('GetCrawlIssues', { siteUrl: need(siteUrl) })).flatMap((r): BingCrawlIssue[] => {
      const url = str(r.Url);
      if (!url) return [];
      return [{ url, httpCode: positive(r.HttpCode), inLinks: num(r.InLinks), issues: crawlIssueNames(r.Issues) }];
    });
  }

  /** The site's pages that have links from elsewhere, one page of Bing's list (the first is 0). */
  async getLinkCounts(siteUrl: string, page = 0): Promise<BingLinkCounts> {
    const d = obj(await this.call('GetLinkCounts', { siteUrl: need(siteUrl), page: pageNumber(page) }));
    return {
      links: objs(d.Links).flatMap((l) => {
        const url = str(l.Url);
        return url ? [{ url, count: count(l.Count) }] : [];
      }),
      totalPages: count(d.TotalPages),
    };
  }

  /** Who links to one of the site's pages, one page of Bing's list (the first is 0). */
  async getUrlLinks(siteUrl: string, link: string, page = 0): Promise<BingUrlLinks> {
    const d = obj(await this.call('GetUrlLinks', { siteUrl: need(siteUrl), link: need(link), page: pageNumber(page) }));
    return {
      links: objs(d.Details).flatMap((l) => {
        const url = str(l.Url);
        return url ? [{ url, anchorText: str(l.AnchorText) }] : [];
      }),
      totalPages: count(d.TotalPages),
    };
  }

  /** One call: a GET with `query`, or a POST of `body`. What is inside Bing's `{"d": ...}`. */
  private async call(method: string, query: Record<string, string | number> = {}, body?: Record<string, unknown>): Promise<unknown> {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(query)) params.set(name, String(value));
    params.set('apikey', this.#apiKey);
    const signal = AbortSignal.timeout(this.timeoutMs);
    let status: number;
    let text: string;
    try {
      const res = await abortable(
        this.fetchImpl(`${this.base}/${method}?${params}`, {
          method: body ? 'POST' : 'GET',
          headers: body ? { accept: 'application/json', 'content-type': 'application/json; charset=utf-8' } : { accept: 'application/json' },
          body: body ? JSON.stringify(body) : undefined,
          signal,
        }),
        signal,
      );
      status = res.status;
      // The time limit is for the whole answer: Bing can send its body slowly too.
      text = await abortable(res.text(), signal);
    } catch (err) {
      if (signal.aborted) throw new BingError(`Bing did not answer within ${within(this.timeoutMs)}.`, { reason: 'timeout', method, httpStatus: 0 });
      throw new BingError(`Bing could not be reached: ${scrub(errorText(err), this.#apiKey)}`, { reason: 'unreachable', method, httpStatus: 0 });
    }
    if (status < 200 || status >= 300) throw refusal(method, status, text, this.#apiKey);
    if (text.trim() === '') return null;
    let answer: unknown;
    try {
      answer = JSON.parse(text);
    } catch {
      throw new BingError('Bing sent an answer that is not JSON.', { reason: 'bing', method, httpStatus: status });
    }
    const root = obj(answer);
    return 'd' in root ? root.d : answer;
  }
}

// ------------------------------------------------------------ errors

/** Bing's "You have exceeded your daily url submission quota : 10". */
const QUOTA = /exceeded your (daily|monthly) url submission quota\s*:?\s*(\d+)?/i;

/** Plain words for the ErrorCodes that need no more than their name. */
const WORDS: Partial<Record<BingErrorName, string>> = {
  InternalError: 'Bing had an internal error. Try again later.',
  UnknownError: 'Bing had an unknown error. Try again later.',
  TooManySites: 'The Bing account has as many sites as Bing allows.',
  NotFound: 'Bing did not find what was asked for.',
  AlreadyExists: 'Bing has that already.',
  NotAllowed: 'Bing does not allow that.',
  UnexpectedState: 'Bing could not do that in the state the site is in.',
};

function refusal(method: string, status: number, text: string, apiKey: string): BingError {
  let errorCode: number | null = null;
  let message: string | null = null;
  try {
    const body = obj(JSON.parse(text));
    errorCode = num(body.ErrorCode);
    message = str(body.Message);
  } catch {
    // Not JSON: a 404's empty body, a proxy's page. The status says it.
  }
  const said = message ? clean(scrub(message.replace(/^\s*ERROR!*\s*/i, ''), apiKey)) || null : null;
  const name = errorCode === null ? null : (BING_ERROR_CODES[errorCode] ?? null);
  const fail = (reason: BingErrorReason, words: string) => new BingError(words, { reason, method, httpStatus: status, errorCode, said });

  const quota = said ? QUOTA.exec(said) : null;
  if (quota) {
    const daily = quota[1]!.toLowerCase() === 'daily';
    const allowance = quota[2] ? ` (${quota[2]} a ${daily ? 'day' : 'month'})` : '';
    return fail('quota', `Bing's URL quota for this site is used up for ${daily ? 'today' : 'this month'}${allowance}.`);
  }
  switch (name) {
    case 'InvalidApiKey':
      return fail('key', 'Bing refused the API key. Make a new one in Bing Webmaster Tools (Settings → API access) and enter it again.');
    case 'UserBlocked':
      return fail('key', 'Bing refused the API key: Bing has blocked its account.');
    case 'UserNotFound':
      return fail('key', 'Bing refused the API key: Bing does not know its account.');
    case 'ThrottleUser':
      return fail('throttled', 'Bing asked to slow down: too many requests with this API key. Try again later.');
    case 'ThrottleHost':
      return fail('throttled', 'Bing asked to slow down: too many requests for this site. Try again later.');
    case 'NotAuthorized':
      return fail('not-authorized', "Bing does not let this API key use the site: it is not among the key's verified sites.");
    case 'InvalidUrl':
      return fail('invalid', `Bing did not take the address${said && said !== name ? `: ${said}` : '.'}`);
    case 'InvalidParameter':
      return fail('invalid', `Bing did not take a value it was sent${said && said !== name ? `: ${said}` : '.'}`);
    case 'Deprecated':
      return fail('retired', `Bing has retired ${method}.`);
    default:
      break;
  }
  if (said && /quota/i.test(said)) return fail('quota', `Bing: ${said}`);
  // A throttle the docs do not list ("ThrottleIP" has been seen) is a throttle all the same.
  if (status === 429 || (said && /throttl/i.test(said))) {
    return fail('throttled', `Bing asked to slow down${said && said !== name ? ` (${said})` : ''}. Try again later.`);
  }
  if (status === 404 && errorCode === null) return fail('retired', `Bing does not have ${method} (HTTP 404): it may have been retired.`);
  if (said && said !== name) return fail('bing', `Bing: ${said}${name ? ` (${name})` : ''}`);
  return fail('bing', (name && WORDS[name]) ?? `Bing answered HTTP ${status}${name ? ` (${name})` : errorCode !== null ? ` (ErrorCode ${errorCode})` : ''}.`);
}

/** The key out of any text: as it is, URL-encoded, and as an `apikey=` parameter of an address. */
function scrub(text: string, apiKey: string): string {
  let out = text.replace(/apikey=[^&\s"'<>()]+/gi, 'apikey=[key]');
  for (const form of [apiKey, encodeURIComponent(apiKey)]) if (form.length >= 8) out = out.split(form).join('[key]');
  return out;
}

const clean = (s: string) => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > 300 ? `${one.slice(0, 299)}…` : one;
};

const errorText = (err: unknown): string => {
  if (!(err instanceof Error)) return String(err);
  // fetch says only "fetch failed"; why (ENOTFOUND, ECONNREFUSED) is in its cause.
  const cause = err.cause instanceof Error ? err.cause.message : null;
  return cause ? `${err.message} (${cause})` : err.message;
};

const within = (ms: number) => (ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`);

/**
 * The promise, or the signal's end, whichever comes first: the time limit holds even for a fetch, or
 * a body, that does not listen to the signal.
 */
function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

// ------------------------------------------------------------ reading Bing's JSON

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const objs = (v: unknown): Json[] => (Array.isArray(v) ? v.map(obj) : []);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const count = (v: unknown): number => num(v) ?? 0;
/** Bing's -1 (or 0) for "none" as null. */
const positive = (v: unknown): number | null => {
  const n = num(v);
  return n !== null && n > 0 ? n : null;
};

function statsRows(d: unknown): BingStatsRow[] {
  return objs(d).flatMap((r): BingStatsRow[] => {
    const key = str(r.Query);
    const day = bingDay(r.Date);
    if (!key || !day) return [];
    return [{ key, clicks: count(r.Clicks), impressions: count(r.Impressions), position: positive(r.AvgImpressionPosition), day }];
  });
}

const isHttpUrl = (u: string): boolean => {
  try {
    return /^https?:$/.test(new URL(u).protocol);
  } catch {
    return false;
  }
};

function need(value: string): string {
  const v = value.trim();
  if (!v) throw badRequest('An address for Bing is missing.');
  return v;
}

/** GetLinkCounts' and GetUrlLinks' page: an Int16 from 0. */
function pageNumber(page: number): number {
  if (!Number.isInteger(page) || page < 0 || page > 32767) throw badRequest(`Not a page of Bing's list: ${page}`);
  return page;
}
