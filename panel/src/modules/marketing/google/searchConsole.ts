// @docs integrations/search-console, security/privacy
import { randomBytes } from 'node:crypto';
import { and, asc, count, eq, gte, inArray, lte, max, min } from 'drizzle-orm';
import {
  AppError,
  badRequest,
  conflict,
  isContainerApp,
  isExternal,
  ModuleOffError,
  notFound,
  panelUrl,
  siteScheme,
  sites,
  type Config,
  type ConnectionsService,
  type Db,
  type DnsService,
  type FetchFn,
  type Logger,
  type PageFetch,
  type SettingsService,
  type SiteRow,
} from '../../api.js';
import { lastMove } from '../marks.js';
import { during, RunOverError } from '../runtime.js';
import { mktGoogleDaily, mktIndexDaily, mktPages, mktTracked, mktTrackedDaily, siteSearchConsole, siteSearchDaily } from '../schema.js';
import type { SearchConsoleAddMethod, SearchPeriod } from '../../../../shared/marketing/schemas.js';
import type {
  GoogleExtraKind,
  NearPageOneDto,
  SearchConsolePropertyDto,
  SearchConsoleStatusDto,
  SearchRowDto,
  SearchSitemapDto,
  SiteSearchConsoleDto,
  SiteSearchConsoleLinkDto,
  SiteSearchReportDto,
  SiteSearchSitemapsDto,
} from '../../../../shared/marketing/types.js';

/** Google's addresses (docs/internal/watchlist.md: Google Search Console API). */
export const GOOGLE = {
  auth: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  revoke: 'https://oauth2.googleapis.com/revoke',
  webmasters: 'https://www.googleapis.com/webmasters/v3',
  verification: 'https://www.googleapis.com/siteVerification/v1',
} as const;

/** Read the numbers, add properties, submit sitemaps. */
export const SCOPE_SEARCH_CONSOLE = 'https://www.googleapis.com/auth/webmasters';
/** Verify a site the panel adds; it cannot read what was verified before. */
export const SCOPE_VERIFY = 'https://www.googleapis.com/auth/siteverification.verify_only';
const SCOPES = ['openid', 'email', SCOPE_SEARCH_CONSOLE, SCOPE_VERIFY];

export const CALLBACK_PATH = '/api/search-console/callback';
/** Where the callback sends the browser: the Settings tab, which says how it went (`&google=`). */
export const SETTINGS_PATH = '/settings?tab=marketing';
export type ConnectResult = 'connected' | 'denied' | 'expired' | 'failed';

/**
 * Settings rows of their own rather than keys of PanelSettings: `GET /api/settings` answers every
 * key there to Read only API keys, and neither the secret nor the refresh token may be in it.
 */
const KEY = {
  clientId: 'searchConsole.clientId',
  clientSecret: 'searchConsole.clientSecret',
  refreshToken: 'searchConsole.refreshToken',
  account: 'searchConsole.account',
  problem: 'searchConsole.problem',
} as const;

/** The settings rows the Search Console part keeps: deleted with the module's data. */
export const SETTINGS_KEYS = Object.values(KEY);

interface StoredAccount {
  email: string | null;
  /** Google's id of the account (the id_token's `sub`): an email can change hands, this cannot. */
  sub?: string | null;
  connectedAt: number;
  connectedBy: string | null;
  scopes: string[];
  expiresAt: number | null;
}

interface TokenAnswer {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  refresh_token_expires_in?: number;
  scope?: string;
  id_token?: string;
}

interface QueryAnswer {
  rows?: { keys?: string[]; clicks?: number; impressions?: number; ctr?: number; position?: number }[];
  /** Google's discovery document spells it firstIncompleteDate, its reference page first_incomplete_date. */
  metadata?: { firstIncompleteDate?: string; first_incomplete_date?: string };
}

/** Google writes its 64-bit numbers as strings. */
interface GoogleSitemap {
  path?: string;
  lastSubmitted?: string;
  lastDownloaded?: string;
  isPending?: boolean;
  isSitemapsIndex?: boolean;
  errors?: string | number;
  warnings?: string | number;
  contents?: { type?: string; submitted?: string | number }[];
}

/** A site's link to a property, as it is stored. */
export type SearchConsoleLink = typeof siteSearchConsole.$inferSelect;

/** What Add asks Google to verify (Site Verification API). */
export interface VerifyTarget {
  /** The Search Console property it becomes. */
  property: string;
  type: 'INET_DOMAIN' | 'SITE';
  identifier: string;
  method: 'DNS_TXT' | 'FILE';
}

/** The Google account that was connected when some work began (SearchConsoleService.accountInUse). */
export interface AccountInUse {
  /** Whether it is the connected one still. Signed in again, it is. */
  stands(): boolean;
  /** Throws once it is not. */
  assertStands(): void;
}

/** An answer of Google's other than success, in its own words. */
export class GoogleError extends AppError {
  constructor(
    message: string,
    /** Google's HTTP status. */
    readonly googleStatus: number,
    /** `invalid_grant`, `PERMISSION_DENIED` and the like, when Google said. */
    readonly reason: string | null,
  ) {
    super('bad_gateway', 502, message);
    this.name = 'GoogleError';
  }
}

const STATE_TTL_MS = 10 * 60_000;
const MAX_PENDING = 20;
const CALL_TIMEOUT_MS = 20_000;
/** Google keeps 16 months of numbers; the first fetch asks for a little more, to get them all. */
const BACKFILL_DAYS = 500;
/**
 * How far back a fetch may replace stored days: a month inside Google's 16, for its own rounding.
 * Older days Google may no longer have, so after a long pause they stay as they were.
 */
const REPLACE_MONTHS = 15;
/** Days fetched again before the first one Google may still change: late numbers land there too. */
const REFETCH_DAYS = 3;
const PROPERTIES_CACHE_MS = 60_000;
/** How often each linked site's numbers are fetched: Google adds a day a day, and late numbers to the last few. */
export const SYNC_EVERY_MS = 6 * 3600_000;
/** How long the top searches and pages answer from memory: Google's numbers are days behind anyway. */
const LIVE_CACHE_MS = 3600_000;
const ROBOTS_CACHE_MS = 10 * 60_000;
export const TOP_ROWS = 10;
const NEAR_ROWS = 20;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** The numbers beyond web search, each one query by day (syncExtras). Branded searches are asked apart. */
const EXTRA_QUERIES: [GoogleExtraKind, Record<string, unknown>][] = [
  // AI Overviews and AI Mode: part of web search's numbers, asked apart. Data from 2026-05-18.
  ['ai', { scope: 'generativeAi' }],
  ['image', { type: 'image' }],
  ['video', { type: 'video' }],
  ['news', { type: 'news' }],
  ['discover', { type: 'discover' }],
  ['googleNews', { type: 'googleNews' }],
];

/**
 * The days to fetch, up to `today`, of numbers last fetched on `last` (null: never), and the first
 * day whose stored numbers the answer replaces. From a few days before the last fetch, or before
 * the first day Google could still change then. Replaced are never the days Google may no longer
 * have, nor those of the property a site was linked to before it moved (`fromDay`).
 */
export function fetchWindow(today: string, last: string | null, link: Pick<SearchConsoleLink, 'incompleteFrom' | 'fromDay'>): { startDate: string; replaceFrom: string } {
  // Not the newest stored day: Google leaves out days without impressions, and starting from that
  // would let a quiet site's history wear away, a few days at every fetch.
  const resume = last && link.incompleteFrom && link.incompleteFrom < last ? link.incompleteFrom : last;
  const wanted = resume ? addDays(resume, -REFETCH_DAYS) : addDays(today, -BACKFILL_DAYS);
  const startDate = link.fromDay && link.fromDay > wanted ? link.fromDay : wanted;
  const kept = addMonths(today, -REPLACE_MONTHS);
  return { startDate, replaceFrom: startDate < kept ? kept : startDate };
}

/** Followed searches last fetched on the same day: asked about in one question, from `from` on. */
interface SearchGroup {
  from: string;
  queries: string[];
  rows: { query: string; day: string; clicks: number; impressions: number; position: number }[];
}

/** The day each kind of extra numbers was last fetched (site_search_console.extras_fetched). */
function fetchedDays(text: string | null): Partial<Record<GoogleExtraKind, string>> {
  try {
    const v = JSON.parse(text ?? '{}') as unknown;
    return v && typeof v === 'object' ? (v as Partial<Record<GoogleExtraKind, string>>) : {};
  } catch {
    return {};
  }
}

/** Google's filter for exactly these searches: an RE2 expression. */
export function trackedFilter(queries: string[]) {
  const alternatives = queries.map((q) => q.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')).join('|');
  return { groupType: 'and', filters: [{ dimension: 'query', operator: 'includingRegex', expression: `^(${alternatives})$` }] };
}

const PERMISSIONS: Record<string, SearchConsolePropertyDto['permission']> = {
  siteOwner: 'owner',
  siteFullUser: 'full',
  siteRestrictedUser: 'restricted',
  siteUnverifiedUser: 'unverified',
};

const PACIFIC = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** Search Console's day, YYYY-MM-DD: it counts in Pacific Time. */
export const pacificDay = (ms: number): string => PACIFIC.format(new Date(ms));

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** The same day n months away, or the month's last when it has no such day (31 March - 1 month = 28 February). */
export function addMonths(day: string, n: number): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const first = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(d, last));
  return first.toISOString().slice(0, 10);
}

/** The first day of a period that ends on `to`, as Search Console counts its "last 28 days" and "last 3 months". */
export function periodStart(to: string, period: Exclude<SearchPeriod, 'all'>): string {
  switch (period) {
    case '7d':
      return addDays(to, -6);
    case '28d':
      return addDays(to, -27);
    case '3m':
      return addDays(addMonths(to, -3), 1);
    case '12m':
      return addDays(addMonths(to, -12), 1);
    case '16m':
      return addDays(addMonths(to, -16), 1);
  }
}

export function propertyKind(property: string): SearchConsolePropertyDto['kind'] | null {
  if (property.startsWith('sc-domain:')) return 'domain';
  if (/^https?:\/\//.test(property)) return 'prefix';
  // A platform property (`sc-creator-profile:`), or a kind newer than this code: not a website.
  return null;
}

/**
 * A site's hostnames in lower case, primary first and the dev hostname last. A container app lists
 * its routes' hosts in route order, so a live app's first can be the dev hostname it started with.
 */
export function hostsOf(site: Pick<SiteRow, 'domains' | 'devHostname'>): string[] {
  const list = [...new Set((JSON.parse(site.domains) as string[]).map((h) => h.toLowerCase().replace(/\.$/, '')))];
  const dev = site.devHostname?.toLowerCase();
  return dev && list.length > 1 && list.includes(dev) ? [...list.filter((h) => h !== dev), dev] : list;
}

/**
 * The host search engines may know a hosted site by: the first of its own. Null while it has only its
 * dev hostname: before it goes live, and once it is back there because its domain went elsewhere -
 * the row still says live then.
 */
export function ownHostOf(site: Pick<SiteRow, 'domains' | 'devHostname' | 'isLive'>): string | null {
  if (site.isLive !== 1) return null;
  const dev = site.devHostname?.toLowerCase();
  return hostsOf(site).find((h) => h !== dev) ?? null;
}

/** What a hosted site without such a host needs first. An app has no Go live: a route gives it its domain. */
export const ownHostNeeded = (site: Pick<SiteRow, 'isLive' | 'app'>): string =>
  `The site has only its dev address. ${site.isLive === 1 || isContainerApp(site) ? 'Give it a domain of its own' : 'Go live'} first.`;

const bare = (host: string) => (host.startsWith('www.') ? host.slice(4) : host);

/** Whether a Domain property's domain covers a host: the host is the domain, or a name under it. */
const under = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

/**
 * How closely a property covers the site, lower is closer; null = not at all. The site's own Domain
 * property first, then its https:// prefix, a Domain property of another of its names, a prefix of
 * another name, a Domain property of a parent domain, and last a prefix with a path.
 */
export function matchRank(property: string, hosts: string[]): number | null {
  const primary = hosts[0];
  if (!primary) return null;
  if (property.startsWith('sc-domain:')) {
    const domain = property.slice('sc-domain:'.length).toLowerCase();
    if (domain === bare(primary)) return 0;
    if (hosts.some((h) => h === domain || bare(h) === domain)) return 2;
    if (hosts.some((h) => under(h, domain))) return 4;
    return null;
  }
  let url: URL;
  try {
    url = new URL(property);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (!hosts.includes(host)) return null;
  if (url.pathname !== '/') return 5;
  return host === primary && url.protocol === 'https:' ? 1 : 3;
}

/**
 * The hostnames a linked property's numbers are narrowed to, or null for the whole property. A
 * Domain property is the site's own when it is the site's domain (without `www.`), and counts whole.
 * Another one, a parent domain's say, also counts the domain's other sites, so it counts the site's
 * names under it only. None at all after the site's names changed: such a link is paused, and is
 * never widened to the whole property, which would mix other sites into the site's numbers.
 */
export function narrowTo(property: string, hosts: string[]): string[] | null {
  if (!property.startsWith('sc-domain:') || hosts.length === 0) return null;
  const domain = property.slice('sc-domain:'.length).toLowerCase();
  if (domain === bare(hosts[0]!)) return null;
  return hosts.filter((h) => under(h, domain));
}

/** A link whose Domain property covers none of the site's names any more: nothing of the site's is in it. */
const paused = (property: string, hosts: string[]) => narrowTo(property, hosts)?.length === 0;

/** Whether the site's link is paused (its names changed): see narrowTo. */
export const linkPaused = (property: string, site: Pick<SiteRow, 'domains' | 'devHostname'>) => paused(property, hostsOf(site));

/** Whether a page's address is in a property: Google answers about no other. */
export function inProperty(property: string, url: string): boolean {
  if (!property.startsWith('sc-domain:')) return url.startsWith(property);
  const domain = property.slice('sc-domain:'.length).toLowerCase();
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === domain || host.endsWith(`.${domain}`);
  } catch {
    return false;
  }
}

/** Google's filter for pages on these hosts: an RE2 expression. */
export function pageFilter(hosts: string[]) {
  const alternatives = hosts.map((h) => h.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')).join('|');
  return [
    {
      groupType: 'and',
      filters: [{ dimension: 'page', operator: 'includingRegex', expression: `^https?://(${alternatives})(:[0-9]+)?(/|$)` }],
    },
  ];
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const number = (v: unknown): number => (typeof v === 'number' ? v : typeof v === 'string' && v !== '' ? Number(v) : 0);

async function googleError(res: Response): Promise<GoogleError> {
  let text = `Google answered HTTP ${res.status}`;
  let reason: string | null = null;
  try {
    const body = (await res.json()) as {
      error?: string | { message?: string; status?: string };
      error_description?: string;
    };
    if (typeof body.error === 'string') {
      reason = body.error;
      text = body.error_description ? `${body.error_description} (${body.error})` : body.error;
    } else if (body.error?.message) {
      text = body.error.message;
      reason = body.error.status ?? null;
    }
  } catch {
    // Not JSON: the status says it.
  }
  return new GoogleError(`Google: ${text}`.slice(0, 400), res.status, reason);
}

/** Who signed in, from the id_token Google sent straight back to the panel: its signature needs no check. */
function claimsOf(idToken: string | undefined): { email: string | null; sub: string | null } {
  const payload = idToken?.split('.')[1];
  if (!payload) return { email: null, sub: null };
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { email?: unknown; sub?: unknown };
    return { email: typeof claims.email === 'string' ? claims.email : null, sub: typeof claims.sub === 'string' ? claims.sub : null };
  } catch {
    return { email: null, sub: null };
  }
}

/** Whether a sitemap is on one of the site's addresses and, for a URL-prefix property, under its address. */
export function sitemapFits(url: URL, hosts: string[], property: string): boolean {
  if (!/^https?:$/.test(url.protocol) || !hosts.includes(url.hostname.toLowerCase())) return false;
  return property.startsWith('sc-domain:') || url.href.startsWith(property);
}

/** An address without its scheme and www, ending in /: where WordPress's folder is served, and where its home is. */
function placeOf(url: string): string | null {
  try {
    const u = new URL(url);
    return `${bare(u.host)}${u.pathname.replace(/\/?$/, '/')}`;
  } catch {
    return null;
  }
}

/**
 * Why a file would not be at the site's home, where Google, Bing and IndexNow look for it: WPL7 Connect
 * writes in WordPress's folder, which a site can serve away from its home (`siteurl`). Null when the
 * two are one, and for a site that has not reported itself.
 */
export function fileElsewhere(connections: Pick<ConnectionsService, 'findForSite' | 'reportOf'>, site: SiteRow, home: string): string | null {
  const row = connections.findForSite(site.id);
  const report = row ? connections.reportOf(row) : null;
  return !report || placeOf(report.siteurl) === placeOf(home) ? null : `The file has to be at ${home}, outside WordPress's folder.`;
}

function sitemapDto(s: GoogleSitemap): SearchSitemapDto {
  const submitted = (s.contents ?? []).reduce((sum, c) => sum + number(c.submitted), 0);
  return {
    path: s.path ?? '',
    lastSubmitted: s.lastSubmitted ?? null,
    lastDownloaded: s.lastDownloaded ?? null,
    isPending: s.isPending === true,
    isIndex: s.isSitemapsIndex === true,
    errors: number(s.errors),
    warnings: number(s.warnings),
    submitted: s.contents?.length ? submitted : null,
  };
}

/**
 * Google Search Console, per site: the Google account the panel reads it with, each site's link to
 * a property of that account, and the site's numbers.
 *
 * One account for the whole panel, signed in through a Google client of the operator's own (Settings
 * -> Marketing): Google only lets the account that made a client in Personal mode sign in to
 * it, and asks no review of it. The refresh token, like the client secret, is in no API answer.
 *
 * A link is to a property the account can read: one that was there already, or one the panel added
 * and verified (google/addJob.ts). The daily numbers are fetched into the database -
 * all 16 months Google keeps at link time, then every few hours - and kept while the link stands, so
 * a site's history outlives Google's. A site that moves to another domain takes them along: its link
 * goes to a property of the new address, and what the old one counted until then stays. The top
 * searches and pages are asked of Google when shown.
 */
export class SearchConsoleService {
  /** Time between an Add's attempts to have Google verify the site. Tests set 0. */
  verifyWaitMs = 20_000;
  /** One more each time the account changes: what Google answered the one before is kept nowhere. */
  private epoch = 0;
  private pending = new Map<string, { by: string | null; expiresAt: number }>();
  private access: { token: string; expiresAt: number } | null = null;
  private refreshing: Promise<string> | null = null;
  private propertiesCache: { at: number; list: SearchConsolePropertyDto[] } | null = null;
  private live = new Map<string, { at: number; queries: SearchRowDto[]; pages: SearchRowDto[] }>();
  private robots = new Map<string, { at: number; url: string | null }>();
  /** When each link's last fetch was tried, failed ones included, so one that keeps failing waits its turn too. */
  private tried = new Map<number, number>();
  /** How often each site was unlinked, linked or not: a link that was on its way by then is not made. */
  private unlinks = new Map<number, number>();

  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly settings: SettingsService,
    private readonly dns: DnsService,
    private readonly connections: Pick<ConnectionsService, 'findForSite' | 'reportOf'>,
    private readonly log: Logger,
    private readonly fetchImpl: FetchFn,
    /** How a site's robots.txt is read. */
    private readonly pageFetch: PageFetch,
  ) {}

  // ------------------------------------------------------------ the client and the account

  private str(key: string): string {
    const value = this.settings.getRaw(key);
    return typeof value === 'string' ? value : '';
  }

  private account(): StoredAccount | null {
    if (!this.str(KEY.refreshToken)) return null;
    const value = this.settings.getRaw(KEY.account);
    return value && typeof value === 'object' ? (value as StoredAccount) : null;
  }

  /** A Google account is connected: the panel has a refresh token Google has not refused. */
  connected(): boolean {
    return this.str(KEY.refreshToken) !== '';
  }

  /** Where Google sends the browser back to, or why there is no such address. */
  redirect(): { uri: string | null; problem: string | null } {
    const url = panelUrl(this.config);
    if (url?.startsWith('https://')) return { uri: `${url}${CALLBACK_PATH}`, problem: null };
    // `npm run dev`: Google takes http://localhost.
    if (!url && this.config.nodeEnv !== 'production') return { uri: `http://localhost:${this.config.port}${CALLBACK_PATH}`, problem: null };
    if (!url) return { uri: null, problem: 'The panel has no domain of its own (PANEL_DOMAIN), and Google needs one to send you back to.' };
    return { uri: null, problem: 'Google sends you back only to a panel on HTTPS, and this one has TLS_MODE=none.' };
  }

  status(): SearchConsoleStatusDto {
    const clientId = this.str(KEY.clientId);
    const secretSet = this.str(KEY.clientSecret) !== '';
    const redirect = this.redirect();
    const account = this.account();
    return {
      clientId,
      secretSet,
      redirectUri: redirect.uri,
      connectProblem: redirect.problem ?? (clientId && secretSet ? null : 'Save the client ID and secret first.'),
      account: account && {
        email: account.email,
        connectedAt: account.connectedAt,
        connectedBy: account.connectedBy,
        canVerify: account.scopes.includes(SCOPE_VERIFY),
        expiresAt: account.expiresAt,
      },
      problem: this.str(KEY.problem) || null,
      linkedSites: this.db.select({ n: count() }).from(siteSearchConsole).get()?.n ?? 0,
    };
  }

  /**
   * Keep this client from now on. Another client ID needs its secret too, and ends the connection:
   * a refresh token belongs to the client it was given to. The same ID with a new secret keeps it.
   */
  async setClient(clientId: string, clientSecret: string | undefined): Promise<void> {
    const same = clientId === this.str(KEY.clientId);
    if (!same && !clientSecret) throw badRequest('Paste the client secret too: a secret belongs to its client ID.');
    if (!same && this.connected()) await this.disconnect();
    this.settings.setRaw(KEY.clientId, clientId);
    if (clientSecret) this.settings.setRaw(KEY.clientSecret, clientSecret);
    this.settings.setRaw(KEY.problem, null);
    this.access = null;
    this.log.info(same ? 'Search Console: a new client secret is in use' : 'Search Console: a new Google client is in use');
  }

  /** The address that starts the sign-in at Google: one try, good for ten minutes. */
  startConnect(by: string | null): string {
    const { uri, problem } = this.redirect();
    const clientId = this.str(KEY.clientId);
    if (problem || !uri) throw conflict(problem ?? 'There is no address for Google to send you back to.');
    if (!clientId || !this.str(KEY.clientSecret)) throw conflict('Save the client ID and secret first.');
    const now = Date.now();
    for (const [state, p] of this.pending) if (p.expiresAt <= now) this.pending.delete(state);
    while (this.pending.size >= MAX_PENDING) this.pending.delete(this.pending.keys().next().value!);
    const state = randomBytes(24).toString('base64url');
    this.pending.set(state, { by, expiresAt: now + STATE_TTL_MS });
    const query = new URLSearchParams({
      client_id: clientId,
      redirect_uri: uri,
      response_type: 'code',
      scope: SCOPES.join(' '),
      // A refresh token, and Google's screen every time: a second Connect gets a new one too.
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
      state,
    });
    return `${GOOGLE.auth}?${query.toString()}`;
  }

  /**
   * Google's answer at the callback, which no session cookie reaches (it is SameSite=Strict): the
   * state is what ties it to the Connect that asked. Unknown, used or older than ten minutes is
   * `expired`. What went wrong otherwise is the status's `problem`; the address carries only the
   * outcome, so nobody can put words on the Settings page with a link.
   */
  async finishConnect(q: { state?: string; code?: string; error?: string }): Promise<ConnectResult> {
    const pending = q.state ? this.pending.get(q.state) : undefined;
    if (q.state) this.pending.delete(q.state);
    if (!pending || pending.expiresAt <= Date.now()) return 'expired';
    if (q.error === 'access_denied') return 'denied';
    if (q.error || !q.code) return this.fail(q.error ? `Google said: ${q.error}.` : 'Google sent no code back.');

    let tokens: TokenAnswer;
    try {
      tokens = await this.tokenCall({ grant_type: 'authorization_code', code: q.code, redirect_uri: this.redirect().uri ?? '' });
    } catch (err) {
      return this.fail(`Google did not complete the sign-in. ${message(err)}`);
    }
    const scopes = (tokens.scope ?? '').split(' ').filter(Boolean);
    const { email, sub } = claimsOf(tokens.id_token);
    // Revoking ends every grant the account gave the client's project, the stored one's included:
    // only another account's, or a grant nothing else stands on, is revoked.
    const sameAccount = this.isConnectedAccount(email, sub);
    if (!scopes.includes(SCOPE_SEARCH_CONSOLE)) {
      const given = tokens.refresh_token ?? tokens.access_token;
      if (given && !sameAccount) await this.revoke(given);
      return this.fail("Search Console was not allowed on Google's screen. Connect again and tick it.");
    }
    if (!tokens.refresh_token) return this.fail('Google sent no refresh token. Connect again.');

    const old = this.str(KEY.refreshToken);
    if (old && old !== tokens.refresh_token && !sameAccount) await this.revoke(old);
    const now = Date.now();
    this.settings.setRaw(KEY.refreshToken, tokens.refresh_token);
    this.settings.setRaw(KEY.account, {
      email,
      sub,
      connectedAt: now,
      connectedBy: pending.by,
      scopes,
      expiresAt: tokens.refresh_token_expires_in ? now + tokens.refresh_token_expires_in * 1000 : null,
    } satisfies StoredAccount);
    this.settings.setRaw(KEY.problem, null);
    this.access = tokens.access_token ? { token: tokens.access_token, expiresAt: now + (tokens.expires_in ?? 3600) * 1000 } : null;
    this.forgetAnswers();
    this.log.info(`Search Console: connected${email ? ` as ${email}` : ''}`);
    return 'connected';
  }

  /** Whether a sign-in is the connected account's own; unknown counts as the same, which revokes nothing. */
  private isConnectedAccount(email: string | null, sub: string | null): boolean {
    const account = this.account();
    if (!account || !this.str(KEY.refreshToken)) return false;
    if (sub && account.sub) return sub === account.sub;
    if (email && account.email) return email.toLowerCase() === account.email.toLowerCase();
    return true;
  }

  /**
   * The account connected now, for work that takes several calls, or that changes something at Google. What
   * Google gives for one account, a proof that a site is its own above all, is no use to another, and what is
   * added goes into the account that is asked.
   */
  accountInUse(): AccountInUse {
    const account = this.account();
    const stands = () => account !== null && this.isConnectedAccount(account.email, account.sub ?? null);
    return {
      stands,
      assertStands: () => {
        if (!stands()) throw conflict('The Google account was changed or disconnected meanwhile.');
      },
    };
  }

  private fail(problem: string): ConnectResult {
    this.settings.setRaw(KEY.problem, problem);
    this.log.warn(`Search Console: connecting failed: ${problem}`);
    return 'failed';
  }

  /** Forget the account, and ask Google to end the panel's access. The links and the numbers stay. */
  async disconnect(): Promise<void> {
    const token = this.str(KEY.refreshToken);
    this.clearAccount();
    if (token) await this.revoke(token);
    this.log.info('Search Console: the Google account was disconnected');
  }

  private clearAccount(): void {
    this.settings.setRaw(KEY.refreshToken, '');
    this.settings.setRaw(KEY.account, null);
    this.settings.setRaw(KEY.problem, null);
    this.access = null;
    this.forgetAnswers();
  }

  private forgetAnswers(): void {
    this.epoch++;
    this.propertiesCache = null;
    this.live.clear();
  }

  /** The account, the links and the numbers were deleted (ModuleRuntime.forget): nothing of them stays in memory. */
  forget(): void {
    this.access = null;
    this.refreshing = null;
    this.pending.clear();
    this.robots.clear();
    this.tried.clear();
    this.forgetAnswers();
  }

  /** Best effort: the panel forgets the token either way. */
  private async revoke(token: string): Promise<void> {
    try {
      await this.fetchImpl(GOOGLE.revoke, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token }).toString(),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      this.log.warn(`Search Console: Google was not told to end the old access: ${message(err)}`);
    }
  }

  /** A request to Google; one that gets no answer at all is a GoogleError too. */
  private async send(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
    } catch (err) {
      if (err instanceof ModuleOffError) throw err;
      throw new GoogleError(`Google did not answer: ${message(err)}`, 0, 'unreachable');
    }
  }

  private async tokenCall(params: Record<string, string>): Promise<TokenAnswer & { access_token: string }> {
    const body = new URLSearchParams({ client_id: this.str(KEY.clientId), client_secret: this.str(KEY.clientSecret), ...params });
    const res = await this.send(GOOGLE.token, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!res.ok) throw await googleError(res);
    const answer = (await res.json()) as TokenAnswer;
    if (!answer.access_token) throw new GoogleError('Google: no access token in the answer', res.status, null);
    return answer as TokenAnswer & { access_token: string };
  }

  private async accessToken(): Promise<string> {
    // Good for an hour, but never past the account it came from.
    if (this.connected() && this.access && this.access.expiresAt > Date.now() + 60_000) return this.access.token;
    this.refreshing ??= this.refresh().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async refresh(): Promise<string> {
    const refreshToken = this.str(KEY.refreshToken);
    if (!refreshToken) throw conflict('No Google account is connected. Connect one in Settings → Marketing.');
    const same = () => this.str(KEY.refreshToken) === refreshToken;
    /** Disconnected while this refresh was out: nothing is asked with its access any more. Connected again since, the new one stands. */
    const since = () => {
      if (this.connected() && this.access && this.access.expiresAt > Date.now() + 60_000) return this.access.token;
      throw conflict('The Google account was disconnected meanwhile.');
    };
    try {
      const answer = await this.tokenCall({ grant_type: 'refresh_token', refresh_token: refreshToken });
      if (!same()) return since();
      this.access = { token: answer.access_token, expiresAt: Date.now() + (answer.expires_in ?? 3600) * 1000 };
      return answer.access_token;
    } catch (err) {
      // Removed in the Google account, expired, or one of more than Google keeps for a client: for good.
      if (err instanceof GoogleError && err.reason === 'invalid_grant') {
        if (!same()) return since();
        this.clearAccount();
        this.settings.setRaw(KEY.problem, "Google no longer accepts the panel's access: it was removed or it expired. Connect again.");
        this.log.warn('Search Console: Google refused the stored access (invalid_grant); the account is disconnected');
        throw conflict("Google no longer accepts the panel's access. Connect again in Settings → Marketing.");
      }
      if (err instanceof GoogleError && (err.reason === 'invalid_client' || err.reason === 'unauthorized_client')) {
        this.settings.setRaw(KEY.problem, `Google refused the client. Check the client ID and secret. ${err.message}`);
      }
      throw err;
    }
  }

  /**
   * One call to a Google API with the account's access token: a new token once, if Google ended the old one
   * early. One that is for a certain account (`as`) goes to no other: getting access takes a moment, in which
   * another may sign in.
   */
  private async call<T>(method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown, as?: AccountInUse): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.accessToken();
      as?.assertStands();
      const res = await this.send(url, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (res.status === 401 && attempt === 0) {
        this.access = null;
        continue;
      }
      if (!res.ok) throw await googleError(res);
      const text = await res.text();
      return (text ? JSON.parse(text) : {}) as T;
    }
  }

  /**
   * A call to another of Google's APIs with the account's access token (URL Inspection): with a new
   * token once, if Google ended the old one early.
   */
  async withAccess<T>(fn: (token: string) => Promise<T>): Promise<T> {
    try {
      return await fn(await this.accessToken());
    } catch (err) {
      if ((err as { googleStatus?: unknown }).googleStatus !== 401) throw err;
      this.access = null;
      return fn(await this.accessToken());
    }
  }

  // ------------------------------------------------------------ properties and links

  /** Every website property of the account, A-Z. Platform properties (a YouTube channel, say) are left out. */
  async properties(fresh = false): Promise<SearchConsolePropertyDto[]> {
    const cached = this.propertiesCache;
    if (!fresh && this.connected() && cached && cached.at > Date.now() - PROPERTIES_CACHE_MS) return cached.list;
    const epoch = this.epoch;
    const answer = await this.call<{ siteEntry?: { siteUrl?: string; permissionLevel?: string }[] }>('GET', `${GOOGLE.webmasters}/sites`);
    const list = (answer.siteEntry ?? [])
      .flatMap((e): SearchConsolePropertyDto[] => {
        const kind = e.siteUrl ? propertyKind(e.siteUrl) : null;
        const permission = PERMISSIONS[e.permissionLevel ?? ''];
        return kind && permission ? [{ property: e.siteUrl!, kind, permission }] : [];
      })
      .sort((a, b) => a.property.localeCompare(b.property));
    if (epoch === this.epoch) this.propertiesCache = { at: Date.now(), list };
    return list;
  }

  linkRow(siteId: number) {
    return this.db.select().from(siteSearchConsole).where(eq(siteSearchConsole.siteId, siteId)).get() ?? null;
  }

  /** Whether the site is still linked as `link` was read: not unlinked since, nor linked to another property. */
  stands(link: Pick<SearchConsoleLink, 'siteId' | 'property' | 'linkedAt'>): boolean {
    const now = this.linkRow(link.siteId);
    return now !== null && now.property === link.property && now.linkedAt === link.linkedAt;
  }

  /**
   * Whether a property is of the site's address: a URL prefix on its scheme and host - one of a
   * folder there counts, as somebody chose it - or a domain its name is under. Not any more once the
   * site moved to another domain, or back to its dev address. One that is not live yet has no address
   * to judge by: true.
   */
  covers(site: SiteRow, property: string): boolean {
    if (!isExternal(site) && site.isLive !== 1) return true;
    try {
      const home = new URL(this.siteHome(site));
      if (property.startsWith('sc-domain:')) return under(home.hostname, property.slice('sc-domain:'.length).toLowerCase());
      return new URL(property).origin === home.origin;
    } catch {
      return false;
    }
  }

  private linkDto(row: SearchConsoleLink, site: SiteRow): SiteSearchConsoleLinkDto {
    return {
      property: row.property,
      linkedBy: row.linkedBy,
      linkedAt: row.linkedAt,
      syncedAt: row.syncedAt,
      syncError: row.syncError,
      onlyHosts: narrowTo(row.property, hostsOf(site)),
      moved: !this.covers(site, row.property),
      fromDay: row.fromDay,
    };
  }

  /**
   * The site's Google view: its link, or the account's properties that cover it and what Add would
   * make. Both for a site that moved away from the property it is linked to.
   */
  async siteView(site: SiteRow): Promise<SiteSearchConsoleDto> {
    const hosts = hostsOf(site);
    const row = this.linkRow(site.id);
    const link = row ? this.linkDto(row, site) : null;
    const view: SiteSearchConsoleDto = {
      connected: this.connected(),
      link,
      matches: [],
      matchesError: null,
      add: await this.addOptions(site),
    };
    if (view.connected && (!link || link.moved)) {
      try {
        view.matches = (await this.properties())
          .filter((p) => !link || this.covers(site, p.property))
          .map((p) => ({ p, rank: matchRank(p.property, hosts) }))
          .filter((m): m is { p: SearchConsolePropertyDto; rank: number } => m.rank !== null)
          .sort((a, b) => a.rank - b.rank || a.p.property.localeCompare(b.p.property))
          .map((m) => m.p);
      } catch (err) {
        view.matchesError = message(err);
      }
    }
    return view;
  }

  /**
   * The site's address as visitors reach it, ending in /. A site hosted elsewhere is where WPL7
   * Connect found it, over http or in a folder as the case may be.
   */
  private siteHome(site: SiteRow): string {
    if (isExternal(site)) {
      const home = this.connections.findForSite(site.id)?.homeUrl;
      if (home && placeOf(home)) return home.replace(/\/?$/, '/');
    }
    return `${isExternal(site) ? 'https' : siteScheme(this.config.tlsMode)}://${hostsOf(site)[0] ?? ''}/`;
  }

  /** What Add makes of the site, and what Google verifies for it. */
  addTarget(site: SiteRow, method: SearchConsoleAddMethod): VerifyTarget {
    if (method === 'dns') {
      const domain = bare(hostsOf(site)[0] ?? '');
      return { property: `sc-domain:${domain}`, type: 'INET_DOMAIN', identifier: domain, method: 'DNS_TXT' };
    }
    const url = this.siteHome(site);
    return { property: url, type: 'SITE', identifier: url, method: 'FILE' };
  }

  /** Why a site hosted elsewhere cannot be verified by a file; null when it can. */
  private externalFileProblem(site: SiteRow): string | null {
    const row = this.connections.findForSite(site.id);
    if (!row || !this.connections.reportOf(row)) return 'Reconnect the site first.';
    return fileElsewhere(this.connections, site, this.siteHome(site));
  }

  /** Both ways of adding the site, each with the property it makes or why it can't be used. */
  async addOptions(site: SiteRow): Promise<SiteSearchConsoleDto['add']> {
    const account = this.account();
    const common = !account
      ? 'Connect a Google account first.'
      : !account.scopes.includes(SCOPE_VERIFY)
        ? 'The Google account did not allow verifying sites. Connect again and allow it.'
        : !isExternal(site) && !ownHostOf(site)
          ? ownHostNeeded(site)
          : null;
    const dns = this.addTarget(site, 'dns');
    const file = this.addTarget(site, 'file');
    let dnsProblem = common;
    if (!dnsProblem && !this.dns.enabled) dnsProblem = 'Needs a Cloudflare token (Settings → DNS).';
    if (!dnsProblem && !(await this.dns.canManage(dns.identifier))) dnsProblem = `${dns.identifier} is not in your Cloudflare account.`;
    let fileProblem = common;
    if (!fileProblem && isContainerApp(site)) fileProblem = 'A container app has no folder for the file.';
    if (!fileProblem && isExternal(site)) fileProblem = site.status !== 'connected' ? 'Reconnect the site first.' : this.externalFileProblem(site);
    return { dns: { property: dns.property, problem: dnsProblem }, file: { property: file.property, problem: fileProblem } };
  }

  /**
   * Link the site to a property of the account, and fetch its numbers. A linked site only once it
   * moved away from its property, and to one of its address now: its numbers so far stay.
   */
  async link(site: SiteRow, property: string, by: string | null): Promise<SiteSearchConsoleLinkDto> {
    const had = this.linkRow(site.id);
    const unlinks = this.unlinks.get(site.id);
    if (had && this.covers(site, had.property)) throw conflict(`"${site.slug}" is already linked. Unlink it first.`);
    if (had && !this.covers(site, property)) throw conflict(`${property} is not a property of the site's address, ${this.siteHome(site)}.`);
    const hosts = hostsOf(site);
    // It would count nothing: a Domain property counts only the site's names under it (narrowTo).
    if (property.startsWith('sc-domain:') && matchRank(property, hosts) === null) {
      throw conflict(`${property} covers none of the site's addresses: ${hosts.join(', ')}.`);
    }
    const found = (await this.properties(true)).find((p) => p.property === property);
    if (!found) throw badRequest(`${property} is not a property of the connected Google account.`);
    if (found.permission === 'unverified') {
      throw conflict(`${property} is not verified in Search Console, so Google gives no numbers for it. Add the site to verify it.`);
    }
    if (this.unlinks.get(site.id) !== unlinks) throw conflict(`"${site.slug}" was unlinked meanwhile.`);
    return this.linkTo(site, property, by);
  }

  /** Link without asking Google first: Add has just made the property. */
  async linkTo(site: SiteRow, property: string, by: string | null): Promise<SiteSearchConsoleLinkDto> {
    const had = this.linkRow(site.id);
    if (!had) {
      this.db.insert(siteSearchConsole).values({ siteId: site.id, property, linkedBy: by, linkedAt: Date.now() }).run();
    } else if (had.property !== property) {
      // Linked by another request while Google was asked, or an address the site has left.
      if (this.covers(site, had.property)) throw conflict(`"${site.slug}" is already linked to ${had.property}. Unlink it first.`);
      this.relink(had, property, by);
    }
    // The fetch keeps its own error on the link, for the tab to show; the link stands either way.
    await this.sync(site.id).catch(() => undefined);
    const linked = this.linkRow(site.id);
    if (!linked) throw conflict(`"${site.slug}" was unlinked meanwhile.`);
    return this.linkDto(linked, site);
  }

  /**
   * Move a link to a property of the site's new address. The days until the site moved stay as the
   * old property counted them; from then on every number is the new one's, fetched anew.
   */
  private relink(link: SearchConsoleLink, property: string, by: string | null): void {
    const fromDay = pacificDay(lastMove(this.db, link.siteId, link.linkedAt) ?? Date.now());
    this.db.transaction((tx) => {
      tx.update(siteSearchConsole)
        .set({ property, linkedBy: by, linkedAt: Date.now(), syncedAt: null, syncError: null, incompleteFrom: null, fromDay, extrasFetched: null })
        .where(eq(siteSearchConsole.siteId, link.siteId))
        .run();
      tx.update(mktTracked).set({ fetchedDay: null }).where(eq(mktTracked.siteId, link.siteId)).run();
    });
    this.tried.delete(link.siteId);
  }

  /**
   * Unlink a site: everything that came from the property goes - the daily numbers, the other
   * result types, the followed searches' numbers and Google's answers about its pages. Which
   * searches it follows stays: a site linked again fills them in from its new property.
   */
  unlink(siteId: number): boolean {
    this.unlinks.set(siteId, (this.unlinks.get(siteId) ?? 0) + 1);
    const removed = this.db.transaction((tx) => {
      tx.delete(siteSearchDaily).where(eq(siteSearchDaily.siteId, siteId)).run();
      tx.delete(mktGoogleDaily).where(eq(mktGoogleDaily.siteId, siteId)).run();
      tx.delete(mktTrackedDaily).where(eq(mktTrackedDaily.siteId, siteId)).run();
      tx.delete(mktIndexDaily).where(eq(mktIndexDaily.siteId, siteId)).run();
      tx.update(mktPages)
        .set({ indexState: null, indexDetail: null, indexInfo: null, lastCrawlAt: null, inspectedAt: null })
        .where(eq(mktPages.siteId, siteId))
        .run();
      tx.update(mktTracked).set({ fetchedDay: null }).where(eq(mktTracked.siteId, siteId)).run();
      return tx.delete(siteSearchConsole).where(eq(siteSearchConsole.siteId, siteId)).run().changes;
    });
    for (const key of this.live.keys()) if (key.startsWith(`${siteId}|`)) this.live.delete(key);
    this.tried.delete(siteId);
    return removed > 0;
  }

  // ------------------------------------------------------------ numbers

  /** Search Analytics, for web search unless `body` says another type; `filters` are and-ed with the site's own pages. */
  private query(property: string, hosts: string[], body: Record<string, unknown>, filters: unknown[] = []): Promise<QueryAnswer> {
    const only = narrowTo(property, hosts);
    const groups = [...(only ? pageFilter(only) : []), ...filters];
    return this.call<QueryAnswer>('POST', `${GOOGLE.webmasters}/sites/${encodeURIComponent(property)}/searchAnalytics/query`, {
      type: 'web',
      // The newest days too, which Google may still change: they are fetched again until final.
      dataState: 'all',
      ...body,
      ...(groups.length > 0 ? { dimensionFilterGroups: groups } : {}),
    });
  }

  /**
   * Fetch a linked site's daily numbers: everything Google has the first time, then the last few
   * days again (fetchWindow). Every day from the start is replaced, so a day Google no longer counts
   * is gone; days before it are final, and stay whatever Google answers now. After a pause of more
   * than 15 months, the days Google may no longer have stay too. The error is kept on the link, and
   * thrown; a request refused by a switch-off, or once the site is unlinked, is none.
   */
  async sync(siteId: number): Promise<number> {
    const row = this.linkRow(siteId);
    const site = this.db.select({ domains: sites.domains, devHostname: sites.devHostname }).from(sites).where(eq(sites.id, siteId)).get();
    if (!row || !site) return 0;
    this.tried.set(siteId, Date.now());
    const hosts = hostsOf(site);
    // Paused: none of the site's names is in the property any more. What it has stays as it is.
    if (paused(row.property, hosts)) return 0;
    // Unlinked, or linked anew, while Google is asked: these numbers would be no one's.
    return during(() => this.stands(row), () => this.fetchNumbers(row, hosts));
  }

  private async fetchNumbers(row: SearchConsoleLink, hosts: string[]): Promise<number> {
    const { siteId } = row;
    const today = pacificDay(Date.now());
    const { startDate, replaceFrom } = fetchWindow(today, row.syncedAt ? pacificDay(row.syncedAt) : null, row);
    try {
      const answer = await this.query(row.property, hosts, { startDate, endDate: today, dimensions: ['date'], rowLimit: 25_000 });
      const rows = (answer.rows ?? []).filter((r) => /^\d{4}-\d{2}-\d{2}$/.test(r.keys?.[0] ?? ''));
      this.db.transaction((tx) => {
        if (!this.stands(row)) return;
        tx.delete(siteSearchDaily).where(and(eq(siteSearchDaily.siteId, siteId), gte(siteSearchDaily.day, replaceFrom))).run();
        for (const r of rows) {
          const day = { clicks: Math.round(r.clicks ?? 0), impressions: Math.round(r.impressions ?? 0), position: r.position ?? 0 };
          tx.insert(siteSearchDaily)
            .values({ siteId, day: r.keys![0]!, ...day })
            // A day before replaceFrom that is stored already: Google's answer is the newer one.
            .onConflictDoUpdate({ target: [siteSearchDaily.siteId, siteSearchDaily.day], set: day })
            .run();
        }
        const incomplete = answer.metadata?.firstIncompleteDate ?? answer.metadata?.first_incomplete_date ?? null;
        tx.update(siteSearchConsole).set({ syncedAt: Date.now(), syncError: null, incompleteFrom: incomplete }).where(eq(siteSearchConsole.siteId, siteId)).run();
      });
      await this.syncExtras(row, hosts, today);
      return rows.length;
    } catch (err) {
      if (err instanceof ModuleOffError) throw err;
      // The link this fetch was for, not one made meanwhile.
      this.db
        .update(siteSearchConsole)
        .set({ syncError: message(err) })
        .where(and(eq(siteSearchConsole.siteId, siteId), eq(siteSearchConsole.property, row.property), eq(siteSearchConsole.linkedAt, row.linkedAt)))
        .run();
      throw err;
    }
  }

  /**
   * The numbers beyond web search (mkt_google_daily) and the followed searches' (mkt_tracked_daily).
   * Each kind is on its own: one Google does not answer for the property (branded searches need
   * enough of them) is left as it was, and the rest are kept. Each remembers its own last fetch, so
   * one that starts later than the link - it failed, or the link is older than it - gets its whole
   * history all the same.
   */
  private async syncExtras(link: SearchConsoleLink, hosts: string[], today: string): Promise<void> {
    const { siteId } = link;
    const last = fetchedDays(link.extrasFetched);
    const got = new Map<GoogleExtraKind, { from: string; rows: { day: string; clicks: number; impressions: number }[] }>();
    const failed: string[] = [];
    let why = '';
    const fail = (what: string, err: unknown) => {
      if (err instanceof ModuleOffError) throw err;
      failed.push(what);
      why ||= message(err);
    };
    const ask = (startDate: string, body: Record<string, unknown>, filters: unknown[] = []) =>
      this.query(link.property, hosts, { startDate, endDate: today, rowLimit: 25_000, ...body }, filters);
    const daily = (answer: QueryAnswer) =>
      (answer.rows ?? []).flatMap((r) => {
        const day = r.keys?.[0] ?? '';
        return DAY_RE.test(day) ? [{ day, clicks: Math.round(r.clicks ?? 0), impressions: Math.round(r.impressions ?? 0) }] : [];
      });
    for (const [kind, body] of EXTRA_QUERIES) {
      const { startDate, replaceFrom: from } = fetchWindow(today, last[kind] ?? null, link);
      try {
        got.set(kind, { from, rows: daily(await ask(startDate, { dimensions: ['date'], ...body })) });
      } catch (err) {
        fail(kind, err);
      }
    }
    try {
      const { startDate, replaceFrom: from } = fetchWindow(today, last.branded ?? null, link);
      const answer = await ask(startDate, { dimensions: ['date', 'brandedClassification'] });
      const branded: { day: string; clicks: number; impressions: number }[] = [];
      const other: typeof branded = [];
      for (const r of answer.rows ?? []) {
        const [day = '', cls] = r.keys ?? [];
        if (!DAY_RE.test(day)) continue;
        const into = cls === 'BRANDED' ? branded : cls === 'NON_BRANDED' ? other : null;
        into?.push({ day, clicks: Math.round(r.clicks ?? 0), impressions: Math.round(r.impressions ?? 0) });
      }
      got.set('branded', { from, rows: branded });
      got.set('nonBranded', { from, rows: other });
    } catch (err) {
      fail('branded', err);
    }
    // One question for all the searches last fetched on the same day: one followed since needs more days.
    const groups = new Map<string, SearchGroup>();
    for (const t of this.db.select().from(mktTracked).where(eq(mktTracked.siteId, siteId)).all()) {
      const { startDate, replaceFrom: from } = fetchWindow(today, t.fetchedDay, link);
      const group: SearchGroup = groups.get(startDate) ?? { from, queries: [], rows: [] };
      group.queries.push(t.query);
      groups.set(startDate, group);
    }
    const followed: SearchGroup[] = [];
    for (const [startDate, group] of groups) {
      try {
        const answer = await ask(startDate, { dimensions: ['date', 'query'] }, [trackedFilter(group.queries)]);
        group.rows = (answer.rows ?? []).flatMap((r) => {
          const [day = '', query = ''] = r.keys ?? [];
          return DAY_RE.test(day) && group.queries.includes(query)
            ? [{ query, day, clicks: Math.round(r.clicks ?? 0), impressions: Math.round(r.impressions ?? 0), position: r.position ?? 0 }]
            : [];
        });
        followed.push(group);
      } catch (err) {
        fail('followed searches', err);
      }
    }
    if (failed.length > 0) this.log.warn(`Search Console: site #${siteId}'s numbers for ${[...new Set(failed)].join(', ')} were not fetched: ${why}`);
    this.db.transaction((tx) => {
      if (!this.stands(link)) return;
      const fetched = { ...fetchedDays(this.linkRow(siteId)!.extrasFetched), ...Object.fromEntries([...got.keys()].map((kind) => [kind, today])) };
      tx.update(siteSearchConsole).set({ extrasFetched: JSON.stringify(fetched) }).where(eq(siteSearchConsole.siteId, siteId)).run();
      for (const [kind, { from, rows }] of got) {
        tx.delete(mktGoogleDaily).where(and(eq(mktGoogleDaily.siteId, siteId), eq(mktGoogleDaily.kind, kind), gte(mktGoogleDaily.day, from))).run();
        for (const r of rows) {
          tx.insert(mktGoogleDaily)
            .values({ siteId, kind, ...r })
            .onConflictDoUpdate({ target: [mktGoogleDaily.siteId, mktGoogleDaily.day, mktGoogleDaily.kind], set: { clicks: r.clicks, impressions: r.impressions } })
            .run();
        }
      }
      for (const { from, queries, rows } of followed) {
        const mine = and(eq(mktTrackedDaily.siteId, siteId), inArray(mktTrackedDaily.query, queries), gte(mktTrackedDaily.day, from));
        tx.delete(mktTrackedDaily).where(mine).run();
        tx.update(mktTracked).set({ fetchedDay: today }).where(and(eq(mktTracked.siteId, siteId), inArray(mktTracked.query, queries))).run();
        for (const r of rows) {
          const set = { clicks: r.clicks, impressions: r.impressions, position: r.position };
          tx.insert(mktTrackedDaily)
            .values({ siteId, ...r })
            .onConflictDoUpdate({ target: [mktTrackedDaily.siteId, mktTrackedDaily.query, mktTrackedDaily.day], set })
            .run();
        }
      }
    });
  }

  /**
   * A tracked search's history, fetched at once when it is added: its days of the last 16 months,
   * as the daily fetch would have kept them.
   */
  async backfillTracked(site: SiteRow, query: string): Promise<void> {
    const link = this.linkRow(site.id);
    if (!link || !this.connected()) return;
    const hosts = hostsOf(site);
    if (paused(link.property, hosts)) return;
    const today = pacificDay(Date.now());
    const oldest = addDays(addMonths(today, -16), 1);
    const startDate = link.fromDay && link.fromDay > oldest ? link.fromDay : oldest;
    const answer = await this.query(link.property, hosts, { startDate, endDate: today, dimensions: ['date'], rowLimit: 25_000 }, [trackedFilter([query])]);
    this.db.transaction((tx) => {
      // Not followed any more, or the site unlinked, while Google was asked: these numbers are no one's.
      const still = and(eq(mktTracked.siteId, site.id), eq(mktTracked.query, query));
      if (!this.stands(link) || tx.update(mktTracked).set({ fetchedDay: today }).where(still).run().changes === 0) return;
      for (const r of answer.rows ?? []) {
        const day = r.keys?.[0] ?? '';
        if (!DAY_RE.test(day)) continue;
        const set = { clicks: Math.round(r.clicks ?? 0), impressions: Math.round(r.impressions ?? 0), position: r.position ?? 0 };
        tx.insert(mktTrackedDaily)
          .values({ siteId: site.id, query, day, ...set })
          .onConflictDoUpdate({ target: [mktTrackedDaily.siteId, mktTrackedDaily.query, mktTrackedDaily.day], set })
          .run();
      }
    });
  }

  /** Searches the site shows for on page two or the end of page one (position 8 to 20), the most seen first. Asked on view. */
  async nearPageOne(site: SiteRow): Promise<NearPageOneDto> {
    const link = this.linkRow(site.id);
    if (!link) throw notFound(`"${site.slug}" is not linked to Search Console.`);
    if (!this.connected()) return { rows: [], error: 'No Google account is connected.' };
    const hosts = hostsOf(site);
    if (paused(link.property, hosts)) return { rows: [], error: null };
    const to = pacificDay(Date.now());
    try {
      const answer = await this.query(link.property, hosts, { startDate: periodStart(to, '28d'), endDate: to, dimensions: ['query'], rowLimit: 1000 });
      const rows = (answer.rows ?? [])
        .map((r) => ({ query: r.keys?.[0] ?? '', clicks: r.clicks ?? 0, impressions: r.impressions ?? 0, position: r.position ?? 0 }))
        .filter((r) => r.query !== '' && r.position >= 8 && r.position <= 20)
        .sort((a, b) => b.impressions - a.impressions)
        .slice(0, NEAR_ROWS);
      return { rows, error: null };
    } catch (err) {
      return { rows: [], error: message(err) };
    }
  }

  /** The site's most clicked pages of the last 28 days; none when it is not linked, or paused. Throws Google's errors. */
  async topPages(site: SiteRow, limit: number): Promise<string[]> {
    const link = this.linkRow(site.id);
    if (!link || !this.connected()) return [];
    const hosts = hostsOf(site);
    if (paused(link.property, hosts)) return [];
    const to = pacificDay(Date.now());
    const answer = await this.query(link.property, hosts, { startDate: periodStart(to, '28d'), endDate: to, dimensions: ['page'], rowLimit: limit });
    return (answer.rows ?? []).map((r) => r.keys?.[0] ?? '').filter((u) => /^https?:\/\//.test(u));
  }

  /**
   * Fetch the linked sites' numbers, the longest-waiting first, and stop at an account Google no
   * longer takes. `due` leaves out each link fetched, or tried, within `SYNC_EVERY_MS`: how a tick
   * every few minutes fetches each every six hours, however long the panel was down.
   */
  async syncAll(opts: { due?: boolean } = {}): Promise<{ synced: number; failed: number }> {
    if (!this.connected()) return { synced: 0, failed: 0 };
    const cutoff = Date.now() - SYNC_EVERY_MS;
    const rows = this.db
      .select({ siteId: siteSearchConsole.siteId, syncedAt: siteSearchConsole.syncedAt })
      .from(siteSearchConsole)
      .orderBy(asc(siteSearchConsole.syncedAt))
      .all()
      .filter((r) => !opts.due || this.lastTry(r) <= cutoff);
    let synced = 0;
    let failed = 0;
    for (const { siteId } of rows) {
      try {
        await this.sync(siteId);
        synced++;
      } catch (err) {
        // Unlinked meanwhile: no failure, and the others are still fetched.
        if (err instanceof RunOverError) continue;
        if (err instanceof ModuleOffError) break;
        failed++;
        this.log.warn(`Search Console: site #${siteId}'s numbers were not fetched: ${message(err)}`);
        if (!this.connected()) break;
      }
    }
    return { synced, failed };
  }

  /** When `syncAll({ due: true })` next has a link to fetch; null with no account or no link. */
  nextDue(): number | null {
    if (!this.connected()) return null;
    const rows = this.db.select({ siteId: siteSearchConsole.siteId, syncedAt: siteSearchConsole.syncedAt }).from(siteSearchConsole).all();
    if (rows.length === 0) return null;
    return Math.min(...rows.map((r) => this.lastTry(r))) + SYNC_EVERY_MS;
  }

  private lastTry(row: { siteId: number; syncedAt: number | null }): number {
    return Math.max(row.syncedAt ?? 0, this.tried.get(row.siteId) ?? 0);
  }

  /**
   * The days a period covers, ending on the newest day Google had, as Search Console's own periods
   * do; null when nothing is stored yet.
   */
  periodOf(siteId: number, period: SearchPeriod): { from: string; to: string } | null {
    const row = this.linkRow(siteId);
    if (!row) return null;
    const bounds = this.db
      .select({ first: min(siteSearchDaily.day), last: max(siteSearchDaily.day) })
      .from(siteSearchDaily)
      .where(eq(siteSearchDaily.siteId, siteId))
      .get();
    if (!bounds?.first || !bounds.last) return null;
    // The day before the last fetch, when that is later than the newest stored day: a site nobody
    // saw lately has zeros there, not an old week.
    const fetched = row.syncedAt ? addDays(pacificDay(row.syncedAt), -1) : null;
    const to = fetched && fetched > bounds.last ? fetched : bounds.last;
    return { from: period === 'all' ? bounds.first : periodStart(to, period), to };
  }

  /**
   * A period's numbers: the totals and the days from what is stored, ending on the newest day Google
   * had, as Search Console's own periods do; the top searches and pages from Google.
   */
  async report(site: SiteRow, period: SearchPeriod): Promise<SiteSearchReportDto> {
    const row = this.linkRow(site.id);
    if (!row) throw notFound(`"${site.slug}" is not linked to Search Console.`);
    const out: SiteSearchReportDto = {
      property: row.property,
      from: null,
      to: null,
      totals: { clicks: 0, impressions: 0, ctr: null, position: null },
      days: [],
      incompleteFrom: row.incompleteFrom,
      queries: null,
      pages: null,
      liveError: null,
    };
    const days = this.periodOf(site.id, period);
    if (!days) return out;
    const { from, to } = days;
    const stored = new Map(
      this.db
        .select()
        .from(siteSearchDaily)
        .where(and(eq(siteSearchDaily.siteId, site.id), gte(siteSearchDaily.day, from), lte(siteSearchDaily.day, to)))
        .all()
        .map((r) => [r.day, r]),
    );
    let clicks = 0;
    let impressions = 0;
    let weighted = 0;
    // Google leaves out the days nobody saw the site: those are zero, not gaps.
    for (let day = from; day <= to; day = addDays(day, 1)) {
      const r = stored.get(day);
      out.days.push({ day, clicks: r?.clicks ?? 0, impressions: r?.impressions ?? 0, position: r && r.impressions > 0 ? r.position : null });
      if (r) {
        clicks += r.clicks;
        impressions += r.impressions;
        weighted += r.position * r.impressions;
      }
    }
    out.from = from;
    out.to = to;
    out.totals = { clicks, impressions, ctr: impressions > 0 ? clicks / impressions : null, position: impressions > 0 ? weighted / impressions : null };

    if (!this.connected()) {
      out.liveError = 'No Google account is connected.';
      return out;
    }
    // A paused link has no searches or pages of the site's to ask for: the tab says why.
    if (paused(row.property, hostsOf(site))) return out;
    // Google has the searches and pages of its 16 months only.
    const oldest = addDays(addMonths(pacificDay(Date.now()), -16), 1);
    try {
      const top = await this.top(site, row.property, from < oldest ? oldest : from, to);
      out.queries = top.queries;
      out.pages = top.pages;
    } catch (err) {
      out.liveError = message(err);
    }
    return out;
  }

  private async top(site: SiteRow, property: string, from: string, to: string) {
    const key = `${site.id}|${property}|${from}|${to}`;
    const hit = this.live.get(key);
    if (hit && hit.at > Date.now() - LIVE_CACHE_MS) return hit;
    const hosts = hostsOf(site);
    const ask = (dimension: 'query' | 'page') =>
      this.query(property, hosts, { startDate: from, endDate: to, dimensions: [dimension], rowLimit: TOP_ROWS });
    const rows = (answer: QueryAnswer): SearchRowDto[] =>
      (answer.rows ?? []).map((r) => ({
        key: r.keys?.[0] ?? '',
        clicks: r.clicks ?? 0,
        impressions: r.impressions ?? 0,
        ctr: r.ctr ?? 0,
        position: r.position ?? 0,
      }));
    const epoch = this.epoch;
    const [queries, pages] = await Promise.all([ask('query'), ask('page')]);
    const entry = { at: Date.now(), queries: rows(queries), pages: rows(pages) };
    if (this.live.size > 200) {
      for (const [k, v] of this.live) if (v.at <= Date.now() - LIVE_CACHE_MS) this.live.delete(k);
    }
    if (epoch === this.epoch) this.live.set(key, entry);
    return entry;
  }

  // ------------------------------------------------------------ sitemaps

  private requireLink(site: SiteRow) {
    const row = this.linkRow(site.id);
    if (!row) throw notFound(`"${site.slug}" is not linked to Search Console.`);
    return row;
  }

  async sitemaps(site: SiteRow): Promise<SiteSearchSitemapsDto> {
    const row = this.requireLink(site);
    const answer = await this.call<{ sitemap?: GoogleSitemap[] }>('GET', `${GOOGLE.webmasters}/sites/${encodeURIComponent(row.property)}/sitemaps`);
    return { sitemaps: (answer.sitemap ?? []).map(sitemapDto), suggested: await this.suggestedSitemap(site, row.property) };
  }

  /** Submit a sitemap on one of the site's own hostnames, and under the property's address for a URL-prefix one. */
  async submitSitemap(site: SiteRow, url: string, as = this.accountInUse()): Promise<SiteSearchSitemapsDto> {
    const row = this.requireLink(site);
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw badRequest(`${url} is not a web address.`);
    }
    if (!sitemapFits(parsed, hostsOf(site), row.property)) {
      throw badRequest(
        row.property.startsWith('sc-domain:')
          ? `A sitemap has to be on the site's own address: ${hostsOf(site).join(', ')}.`
          : `A sitemap has to be under ${row.property}, the linked property.`,
      );
    }
    await this.call('PUT', `${GOOGLE.webmasters}/sites/${encodeURIComponent(row.property)}/sitemaps/${encodeURIComponent(parsed.href)}`, undefined, as);
    return this.sitemaps(site);
  }

  /** The first sitemap the site's robots.txt names that the property takes, or the usual address. */
  private async suggestedSitemap(site: SiteRow, property: string): Promise<string | null> {
    const hosts = hostsOf(site);
    // A URL-prefix property takes sitemaps under its own address only.
    const prefix = property.startsWith('sc-domain:') ? null : property;
    const home = (prefix ?? this.siteHome(site)).replace(/\/?$/, '/');
    let origin: URL;
    try {
      origin = new URL(home);
    } catch {
      return null;
    }
    if (!hosts.includes(origin.hostname.toLowerCase())) return null;
    const key = `${site.id}|${property}`;
    const hit = this.robots.get(key);
    if (hit && hit.at > Date.now() - ROBOTS_CACHE_MS) return hit.url;
    let url: string | null = null;
    try {
      const text = await this.robotsTxt(`${origin.origin}/robots.txt`, hosts);
      for (const line of text.split(/\r?\n/)) {
        const m = /^\s*sitemap\s*:\s*(\S+)/i.exec(line);
        if (!m) continue;
        try {
          const named = new URL(m[1]!);
          if (sitemapFits(named, hosts, property)) {
            url = named.href;
            break;
          }
        } catch {
          // Not an address: the next line.
        }
      }
    } catch (err) {
      // Not asked at all: nothing to keep of it.
      if (err instanceof ModuleOffError) throw err;
      // The site did not answer, or the outbound guard refused its address: the usual address.
    }
    url ??= `${home}${site.app === 'wordpress' ? 'wp-sitemap.xml' : 'sitemap.xml'}`;
    this.robots.set(key, { at: Date.now(), url });
    return url;
  }

  /**
   * A site's robots.txt. The site decides where its redirects point, and what its names resolve to:
   * every request goes through the outbound guard (`pageFetch`), and a redirect is followed only to
   * the site's own addresses.
   */
  private async robotsTxt(url: string, hosts: string[]): Promise<string> {
    for (let hop = 0; hop < 4; hop++) {
      const res = await this.pageFetch(url);
      if (res.status < 300 || res.status >= 400) return res.status >= 200 && res.status < 300 ? res.body.toString('utf8') : '';
      if (!res.location) return '';
      const next = new URL(res.location, url);
      if (!/^https?:$/.test(next.protocol) || !hosts.includes(next.hostname.toLowerCase())) return '';
      url = next.href;
    }
    return '';
  }

  // ------------------------------------------------------------ adding a site (google/addJob.ts), to one account

  /** The token Google looks for: a TXT record's content (`google-site-verification=…`), or a file's name. */
  async verificationToken(target: VerifyTarget, as: AccountInUse): Promise<string> {
    const body = { site: { type: target.type, identifier: target.identifier }, verificationMethod: target.method };
    const answer = await this.call<{ token?: string }>('POST', `${GOOGLE.verification}/token`, body, as);
    if (!answer.token) throw new GoogleError('Google: no verification token in the answer', 200, null);
    return answer.token;
  }

  /** Have Google look for the token now. Throws what Google said when it found none. */
  async verify(target: VerifyTarget, as: AccountInUse): Promise<void> {
    const body = { site: { type: target.type, identifier: target.identifier } };
    await this.call('POST', `${GOOGLE.verification}/webResource?verificationMethod=${target.method}`, body, as);
  }

  /** Put the property in the account's Search Console. Nothing changes when it is there already. */
  async addProperty(property: string, as: AccountInUse): Promise<void> {
    await this.call('PUT', `${GOOGLE.webmasters}/sites/${encodeURIComponent(property)}`, undefined, as);
    this.propertiesCache = null;
  }
}
