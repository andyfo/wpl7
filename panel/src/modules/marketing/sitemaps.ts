/**
 * A site's sitemaps: where they are, what they list, and what changed since the last read. The XML is
 * read by a scanner of its own: no DTD, and no entity but XML's five and character references, so a
 * sitemap cannot make the panel expand anything.
 *
 * Sources, checked 2026-12-21:
 * - The Sitemaps protocol (https://www.sitemaps.org/protocol.html): <urlset>/<url> and
 *   <sitemapindex>/<sitemap> with <loc> and <lastmod>; entity escaping; 50,000 URLs and 50 MB
 *   unpacked per file, gzip allowed; text sitemaps of one full URL per line, in UTF-8.
 * - Google's "Build and submit a sitemap", updated 2026-12-07
 *   (https://developers.google.com/search/docs/crawling-indexing/sitemaps/build-sitemap): lastmod in
 *   W3C Datetime; a date alone means midnight UTC; a time without a zone offset makes it invalid.
 * - Google's "Manage your sitemaps with a sitemap index file", updated 2026-12-07
 *   (https://developers.google.com/search/docs/crawling-indexing/sitemaps/large-sitemaps): an index
 *   inside an index is not supported by Google (the panel still reads one, see MAX_DEPTH).
 * - W3C's "Date and Time Formats" note (https://www.w3.org/TR/NOTE-datetime): the six forms, and
 *   TZD = Z, +hh:mm or -hh:mm.
 */
// @docs marketing/checks, security/privacy
import zlib from 'node:zlib';
import { ModuleOffError } from '../api.js';
import type { RobotsTxt } from './robots.js';

export interface SitemapEntry {
  /** An absolute http or https URL, as `new URL()` writes it. */
  loc: string;
  /** ISO 8601 in UTC (normalizeLastmod); null without one, or with one that is not a W3C Datetime. */
  lastmod: string | null;
}

export type SitemapKind = 'urlset' | 'sitemapindex' | 'unknown';

export interface ParsedSitemap {
  kind: SitemapKind;
  /** Pages for a urlset, sitemaps for an index. With an error, those before it. */
  entries: SitemapEntry[];
  error: string | null;
}

/**
 * One GET, through the caller's outbound guard. A redirect is an answer: readSitemaps decides whether
 * to follow it. It should stop reading a body at a cap of its own, and say so (`truncated`): the
 * pages before the cut are read, and the list is not taken for the whole one.
 */
export type SitemapGet = (url: string) => Promise<{ status: number; body: Buffer; contentType: string | null; location: string | null; truncated?: boolean }>;

export interface SitemapFile {
  /** As listed, before any redirect. */
  url: string;
  /** The index that lists it, recorded before it; null for one of the `starts`. */
  via: string | null;
  /** One of the `starts` that leads to another sitemap, which is read by its own address: nothing is read here. */
  alias: boolean;
  kind: SitemapKind;
  /** The last answer's status; null when there was none (not fetched, or the request failed). */
  status: number | null;
  /** The URLs it lists: pages for a urlset, sitemaps for an index. */
  urls: number;
  /** The lastmod its index gave it: what to hand back as `seen` next time. */
  lastmod: string | null;
  error: string | null;
  /** With an error: a later read may get it, as it did not answer now, or not with a sitemap. */
  later: boolean;
  /** Not fetched: its index's lastmod is the one `seen` has, so it has not changed. */
  skipped: boolean;
}

export interface SitemapRead {
  files: SitemapFile[];
  /** Every page, once, with the newest lastmod any sitemap gave it, and all of those that list it. */
  urls: (SitemapEntry & { sitemaps: string[] })[];
  /** A cap was hit: there may be more than this. */
  truncated: boolean;
  errors: string[];
}

export interface ReadOptions {
  /** Whether the panel may fetch a URL: a start, a sitemap an index lists, a redirect's target. */
  allowed?: (url: string) => boolean;
  /** Files fetched at most. */
  maxFiles?: number;
  /** URLs read from one file at most; the protocol's limit. */
  maxUrlsPerFile?: number;
  /** One file's size at most, unpacked. */
  maxBytes?: number;
  /** Pages read at most, all files together. */
  maxUrls?: number;
  /**
   * Each sitemap an index listed last time, with the lastmod the index gave it. One the index gives
   * the same lastmod again is not fetched: it is reported `skipped`, and its pages are not in `urls`,
   * so the caller keeps the ones it has. Without a lastmod, a sitemap is always fetched.
   */
  seen?: Map<string, string | null>;
}

export const SITEMAP_LIMITS = { maxFiles: 200, maxUrlsPerFile: 50_000, maxBytes: 10 * 1024 * 1024, maxUrls: 50_000 } as const;

/** Redirects followed for one file. */
const MAX_REDIRECTS = 3;
/**
 * How many indexes deep the panel reads: a start (0) can be an index, the sitemaps it lists (1) too,
 * and the sitemaps those list (2) are read; an index there is not followed. Google reads no index
 * inside an index, but some generators write them.
 */
const MAX_DEPTH = 2;

/** Where WordPress itself (since 5.5), Yoast SEO and Rank Math, and most other generators put a sitemap. */
const DEFAULT_PATHS = ['/wp-sitemap.xml', '/sitemap_index.xml', '/sitemap.xml'];

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const count = (n: number) => n.toLocaleString('en-US');

function size(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${+(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${+(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} bytes`;
}

/** An absolute http or https URL as `new URL()` writes it, or null. */
function webUrl(s: string): string | null {
  if (!/^https?:\/\//i.test(s)) return null;
  try {
    return new URL(s).href;
  } catch {
    return null;
  }
}

/** A sitemap's address to fetch: a web URL without its fragment, which is never sent. */
function fileUrl(s: string): string | null {
  const href = webUrl(s.trim());
  return href && href.replace(/#.*$/, '');
}

/** Whether `a` is a later time than `b`. Any time is later than none. */
function later(a: string | null, b: string | null): boolean {
  if (a === b) return false;
  const ta = a === null ? NaN : Date.parse(a);
  if (Number.isNaN(ta)) return false;
  const tb = b === null ? NaN : Date.parse(b);
  return Number.isNaN(tb) || ta > tb;
}

// ------------------------------------------------------------ dates

const W3C_DATETIME = /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:\d{2}))?)?)?$/;

/**
 * A lastmod as ISO 8601 in UTC (`2005-01-01T00:00:00.000Z`), or null when it is not one of the W3C
 * Datetime forms: YYYY, YYYY-MM, YYYY-MM-DD, or a date with hh:mm, hh:mm:ss or hh:mm:ss.s and a zone
 * (Z, +hh:mm, -hh:mm). A part left out is its first: 2005 is 1 January 2005, midnight UTC, as Google
 * reads a date alone. A time without a zone is invalid, as Google says, and so is 30 February.
 */
export function normalizeLastmod(s: string): string | null {
  const m = W3C_DATETIME.exec(s.trim());
  if (!m) return null;
  const part = (i: number, absent: number) => (m[i] === undefined ? absent : Number(m[i]));
  const [year, month, day, hour, minute, second] = [part(1, 0), part(2, 1), part(3, 1), part(4, 0), part(5, 0), part(6, 0)];
  const ms = m[7] ? Number(m[7].slice(0, 3).padEnd(3, '0')) : 0;
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null;
  let offset = 0;
  const zone = m[8];
  if (zone && zone !== 'Z') {
    const zh = Number(zone.slice(1, 3));
    const zm = Number(zone.slice(4, 6));
    if (zh > 23 || zm > 59) return null;
    offset = (zone[0] === '-' ? -1 : 1) * (zh * 60 + zm);
  }
  const date = new Date(0);
  // setUTCFullYear, not Date.UTC: Date.UTC takes year 99 for 1999.
  date.setUTCFullYear(year, month - 1, day);
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  date.setUTCHours(hour, minute, second, ms);
  const iso = new Date(date.getTime() - offset * 60_000).toISOString();
  return /^\d{4}-/.test(iso) ? iso : null;
}

// ------------------------------------------------------------ parsing

const NAME = /[A-Za-z_:\u00C0-\uFFFF][-\w.:\u00B7\u00C0-\uFFFF]*/y;
const ATTRIBUTE = /([A-Za-z_:\u00C0-\uFFFF][-\w.:\u00B7\u00C0-\uFFFF]*)[ \t\r\n]*=[ \t\r\n]*(?:"([^"<]*)"|'([^'<]*)')/y;
const PREDEFINED = new Map([
  ['lt', '<'],
  ['gt', '>'],
  ['amp', '&'],
  ['apos', "'"],
  ['quot', '"'],
]);

const isSpace = (c: number) => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
const isXmlChar = (n: number) =>
  n === 0x9 || n === 0xa || n === 0xd || (n >= 0x20 && n <= 0xd7ff) || (n >= 0xe000 && n <= 0xfffd) || (n >= 0x10000 && n <= 0x10ffff);

/** One reference's character: XML's five entities and `&#NN;` / `&#xHH;`. Any other entity is never expanded. */
function resolve(ref: string): string | null {
  if (!ref.startsWith('#')) return PREDEFINED.get(ref) ?? null;
  const n = ref[1] === 'x' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
  return isXmlChar(n) ? String.fromCodePoint(n) : null;
}

/** Text with its references replaced; null when it has a stray `&` or a reference to anything else. */
function decode(raw: string): string | null {
  if (!raw.includes('&')) return raw;
  let ok = true;
  const text = raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z_:][-\w.:]*)?(;)?/g, (_all, ref: string | undefined, semi: string | undefined) => {
    const c = ref && semi ? resolve(ref) : null;
    if (c === null) ok = false;
    return c ?? '';
  });
  return ok ? text : null;
}

/** Where a DOCTYPE starting at `from` ends, its internal subset included, which is skipped unread; -1 if it does not. */
function doctypeEnd(src: string, from: number): number {
  let subset = false;
  for (let i = from; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'") {
      const close = src.indexOf(c, i + 1);
      if (close < 0) return -1;
      i = close;
    } else if (subset && src.startsWith('<!--', i)) {
      const close = src.indexOf('-->', i + 4);
      if (close < 0) return -1;
      i = close + 2;
    } else if (c === '[') subset = true;
    else if (c === ']') subset = false;
    else if (c === '>' && !subset) return i + 1;
  }
  return -1;
}

const localName = (name: string) => name.slice(name.indexOf(':') + 1);

interface OpenElement {
  name: string;
  /** The namespaces it declares itself, by prefix. */
  declares: ReadonlyMap<string, string>;
}

/** Elements inside each other at most: a sitemap has four, with an extension's fields. */
const MAX_NESTING = 32;

/**
 * The namespace of an element's name, declared by itself or by the nearest element around it that
 * does; null for none. An undeclared prefix gets one of its own, which matches nothing.
 */
function namespaceOf(name: string, own: ReadonlyMap<string, string>, around: readonly OpenElement[]): string | null {
  const colon = name.indexOf(':');
  const prefix = colon < 0 ? '' : name.slice(0, colon);
  let uri = own.get(prefix);
  for (let i = around.length - 1; uri === undefined && i >= 0; i--) uri = around[i]!.declares.get(prefix);
  if (uri !== undefined) return uri || null;
  return prefix ? `undeclared:${prefix}` : null;
}

const NOTHING_DECLARED: ReadonlyMap<string, string> = new Map();

/**
 * An XML sitemap. Only the root's own namespace counts, whatever prefix it goes by (`<sm:url>` is a
 * <url> when `sm` is the root's namespace), so the <loc> of an image, video, news or xhtml:link
 * extension is never taken for a page. Any namespace is accepted at the root: old sitemaps use
 * Google's from before sitemaps.org.
 */
function parseXml(src: string, from: number): ParsedSitemap {
  let kind: SitemapKind = 'unknown';
  const entries: SitemapEntry[] = [];
  const fail = (what: string, at: number): ParsedSitemap => {
    const line = src.slice(0, at).split('\n').length;
    return { kind, entries, error: `Not valid XML at line ${line}: ${what}.` };
  };
  const stack: OpenElement[] = [];
  let rootNs: string | null = null;
  let entry: { loc: string | null; lastmod: string | null } | null = null;
  let field: 'loc' | 'lastmod' | null = null;
  let buffer = '';
  let pos = from;

  for (;;) {
    const lt = src.indexOf('<', pos);
    const textEnd = lt < 0 ? src.length : lt;
    if (textEnd > pos) {
      const raw = src.slice(pos, textEnd);
      if (stack.length === 0) {
        if (/\S/.test(raw)) return fail('text outside the root element', pos);
      } else {
        const text = decode(raw);
        if (text === null) return fail('a stray & or an entity XML does not define', pos);
        if (field) buffer += text;
      }
    }
    if (lt < 0) break;
    pos = lt;

    if (src.startsWith('<!--', pos)) {
      const end = src.indexOf('-->', pos + 4);
      if (end < 0) return fail('a comment is not closed', pos);
      pos = end + 3;
      continue;
    }
    if (src.startsWith('<![CDATA[', pos)) {
      const end = src.indexOf(']]>', pos + 9);
      if (stack.length === 0) return fail('CDATA outside the root element', pos);
      if (end < 0) return fail('a CDATA section is not closed', pos);
      if (field) buffer += src.slice(pos + 9, end);
      pos = end + 3;
      continue;
    }
    if (src.startsWith('<?', pos)) {
      const end = src.indexOf('?>', pos + 2);
      if (end < 0) return fail('a processing instruction is not closed', pos);
      pos = end + 2;
      continue;
    }
    if (src.startsWith('<!', pos)) {
      if (stack.length > 0 || src.slice(pos + 2, pos + 9).toUpperCase() !== 'DOCTYPE') return fail('a declaration where XML allows none', pos);
      const end = doctypeEnd(src, pos + 9);
      if (end < 0) return fail('the DOCTYPE is not closed', pos);
      pos = end;
      continue;
    }

    if (src.startsWith('</', pos)) {
      NAME.lastIndex = pos + 2;
      const name = NAME.exec(src)?.[0];
      if (!name) return fail('an end tag without a name', pos);
      let p = pos + 2 + name.length;
      while (p < src.length && isSpace(src.charCodeAt(p))) p++;
      if (src[p] !== '>') return fail(`</${name}> is not closed`, pos);
      const open = stack.pop();
      if (open?.name !== name) return fail(`</${name}> closes ${open ? `<${open.name}>` : 'nothing'}`, pos);
      pos = p + 1;
      if (stack.length === 2 && field) {
        if (entry) entry[field] = buffer.trim();
        field = null;
      } else if (stack.length === 1 && entry) {
        const loc = entry.loc === null ? null : webUrl(entry.loc);
        if (loc) entries.push({ loc, lastmod: entry.lastmod === null ? null : normalizeLastmod(entry.lastmod) });
        entry = null;
      } else if (stack.length === 0) {
        return { kind, entries, error: null };
      }
      continue;
    }

    NAME.lastIndex = pos + 1;
    const name = NAME.exec(src)?.[0];
    if (!name) return fail('a < that starts no tag', pos);
    const depth = stack.length;
    const local = localName(name);
    if (depth === 0) {
      if (local !== 'urlset' && local !== 'sitemapindex') {
        return { kind: 'unknown', entries: [], error: `Not a sitemap: the file is <${name}>, not <urlset> or <sitemapindex>.` };
      }
      kind = local;
    }
    if (depth === MAX_NESTING) return fail('its elements are nested too deeply', pos);
    let declared: Map<string, string> | null = null;
    let p = pos + 1 + name.length;
    for (;;) {
      const before = p;
      while (p < src.length && isSpace(src.charCodeAt(p))) p++;
      if (p >= src.length) return fail(`<${name}> is not closed`, pos);
      if (src[p] === '>' || src.startsWith('/>', p)) break;
      if (p === before) return fail(`<${name}> has an attribute with no space before it`, p);
      ATTRIBUTE.lastIndex = p;
      const attribute = ATTRIBUTE.exec(src);
      if (!attribute) return fail(`<${name}> has a broken attribute`, p);
      const value = decode(attribute[2] ?? attribute[3] ?? '');
      if (value === null) return fail(`<${name}> has a stray & or an entity XML does not define`, p);
      const attrName = attribute[1]!;
      if (attrName === 'xmlns' || attrName.startsWith('xmlns:')) {
        (declared ??= new Map<string, string>()).set(attrName === 'xmlns' ? '' : attrName.slice(6), value);
      }
      p = ATTRIBUTE.lastIndex;
    }
    const declares = declared ?? NOTHING_DECLARED;
    const selfClosing = src[p] === '/';
    pos = p + (selfClosing ? 2 : 1);
    const ns = namespaceOf(name, declares, stack);
    if (depth === 0) {
      if (selfClosing) return { kind, entries, error: null };
      rootNs = ns;
    } else if (depth === 1 && ns === rootNs && local === (kind === 'urlset' ? 'url' : 'sitemap')) {
      if (!selfClosing) entry = { loc: null, lastmod: null };
    } else if (depth === 2 && entry && ns === rootNs && (local === 'loc' || local === 'lastmod') && entry[local] === null && !selfClosing) {
      field = local;
      buffer = '';
    }
    if (!selfClosing) stack.push({ name, declares });
  }
  const open = stack[stack.length - 1];
  return fail(open ? `the file ends inside <${open.name}>` : 'there is no root element', src.length);
}

/** A text sitemap: each line that is a full http or https URL is a page. Other lines are skipped. */
function parseText(body: string, cut: boolean): ParsedSitemap {
  const entries: SitemapEntry[] = [];
  const lines = body.split(/\r\n|\r|\n/);
  // A line cut short may still be an address, of a page there is none of.
  if (cut) lines.pop();
  for (const line of lines) {
    const loc = webUrl(line.trim());
    if (loc) entries.push({ loc, lastmod: null });
  }
  if (entries.length === 0) return { kind: 'unknown', entries, error: 'Not a sitemap: neither XML nor a list of URLs.' };
  return { kind: 'urlset', entries, error: null };
}

/**
 * A sitemap's pages, or an index's sitemaps. XML when it starts with `<` (after a BOM and spaces),
 * otherwise a text sitemap. Each <loc> and <lastmod> is trimmed; a <loc> that is not a full http or
 * https URL is skipped, and a lastmod that is not a W3C Datetime is null. An RSS or Atom feed, an HTML
 * page or an empty file is `unknown`, with the reason in `error`. `cut`: only the file's start is here.
 */
export function parseSitemap(text: string, cut = false): ParsedSitemap {
  const body = text.replace(/^\uFEFF/, '');
  const start = body.search(/\S/);
  if (start < 0) return { kind: 'unknown', entries: [], error: 'The file is empty.' };
  return body[start] === '<' ? parseXml(body, start) : parseText(body, cut);
}

// ------------------------------------------------------------ reading a site's sitemaps

interface Fetched {
  /** Where the last request went: the URL asked for, or a redirect's target. */
  url: string;
  status: number | null;
  body: Buffer | null;
  /** The body stops at the fetcher's cap: there is more. */
  cut: boolean;
  error: string | null;
  /** The sitemap it redirects to instead, which is listed itself or was fetched for another file. */
  leadsTo: string | null;
  /** It may answer the next time: there was no answer, or an error that does not say the file is not there. */
  later: boolean;
}

/**
 * One file, following at most three redirects, each only where `allowed` lets it go, and never to a sitemap that is
 * `listed` itself or was `requested` before.
 */
async function fetchFile(url: string, get: SitemapGet, allowed: (url: string) => boolean, requested: Set<string>, listed: ReadonlySet<string> = new Set()): Promise<Fetched> {
  let current = url;
  const hops = new Set<string>();
  for (let hop = 0; ; hop++) {
    hops.add(current);
    requested.add(current);
    let answer: Awaited<ReturnType<SitemapGet>>;
    try {
      answer = await get(current);
    } catch (err) {
      // Refused by a switch-off: it says nothing of the file.
      if (err instanceof ModuleOffError) throw err;
      return { url: current, status: null, body: null, cut: false, error: message(err), leadsTo: null, later: true };
    }
    const { status } = answer;
    if (status >= 200 && status < 300) return { url: current, status, body: answer.body, cut: answer.truncated ?? false, error: null, leadsTo: null, later: false };
    if (status < 300 || status >= 400) return { url: current, status, body: null, cut: false, error: `The server answered HTTP ${status}.`, leadsTo: null, later: !notThere(status) };
    const redirect = (error: string, leadsTo: string | null = null): Fetched => ({ url: current, status, body: null, cut: false, error, leadsTo, later: false });
    if (hop === MAX_REDIRECTS) return redirect(`Redirects more than ${MAX_REDIRECTS} times.`);
    if (!answer.location) return redirect(`HTTP ${status} without saying where to.`);
    let next: string | null;
    try {
      next = fileUrl(new URL(answer.location, current).href);
    } catch {
      next = null;
    }
    if (!next) return redirect(`Redirects to ${answer.location}, which is not an http or https address.`);
    if (!allowed(next)) return redirect(`Redirects to ${next}, which the panel may not fetch.`);
    if (hops.has(next)) return redirect(`Redirects back to ${next}.`);
    if (requested.has(next) || listed.has(next)) return redirect(`Redirects to ${next}, another of the sitemaps.`, next);
    current = next;
  }
}

/** A body as text: gzip unpacked (it starts 1f 8b), and nothing over `maxBytes`, packed or not (`over`). */
function bodyText(body: Buffer, maxBytes: number): { text: string } | { error: string; over: boolean } {
  let data = body;
  if (data.length >= 2 && data[0] === 0x1f && data[1] === 0x8b) {
    try {
      // zlib stops at the first block past the cap: a small file that unpacks a thousandfold never fills memory.
      data = zlib.gunzipSync(data, { maxOutputLength: Math.max(1, maxBytes) });
    } catch (err) {
      const over = (err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE';
      return { error: over ? `Larger than ${size(maxBytes)} unpacked.` : `Gzip that does not unpack: ${message(err)}`, over };
    }
  } else if (data.length > maxBytes) {
    return { error: `Larger than ${size(maxBytes)}.`, over: true };
  }
  return { text: data.toString('utf8') };
}

/**
 * Read a site's sitemaps from `starts`: breadth-first through the indexes, at most MAX_DEPTH deep,
 * never fetching a URL twice, every URL fetched one `allowed` takes. One file failing is recorded in
 * `files` and `errors`, and the rest are still read. A file with an error may still give the pages
 * before it, so `urls` is not the whole list when `errors` has anything, nor when `truncated`.
 */
export async function readSitemaps(starts: string[], get: SitemapGet, opts: ReadOptions = {}): Promise<SitemapRead> {
  const allowed = opts.allowed ?? (() => true);
  const maxFiles = opts.maxFiles ?? SITEMAP_LIMITS.maxFiles;
  const maxUrlsPerFile = opts.maxUrlsPerFile ?? SITEMAP_LIMITS.maxUrlsPerFile;
  const maxBytes = opts.maxBytes ?? SITEMAP_LIMITS.maxBytes;
  const maxUrls = opts.maxUrls ?? SITEMAP_LIMITS.maxUrls;
  const read: SitemapRead = { files: [], urls: [], truncated: false, errors: [] };
  const pages = new Map<string, SitemapRead['urls'][number]>();
  const queue: { url: string; via: string | null; depth: number; lastmod: string | null }[] = [];
  const queued = new Set<string>();
  const requested = new Set<string>();
  const aliases = new Map<string, string>();
  /** Where one leads in the end. Not to itself: two that lead to each other are not there. */
  const endOf = (url: string): string => (aliases.has(url) ? endOf(aliases.get(url)!) : url);
  const record = (file: SitemapFile) => {
    read.files.push(file);
    if (file.error) read.errors.push(`${file.url}: ${file.error}`);
  };
  const enqueue = (raw: string, via: string | null, depth: number, lastmod: string | null) => {
    const url = fileUrl(raw);
    if (!url) return record({ url: raw, via, alias: false, kind: 'unknown', status: null, urls: 0, lastmod, error: 'Not an http or https address.', later: false, skipped: false });
    if (queued.has(url)) return;
    queued.add(url);
    queue.push({ url, via, depth, lastmod });
  };
  for (const start of starts) enqueue(start, null, 0, null);

  let fetched = 0;
  for (let i = 0; i < queue.length; i++) {
    const item = queue[i]!;
    const file: SitemapFile = { url: item.url, via: item.via, alias: false, kind: 'unknown', status: null, urls: 0, lastmod: item.lastmod, error: null, later: false, skipped: false };
    // The target of an earlier file's redirect: read already, as that file.
    if (requested.has(item.url)) continue;
    if (!allowed(item.url)) {
      record({ ...file, error: 'Not fetched: the panel may not fetch this address.' });
      continue;
    }
    if (item.lastmod !== null && opts.seen?.get(item.url) === item.lastmod) {
      record({ ...file, skipped: true });
      continue;
    }
    if (fetched >= maxFiles) {
      read.truncated = true;
      read.errors.push(`Stopped after ${count(maxFiles)} files: ${count(queue.length - i)} more were not read.`);
      break;
    }
    fetched++;

    const answer = await fetchFile(item.url, get, allowed, requested, queued);
    file.status = answer.status;
    // robots.txt may name one by two addresses. In an index it is one of its own that is missing.
    if (answer.leadsTo && item.via === null && endOf(answer.leadsTo) !== item.url) {
      aliases.set(item.url, answer.leadsTo);
      record({ ...file, alias: true });
      continue;
    }
    if (!answer.body) {
      record({ ...file, error: answer.error, later: answer.later });
      continue;
    }
    const body = bodyText(answer.body, maxBytes);
    const startOnly = answer.cut ? `Larger than ${size(answer.body.length)}: only its start was read.` : null;
    if ('error' in body) {
      const over = body.over || startOnly !== null;
      if (over) read.truncated = true;
      record({ ...file, error: startOnly ?? body.error, later: !over });
      continue;
    }
    const parsed = parseSitemap(body.text, answer.cut);
    file.kind = parsed.kind;
    file.urls = parsed.entries.length;
    // Cut in the middle, an XML file is broken where it stops: that it is too large is the news.
    file.error = startOnly ?? parsed.error;
    // A page that says the site is busy, or a file that was being written.
    file.later = !startOnly && parsed.error !== null;
    if (startOnly) read.truncated = true;
    let entries = parsed.entries;
    if (entries.length > maxUrlsPerFile) {
      entries = entries.slice(0, maxUrlsPerFile);
      read.truncated = true;
      file.error ??= `Lists more than ${count(maxUrlsPerFile)} URLs: the first ${count(maxUrlsPerFile)} were read.`;
    }

    let full = false;
    if (parsed.kind === 'sitemapindex') {
      if (item.depth < MAX_DEPTH) {
        for (const e of entries) enqueue(e.loc, item.url, item.depth + 1, e.lastmod);
      } else if (entries.length > 0) {
        read.truncated = true;
        file.error ??= `An index inside ${MAX_DEPTH} other indexes: the sitemaps it lists were not read.`;
      }
    } else if (parsed.kind === 'urlset') {
      for (const e of entries) {
        const had = pages.get(e.loc);
        if (had) {
          if (later(e.lastmod, had.lastmod)) had.lastmod = e.lastmod;
          if (had.sitemaps.at(-1) !== item.url) had.sitemaps.push(item.url);
        } else if (pages.size >= maxUrls) {
          full = true;
          break;
        } else {
          pages.set(e.loc, { ...e, sitemaps: [item.url] });
        }
      }
    }
    record(file);
    if (full) {
      read.truncated = true;
      read.errors.push(`Stopped at ${count(maxUrls)} pages, in ${item.url}: the rest were not read.`);
      break;
    }
  }
  read.urls = [...pages.values()];
  return read;
}

/**
 * Where a site's sitemaps may be: the robots.txt's Sitemap lines (http and https only), and the usual
 * addresses under `origin` (scheme and host; a path, as of a site in a folder, is kept).
 */
export function sitemapCandidates(origin: string, robots: RobotsTxt | null): { fromRobots: string[]; defaults: string[] } {
  const base = origin.replace(/\/+$/, '');
  const fromRobots = [...new Set((robots?.sitemaps ?? []).map(fileUrl).filter((url): url is string => url !== null))];
  return { fromRobots, defaults: DEFAULT_PATHS.map((path) => `${base}${path}`) };
}

/** Whether an answer says that there is no such file. Any other one, or none, only says it cannot be had now. */
export const notThere = (status: number | null): boolean => status === 404 || status === 410;

export interface FoundSitemaps {
  /** Where to start reading; [] when there are none. */
  starts: string[];
  /** The usual addresses asked before that which did not answer: a sitemap may be there all the same. */
  unanswered: { url: string; error: string }[];
  /**
   * One asked before that answered with something else, such as a page. A site shows its "coming soon"
   * page for every address, but some sites also show a page for an address that is not there.
   */
  other: boolean;
}

/**
 * A site's sitemaps: every one its robots.txt names when it names any; otherwise the first usual
 * address that answers 200 with a sitemap (after redirects, to the address it ended at).
 */
export async function findSitemaps(
  origin: string,
  robots: RobotsTxt | null,
  get: SitemapGet,
  opts: Pick<ReadOptions, 'allowed' | 'maxBytes'> = {},
): Promise<FoundSitemaps> {
  const { fromRobots, defaults } = sitemapCandidates(origin, robots);
  if (fromRobots.length > 0) return { starts: fromRobots, unanswered: [], other: false };
  const allowed = opts.allowed ?? (() => true);
  const unanswered: FoundSitemaps['unanswered'] = [];
  let other = false;
  for (const url of defaults) {
    if (!allowed(url)) continue;
    const answer = await fetchFile(url, get, allowed, new Set());
    if (answer.body) {
      const body = bodyText(answer.body, opts.maxBytes ?? SITEMAP_LIMITS.maxBytes);
      if (answer.status === 200 && 'text' in body && parseSitemap(body.text).kind !== 'unknown') return { starts: [answer.url], unanswered, other };
      other = true;
    } else if (!notThere(answer.status)) {
      unanswered.push({ url: answer.url, error: answer.error ?? 'No answer.' });
    }
  }
  return { starts: [], unanswered, other };
}

/**
 * What changed between two reads of a site's pages (loc -> lastmod). Changed: the lastmod moved later,
 * or there is one now where there was none. A page listed twice counts once, with its newest lastmod.
 */
export function diffPages(previous: Map<string, string | null>, current: SitemapEntry[]): { added: string[]; changed: string[]; removed: string[] } {
  const now = new Map<string, string | null>();
  for (const e of current) {
    if (!now.has(e.loc) || later(e.lastmod, now.get(e.loc) ?? null)) now.set(e.loc, e.lastmod);
  }
  const added: string[] = [];
  const changed: string[] = [];
  for (const [loc, lastmod] of now) {
    if (!previous.has(loc)) added.push(loc);
    else if (later(lastmod, previous.get(loc) ?? null)) changed.push(loc);
  }
  const removed = [...previous.keys()].filter((loc) => !now.has(loc));
  return { added, changed, removed };
}

/**
 * How much of a sitemap was read: all of it, what comes before a mistake in it or a limit, or nothing. An empty one
 * may be so for a moment: it counts as read when it is empty twice in a row.
 */
export type HowRead = 'whole' | 'part' | 'nothing' | 'empty';

/**
 * How much of each of a site's sitemaps was read since some time, by its address. WHERE stands for what says where
 * they are: robots.txt, and the usual addresses when that names none ('part' once robots.txt named some). An empty
 * map: all of them were read whole, and one that turns up is new.
 */
export type ReadsSince = ReadonlyMap<string, HowRead>;

const WHERE = '';

/** Before the first read. */
export const NOTHING_READ: ReadsSince = new Map([[WHERE, 'nothing']]);

/**
 * In which of the sitemaps just read a page that is new or changed may have been so before that time: those read
 * for the first time since, and those with a mistake that is gone now, with what comes after it. Only a page's date
 * tells there (`byDate`). `named`: robots.txt names those it starts with. `reads`: what to go by the next time.
 */
export function readsSince(before: ReadsSince, files: SitemapFile[], named: boolean): { byDate: Set<string>; reads: Map<string, HowRead> } {
  const byDate = new Set<string>();
  // With those not listed now: robots.txt may name others for a while, or an index leave some out.
  const reads = new Map(before);
  const where = before.get(WHERE) ?? 'whole';
  // That says nothing of the usual addresses: what turns up there may have been there all along.
  if (named && where === 'nothing') reads.set(WHERE, 'part');
  for (const f of files) {
    const isNew = f.via === null ? where === 'whole' || (where === 'part' && named) : !byDate.has(f.via);
    const was = before.get(f.url) ?? (isNew ? 'whole' : 'nothing');
    const now = f.urls > 0 ? (f.error ? 'part' : 'whole') : f.error || f.alias ? 'nothing' : was === 'empty' ? 'whole' : 'empty';
    const unread = was === 'nothing' || was === 'empty';
    // One whose mistake stays is read as far as before: what is new in that part is news.
    if (unread || (was === 'part' && now === 'whole')) byDate.add(f.url);
    reads.set(f.url, unread || now === 'whole' ? now : was);
  }
  return { byDate, reads };
}

/** A host name as `new URL()` writes it: lower case, punycode, without a final dot. */
function hostKey(host: string): string {
  const h = host.trim().toLowerCase().replace(/\.$/, '');
  try {
    return new URL(`http://${h}`).hostname;
  } catch {
    return h;
  }
}

/**
 * The pages a sitemap lists that are not the site's: those on other hosts, counted per host, most
 * first; and those on the site's hosts over the other scheme (http on an https site, say).
 */
export function offSiteUrls(
  urls: SitemapEntry[],
  siteHosts: string[],
  scheme: 'http' | 'https',
): { otherHosts: { host: string; count: number }[]; wrongScheme: number } {
  const own = new Set(siteHosts.map(hostKey));
  const other = new Map<string, number>();
  let wrongScheme = 0;
  for (const { loc } of urls) {
    let url: URL;
    try {
      url = new URL(loc);
    } catch {
      continue;
    }
    const host = hostKey(url.hostname);
    if (!own.has(host)) other.set(host, (other.get(host) ?? 0) + 1);
    else if (url.protocol !== `${scheme}:`) wrongScheme++;
  }
  const otherHosts = [...other].map(([host, n]) => ({ host, count: n })).sort((a, b) => b.count - a.count || a.host.localeCompare(b.host));
  return { otherHosts, wrongScheme };
}
