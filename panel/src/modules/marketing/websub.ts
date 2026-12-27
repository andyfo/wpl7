/**
 * WebSub: telling a feed hub that a site's feed changed, so that the hub's subscribers - Google
 * among them - fetch it now rather than at their next visit.
 *
 * Checked 2026-12-21:
 * - https://pubsubhubbub.appspot.com/ (Google's hub): a publish is a POST of
 *   `application/x-www-form-urlencoded` `hub.mode=publish` and `hub.url=<feed>`, and hub.url "may be
 *   repeated to indicate multiple feeds that have been updated": one request carries all of a site's
 *   feeds. The hub only knows a feed that names it: `<atom:link rel="hub"
 *   href="https://pubsubhubbub.appspot.com/"/>` in the feed, or Link headers rel=hub and rel=self.
 * - Probed 2026-12-21: no hub.url gets 400 text/plain "MUST supply at least one hub.url parameter",
 *   and one address the hub does not take fails the whole request: 400 "hub.url invalid:
 *   ftp://example.com/feed/". Its code (github.com/google-code-export/pubsubhubbub, hub/main.py)
 *   answers 204 to a publish it took, and takes http and https addresses without a #fragment.
 * - https://www.w3.org/TR/websub/ §6: how a publisher tells its hub is up to the hub; `hub.mode=publish`
 *   with `hub.url` is the usual way, but a single topic per request is all it shows. So a hub other
 *   than Google's gets one request per feed.
 * - https://developers.google.com/search/docs/crawling-indexing/sitemaps/build-sitemap: "If you use
 *   Atom or RSS, you can use WebSub to broadcast your changes to search engines, including Google."
 * - https://developer.wordpress.org/reference/functions/get_feed_link/: WordPress's posts feed is
 *   `/feed/` with pretty permalinks and `/?feed=rss2` with plain ones, under its home address.
 */
// @docs marketing/overview, security/privacy
import { badRequest, type FetchFn } from '../api.js';

export const GOOGLE_HUB = 'https://pubsubhubbub.appspot.com/';
const TIMEOUT_MS = 20_000;

export interface WebSubResult {
  topic: string;
  /** The hub's HTTP status; null when nothing was sent, or no answer came. */
  status: number | null;
  ok: boolean;
  message: string;
}

/**
 * The feeds of a WordPress site worth a ping: the posts feed, and only it. It is the feed WordPress
 * links from every page, and it is where a new post shows up. The comments feed changes with each
 * comment on pages the engines know already; pages (as against posts) are in no feed: the sitemap
 * and IndexNow carry those. `origin` is the site's home address: its origin, or with the folder
 * WordPress is served from (`https://example.com/blog`). `plainPermalinks`: the site has no pretty
 * permalinks, so its feed is `?feed=rss2`.
 */
export function feedTopicsFor(origin: string, opts: { plainPermalinks?: boolean } = {}): string[] {
  const home = origin.trim().replace(/\/+$/, '');
  return [opts.plainPermalinks ? `${home}/?feed=rss2` : `${home}/feed/`];
}

/**
 * Tell `hub` (Google's unless said) that `topics` changed: in one request for Google's hub, one per
 * topic for any other. An address no hub takes (not http or https, or with a #fragment) is not sent,
 * so it cannot fail the others. One answer per topic, in the order given, a topic given twice once.
 */
export async function publishWebSub(
  fetchImpl: FetchFn,
  req: { hub?: string; topics: string[] },
  opts: { timeoutMs?: number } = {},
): Promise<WebSubResult[]> {
  const hub = req.hub ?? GOOGLE_HUB;
  if (problemOf(hub)) throw badRequest(`Not a hub's address: ${hub.slice(0, 200)}`);
  const topics = [...new Set(req.topics.map((t) => t.trim()).filter((t) => t !== ''))];
  const answers = new Map<string, WebSubResult>();
  const sendable: string[] = [];
  for (const topic of topics) {
    const problem = problemOf(topic);
    if (problem) answers.set(topic, { topic, status: null, ok: false, message: problem });
    else sendable.push(topic);
  }
  const batches = sendable.length === 0 ? [] : sameAddress(hub, GOOGLE_HUB) ? [sendable] : sendable.map((t) => [t]);
  for (const batch of batches) {
    const answer = await publishOnce(fetchImpl, hub, batch, opts.timeoutMs ?? TIMEOUT_MS);
    for (const topic of batch) answers.set(topic, { topic, ...answer });
  }
  return topics.map((t) => answers.get(t)!);
}

async function publishOnce(fetchImpl: FetchFn, hub: string, topics: string[], timeoutMs: number): Promise<Omit<WebSubResult, 'topic'>> {
  const form = new URLSearchParams([['hub.mode', 'publish'], ...topics.map((t): [string, string] => ['hub.url', t])]);
  const signal = AbortSignal.timeout(timeoutMs);
  let res: Response;
  let text = '';
  try {
    res = await abortable(
      fetchImpl(hub, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString(), signal }),
      signal,
    );
    text = await abortable(res.text(), signal).catch(() => '');
  } catch (err) {
    return { status: null, ok: false, message: signal.aborted ? `The hub did not answer within ${within(timeoutMs)}.` : `The hub could not be reached: ${errorText(err)}` };
  }
  const status = res.status;
  if (status >= 200 && status < 300) return { status, ok: true, message: 'The hub took the update.' };
  // The hub says why in plain text ("hub.url invalid: ..."); a page of HTML says nothing worth keeping.
  const one = text.includes('<') ? '' : text.replace(/\s+/g, ' ').trim();
  const said = one.length > 200 ? `${one.slice(0, 199)}…` : one;
  const what = status >= 500 ? `The hub had a problem (HTTP ${status})` : `The hub refused the update (HTTP ${status})`;
  return { status, ok: false, message: said ? `${what}: ${said}` : `${what}.` };
}

/** Why a hub would not take the address, or null. */
function problemOf(address: string): string | null {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return 'Not a web address.';
  }
  if (!/^https?:$/.test(url.protocol)) return 'Not an http or https address.';
  if (url.hash !== '') return 'A feed address has no #fragment.';
  return null;
}

const sameAddress = (a: string, b: string) => new URL(a).href === new URL(b).href;

const within = (ms: number) => (ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`);

const errorText = (err: unknown): string => {
  if (!(err instanceof Error)) return String(err);
  // fetch says only "fetch failed"; why (ENOTFOUND, ECONNREFUSED) is in its cause.
  const cause = err.cause instanceof Error ? err.cause.message : null;
  return cause ? `${err.message} (${cause})` : err.message;
};

/** The promise, or the signal's end, whichever comes first: the time limit holds even for a fetch that does not listen to the signal. */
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
