import { describe, expect, it } from 'vitest';
import { referrerSource, utmSourceHost } from '../../shared/referrerSources.js';

describe('where a page view came from', () => {
  it.each([
    ['', 'direct'],
    ['google.com', 'search'],
    ['google.co.uk', 'search'],
    ['google.com.au', 'search'],
    ['www.bing.com', 'search'],
    ['cn.bing.com', 'search'],
    ['duckduckgo.com', 'search'],
    ['search.brave.com', 'search'],
    ['yandex.ru', 'search'],
    ['chatgpt.com', 'ai'],
    ['perplexity.ai', 'ai'],
    ['gemini.google.com', 'ai'],
    ['copilot.microsoft.com', 'ai'],
    ['claude.ai', 'ai'],
    ['l.facebook.com', 'social'],
    ['t.co', 'social'],
    ['de.pinterest.com', 'social'],
    ['news.ycombinator.com', 'social'],
    // Google's other services are not its search.
    ['mail.google.com', 'other'],
    ['docs.google.com', 'other'],
    ['blog.example.org', 'other'],
    // A look-alike is not the real one.
    ['google.com.evil.example', 'other'],
    ['notchatgpt.com', 'other'],
  ])('%s is %s', (host, source) => {
    expect(referrerSource(host)).toBe(source);
  });

  it('reads a host from utm_source, and nothing from a campaign word', () => {
    expect(utmSourceHost('/guide/?utm_source=chatgpt.com')).toBe('chatgpt.com');
    expect(utmSourceHost('/?a=1&utm_source=www.Perplexity.ai&utm_medium=x')).toBe('perplexity.ai');
    expect(utmSourceHost('/?utm_source=newsletter')).toBe('');
    expect(utmSourceHost('/?utm_source=a%20b.com')).toBe('');
    expect(utmSourceHost('/no-query')).toBe('');
  });
});
