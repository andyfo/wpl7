// @docs security/privacy
import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { noAnswerWithin, PROBE_AGENT } from './httpProbe.js';
import { assertAllowedSource, type AllowedSource, type LookupFn } from './outboundGuard.js';

/**
 * Requests to pages on the internet that a site's address names: its robots.txt, its sitemaps, its
 * home page. The address is the site's, and a site can make a name point anywhere, so every
 * request goes where the outbound guard allows (lib/outboundGuard.ts) and nowhere else: http or
 * https on port 80 or 443, at a public address, which the connection is pinned to. A name that
 * resolves somewhere else a moment later still reaches only the address that was checked.
 */

/** A page's answer. A redirect is an answer: it is never followed here. */
export interface FetchedPage {
  status: number;
  location: string | null;
  contentType: string | null;
  /** Response headers, names in lower case; the values of one sent more than once on a line each. */
  headers: Record<string, string>;
  /** The body of a 2xx answer, at most `maxBytes`; empty for any other. */
  body: Buffer;
  /** The body was longer than `maxBytes`. */
  truncated: boolean;
}

export interface PageFetchOptions {
  /** 64 KiB unless asked. */
  maxBytes?: number;
  /** For the whole answer, not for each pause in it: 5 seconds unless asked. */
  timeoutMs?: number;
  accept?: string;
  method?: 'GET' | 'HEAD';
}

export type PageFetch = (url: string, opts?: PageFetchOptions) => Promise<FetchedPage>;

const DEFAULT_MAX_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 5000;

/** `send` stands in for the request itself in tests; `lookup` for DNS. */
export function guardedFetch(deps: { lookup?: LookupFn; send?: (target: AllowedSource, opts: PageFetchOptions) => Promise<FetchedPage> } = {}): PageFetch {
  return async (url, opts = {}) => (deps.send ?? pinnedFetch)(await assertAllowedSource(url, { allowHttp: true, lookup: deps.lookup }), opts);
}

/** One request at the address the guard checked. Exported for its test, which has no guard to pass. */
export function pinnedFetch(target: AllowedSource, opts: PageFetchOptions = {}): Promise<FetchedPage> {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const secure = target.url.protocol === 'https:';
    const lookup: LookupFunction = (_hostname, options, callback) => {
      if ((options as { all?: boolean }).all) {
        (callback as (e: null, a: { address: string; family: number }[]) => void)(null, [{ address: target.address, family: target.family }]);
      } else callback(null, target.address, target.family);
    };
    let settled = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const settle = (done: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      done();
    };
    const req = (secure ? https : http).request(
      {
        method: opts.method ?? 'GET',
        hostname: target.url.hostname.replace(/^\[|\]$/g, ''),
        port: target.url.port || (secure ? 443 : 80),
        path: `${target.url.pathname}${target.url.search}`,
        headers: { 'user-agent': PROBE_AGENT, accept: opts.accept ?? 'text/plain', 'accept-encoding': 'identity' },
        lookup,
        agent: false,
        ...(secure ? { servername: target.url.hostname, rejectUnauthorized: true } : {}),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const headers: Record<string, string> = {};
        for (const [name, values] of Object.entries(res.headersDistinct)) headers[name] = values!.join('\n');
        const answer = (body: Buffer, truncated: boolean): FetchedPage => ({
          status,
          location: res.headers.location ?? null,
          contentType: res.headers['content-type'] ?? null,
          headers,
          body,
          truncated,
        });
        if (status < 200 || status >= 300 || opts.method === 'HEAD') {
          settle(() => resolve(answer(Buffer.alloc(0), false)));
          res.destroy();
          return;
        }
        // At most maxBytes: the site decides how large its answer is.
        const chunks: Buffer[] = [];
        let size = 0;
        const done = (truncated: boolean) => settle(() => resolve(answer(Buffer.concat(chunks).subarray(0, maxBytes), truncated)));
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
          size += chunk.length;
          if (size > maxBytes) {
            done(true);
            res.destroy();
          }
        });
        res.on('end', () => done(false));
        res.on('error', (err) => settle(() => reject(err)));
      },
    );
    // For the whole answer, not for each wait between its pieces: the site decides how slowly it sends them too.
    deadline = setTimeout(() => {
      settle(() => reject(new Error(noAnswerWithin(timeoutMs))));
      req.destroy();
    }, timeoutMs);
    req.on('error', (err) => settle(() => reject(err)));
    req.end();
  });
}
