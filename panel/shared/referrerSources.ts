// @docs sites/visitors

/**
 * Where a page view came from, by the site that sent the visitor (its referrer's host, `www.`
 * left off): a search engine, an AI assistant, a social site, any other site, or none at all
 * (typed in, a bookmark, an app that sends no referrer).
 */
export const REFERRER_SOURCES = ['search', 'ai', 'social', 'other', 'direct'] as const;
export type ReferrerSource = (typeof REFERRER_SOURCES)[number];

export const REFERRER_SOURCE_LABELS: Record<ReferrerSource, string> = {
  search: 'Search engines',
  ai: 'AI assistants',
  social: 'Social sites',
  other: 'Other sites',
  direct: 'No referrer',
};

/** AI assistants that send visitors on, by host. Checked before search: some live under a search engine's domain. */
const AI_HOSTS = [
  'chatgpt.com',
  'chat.openai.com',
  'openai.com',
  'perplexity.ai',
  'claude.ai',
  'gemini.google.com',
  'bard.google.com',
  'copilot.microsoft.com',
  'copilot.cloud.microsoft',
  'm365.cloud.microsoft',
  'you.com',
  'phind.com',
  'poe.com',
  'chat.mistral.ai',
  'chat.deepseek.com',
  'meta.ai',
  'grok.com',
];

const SEARCH_HOSTS = [
  'bing.com',
  'duckduckgo.com',
  'search.yahoo.com',
  'yahoo.com',
  'search.brave.com',
  'ecosia.org',
  'qwant.com',
  'startpage.com',
  'baidu.com',
  'naver.com',
  'seznam.cz',
  'search.seznam.cz',
  'sogou.com',
  'so.com',
  'ask.com',
  'search.aol.com',
  'mojeek.com',
  'kagi.com',
  'yandex.com',
  'yandex.ru',
  'ya.ru',
];

const SOCIAL_HOSTS = [
  'facebook.com',
  'm.facebook.com',
  'l.facebook.com',
  'lm.facebook.com',
  't.co',
  'x.com',
  'twitter.com',
  'linkedin.com',
  'lnkd.in',
  'reddit.com',
  'old.reddit.com',
  'out.reddit.com',
  'instagram.com',
  'l.instagram.com',
  'youtube.com',
  'm.youtube.com',
  'tiktok.com',
  'threads.net',
  'threads.com',
  'bsky.app',
  'news.ycombinator.com',
  'quora.com',
  'vk.com',
  't.me',
  'web.telegram.org',
  'web.whatsapp.com',
  'pinterest.com',
];

const inList = (host: string, list: readonly string[]) => list.some((h) => host === h || host.endsWith(`.${h}`));

/** Google's search in any country: google.com, google.co.uk, google.com.au. Not its other services. */
const GOOGLE_SEARCH = /^(?:[a-z]{2}\.)?google\.(?:[a-z]{2,3}|co\.[a-z]{2}|com\.[a-z]{2})$/;
/** Pinterest's and Yandex's country sites. */
const PINTEREST = /^(?:[a-z]{2}\.)?pinterest\.(?:[a-z]{2,3}|co\.[a-z]{2}|com\.[a-z]{2})$/;
const YANDEX = /^yandex\.(?:[a-z]{2,3}|com\.[a-z]{2})$/;

/** The kind of site a referrer host is ('' = no referrer). */
export function referrerSource(host: string): ReferrerSource {
  const h = host.trim().toLowerCase().replace(/^www\./, '');
  if (!h) return 'direct';
  if (inList(h, AI_HOSTS)) return 'ai';
  if (GOOGLE_SEARCH.test(h) || YANDEX.test(h) || inList(h, SEARCH_HOSTS)) return 'search';
  if (PINTEREST.test(h) || inList(h, SOCIAL_HOSTS)) return 'social';
  return 'other';
}

/**
 * The host a link's `utm_source` names, when it names one (`utm_source=chatgpt.com`): how an
 * assistant that sends no referrer still says where the visitor came from. A word that is not
 * a host (`newsletter`) says nothing here.
 */
export function utmSourceHost(path: string): string {
  const at = path.indexOf('?');
  if (at < 0) return '';
  let value: string | null = null;
  try {
    value = new URLSearchParams(path.slice(at + 1)).get('utm_source');
  } catch {
    return '';
  }
  const host = (value ?? '').trim().toLowerCase().replace(/^www\./, '');
  return /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host) && host.length <= 100 ? host : '';
}
