/**
 * What the three clients (openai.ts, anthropic.ts, perplexity.ts) share: the options, the error,
 * one request with its time limit, and reading the JSON that comes back.
 */
// @docs marketing/ai, security/privacy
import { AppError, type FetchFn } from '../../api.js';
import { PROVIDER_NAMES, type AiProvider } from './answers.js';

/** The time one answer has, its searches and every request included. One search and a few hundred words take 5 to 40 s. */
export const DEFAULT_TIMEOUT_MS = 90_000;

/**
 * The most an answer may write, reasoning included. A few hundred words take a fraction of it;
 * the limit is what a runaway answer can cost.
 */
export const MAX_OUTPUT_TOKENS = 8192;

/**
 * Roughly where the asker is, for local prompts: "near me", and which Brno. Every provider takes
 * one: OpenAI and Anthropic all four fields, Perplexity all but the time zone.
 */
export interface AiLocation {
  /** ISO 3166-1 alpha-2, "CZ". */
  country?: string;
  region?: string;
  city?: string;
  /** IANA, "Europe/Prague". */
  timezone?: string;
}

export interface AskOptions {
  /** The provider's model ID; its default model (DEFAULT_MODELS) when not given. */
  model?: string;
  /** DEFAULT_TIMEOUT_MS when not given. */
  timeoutMs?: number;
  location?: AiLocation;
}

/**
 * No answer from a provider: an error status, a run that failed or wrote nothing, or no reply at
 * all. In the provider's own words where they are safe to show; never with the API key in them.
 */
export class AiProviderError extends AppError {
  /** Seconds the provider asked to wait before the next request (Retry-After), when it said. */
  readonly retryAfterSec: number | null;
  /**
   * The provider's word for what went wrong (`insufficient_quota`, `overloaded_error`,
   * `too_many_requests`), or this client's: `timeout`, `unreachable`, `search_failed`, `no_answer`.
   */
  readonly reason: string | null;

  constructor(
    readonly provider: AiProvider,
    /** The provider's HTTP status: 200 for an answer that says it failed, 0 when none came. */
    readonly status: number,
    message: string,
    extra: { retryAfterSec?: number | null; reason?: string | null } = {},
  ) {
    const late = extra.reason === 'timeout';
    super(late ? 'timeout' : 'bad_gateway', late ? 504 : 502, message);
    this.name = 'AiProviderError';
    this.retryAfterSec = extra.retryAfterSec ?? null;
    this.reason = extra.reason ?? null;
  }
}

// ------------------------------------------------------------ reading JSON

export type Json = Record<string, unknown>;

/** The value as an object; {} for anything else, so a missing field reads as undefined all the way down. */
export const obj = (v: unknown): Json => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
export const objs = (v: unknown): Json[] => (Array.isArray(v) ? v.map(obj) : []);
export const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
export const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** The location as a provider's `user_location` takes it, or null when nothing of it is set. */
export function locationOf(opts: AskOptions): AiLocation | null {
  const given = opts.location ?? {};
  const out: AiLocation = {};
  const country = given.country?.trim().toUpperCase();
  if (country) out.country = country;
  for (const key of ['region', 'city', 'timezone'] as const) {
    const value = given[key]?.trim();
    if (value) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : null;
}

// ------------------------------------------------------------ one request

export interface Call {
  provider: AiProvider;
  fetchImpl: FetchFn;
  apiKey: string;
  url: string;
  headers: Record<string, string>;
  /** The whole answer's time limit: a second request of the same answer gets only what is left. */
  signal: AbortSignal;
  timeoutMs: number;
}

/** A Call for one answer, its time limit starting now. */
export function callFor(provider: AiProvider, fetchImpl: FetchFn, apiKey: string, url: string, headers: Record<string, string>, opts: AskOptions): Call {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return { provider, fetchImpl, apiKey, url, headers, signal: AbortSignal.timeout(timeoutMs), timeoutMs };
}

const errorText = (err: unknown): string => {
  if (!(err instanceof Error)) return String(err);
  // fetch says only "fetch failed"; why (ENOTFOUND, ECONNREFUSED) is in its cause.
  const cause = err.cause instanceof Error ? err.cause.message : null;
  return cause ? `${err.message} (${cause})` : err.message;
};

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

const within = (ms: number) => (ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`);

/** POST a JSON body and return the provider's JSON. Anything else, no answer within the time included, is an AiProviderError. */
export async function postJson(call: Call, body: unknown): Promise<unknown> {
  const name = PROVIDER_NAMES[call.provider];
  let status: number;
  let headers: Headers;
  let text: string;
  try {
    const res = await abortable(
      call.fetchImpl(call.url, {
        method: 'POST',
        headers: { ...call.headers, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
        signal: call.signal,
      }),
      call.signal,
    );
    status = res.status;
    headers = res.headers;
    // The time limit is for the whole answer, its body too: a provider can send that slowly as well.
    text = await abortable(res.text(), call.signal);
  } catch (err) {
    if (call.signal.aborted) throw new AiProviderError(call.provider, 0, `${name} did not answer within ${within(call.timeoutMs)}.`, { reason: 'timeout' });
    throw new AiProviderError(call.provider, 0, `${name} could not be reached: ${scrub(errorText(err), call.apiKey)}`, { reason: 'unreachable' });
  }
  if (status < 200 || status >= 300) throw refusal(call, status, headers, text);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new AiProviderError(call.provider, status, `${name} sent an answer that is not JSON.`);
  }
}

// ------------------------------------------------------------ errors

/** A 429 for money rather than speed: OpenAI's insufficient_quota and spend limits, Anthropic's spend cap. Waiting does not end it. */
const BILLING = /quota|spend|credit|billing|balance|usage_limit/i;

/**
 * Anything that looks like an API key, out of a provider's words: the key itself, and keys quoted
 * in part (OpenAI's "Incorrect API key provided: sk-proj-****abcd").
 */
export function scrub(text: string, apiKey: string): string {
  let out = text;
  if (apiKey.trim().length >= 8) out = out.split(apiKey.trim()).join('[key]');
  return out.replace(/\b(?:sk|pplx)[-_][\w*.-]{4,}/gi, '[key]').replace(/\S*\*{3,}\S*/g, '[key]');
}

/** What the error body says, in the shape of any of the three: `{ error: { message, type, code, details: { error_code } } }`. */
function wordsOf(text: string): { message: string | null; codes: string[] } {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON: a proxy's page, say. The status says it.
    return { message: null, codes: [] };
  }
  const root = obj(body);
  if (typeof root.error === 'string') return { message: root.error, codes: [] };
  const error = obj(root.error);
  // Perplexity's `code` is the status again, a number: only words count.
  const codes = [obj(error.details).error_code, error.code, error.type].flatMap((c) => (typeof c === 'string' && c !== '' ? [c] : []));
  return { message: str(error.message) ?? str(root.message), codes };
}

const trimWords = (s: string) => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > 300 ? `${one.slice(0, 299)}…` : one;
};

/** Seconds from Retry-After-Ms (OpenAI's) or Retry-After, as seconds or a date; null without either. */
export function retryAfterSec(headers: Headers, now = Date.now()): number | null {
  const ms = Number(headers.get('retry-after-ms') ?? NaN);
  if (Number.isFinite(ms) && ms > 0) return Math.ceil(ms / 1000);
  const raw = headers.get('retry-after')?.trim();
  if (!raw) return null;
  const seconds = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : (Date.parse(raw) - now) / 1000;
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : null;
}

const wait = (s: number) => (s < 120 ? `${s} s` : s < 7200 ? `${Math.ceil(s / 60)} min` : `${Math.ceil(s / 3600)} h`);

function refusal(call: Call, status: number, headers: Headers, text: string): AiProviderError {
  const name = PROVIDER_NAMES[call.provider];
  const { message, codes } = wordsOf(text);
  const reason = codes[0] ?? null;
  const said = message ? trimWords(scrub(message, call.apiKey)) : null;
  // A 401's words can quote the key: none of them are passed on.
  if (status === 401) return new AiProviderError(call.provider, status, `${name} refused the API key.`, { reason });
  // A 403's say why: a country it does not serve, a model the key may not use.
  if (status === 403) return new AiProviderError(call.provider, status, `${name} refused the API key${said ? `: ${said}` : '.'}`, { reason });
  const after = retryAfterSec(headers);
  if (status === 429 && !codes.some((c) => BILLING.test(c))) {
    return new AiProviderError(call.provider, status, `${name} asked to slow down${after ? `: try again in ${wait(after)}` : ''}.`, { retryAfterSec: after, reason });
  }
  return new AiProviderError(call.provider, status, said ? `${name}: ${said}` : `${name} answered HTTP ${status}.`, { retryAfterSec: after, reason });
}

/** An answer that came, but with no answer in it. */
export function noAnswer(provider: AiProvider, why: string | null): AiProviderError {
  return new AiProviderError(provider, 200, `${PROVIDER_NAMES[provider]} gave no answer${why ? `: ${why}` : ''}.`, { reason: 'no_answer' });
}
