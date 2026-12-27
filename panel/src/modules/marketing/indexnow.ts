/**
 * IndexNow: telling the search engines that take it that a site's pages were added, changed or
 * removed. One POST to the shared endpoint reaches every one of them: each engine passes what it
 * gets on to the others. A site proves the URLs are its own with a key, and a text file holding
 * the key on the same host.
 *
 * Checked 2026-12-21:
 * - https://www.indexnow.org/documentation: POST JSON `{host, key, keyLocation, urlList}` as
 *   `application/json; charset=utf-8`, "up to 10,000 URLs per post, mixing http and https URLs if
 *   needed"; the key is 8 to 128 characters of a-z, A-Z, 0-9 and `-`; the key file `{key}.txt`
 *   (UTF-8, holding the key) at the host's root, or elsewhere on the host named by keyLocation, when
 *   it covers only the URLs under its own folder. The answers: 200 "URL submitted successfully",
 *   202 "URL received. IndexNow key validation pending.", 400 "Invalid format", 403 "key not valid
 *   (e.g. key not found, file found but key not in the file)", 422 "URLs which don't belong to the
 *   host or the key is not matching the schema in the protocol", 429 "Too Many Requests (potential
 *   Spam)". A 200 says only that the URLs were received.
 * - https://www.indexnow.org/faq: `https://api.indexnow.org/indexnow` is the global endpoint, and one
 *   endpoint is enough; each subdomain is a host of its own with its own key file; send only
 *   changed URLs, 5 minutes or more apart; on a 429, "retry after the time specified in the
 *   Retry-After header"; 404 and 410 pages and redirects are worth sending too.
 * - https://www.indexnow.org/searchengines.json: the engines taking part - Bing, Yandex, Seznam,
 *   Naver, Yep, the Internet Archive and Amazon.
 * - https://www.bing.com/indexnow/getstarted: the same request and answers, `Host: api.indexnow.org`.
 * - Probed 2026-12-21: a key that breaks the rules gets 422 with JSON
 *   `{"errorCode":"InvalidRequestParameters","message":"Given key is not valid. ..."}`.
 */
// @docs marketing/overview, security/privacy
import { randomBytes } from 'node:crypto';
import { badRequest, type FetchFn } from '../api.js';

export const INDEXNOW_ENDPOINT = 'https://api.indexnow.org/indexnow';
/** The most URLs one POST takes. */
export const MAX_URLS = 10_000;
const TIMEOUT_MS = 20_000;
const KEY = /^[A-Za-z0-9-]{8,128}$/;

/** A new key: 32 lowercase hex digits, which fit every reading of the rules ("hexadecimal", letters, digits, dashes). */
export function newIndexNowKey(): string {
  return randomBytes(16).toString('hex');
}

export function isValidIndexNowKey(key: unknown): key is string {
  return typeof key === 'string' && KEY.test(key);
}

/** Where the key file goes for a site at `origin`: the root, IndexNow's first choice, which covers every URL of the host. */
export function keyFileUrl(origin: string, key: string): string {
  if (!isValidIndexNowKey(key)) throw badRequest('An IndexNow key is 8 to 128 letters, digits or dashes.');
  return `${origin.trim().replace(/\/+$/, '')}/${key}.txt`;
}

export interface IndexNowRequest {
  /** The host the URLs are on: `example.com`, or `www.example.com`. */
  host: string;
  key: string;
  /** The key file's address when it is not `https://<host>/<key>.txt`: on the same host, covering what is under its folder. */
  keyLocation?: string;
  urls: string[];
}

export interface IndexNowResult {
  /** IndexNow's HTTP status; null when no answer came. */
  status: number | null;
  ok: boolean;
  /** What happened, in plain words, with IndexNow's own when it gave any. */
  message: string;
  /** How long IndexNow asked to wait before the next send (Retry-After); null when it did not say. */
  retryAfterMs: number | null;
}

/** What each refusal means, from the table in IndexNow's documentation. */
const REFUSED: Record<number, string> = {
  400: 'IndexNow could not read the request.',
  403: 'IndexNow could not read the key file, or the key in it does not match.',
  422: 'IndexNow refused the URLs: they are not on the host, or the key does not fit the protocol.',
};

/**
 * Tell IndexNow about `urls`, all on `host`. More than MAX_URLS, a URL on another host, or a key
 * that breaks the rules is a badRequest before anything is sent: the caller sends fewer. Whatever
 * comes back is an answer, not an error: `ok` says whether IndexNow took them.
 */
export async function submitIndexNow(
  fetchImpl: FetchFn,
  req: IndexNowRequest,
  opts: { endpoint?: string; timeoutMs?: number } = {},
): Promise<IndexNowResult> {
  const host = hostOf(req.host);
  if (!isValidIndexNowKey(req.key)) throw badRequest('An IndexNow key is 8 to 128 letters, digits or dashes.');
  const urls = [...new Set(req.urls.map((u) => onHost(u, host)))];
  if (urls.length === 0) throw badRequest('No URLs to send to IndexNow.');
  if (urls.length > MAX_URLS) throw badRequest(`IndexNow takes at most ${MAX_URLS.toLocaleString('en-US')} URLs at a time, not ${urls.length.toLocaleString('en-US')}.`);
  const keyLocation = req.keyLocation === undefined ? undefined : onHost(req.keyLocation, host);

  const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
  const signal = AbortSignal.timeout(timeoutMs);
  let res: Response;
  let text = '';
  try {
    res = await abortable(
      fetchImpl(opts.endpoint ?? INDEXNOW_ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ host, key: req.key, ...(keyLocation ? { keyLocation } : {}), urlList: urls }),
        signal,
      }),
      signal,
    );
    // Read to the end, which frees the connection; a body that fails changes nothing about the status.
    text = await abortable(res.text(), signal).catch(() => '');
  } catch (err) {
    const message = signal.aborted ? `IndexNow did not answer within ${within(timeoutMs)}.` : `IndexNow could not be reached: ${errorText(err)}`;
    return { status: null, ok: false, message, retryAfterMs: null };
  }

  const status = res.status;
  if (status >= 200 && status < 300) {
    const message = status === 202 ? 'IndexNow received the URLs, and has yet to check the key file.' : 'IndexNow received the URLs.';
    return { status, ok: true, message, retryAfterMs: null };
  }
  const retryAfter = retryAfterMs(res.headers.get('retry-after'));
  const plain =
    status === 429
      ? `Too many requests: IndexNow asked to wait${retryAfter ? ` ${wait(retryAfter)}` : ''} before sending again.`
      : (REFUSED[status] ?? (status >= 500 ? `IndexNow had a problem (HTTP ${status}). Try again later.` : `IndexNow answered HTTP ${status}.`));
  const said = wordsOf(text);
  return { status, ok: false, message: said ? `${plain} IndexNow said: ${said}` : plain, retryAfterMs: retryAfter };
}

/** Retry-After in ms: seconds, or an HTTP date. Null when it is missing, unreadable or past. */
export function retryAfterMs(value: string | null | undefined, now = Date.now()): number | null {
  const raw = value?.trim();
  if (!raw) return null;
  const ms = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - now;
  return Number.isFinite(ms) && ms > 0 ? Math.ceil(ms) : null;
}

/** The host as IndexNow compares it: lower case, an international name in its ASCII form. */
function hostOf(host: string): string {
  const h = host.trim().toLowerCase().replace(/\.$/, '');
  if (!/^[^\s/:@?#[\]]+$/.test(h)) throw badRequest(`Not a host name: ${host.slice(0, 200)}`);
  try {
    return new URL(`http://${h}`).hostname;
  } catch {
    throw badRequest(`Not a host name: ${host.slice(0, 200)}`);
  }
}

/** The URL, written out as the engines will read it (no #fragment), when it is an http or https address on `host`. */
function onHost(raw: string, host: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw badRequest(`Not a web address: ${raw.slice(0, 200)}`);
  }
  if (!/^https?:$/.test(url.protocol)) throw badRequest(`Not a web address: ${raw.slice(0, 200)}`);
  if (url.hostname.replace(/\.$/, '') !== host) throw badRequest(`Not on ${host}: ${raw.slice(0, 200)}`);
  url.hash = '';
  return url.href;
}

/** IndexNow's own words in a refusal: the `message` of its JSON, or a short plain-text body. */
function wordsOf(text: string): string | null {
  let said: string | null = null;
  try {
    const body = JSON.parse(text) as unknown;
    if (body !== null && typeof body === 'object') {
      const m = (body as Record<string, unknown>).message ?? (body as Record<string, unknown>).Message;
      said = typeof m === 'string' ? m : null;
    }
  } catch {
    // Plain text, or a page: only short plain text says anything.
    said = text.includes('<') ? null : text;
  }
  const one = said?.replace(/\s+/g, ' ').trim();
  if (!one) return null;
  return one.length > 200 ? `${one.slice(0, 199)}…` : one;
}

const wait = (ms: number) => {
  const s = Math.ceil(ms / 1000);
  return s < 120 ? `${s} s` : s < 7200 ? `${Math.ceil(s / 60)} min` : `${Math.ceil(s / 3600)} h`;
};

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
