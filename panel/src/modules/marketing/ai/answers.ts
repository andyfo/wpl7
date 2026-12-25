/**
 * AI answer tracking: a prompt ("best bakery in Brno") goes to an AI assistant with web search on,
 * and its answer says whether a site is cited, its place among the cited sites, and who else is.
 * This file reads answers; openai.ts, anthropic.ts and perplexity.ts get them.
 *
 * Google's Gemini is deliberately not an assistant here. Its grounding with Google Search is the
 * only way to have it search, and the terms of that (https://aistudio.google.com/docs/terms,
 * effective 2026-03-23) forbid "using programmatic or automated means to collect Links" and
 * analysing or monitoring grounded results, which is all this would do with them.
 */
// @docs marketing/ai, security/privacy
import { domainToUnicode } from 'node:url';
import { getDomain } from 'tldts';

export type AiProvider = 'openai' | 'anthropic' | 'perplexity';

export const AI_PROVIDERS: readonly AiProvider[] = ['openai', 'anthropic', 'perplexity'];

/** How messages name each provider. */
export const PROVIDER_NAMES: Record<AiProvider, string> = { openai: 'OpenAI', anthropic: 'Anthropic', perplexity: 'Perplexity' };

/** A page an answer links to. */
export interface AiLink {
  url: string;
  /** The page's title as the provider gave it; null when it gave none. */
  title: string | null;
}

export interface AiAnswer {
  provider: AiProvider;
  /** The model that answered, as the provider named it. */
  model: string;
  /** The answer as the assistant wrote it: Markdown, and Perplexity's [1] marks, included. */
  text: string;
  /** The pages the answer cites, in the order the text first cites them, each once. */
  citations: AiLink[];
  /**
   * Every page the search returned, cited or not, as far as the provider lists them: OpenAI's
   * sources and the pages it opened, Anthropic's and Perplexity's search results.
   */
  sources: AiLink[];
  /** Web searches made for the answer: each provider bills per search. */
  searches: number;
}

/** Where a site stands in an answer (mentionOf). */
export interface AiMention {
  /** The answer cites a page of the site's. */
  cited: boolean;
  /** The site's place among the cited sites (citedDomains), 1 for the first; null when not cited. */
  rank: number | null;
  /** The search returned a page of the site's: true whenever it is cited. */
  inSources: boolean;
  /** The text names the site: one of its domains, or its brand. Case and accents aside, whole words only. */
  inText: boolean;
  /** The other cited sites, as registrable domains in citation order, at most MAX_OTHERS. */
  others: string[];
}

export const MAX_OTHERS = 10;
/** Longer is no page's address: a link that long is dropped, not cut, which would point elsewhere. */
const MAX_URL = 2048;
const MAX_TITLE = 300;
/** Per list. An answer cites a handful and a search returns tens; the provider decides, so there is a limit. */
const MAX_LINKS = 100;

/**
 * A link's address as the panel keeps it, or null for one it does not keep: not http or https (a
 * `javascript:` or `data:` link would run in the browser that shows it), not an address at all, or
 * too long. A password in it is removed. So are the fragment and `utm_*` parameters: OpenAI cites
 * with `?utm_source=chatgpt.com`, and the same page cited with and without it is one page.
 */
export function cleanUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  url.username = '';
  url.password = '';
  url.hash = '';
  if (url.search) {
    // Part by part, not through searchParams, which would re-encode every other parameter.
    const kept = url.search
      .slice(1)
      .split('&')
      .filter((part) => part !== '' && !/^utm_/i.test(part));
    url.search = kept.length > 0 ? `?${kept.join('&')}` : '';
  }
  return url.href.length <= MAX_URL ? url.href : null;
}

function cleanTitle(raw: string | null): string | null {
  const title = (raw ?? '').replace(/\s+/g, ' ').trim();
  return title === '' ? null : title.slice(0, MAX_TITLE);
}

/** Kept links only, each once: the first place it came, and the first title anyone gave it. */
function cleanLinks(list: AiLink[]): AiLink[] {
  const out: AiLink[] = [];
  const at = new Map<string, number>();
  for (const link of list) {
    const url = cleanUrl(link.url);
    if (!url) continue;
    const title = cleanTitle(link.title);
    const i = at.get(url);
    if (i !== undefined) {
      if (out[i]?.title === null && title) out[i] = { url, title };
    } else if (out.length < MAX_LINKS) {
      at.set(url, out.length);
      out.push({ url, title });
    }
  }
  return out;
}

/**
 * The answer with only links the panel keeps (cleanUrl), each once. An answer's links are the
 * provider's, and the pages it found decide them: every parser passes its answer through this.
 */
export function answerUrlsSafe(answer: AiAnswer): AiAnswer {
  const citations = cleanLinks(answer.citations);
  // OpenAI's sources have no titles; the citation of the same page has one.
  const titles = new Map(citations.map((c) => [c.url, c.title]));
  const sources = cleanLinks(answer.sources).map((s) => (s.title === null ? { url: s.url, title: titles.get(s.url) ?? null } : s));
  return { ...answer, citations, sources };
}

/** A URL's host in lower case, without the root's dot; null for no URL. */
function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/\.$/, '') || null;
  } catch {
    return null;
  }
}

/**
 * The name a host's owner registered: example.co.uk for www.shop.example.co.uk. From the Public
 * Suffix List (tldts, which domainLookups.ts uses too), not a rule of thumb about the last two
 * labels. Its private part counts, so two blogs on blogspot.com are two sites rather than one. A
 * host that has no such name, an IP address say, stands for itself, without `www.`.
 */
export function registrableDomain(host: string): string {
  const name = host.trim().toLowerCase().replace(/\.$/, '');
  return getDomain(name, { allowPrivateDomains: true }) ?? name.replace(/^www\./, '');
}

/** The sites an answer cites, as registrable domains in the order it first cites each. */
export function citedDomains(answer: Pick<AiAnswer, 'citations'>): string[] {
  const out: string[] = [];
  for (const c of answer.citations) {
    const host = hostOf(c.url);
    const domain = host ? registrableDomain(host) : null;
    if (domain && !out.includes(domain)) out.push(domain);
  }
  return out;
}

/** The site's names as hosts are matched against them: lower case, punycode, without `www.`. */
function siteNames(domains: string[]): string[] {
  const out = new Set<string>();
  for (const raw of domains) {
    const trimmed = raw.trim();
    const host = trimmed ? hostOf(trimmed.includes('://') ? trimmed : `http://${trimmed}`) : null;
    if (host) out.add(host.replace(/^www\./, ''));
  }
  return [...out];
}

/**
 * Whether a host is the site's: one of its names, or a name under one (www., shop.). Not every name
 * under the registrable domain: a site at brno.bakery.example is not praha.bakery.example, and one
 * on a shared host's subdomain is not that host's other sites.
 */
const isSites = (host: string, names: string[]) => names.some((n) => host === n || host.endsWith(`.${n}`));

/** Lower case and without accents: "Pekárna" in an answer is "pekarna", and so is "Pekarna". */
const fold = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Whether folded text names a term as a whole word. A domain may stand at the end of a longer host
 * (www.bakery.example names bakery.example) but not at the start of one (bakery.example.org).
 */
function names(folded: string, term: string, kind: 'domain' | 'brand'): boolean {
  const body = escapeRegExp(fold(term)).replace(/\s+/g, '\\s+');
  const pattern =
    kind === 'domain' ? `(?<![\\p{L}\\p{N}_-])${body}(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])` : `(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`;
  return new RegExp(pattern, 'u').test(folded);
}

/**
 * Where a site stands in an answer. `domains` are the site's own public names, `www.` or not; a
 * shared dev hostname has no place there. `brand` is the name people know it by, if any: a brand
 * shorter than two letters would be found in every answer, and is not looked for.
 */
export function mentionOf(answer: AiAnswer, site: { domains: string[]; brand?: string | null }): AiMention {
  const own = siteNames(site.domains);
  const cited = citedDomains(answer);
  const ownDomains = new Set<string>();
  let rank: number | null = null;
  for (const c of answer.citations) {
    const host = hostOf(c.url);
    if (!host || !isSites(host, own)) continue;
    const domain = registrableDomain(host);
    ownDomains.add(domain);
    const place = cited.indexOf(domain) + 1;
    if (place > 0 && (rank === null || place < rank)) rank = place;
  }
  const inSources =
    rank !== null ||
    answer.sources.some((s) => {
      const host = hostOf(s.url);
      return host !== null && isSites(host, own);
    });
  const text = fold(answer.text);
  const brand = site.brand?.trim() ?? '';
  // The text writes an international name as people read it (café.example), the URL as punycode.
  const inText =
    own.some((n) => names(text, n, 'domain') || names(text, domainToUnicode(n) || n, 'domain')) ||
    (fold(brand).length >= 2 && names(text, brand, 'brand'));
  return {
    cited: rank !== null,
    rank,
    inSources,
    inText,
    others: cited.filter((d) => !ownDomains.has(d)).slice(0, MAX_OTHERS),
  };
}
