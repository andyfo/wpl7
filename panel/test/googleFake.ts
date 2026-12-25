import { guardedFetch, type PageFetch } from '../src/lib/guardedFetch.js';

/**
 * Google, as far as Search Console goes (src/modules/marketing/google/searchConsole.ts): its OAuth token endpoint and
 * revocation, the Search Console API and the Site Verification API, and the sites' robots.txt. Hand
 * `fake.fetch` to makeWorld({ moduleFetch }), and `fake.pageFetch` to its `modulePageFetch` for
 * robots.txt. Every call is recorded in `calls`.
 */
export interface FakeProperty {
  permission: 'siteOwner' | 'siteFullUser' | 'siteRestrictedUser' | 'siteUnverifiedUser';
}

export interface FakeRow {
  keys: string[];
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

export interface FakeCall {
  method: string;
  url: string;
  body: string | null;
}

export const FAKE_CLIENT_ID = '123456789012-abcdefghijklmnop.apps.googleusercontent.com';
export const FAKE_CLIENT_SECRET = 'GOCSPX-test-secret-0123456789';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const apiError = (status: number, message: string, statusText = 'INVALID_ARGUMENT') =>
  json(status, { error: { code: status, message, status: statusText } });

/** Google's id of an account: the same for the same address here. */
export const fakeSub = (email: string) => `sub-${email}`;

function idToken(email: string): string {
  const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${part({ alg: 'RS256' })}.${part({ sub: fakeSub(email), email, email_verified: true })}.signature`;
}

export class FakeGoogle {
  calls: FakeCall[] = [];
  /** Codes Google would hand out at the end of a sign-in, and what each grants. */
  codes = new Map<string, { scopes: string[]; email: string; refreshExpiresIn?: number }>();
  refreshTokens = new Set<string>();
  accessTokens = new Set<string>();
  revoked: string[] = [];
  /** Whose grant each token belongs to: revoking one token ends every token of that grant, as Google's does. */
  private grantOf = new Map<string, string>();
  /** By siteUrl: `sc-domain:example.com` or `https://example.com/`. */
  properties = new Map<string, FakeProperty>();
  /** Daily rows by property, the `date` dimension's answer. */
  daily = new Map<string, FakeRow[]>();
  firstIncompleteDate: string | null = null;
  /** Why Google does not answer a Search Analytics query, by its body; null answers it. */
  refuseQuery: ((body: Record<string, unknown>) => string | null) | null = null;
  /** The discovery document's `firstIncompleteDate`, or the reference page's `first_incomplete_date`. */
  metadataSpelling: 'camel' | 'snake' = 'camel';
  top: { query: FakeRow[]; page: FakeRow[] } = { query: [], page: [] };
  /** A property's own top searches and pages, instead of `top`. */
  topBy = new Map<string, { query: FakeRow[]; page: FakeRow[] }>();
  sitemaps = new Map<string, Record<string, unknown>[]>();
  /** Identifiers Google finds the token for; the others answer 400 until `foundAfter` attempts. */
  verifiable = new Set<string>();
  foundAfter = new Map<string, number>();
  verifyAttempts = new Map<string, number>();
  /** Identifiers Google has verified: a property added for one of them is the account's own. */
  verified = new Set<string>();
  /** URL Inspection: what Google says of a page, over an indexed page's answer, or an error, by page. */
  inspections = new Map<string, Record<string, unknown> | { error: number; message: string }>();
  robots = new Map<string, string>();
  /** A host whose robots.txt answers with a redirect to this address instead. */
  robotsRedirect = new Map<string, string>();
  /** What a name resolves to; any other name is a public documentation address. */
  addresses = new Map<string, string>();
  /** robots.txt as the panel reads it: through the real outbound guard, with `addresses` as DNS. */
  pageFetch: PageFetch = guardedFetch({
    lookup: async (host) => [{ address: this.addresses.get(host) ?? '203.0.113.10', family: 4 }],
    send: async (target) => {
      const res = await this.fetch(target.url.href);
      const body = res.ok ? Buffer.from(await res.arrayBuffer()) : Buffer.alloc(0);
      return { status: res.status, location: res.headers.get('location'), contentType: 'text/plain', headers: {}, body, truncated: false };
    },
  });
  private seq = 0;

  /** A code the next callback can bring: a sign-in that allowed these scopes. */
  issueCode(scopes: string[], email = 'owner@example.com', refreshExpiresIn?: number): string {
    const code = `code-${++this.seq}`;
    this.codes.set(code, { scopes, email, refreshExpiresIn });
    return code;
  }

  bodiesOf(pathPart: string): Record<string, unknown>[] {
    return this.calls.filter((c) => c.url.includes(pathPart) && c.body).map((c) => JSON.parse(c.body!) as Record<string, unknown>);
  }

  /** Awaited once a call is answered, before the answer gets back: how a test holds one up on the way. */
  hold: ((url: string) => Promise<void>) | null = null;

  fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const res = await this.answer(url, init);
    if (this.hold) await this.hold(url);
    return res;
  };

  private answer = async (url: string, init: RequestInit): Promise<Response> => {
    const method = (init.method ?? 'GET').toUpperCase();
    const body = typeof init.body === 'string' ? init.body : null;
    this.calls.push({ method, url, body });
    const u = new URL(url);

    if (u.hostname === 'oauth2.googleapis.com') {
      const form = new URLSearchParams(body ?? '');
      if (u.pathname === '/revoke') {
        const token = form.get('token') ?? '';
        this.revoked.push(token);
        const grant = this.grantOf.get(token);
        for (const set of [this.refreshTokens, this.accessTokens]) {
          for (const t of [...set]) if (t === token || (grant !== undefined && this.grantOf.get(t) === grant)) set.delete(t);
        }
        return new Response('', { status: 200 });
      }
      if (form.get('client_id') !== FAKE_CLIENT_ID || form.get('client_secret') !== FAKE_CLIENT_SECRET) {
        return json(401, { error: 'invalid_client', error_description: 'The OAuth client was not found.' });
      }
      if (form.get('grant_type') === 'authorization_code') {
        const grant = this.codes.get(form.get('code') ?? '');
        if (!grant) return json(400, { error: 'invalid_grant', error_description: 'Malformed auth code.' });
        this.codes.delete(form.get('code')!);
        const refresh = `refresh-${++this.seq}`;
        const access = `access-${++this.seq}`;
        this.refreshTokens.add(refresh);
        this.accessTokens.add(access);
        this.grantOf.set(refresh, grant.email);
        this.grantOf.set(access, grant.email);
        return json(200, {
          access_token: access,
          expires_in: 3599,
          refresh_token: refresh,
          ...(grant.refreshExpiresIn ? { refresh_token_expires_in: grant.refreshExpiresIn } : {}),
          scope: grant.scopes.join(' '),
          token_type: 'Bearer',
          id_token: idToken(grant.email),
        });
      }
      if (form.get('grant_type') === 'refresh_token') {
        const refresh = form.get('refresh_token') ?? '';
        if (!this.refreshTokens.has(refresh)) {
          return json(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
        }
        const access = `access-${++this.seq}`;
        this.accessTokens.add(access);
        const grant = this.grantOf.get(refresh);
        if (grant !== undefined) this.grantOf.set(access, grant);
        return json(200, { access_token: access, expires_in: 3599, token_type: 'Bearer' });
      }
      return json(400, { error: 'unsupported_grant_type' });
    }

    if (u.hostname === 'searchconsole.googleapis.com' && u.pathname === '/v1/urlInspection/index:inspect' && method === 'POST') {
      const token = new Headers(init.headers).get('authorization')?.replace(/^Bearer /, '') ?? '';
      if (!this.accessTokens.has(token)) return apiError(401, 'Request had invalid authentication credentials.', 'UNAUTHENTICATED');
      const req = JSON.parse(body ?? '{}') as { inspectionUrl: string; siteUrl: string };
      const said = this.inspections.get(req.inspectionUrl);
      if (said && 'error' in said) return apiError(said.error as number, said.message as string);
      return json(200, {
        inspectionResult: {
          inspectionResultLink: `https://search.google.com/search-console/inspect?resource_id=${encodeURIComponent(req.siteUrl)}`,
          indexStatusResult: { verdict: 'PASS', coverageState: 'Submitted and indexed', indexingState: 'INDEXING_ALLOWED', robotsTxtState: 'ALLOWED', pageFetchState: 'SUCCESSFUL', ...said },
        },
      });
    }

    if (u.hostname === 'www.googleapis.com') {
      const token = new Headers(init.headers).get('authorization')?.replace(/^Bearer /, '') ?? '';
      if (!this.accessTokens.has(token)) return apiError(401, 'Request had invalid authentication credentials.', 'UNAUTHENTICATED');
      return this.api(method, u, body);
    }

    // A site's robots.txt.
    if (u.pathname === '/robots.txt') {
      const to = this.robotsRedirect.get(u.hostname);
      if (to) return new Response('moved', { status: 301, headers: { location: to } });
      const text = this.robots.get(u.hostname);
      return text === undefined ? new Response('not found', { status: 404 }) : new Response(text, { status: 200 });
    }
    throw new Error(`FakeGoogle: nothing answers ${method} ${url}`);
  };

  private api(method: string, u: URL, body: string | null): Response {
    const path = u.pathname;
    if (path === '/siteVerification/v1/token' && method === 'POST') {
      const req = JSON.parse(body ?? '{}') as { site: { type: string; identifier: string }; verificationMethod: string };
      const token =
        req.verificationMethod === 'DNS_TXT' ? `google-site-verification=dns-${req.site.identifier}` : 'google0123456789abcdef.html';
      return json(200, { method: req.verificationMethod, token });
    }
    if (path === '/siteVerification/v1/webResource' && method === 'POST') {
      const req = JSON.parse(body ?? '{}') as { site: { type: string; identifier: string } };
      const id = req.site.identifier;
      const tries = (this.verifyAttempts.get(id) ?? 0) + 1;
      this.verifyAttempts.set(id, tries);
      const after = this.foundAfter.get(id);
      if (this.verifiable.has(id) || (after !== undefined && tries > after)) {
        this.verified.add(id);
        return json(200, { id: encodeURIComponent(id), site: req.site, owners: ['owner@example.com'] });
      }
      return apiError(400, 'The necessary verification token could not be found on your site.');
    }

    const prefix = '/webmasters/v3/sites';
    if (path === prefix && method === 'GET') {
      return json(200, {
        siteEntry: [
          ...[...this.properties].map(([siteUrl, p]) => ({ siteUrl, permissionLevel: p.permission })),
          // A platform property: never a website.
          { siteUrl: 'sc-creator-profile:youtube/@example', permissionLevel: 'siteOwner', platformProperty: { platform: 'youtube' } },
        ],
      });
    }
    if (!path.startsWith(`${prefix}/`)) return apiError(404, 'Not found');
    const [encodedSite, ...rest] = path.slice(prefix.length + 1).split('/');
    const site = decodeURIComponent(encodedSite!);

    if (rest.length === 0 && method === 'PUT') {
      const verified = this.verified.has(site.replace(/^sc-domain:/, ''));
      this.properties.set(site, { permission: verified ? 'siteOwner' : 'siteUnverifiedUser' });
      return new Response('', { status: 200 });
    }
    const property = this.properties.get(site);
    if (!property || property.permission === 'siteUnverifiedUser') {
      return apiError(403, `User does not have sufficient permission for site '${site}'.`, 'PERMISSION_DENIED');
    }
    if (rest.join('/') === 'searchAnalytics/query' && method === 'POST') {
      const req = JSON.parse(body ?? '{}') as { startDate: string; endDate: string; dimensions?: string[] };
      const refused = this.refuseQuery?.(req);
      if (refused) return apiError(500, refused, 'INTERNAL');
      const dimension = req.dimensions?.[0];
      if (dimension === 'date') {
        const rows = (this.daily.get(site) ?? []).filter((r) => r.keys[0]! >= req.startDate && r.keys[0]! <= req.endDate);
        const metadata = this.metadataSpelling === 'camel' ? { firstIncompleteDate: this.firstIncompleteDate } : { first_incomplete_date: this.firstIncompleteDate };
        return json(200, { rows, responseAggregationType: 'byProperty', ...(this.firstIncompleteDate ? { metadata } : {}) });
      }
      if (dimension === 'query' || dimension === 'page') {
        return json(200, { rows: (this.topBy.get(site) ?? this.top)[dimension], responseAggregationType: 'byProperty' });
      }
      return json(200, {});
    }
    if (rest[0] === 'sitemaps') {
      const list = this.sitemaps.get(site) ?? [];
      if (rest.length === 1 && method === 'GET') return json(200, list.length ? { sitemap: list } : {});
      if (rest.length === 2 && method === 'PUT') {
        const feed = decodeURIComponent(rest[1]!);
        this.sitemaps.set(site, [...list.filter((s) => s.path !== feed), { path: feed, lastSubmitted: '2026-10-05T10:00:00.000Z', isPending: true, isSitemapsIndex: false, warnings: '0', errors: '0' }]);
        return new Response('', { status: 200 });
      }
    }
    return apiError(404, 'Not found');
  }
}
