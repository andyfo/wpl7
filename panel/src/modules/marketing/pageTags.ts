// @docs marketing/checks
/**
 * What a page says of itself in its <title>, <meta> and <link> tags, and in its X-Robots-Tag header.
 *
 * The page is read tag by tag, by the rules browsers have for it: nothing in a comment, a script or an
 * attribute's value is taken for a tag, and a name counts only as a whole (`og:image:width` is not
 * `og:image`). Each character is read once, so no page takes long, however it is written.
 *
 * Sources, checked 2026-12-24:
 * - The HTML Standard's tokenization (https://html.spec.whatwg.org/multipage/parsing.html#tokenization):
 *   where comments, tags and attributes end, and that the first of two attributes of one name counts.
 * - Google's robots meta tag specification, updated 2026-03-24
 *   (https://developers.google.com/search/docs/crawling-indexing/robots-meta-tag): `none` is noindex and
 *   nofollow; names and rules in any case; the tag counts in the <body> too; googlebot-news is a crawler
 *   of its own; an X-Robots-Tag header may name the crawler its rules are for, else they are for all.
 * - The Open Graph protocol (https://ogp.me): og:image:url is the same as og:image.
 */

type Attributes = ReadonlyMap<string, string>;

export interface PageTags {
  /** The page's title, its spaces collapsed; null without one, or with an empty one. */
  title: string | null;
  /** In the page's order; names in lower case, values with their character references replaced. */
  metas: Attributes[];
  links: Attributes[];
}

// ------------------------------------------------------------ reading a page

const LETTER = /[a-z]/i;
const TAG_NAME = /[^\t\n\f\r />]*/y;
/** Between two attributes. */
const BETWEEN = /[\t\n\f\r /]*/y;
/** An attribute's name may start with `=`, and holds none after that. */
const ATTRIBUTE_NAME = /[^\t\n\f\r />][^\t\n\f\r />=]*/y;
const SPACES = /[\t\n\f\r ]*/y;
const UNQUOTED = /[^\t\n\f\r >]*/y;
const COMMENT_END = /--!?>/g;

/** Elements that hold text only, up to their end tag: a tag in it is none. */
const TEXT_END = new Map(['title', 'textarea', 'script', 'style', 'xmp', 'iframe', 'noembed', 'noframes'].map((name) => [name, new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, 'gi')]));

/** What `pattern`, which is sticky, matches at `at`. */
function take(pattern: RegExp, text: string, at: number): string {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0] ?? '';
}

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Text with its character references replaced: those by number, and the few by name that titles and addresses hold. */
function decode(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(?:#x([0-9a-f]+)|#([0-9]+)|(amp|lt|gt|quot|apos|nbsp));/gi, (_all, hex?: string, decimal?: string, name?: string) => {
    if (name) return NAMED[name.toLowerCase()]!;
    const n = hex ? parseInt(hex, 16) : parseInt(decimal!, 10);
    return n === 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff) ? '\uFFFD' : String.fromCodePoint(n);
  });
}

interface Tag {
  name: string;
  attributes: Attributes;
  /** It ends in `/>`. */
  selfClosing: boolean;
  /** Where the page goes on after it. */
  end: number;
}

/** The tag whose name starts at `at`; null when the page ends in it. */
function readTag(html: string, at: number): Tag | null {
  const name = take(TAG_NAME, html, at);
  const attributes = new Map<string, string>();
  for (let p = at + name.length; ; ) {
    const between = take(BETWEEN, html, p);
    p += between.length;
    if (p >= html.length) return null;
    if (html[p] === '>') return { name: name.toLowerCase(), attributes, selfClosing: between.endsWith('/'), end: p + 1 };
    const key = take(ATTRIBUTE_NAME, html, p);
    p += key.length;
    let value = '';
    const next = p + take(SPACES, html, p).length;
    if (html[next] === '=') {
      p = next + 1 + take(SPACES, html, next + 1).length;
      const quote = html[p];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, p + 1);
        if (close < 0) return null;
        value = html.slice(p + 1, close);
        p = close + 1;
      } else {
        value = take(UNQUOTED, html, p);
        p += value.length;
      }
    }
    if (!attributes.has(key.toLowerCase())) attributes.set(key.toLowerCase(), decode(value));
  }
}

/** Where a comment ends whose text starts at `from`: at the page's end when nothing closes it. */
function commentEnd(html: string, from: number): number {
  if (html[from] === '>') return from + 1;
  if (html.startsWith('->', from)) return from + 2;
  COMMENT_END.lastIndex = from;
  return COMMENT_END.exec(html) ? COMMENT_END.lastIndex : html.length;
}

export function readTags(html: string): PageTags {
  const metas: Attributes[] = [];
  const links: Attributes[] = [];
  let title: string | null = null;
  /** How many <svg> are open: a <title> in one is the drawing's. */
  let drawings = 0;
  const found = (): PageTags => ({ title: title || null, metas, links });
  for (let pos = 0; ; ) {
    const lt = html.indexOf('<', pos);
    if (lt < 0) return found();
    const closing = html[lt + 1] === '/';
    const start = lt + (closing ? 2 : 1);
    if (html.startsWith('<!--', lt)) {
      pos = commentEnd(html, lt + 4);
    } else if (LETTER.test(html[start] ?? '')) {
      const tag = readTag(html, start);
      if (!tag) return found();
      pos = tag.end;
      if (closing) {
        if (tag.name === 'svg' && drawings > 0) drawings--;
        continue;
      }
      if (tag.name === 'meta') metas.push(tag.attributes);
      else if (tag.name === 'link') links.push(tag.attributes);
      else if (tag.name === 'svg' && !tag.selfClosing) drawings++;
      const textEnd = TEXT_END.get(tag.name);
      // Only in a drawing does "/>" close an element that holds text.
      if (!textEnd || (drawings > 0 && tag.selfClosing)) continue;
      textEnd.lastIndex = pos;
      const end = textEnd.exec(html);
      if (!end) return found();
      if (tag.name === 'title' && drawings === 0) title ??= decode(html.slice(pos, end.index)).replace(/\s+/g, ' ').trim();
      pos = end.index;
    } else if (closing || html[start] === '!' || html[start] === '?') {
      // A doctype, a processing instruction, or the end of nothing.
      const end = html.indexOf('>', start);
      if (end < 0) return found();
      pos = end + 1;
    } else {
      pos = lt + 1;
    }
  }
}

// ------------------------------------------------------------ what its tags say

const words = (text: string | undefined) => (text ?? '').toLowerCase().split(/[\s,;]+/);

/** What the first <meta> of exactly this name or property says; one that says nothing is passed over. */
export function metaContent(tags: PageTags, key: 'name' | 'property', value: string): string | null {
  for (const meta of tags.metas) {
    const content = words(meta.get(key)).includes(value) ? meta.get('content')?.trim() : null;
    if (content) return content;
  }
  return null;
}

/** The address the page names as its canonical one, as it writes it. */
export function canonicalOf(tags: PageTags): string | null {
  for (const link of tags.links) {
    const href = words(link.get('rel')).includes('canonical') ? link.get('href')?.trim() : null;
    if (href) return href;
  }
  return null;
}

/** Who a rule has to be for to count: every crawler, or one of the search engines the panel sends pages to. */
const FOR = ['robots', 'googlebot', 'bingbot'];
/** Rules with a value, which an X-Robots-Tag header writes as it writes a crawler: a name and a colon. */
const WITH_VALUE = ['max-snippet', 'max-image-preview', 'max-video-preview', 'unavailable_after'];

/** Whether robots rules keep a page out of the results: `noindex`, or `none`, which is noindex and nofollow. */
function keepsOut(rules: string | undefined): boolean {
  // The "none" of "max-image-preview: none" is that rule's value.
  return words(rules).some((word, i, all) => word === 'noindex' || (word === 'none' && !all[i - 1]?.endsWith(':')));
}

/** Whether a robots <meta> of the page keeps it out of the search results. */
export const metaNoindex = (tags: PageTags): boolean => tags.metas.some((meta) => FOR.includes((meta.get('name') ?? '').trim().toLowerCase()) && keepsOut(meta.get('content')));

/** Whether an X-Robots-Tag header does; more than one of them are a line each (guardedFetch.ts). */
export function headerNoindex(header: string | undefined): boolean {
  return (header ?? '').split('\n').some((line) => {
    let counts = true;
    return line.split(',').some((part) => {
      const crawler = /^\s*([\w-]+)\s*:/.exec(part);
      if (!crawler || WITH_VALUE.includes(crawler[1]!.toLowerCase())) return counts && keepsOut(part);
      // Its rules go on up to the next crawler named: "googlebot: nofollow, otherbot: noindex, nofollow".
      counts = FOR.includes(crawler[1]!.toLowerCase());
      return counts && keepsOut(part.slice(crawler[0].length));
    });
  });
}
