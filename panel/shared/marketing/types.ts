/**
 * The Marketing module's answers (src/modules/marketing): search engines, Search Console, Bing,
 * AI discoverability. Shared by the module's routes and its pages (web/src/modules/marketing).
 */

/** Settings -> Search Console: the Google client the panel signs in with, and the account it reads. */
export interface SearchConsoleStatusDto {
  /** '' when none is saved. */
  clientId: string;
  /** The secret is never in an answer: only whether one is saved. */
  secretSet: boolean;
  /** Where Google sends the browser back: the client's Authorized redirect URI. Null when there is none. */
  redirectUri: string | null;
  /** Why Connect cannot be used now; null = it can. */
  connectProblem: string | null;
  account: SearchConsoleAccountDto | null;
  /** What went wrong the last time the panel used the account, such as Google refusing it. */
  problem: string | null;
  /** Sites linked to a property. */
  linkedSites: number;
}

export interface SearchConsoleAccountDto {
  /** The Google account's address, when Google said it. */
  email: string | null;
  connectedAt: number;
  connectedBy: string | null;
  /** Whether Google gave the permission to verify sites: Add needs it, linking does not. */
  canVerify: boolean;
  /** When Google ends the access, for access given for a limited time; null = until revoked. */
  expiresAt: number | null;
}

export interface SearchConsolePropertyDto {
  /** As Search Console names it: `sc-domain:example.com` or `https://example.com/`. */
  property: string;
  kind: 'domain' | 'prefix';
  permission: 'owner' | 'full' | 'restricted' | 'unverified';
}

/** A site's Google view: its link, or what it could be linked to or added as. */
export interface SiteSearchConsoleDto {
  /** A Google account is connected, and Google has not refused it since. */
  connected: boolean;
  link: SiteSearchConsoleLinkDto | null;
  /** The account's properties that cover the site, closest first. Empty when linked (unless `link.moved`) or not connected. */
  matches: SearchConsolePropertyDto[];
  /** Why the account's properties could not be read just now. */
  matchesError: string | null;
  /** The two ways the panel can add the site, each with the property it would make or why it can't. */
  add: Record<'dns' | 'file', { property: string | null; problem: string | null }>;
}

export interface SiteSearchConsoleLinkDto {
  property: string;
  linkedBy: string | null;
  linkedAt: number;
  syncedAt: number | null;
  syncError: string | null;
  /**
   * The site's hostnames a Domain property wider than the site is narrowed to; null = the whole
   * property. Empty when none is in the property any more, after the site's names changed: the link
   * is paused, and keeps its numbers.
   */
  onlyHosts: string[] | null;
  /**
   * The property is not of the site's address, as after a move to another domain: linking the site
   * to one that is keeps the numbers so far.
   */
  moved: boolean;
  /** The first day of this property's numbers; the days before are of the one linked before it. Null = all are. */
  fromDay: string | null;
}

export interface SearchRowDto {
  /** The search, or the page's address. */
  key: string;
  clicks: number;
  impressions: number;
  /** 0 to 1. */
  ctr: number;
  position: number;
}

export interface SiteSearchReportDto {
  property: string;
  /** The days the numbers cover, YYYY-MM-DD; null when nothing is stored yet. */
  from: string | null;
  to: string | null;
  totals: { clicks: number; impressions: number; ctr: number | null; position: number | null };
  days: { day: string; clicks: number; impressions: number; position: number | null }[];
  /** The first day whose numbers Google may still change. */
  incompleteFrom: string | null;
  /** Asked of Google now; null when it could not be (`liveError` says why). */
  queries: SearchRowDto[] | null;
  pages: SearchRowDto[] | null;
  liveError: string | null;
}

export interface SearchSitemapDto {
  path: string;
  lastSubmitted: string | null;
  lastDownloaded: string | null;
  isPending: boolean;
  isIndex: boolean;
  errors: number;
  warnings: number;
  /** Addresses it lists, as Google last read it. */
  submitted: number | null;
}

export interface SiteSearchSitemapsDto {
  sitemaps: SearchSitemapDto[];
  /** What the site's robots.txt names, or the usual address for its kind: the Submit field's start. */
  suggested: string | null;
}

// ------------------------------------------------------------------ Marketing: settings and sites

export type AiTraining = 'allow' | 'block';

/** Settings -> Marketing, without its keys: only whether each is set. */
export interface MarketingSettingsDto {
  /**
   * Set a WordPress site that lets search engines in up when it goes live: tell them about it, and
   * from then on about its changes. A site can choose otherwise. Every other kind is set up by hand.
   */
  tellOnLive: boolean;
  /** Send changed pages to IndexNow (Bing, Yandex, Seznam, Naver and others share it). */
  indexNow: boolean;
  /** Tell feed readers' hub (WebSub) when a WordPress site's feed changes. */
  webSub: boolean;
  /** For sites that do not choose: let AI companies train on them, or ask them not to (robots.txt). */
  aiTraining: AiTraining;
  /** Pages per site per day Google's URL Inspection is asked about (its limit is 2,000 per property). */
  inspectPerDay: number;
  /** A monthly email per site that is set up: clicks, searches, speed and problems. */
  monthlyReport: boolean;
  /** Email when a site is kept out of search, is listed as unsafe, loses clicks, pages or speed, or a top page breaks. */
  alerts: boolean;
  keys: Record<MarketingKeyName, { set: boolean; problem: string | null }>;
}

/** The API keys Marketing can use. Each is optional: without it, its part stays off. */
export const MARKETING_KEY_NAMES = ['bing', 'google', 'openai', 'anthropic', 'perplexity'] as const;
export type MarketingKeyName = (typeof MARKETING_KEY_NAMES)[number];

export type MarketingCheckState = 'ok' | 'warn' | 'fail' | 'info';

/** One thing checked about a site: its robots.txt, home page, sitemap, IndexNow key, and so on. */
export interface MarketingCheckDto {
  id: string;
  state: MarketingCheckState;
  /** Short: "Sitemap found", "Home page says noindex". */
  title: string;
  /** What it means or what to do, when there is something to say. */
  detail: string | null;
  /** Lines to copy, e.g. what a robots.txt file needs. */
  copy?: string | null;
}

export interface MarketingSendDto {
  id: number;
  service: 'indexnow' | 'bing' | 'websub' | 'bing-sitemap' | 'google-sitemap';
  at: number;
  urls: number;
  ok: boolean;
  status: number | null;
  message: string | null;
  sample: string | null;
}

/** A site's Marketing tab, Overview. */
export interface SiteMarketingDto {
  /** Hosted sites go through their own domains; a dev-only site has nothing to tell search engines. */
  canSetUp: { ok: true } | { ok: false; reason: string };
  /** The site's home page at its own address; null before it has one. */
  home: string | null;
  setUpAt: number | null;
  setUpBy: string | null;
  /** Whether going live will set it up; null where there is no question: it is live or set up already, or not a WordPress site hosted here. */
  onLive: boolean | null;
  /** Whether Set up puts the site into the panel's accounts at Google (Search Console) and Bing; null = the panel has none. */
  accounts: { google: boolean | null; bing: boolean | null };
  notify: boolean;
  /** The site's own choice, or null for Settings'. */
  aiTraining: AiTraining | null;
  aiTrainingDefault: AiTraining;
  indexNowKey: string | null;
  /** How changed pages are found: WordPress says (the hooks plugin), or the sitemaps are read. */
  changesFrom: 'wordpress' | 'sitemaps';
  sitemaps: string[];
  sitemapsReadAt: number | null;
  sitemapError: string | null;
  pages: number;
  queued: number;
  bing: { site: string | null; verified: boolean; keySet: boolean };
  checks: MarketingCheckDto[];
  checkedAt: number | null;
  sends: MarketingSendDto[];
  /** The setup job running for the site, if one is. */
  setupJob: number | null;
  /** The panel is about to set it up on its own, as it went live or moved, once its WordPress says that search engines may come. */
  setupWaits: boolean;
}

/** Sites -> Marketing: one row per site. */
export interface MarketingFleetRowDto {
  slug: string;
  title: string;
  url: string | null;
  kind: 'hosted' | 'external';
  /** Whether search engines may hear of it: on a domain of its own, or hosted elsewhere. */
  isLive: boolean;
  setUpAt: number | null;
  notify: boolean;
  lastSentAt: number | null;
  lastSendOk: boolean | null;
  problems: number;
  warnings: number;
  /** Search Console, the last 28 days, when the site is linked. */
  clicks: number | null;
  impressions: number | null;
}

// ------------------------------------------------------------------ Google: beyond web search

/**
 * Google's numbers that are not plain web search, from the site's Search Console property:
 * AI Overviews and AI Mode ('ai'), the other result types, and branded or other searches.
 */
export const GOOGLE_EXTRA_KINDS = ['ai', 'image', 'video', 'news', 'discover', 'googleNews', 'branded', 'nonBranded'] as const;
export type GoogleExtraKind = (typeof GOOGLE_EXTRA_KINDS)[number];

/** Something that happened, drawn on a chart: a day, or a band of days. */
export interface ChartMarkDto {
  /** YYYY-MM-DD. */
  from: string;
  /** The band's last day; null for a single day. */
  to: string | null;
  kind: 'live' | 'domains' | 'update' | 'outage' | 'sent' | 'ranking';
  label: string;
}

/** A search the site follows: its numbers over the report's period. */
export interface TrackedSearchDto {
  query: string;
  addedAt: number;
  clicks: number;
  impressions: number;
  /** Weighted by impressions; null without any. */
  position: number | null;
  /** The same for the period before: how it moved. */
  positionBefore: number | null;
  days: { day: string; clicks: number; impressions: number; position: number | null }[];
}

/** The Google view's additions to the report: what the extra numbers add up to over the period. */
export interface SiteGoogleExtrasDto {
  totals: Partial<Record<GoogleExtraKind, { clicks: number; impressions: number }>>;
  /** AI Overviews and AI Mode by day, over the period. */
  aiDays: { day: string; clicks: number; impressions: number }[];
  marks: ChartMarkDto[];
  tracked: TrackedSearchDto[];
}

/** Searches the site is close to page one for: position 8 to 20, the most impressions first. */
export interface NearPageOneDto {
  rows: { query: string; clicks: number; impressions: number; position: number }[];
  error: string | null;
}

// ------------------------------------------------------------------ index status (Google URL Inspection)

export type PageIndexState = 'indexed' | 'not-indexed' | 'unknown';

/** The rest of what Google's URL Inspection said about a page. */
export interface PageIndexInfo {
  /** Google's fetch: SUCCESSFUL, NOT_FOUND, SERVER_ERROR, SOFT_404... */
  fetch: string | null;
  /** ALLOWED or DISALLOWED. */
  robots: string | null;
  /** INDEXING_ALLOWED, BLOCKED_BY_META_TAG, BLOCKED_BY_HTTP_HEADER. */
  indexing: string | null;
  googleCanonical: string | null;
  userCanonical: string | null;
  /** The inspection in Search Console. */
  link: string | null;
}

export interface PageIndexDto extends PageIndexInfo {
  url: string;
  state: PageIndexState | null;
  /** Search Console's words: "Crawled - currently not indexed". */
  detail: string | null;
  inspectedAt: number | null;
  lastCrawlAt: number | null;
  sentAt: number | null;
}

export interface SiteIndexDto {
  /** Why Google cannot be asked about the site's pages; null = it can. */
  problem: string | null;
  counts: { indexed: number; notIndexed: number; unknown: number; unchecked: number };
  days: { day: string; indexed: number; notIndexed: number; unchecked: number }[];
  /** The pages asked for (state, search), at most 200; `total` is how many match. */
  pages: PageIndexDto[];
  total: number;
  perDay: number;
}

// ------------------------------------------------------------------ speed

export type SpeedMetric = 'lcp' | 'inp' | 'cls' | 'fcp' | 'ttfb';
export type SpeedRating = 'good' | 'needs-improvement' | 'poor';

/** Chrome's field data for the site's origin: 28 days of real visits on one kind of device. */
export interface SpeedFieldDto {
  formFactor: 'PHONE' | 'DESKTOP';
  period: { from: string; to: string };
  /** ms, CLS a score: what 75% of visits were at or under, and the shares rated good and poor. */
  metrics: Partial<Record<SpeedMetric, { p75: number; good: number; poor: number }>>;
  /** Google's Core Web Vitals assessment; null without enough data for it. */
  rating: SpeedRating | null;
}

export interface SpeedHistoryDto {
  formFactor: 'PHONE' | 'DESKTOP';
  periods: { from: string; to: string; p75: Partial<Record<SpeedMetric, number | null>> }[];
}

/** One lab test of the home page at Google (PageSpeed Insights). */
export interface SpeedLabDto {
  url: string;
  strategy: 'mobile' | 'desktop';
  fetchedAt: number;
  /** 0-100. */
  performance: number | null;
  lab: { lcp: number | null; cls: number | null; tbt: number | null; fcp: number | null; si: number | null };
  /** Lighthouse's Agentic Browsing checks: whether AI agents can use the page. */
  agentic: { score: number | null; audits: { id: string; title: string; passed: boolean | null }[] } | null;
  warnings: string[];
}

export interface SiteSpeedDto {
  keySet: boolean;
  keyProblem: string | null;
  origin: string | null;
  /** Null until fetched; a device without enough visits is null in it. */
  field: { phone: SpeedFieldDto | null; desktop: SpeedFieldDto | null } | null;
  rating: SpeedRating | null;
  fieldAt: number | null;
  fieldError: string | null;
  history: { phone: SpeedHistoryDto | null; desktop: SpeedHistoryDto | null } | null;
  lab: { mobile: SpeedLabDto | null; desktop: SpeedLabDto | null } | null;
  labAt: number | null;
  labError: string | null;
}

// ------------------------------------------------------------------ AI

export const AI_PROVIDER_IDS = ['openai', 'anthropic', 'perplexity'] as const;
export type AiProviderId = (typeof AI_PROVIDER_IDS)[number];

/** One question put to one AI service. */
export interface AiRunDto {
  provider: AiProviderId;
  model: string | null;
  askedAt: number;
  /** The answer cited a page of the site's, at this place among the cited sites (1 = first). */
  cited: boolean;
  position: number | null;
  /** The answer's text names the site. */
  mentioned: boolean;
  /** The site's pages it cited, and the other sites it cited. */
  links: string[];
  others: string[];
  error: string | null;
}

export interface AiPromptDto {
  id: number;
  prompt: string;
  createdAt: number;
  /** The newest answer of each service. */
  latest: AiRunDto[];
  /** Week by week, the newest last: how many answers cited the site, of how many. */
  weeks: { week: string; cited: number; asked: number }[];
}

export interface SiteAiDto {
  /** Google's AI Overviews and AI Mode, the last 28 days, from Search Console; null when not linked. */
  google: { clicks: number; impressions: number; days: { day: string; clicks: number; impressions: number }[] } | null;
  answers: {
    /** Each service, and whether its key is set. */
    providers: { id: AiProviderId; name: string; keySet: boolean; problem: string | null; pricePerAnswer: number }[];
    prompts: AiPromptDto[];
    maxPrompts: number;
    /** The name people know the site by, looked for in the answers besides its domains. */
    brand: string | null;
    askedAt: number | null;
    /** What the last 30 days of answers cost, roughly, in USD. */
    costMonth: number;
  };
}

// ------------------------------------------------------------------ top pages watch

/** What a page gave the panel's fetch: what a visitor and a search engine get there. */
export interface WatchSnapshotDto {
  status: number;
  /** Where a redirect went; null when the page answered itself. */
  location: string | null;
  noindex: boolean;
  canonical: string | null;
  title: string | null;
  description: string | null;
  ogTitle: string | null;
  ogImage: string | null;
  /** Whether the og:image answered; null when there is none, or it was not fetched. */
  ogImageOk: boolean | null;
  /** What kind of file it is ("text/html", "application/pdf"); null when the answer did not say. */
  type: string | null;
  error: string | null;
}

export interface WatchedPageDto {
  url: string;
  checkedAt: number | null;
  problem: string | null;
  snapshot: WatchSnapshotDto | null;
  /** The fields that differ from the snapshot before. */
  changed: (keyof WatchSnapshotDto)[];
  previous: WatchSnapshotDto | null;
}

/** GET /api/sites/:slug/marketing/watch: the site's top pages, those with a problem first. */
export interface SiteWatchDto {
  watchedAt: number | null;
  /** Why its pages cannot be opened now (stopped, only its dev address); null when they can. */
  blocked: string | null;
  pages: WatchedPageDto[];
}

// ------------------------------------------------------------------ verification for other services

export type VerificationMethod = 'meta' | 'file' | 'txt';

export interface VerificationDto {
  id: number;
  method: VerificationMethod;
  name: string;
  value: string;
  label: string | null;
  /** A TXT record's full name, at the domain it was written for; null for the others. */
  fqdn: string | null;
  createdAt: number;
  placedAt: number | null;
  error: string | null;
}

export interface SiteVerificationsDto {
  list: VerificationDto[];
  /** Per method, why the site cannot use it; null = it can. */
  methods: Record<VerificationMethod, string | null>;
}

// ------------------------------------------------------------------ Bing

/** A page elsewhere that links to the site, as Bing knows it. */
export interface BacklinkDto {
  source: string;
  target: string;
  anchor: string | null;
  firstSeenAt: number;
  lastSeenAt: number;
}

/** A site's Bing view: its numbers from Bing Webmaster Tools, and what Bing says of its pages. */
export interface SiteBingDto {
  keySet: boolean;
  keyProblem: string | null;
  /** Whether the site is to be in Bing Webmaster Tools: chosen in Set up. */
  used: boolean;
  /** The site as Bing has it, once added; and whether the account of the Bing key has it verified. */
  site: string | null;
  verified: boolean;
  syncedAt: number | null;
  syncError: string | null;
  /** The last 28 days Bing has. */
  totals: { clicks: number; impressions: number };
  /** The last 90 days: clicks and impressions (all of Bing, Copilot included), and the crawl. */
  days: { day: string; clicks: number | null; impressions: number | null; inIndex: number | null; crawled: number | null; crawlErrors: number | null; blocked: number | null }[];
  /** Asked of Bing on view; null when it could not be (`liveError` says why). */
  queries: { key: string; clicks: number; impressions: number; position: number | null }[] | null;
  sitemaps: { url: string; status: string | null; lastCrawled: number | null; submitted: number | null; urlCount: number | null }[] | null;
  issues: { url: string; httpCode: number | null; issues: string[] }[] | null;
  /** The site's pages with the most links from elsewhere. */
  linkedPages: { url: string; count: number }[] | null;
  liveError: string | null;
  links: { readAt: number | null; fresh: BacklinkDto[]; lost: BacklinkDto[] };
}
