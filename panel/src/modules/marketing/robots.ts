/**
 * robots.txt as crawlers read it: the file parsed, the group a crawler obeys, whether it may fetch a
 * path, what the status of the file's fetch means, the crawlers the Marketing pages name, and the
 * lines that keep a site out of AI training, which the panel shows for copying and never writes.
 *
 * Sources, checked 2026-12-21:
 * - RFC 9309, the Robots Exclusion Protocol (https://www.rfc-editor.org/rfc/rfc9309): groups and how
 *   groups for one crawler combine (2.2.1); the longest match, allow winning a tie, percent-encoding
 *   and the implicitly allowed /robots.txt (2.2.2); `*` and `$` (2.2.3); a Sitemap line ends no
 *   group (2.2.4); 4xx and 5xx (2.3.1); the 500 KiB parsing floor (2.5); the examples in 5.
 * - Google's "How Google interprets the robots.txt specification", updated 2026-12-04
 *   (https://developers.google.com/search/docs/crawling-indexing/robots/robots_txt): what each
 *   status means (a redirect past five hops is a 404, 429 is a 5xx), the BOM and CR, CRLF or LF,
 *   `googlebot/1.2` and `googlebot*` meaning `googlebot`, rules without a path ignored, and the
 *   tables of path matches and rule precedence the tests repeat.
 * - draft-kelley-aipref-training-preference-signal-00, 2026-10-30
 *   (https://datatracker.ietf.org/doc/html/draft-kelley-aipref-training-preference-signal): the
 *   `__usage_ai-training` policy token, which a `User-agent: *` group never matches (4.2).
 * - Apple's "About Applebot", published 2026-09-04 (https://support.apple.com/en-us/119829):
 *   Applebot obeys Googlebot's group when no group names Applebot.
 */

// @docs marketing/checks, marketing/site
/** RFC 9309 2.5: a crawler parses at least this much of the file. Google parses this much and ignores the rest. */
export const ROBOTS_MAX_BYTES = 500 * 1024;

export interface RobotsRule {
  allow: boolean;
  /** As the file has it, without its comment and spaces. '' for a rule without a path, which matches nothing. */
  path: string;
}

export interface RobotsGroup {
  /** The product tokens of its user-agent lines, lowercased; '*' for the group of every crawler without one. */
  agents: string[];
  rules: RobotsRule[];
}

export interface RobotsTxt {
  groups: RobotsGroup[];
  /** The absolute URLs of its Sitemap lines, wherever they are: a Sitemap line belongs to no group. */
  sitemaps: string[];
}

export interface CrawlerInfo {
  /** The product token robots.txt names it by. */
  token: string;
  company: string;
  /**
   * search: a search engine's index. ai-search: the pages an AI assistant cites in its answers.
   * training: material for training AI models. user: fetched when a person asks an assistant for a
   * page, which robots.txt may not govern: listed, not judged.
   */
  purpose: 'search' | 'ai-search' | 'training' | 'user';
  /** A robots.txt token only: no crawler sends it, so it is never a user agent seen in logs. */
  tokenOnly?: boolean;
  /** The token whose group the crawler obeys when no group names its own. */
  fallback?: string;
}

export const CRAWLERS: CrawlerInfo[] = [
  { token: 'Googlebot', company: 'Google', purpose: 'search' },
  { token: 'bingbot', company: 'Microsoft', purpose: 'search' },
  // "If robots instructions don't mention Applebot but mention Googlebot, the Apple robot will follow
  // Googlebot instructions" (About Applebot).
  { token: 'Applebot', company: 'Apple', purpose: 'search', fallback: 'Googlebot' },
  { token: 'DuckDuckBot', company: 'DuckDuckGo', purpose: 'search' },

  { token: 'OAI-SearchBot', company: 'OpenAI', purpose: 'ai-search' },
  { token: 'Claude-SearchBot', company: 'Anthropic', purpose: 'ai-search' },
  { token: 'PerplexityBot', company: 'Perplexity', purpose: 'ai-search' },
  { token: 'DuckAssistBot', company: 'DuckDuckGo', purpose: 'ai-search' },
  { token: 'meta-webindexer', company: 'Meta', purpose: 'ai-search' },
  { token: 'Amzn-SearchBot', company: 'Amazon', purpose: 'ai-search' },
  { token: 'MistralAI-Index', company: 'Mistral', purpose: 'ai-search' },

  { token: 'GPTBot', company: 'OpenAI', purpose: 'training' },
  { token: 'ClaudeBot', company: 'Anthropic', purpose: 'training' },
  // Google and Apple crawl with Googlebot and Applebot, and read these tokens to decide whether what
  // was crawled may train their models.
  { token: 'Google-Extended', company: 'Google', purpose: 'training', tokenOnly: true },
  { token: 'Applebot-Extended', company: 'Apple', purpose: 'training', tokenOnly: true },
  { token: 'CCBot', company: 'Common Crawl', purpose: 'training' },
  { token: 'meta-externalagent', company: 'Meta', purpose: 'training' },
  { token: 'MistralAI-Training', company: 'Mistral', purpose: 'training' },
  // The IETF aipref draft's policy token, for every company that trains AI models: Anthropic honours
  // it now, Bing from 2027-02-01, Google in 2027 (as announced on 2026-10-30). Only a group that names
  // it counts: a `*` group says nothing about training (groupFor).
  { token: '__usage_ai-training', company: 'Any AI company', purpose: 'training', tokenOnly: true },

  { token: 'ChatGPT-User', company: 'OpenAI', purpose: 'user' },
  { token: 'Claude-User', company: 'Anthropic', purpose: 'user' },
  { token: 'Perplexity-User', company: 'Perplexity', purpose: 'user' },
  { token: 'meta-externalfetcher', company: 'Meta', purpose: 'user' },
  { token: 'Amzn-User', company: 'Amazon', purpose: 'user' },
  { token: 'MistralAI-User', company: 'Mistral', purpose: 'user' },
];

/**
 * The lines that keep a site out of AI training: the aipref token for the companies that read it,
 * and the training crawlers by name for the rest. Search and AI search crawlers stay allowed.
 */
export const AI_TRAINING_LINES: readonly string[] = [
  'User-agent: __usage_ai-training',
  'Disallow: /',
  '',
  'User-agent: GPTBot',
  'User-agent: ClaudeBot',
  'User-agent: Google-Extended',
  'User-agent: Applebot-Extended',
  'User-agent: CCBot',
  'User-agent: meta-externalagent',
  'User-agent: MistralAI-Training',
  'Disallow: /',
];

// ------------------------------------------------------------ parsing

const LINE_BREAK = /\r\n|\r|\n/;

/** A line's field, lowercased, and its value, without the comment and the spaces around both; null without a colon. */
function fieldOf(line: string): { key: string; value: string } | null {
  const hash = line.indexOf('#');
  const text = hash < 0 ? line : line.slice(0, hash);
  const colon = text.indexOf(':');
  if (colon < 0) return null;
  return { key: text.slice(0, colon).trim().toLowerCase(), value: text.slice(colon + 1).trim() };
}

/**
 * The product token of a user-agent value, lowercased: its leading letters, `_` and `-`, which are
 * all a token may have (RFC 9309 2.2.1). So `googlebot/1.2` and `googlebot*` are `googlebot`, as
 * Google reads them. A `*` alone, or before a space, is the group for every crawler.
 */
function productToken(value: string): string | null {
  if (/^\*(\s|$)/.test(value)) return '*';
  return /^[A-Za-z_-]+/.exec(value)?.[0].toLowerCase() ?? null;
}

/**
 * The part of the file a crawler parses: its first 500 KiB. A line the limit cuts in two is left out
 * too, since half a path is a different rule.
 */
function withinLimit(text: string): string {
  if (Buffer.byteLength(text, 'utf8') <= ROBOTS_MAX_BYTES) return text;
  const bytes = Buffer.from(text.slice(0, ROBOTS_MAX_BYTES + 1), 'utf8');
  const cut = bytes.subarray(0, ROBOTS_MAX_BYTES);
  const next = bytes[ROBOTS_MAX_BYTES];
  if (next === 0x0a || next === 0x0d) return cut.toString('utf8');
  return cut.subarray(0, Math.max(cut.lastIndexOf(0x0a), cut.lastIndexOf(0x0d)) + 1).toString('utf8');
}

/** An absolute URL as `new URL()` writes it, or null. */
function absoluteUrl(value: string): string | null {
  try {
    return new URL(value).href;
  } catch {
    return null;
  }
}

/**
 * A robots.txt as RFC 9309 reads it. A group is one or more user-agent lines and the rules after
 * them; a user-agent line after a rule starts the next group. Blank lines, comments, Sitemap lines
 * and fields nobody knows (crawl-delay, say) end nothing and are skipped, as Google does. A rule
 * before the first user-agent line belongs to no crawler, and is dropped.
 */
export function parseRobots(text: string): RobotsTxt {
  const groups: { agents: Set<string>; rules: RobotsRule[] }[] = [];
  const sitemaps = new Set<string>();
  let group: (typeof groups)[number] | null = null;
  let ruled = false;
  for (const line of withinLimit(text.replace(/^\uFEFF/, '')).split(LINE_BREAK)) {
    const field = fieldOf(line);
    if (!field) continue;
    switch (field.key) {
      case 'user-agent': {
        if (!group || ruled) {
          group = { agents: new Set(), rules: [] };
          groups.push(group);
          ruled = false;
        }
        const token = productToken(field.value);
        if (token) group.agents.add(token);
        break;
      }
      case 'allow':
      case 'disallow':
        if (!group) break;
        group.rules.push({ allow: field.key === 'allow', path: field.value });
        ruled = true;
        break;
      case 'sitemap': {
        const url = absoluteUrl(field.value);
        if (url) sitemaps.add(url);
        break;
      }
    }
  }
  return { groups: groups.map((g) => ({ agents: [...g.agents], rules: g.rules })), sitemaps: [...sitemaps] };
}

// ------------------------------------------------------------ which group, which rule

/** The draft's tokens say what content may be used for, and the `*` group says nothing about that. */
const isPolicyToken = (token: string) => token.toLowerCase().startsWith('__usage_');

/** The rules of every group naming the token, combined (RFC 9309 2.2.1); null when none does. */
function namedGroups(robots: RobotsTxt, token: string): RobotsRule[] | null {
  const want = token.toLowerCase();
  const groups = robots.groups.filter((g) => g.agents.includes(want));
  return groups.length > 0 ? groups.flatMap((g) => g.rules) : null;
}

/**
 * The rules a crawler obeys: those of every group naming its product token, combined, whatever case
 * either is written in; with none, those of the `*` groups; with neither, null, and nothing is
 * forbidden. A group that names it and has no rules still counts: the crawler may fetch everything,
 * whatever the `*` group says. Two departures from the RFC, each documented by the party it
 * concerns: Applebot takes Googlebot's group before the `*` one, and the aipref policy token
 * (`__usage_ai-training`) never takes the `*` group.
 */
export function groupFor(robots: RobotsTxt, token: string): RobotsRule[] | null {
  const own = namedGroups(robots, token);
  if (own) return own;
  const fallback = CRAWLERS.find((c) => c.token.toLowerCase() === token.toLowerCase())?.fallback;
  const borrowed = fallback ? namedGroups(robots, fallback) : null;
  if (borrowed) return borrowed;
  return isPolicyToken(token) ? null : namedGroups(robots, '*');
}

const HEX = '0123456789ABCDEF';
const escaped = (b: number) => `%${HEX[b >> 4]}${HEX[b & 15]}`;
const isHexDigit = (b: number | undefined) =>
  b !== undefined && ((b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x46) || (b >= 0x61 && b <= 0x66));
/** RFC 3986's unreserved characters: the percent-encoded form of one means the character itself. */
const isUnreserved = (b: number) =>
  (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) || (b >= 0x30 && b <= 0x39) || b === 0x2d || b === 0x2e || b === 0x5f || b === 0x7e;
/** ASCII a URI never carries as itself: these are always encoded on both sides. */
const NOT_IN_URI = new Set([...'"<>\\^`{|}'].map((c) => c.charCodeAt(0)));

/**
 * A path, or a rule's path, in the one form RFC 9309 compares (2.2.2): `%xx` of an unreserved
 * character decoded, other `%xx` in upper case, and the UTF-8 of anything outside ASCII encoded, so
 * `/ツ`, `/%e3%83%84` and `/%E3%83%84` are the same path, and so are `/baz` and `/%62%61%7A`. A `*` or
 * `$` in a URL is a character like any other, encoded so that only a rule's `*` and final `$` are
 * special (2.2.3): a rule matches a URL's `*` with `%2A`.
 */
function forMatching(s: string, rule: boolean): string {
  const bytes = Buffer.from(s, 'utf8');
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (b === 0x25 && isHexDigit(bytes[i + 1]) && isHexDigit(bytes[i + 2])) {
      const value = parseInt(String.fromCharCode(bytes[i + 1]!, bytes[i + 2]!), 16);
      out += isUnreserved(value) ? String.fromCharCode(value) : escaped(value);
      i += 2;
    } else if (rule && (b === 0x2a || (b === 0x24 && i === bytes.length - 1))) {
      out += String.fromCharCode(b);
    } else if (b >= 0x80 || b <= 0x20 || b === 0x7f || b === 0x25 || b === 0x2a || b === 0x24 || NOT_IN_URI.has(b)) {
      out += escaped(b);
    } else {
      out += String.fromCharCode(b);
    }
  }
  return out;
}

/**
 * Whether a rule matches from the path's first octet: `*` stands for any run of octets, a final `$`
 * for the path's end. What stands between two `*` is looked for where it first comes, which leaves
 * the most of the path for the rest, so nothing is tried twice, whatever the file holds.
 */
function matches(pattern: string, path: string): boolean {
  const toEnd = pattern.endsWith('$');
  const [start, ...rest] = (toEnd ? pattern.slice(0, -1) : pattern).split(/\*+/);
  if (!path.startsWith(start!)) return false;
  let at = start!.length;
  const last = toEnd ? rest.pop() : undefined;
  for (const piece of rest) {
    const found = path.indexOf(piece, at);
    if (found < 0) return false;
    at = found + piece.length;
  }
  if (last !== undefined) return path.length - last.length >= at && path.endsWith(last);
  return !toEnd || at === path.length;
}

/** A path and query as `/path?query`: a fragment is never sent, and an empty path is the root. */
function requestPath(pathWithQuery: string): string {
  const hash = pathWithQuery.indexOf('#');
  const path = hash < 0 ? pathWithQuery : pathWithQuery.slice(0, hash);
  return path.startsWith('/') ? path : `/${path}`;
}

/**
 * Whether rules let a crawler fetch a path (with its query). The matching rule with the longest path
 * wins, `*` and `$` counted, as Google counts them; between an allow and a disallow of one length,
 * the allow (RFC 9309 2.2.2; Google: "the least restrictive rule"). A rule without a path matches
 * nothing. No rules (null), or none matching, allow it; /robots.txt is always allowed.
 */
export function allowedBy(rules: readonly RobotsRule[] | null, pathWithQuery: string): boolean {
  const path = forMatching(requestPath(pathWithQuery), false);
  if (!rules || path.split('?')[0] === '/robots.txt') return true;
  let allow = -1;
  let disallow = -1;
  for (const rule of rules) {
    if (!rule.path) continue;
    const pattern = forMatching(rule.path, true);
    if (!matches(pattern, path)) continue;
    if (rule.allow) allow = Math.max(allow, pattern.length);
    else disallow = Math.max(disallow, pattern.length);
  }
  return disallow <= allow;
}

/** Whether the crawler with this product token may fetch the path (with its query). */
export function isAllowed(robots: RobotsTxt, token: string, pathWithQuery: string): boolean {
  return allowedBy(groupFor(robots, token), pathWithQuery);
}

export type RobotsAnswer = 'parse' | 'allow-all' | 'disallow-all';

/**
 * What the status of a robots.txt fetch means, as Google documents it. 2xx: the file's rules. 3xx:
 * following redirects is the caller's job (Google follows five hops); a redirect still left after
 * them Google treats as a 404, so allow-all. 4xx: no robots.txt, so allow-all, except 429, which
 * Google treats as a 5xx. 5xx: Google stops crawling the site, and with no earlier copy of the file
 * it keeps that up, so disallow-all; so does null, no answer at all (DNS, a timeout, a reset), and
 * any status outside these.
 */
export function robotsVerdict(status: number | null): RobotsAnswer {
  if (status === null) return 'disallow-all';
  if (status >= 200 && status < 300) return 'parse';
  if (status >= 300 && status < 400) return 'allow-all';
  if (status >= 400 && status < 500 && status !== 429) return 'allow-all';
  return 'disallow-all';
}

// ------------------------------------------------------------ the crawlers, checked

export interface CrawlerCheck {
  token: string;
  company: string;
  purpose: CrawlerInfo['purpose'];
  /** The paths it may not fetch. */
  blocked: string[];
}

/**
 * Which of the paths each crawler in CRAWLERS may not fetch, by the file's rules or by what the
 * fetch's status means (robotsVerdict): allow-all blocks nothing, disallow-all everything.
 */
export function checkCrawlers(source: RobotsTxt | 'allow-all' | 'disallow-all', paths: string[]): CrawlerCheck[] {
  return CRAWLERS.map((c) => {
    let blocked: string[];
    if (source === 'allow-all') blocked = [];
    else if (source === 'disallow-all') blocked = [...paths];
    else {
      const rules = groupFor(source, c.token);
      blocked = paths.filter((p) => !allowedBy(rules, p));
    }
    return { token: c.token, company: c.company, purpose: c.purpose, blocked };
  });
}
