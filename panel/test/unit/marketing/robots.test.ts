/**
 * robots.txt as crawlers read it (modules/marketing/robots.ts): RFC 9309's examples and Google's
 * tables of path matches and rule precedence, the crawlers' own quirks, what a fetch's status means,
 * and the panel's block of lines in a site's file.
 */
import { describe, expect, it } from 'vitest';
import {
  AI_TRAINING_LINES,
  CRAWLERS,
  ROBOTS_MAX_BYTES,
  checkCrawlers,
  groupFor,
  isAllowed,
  parseRobots,
  robotsVerdict,
} from '../../../src/modules/marketing/robots.js';
import { cpuMs } from '../../cpuTime.js';

const robots = (...lines: string[]) => parseRobots(lines.join('\n'));

/** WordPress's own robots.txt, as a site without a file of its own serves it. */
const WORDPRESS = 'User-agent: *\nDisallow: /wp-admin/\nAllow: /wp-admin/admin-ajax.php\n\nSitemap: https://example.com/wp-sitemap.xml\n';

describe('parsing a robots.txt', () => {
  it("reads Google's example file: groups, rules and the sitemap", () => {
    const parsed = parseRobots(
      [
        '# This robots.txt file controls crawling of URLs under https://example.com.',
        'User-agent: *',
        'Disallow: /includes/',
        '',
        'User-agent: Googlebot',
        'Allow: /includes/',
        '',
        'Sitemap: https://example.com/sitemap.xml',
      ].join('\n'),
    );
    expect(parsed).toEqual({
      groups: [
        { agents: ['*'], rules: [{ allow: false, path: '/includes/' }] },
        { agents: ['googlebot'], rules: [{ allow: true, path: '/includes/' }] },
      ],
      sitemaps: ['https://example.com/sitemap.xml'],
    });
  });

  it("makes four groups of Google's grouping example", () => {
    const parsed = robots('user-agent: a', 'disallow: /c', '', 'user-agent: b', 'disallow: /d', '', 'user-agent: e', 'user-agent: f', 'disallow: /g', '', 'user-agent: h');
    expect(parsed.groups.map((g) => g.agents)).toEqual([['a'], ['b'], ['e', 'f'], ['h']]);
    expect(parsed.groups[3]!.rules).toEqual([]);
  });

  it('ends no group at a Sitemap line, a blank line, a comment or a field nobody knows', () => {
    // Google: "the following robots.txt snippet is treated as one group".
    expect(robots('user-agent: a', 'sitemap: https://example.com/sitemap.xml', '', 'user-agent: b', 'disallow: /').groups).toEqual([
      { agents: ['a', 'b'], rules: [{ allow: false, path: '/' }] },
    ]);
    expect(robots('User-agent: a', 'Crawl-delay: 10', '# b too', 'User-agent: b', 'Host: example.com', 'Disallow: /x', 'Noindex: /y').groups).toEqual([
      { agents: ['a', 'b'], rules: [{ allow: false, path: '/x' }] },
    ]);
  });

  it('reads fields in any case, comments, a BOM, and CR, CRLF or LF line ends', () => {
    const parsed = parseRobots('\uFEFFUSER-AGENT: GoogleBot # the web crawler\r\nDISALLOW : /a # not this\rdisallow:/b\nALLOW: /a/b\n  # all done');
    expect(parsed.groups).toEqual([
      {
        agents: ['googlebot'],
        rules: [
          { allow: false, path: '/a' },
          { allow: false, path: '/b' },
          { allow: true, path: '/a/b' },
        ],
      },
    ]);
  });

  it('drops rules before the first user-agent line', () => {
    expect(robots('Disallow: /', 'Allow: /x', 'User-agent: *', 'Disallow: /private/').groups).toEqual([
      { agents: ['*'], rules: [{ allow: false, path: '/private/' }] },
    ]);
  });

  it('takes the product token of a user-agent value, as Google does', () => {
    const parsed = robots('User-agent: googlebot/1.2', 'User-agent: Googlebot*', 'User-agent: *  ', 'User-agent: Mozilla/5.0 (compatible; Googlebot/2.1)', 'Disallow: /');
    expect(parsed.groups[0]!.agents).toEqual(['googlebot', '*', 'mozilla']);
    // A line whose value starts with no token still belongs to the group; it names nobody.
    expect(robots('User-agent: 123bot', 'Disallow: /').groups).toEqual([{ agents: [], rules: [{ allow: false, path: '/' }] }]);
  });

  it('keeps absolute sitemap URLs, wherever they are, once each', () => {
    const parsed = robots(
      'Sitemap: https://example.com/sitemap.xml',
      'User-agent: otherbot',
      'sitemap: /relative-sitemap.xml',
      'Disallow: /kale',
      'SITEMAP: https://cdn.example.org/other-sitemap.xml',
      'sitemap: https://ja.example.org/テスト-サイトマップ.xml',
      'Sitemap: https://example.com/sitemap.xml',
    );
    expect(parsed.sitemaps).toEqual([
      'https://example.com/sitemap.xml',
      'https://cdn.example.org/other-sitemap.xml',
      'https://ja.example.org/%E3%83%86%E3%82%B9%E3%83%88-%E3%82%B5%E3%82%A4%E3%83%88%E3%83%9E%E3%83%83%E3%83%97.xml',
    ]);
    expect(parsed.groups).toEqual([{ agents: ['otherbot'], rules: [{ allow: false, path: '/kale' }] }]);
  });

  it('parses the first 500 KiB, and leaves out a line the limit cuts in two', () => {
    const head = 'User-agent: *\n';
    const pad = (n: number) => `#${'x'.repeat(n - 2)}\n`;
    const late = parseRobots(`${head}${pad(ROBOTS_MAX_BYTES - head.length)}Disallow: /late\n`);
    expect(late.groups[0]!.rules).toEqual([]);
    expect(isAllowed(late, 'anybot', '/late')).toBe(true);

    // "Disallow: /p" fits under the limit, "roducts" does not: /p alone would be a wider rule.
    const cut = parseRobots(`${head}${pad(ROBOTS_MAX_BYTES - head.length - 'Disallow: /p'.length)}Disallow: /products\n`);
    expect(cut.groups[0]!.rules).toEqual([]);
    expect(isAllowed(cut, 'anybot', '/pricing')).toBe(true);

    const whole = parseRobots(`${head}${pad(ROBOTS_MAX_BYTES - head.length - 'Disallow: /products\n'.length)}Disallow: /products\n`);
    expect(whole.groups[0]!.rules).toEqual([{ allow: false, path: '/products' }]);
  });
});

describe('the group a crawler obeys', () => {
  it('combines every group naming the crawler (RFC 9309, figure 2)', () => {
    const parsed = robots('user-agent: ExampleBot', 'disallow: /foo', 'disallow: /bar', '', 'user-agent: ExampleBot', 'disallow: /baz');
    expect(groupFor(parsed, 'ExampleBot')).toEqual([
      { allow: false, path: '/foo' },
      { allow: false, path: '/bar' },
      { allow: false, path: '/baz' },
    ]);
  });

  it('falls back to the * group, and to no rules at all without one (figure 3)', () => {
    const parsed = robots('user-agent: *', 'disallow: /foo', 'disallow: /bar', '', 'user-agent: BazBot', 'disallow: /baz');
    expect(groupFor(parsed, 'ExampleBot')).toEqual([
      { allow: false, path: '/foo' },
      { allow: false, path: '/bar' },
    ]);
    expect(groupFor(robots('user-agent: BazBot', 'disallow: /baz'), 'ExampleBot')).toBeNull();
    expect(groupFor(parseRobots(''), 'ExampleBot')).toBeNull();
  });

  it("picks the most specific group, never a related one (Google's user-agent example)", () => {
    const parsed = robots('user-agent: googlebot-news', 'disallow: /one', 'user-agent: *', 'disallow: /two', 'user-agent: googlebot', 'disallow: /three');
    expect(groupFor(parsed, 'Googlebot-News')).toEqual([{ allow: false, path: '/one' }]);
    expect(groupFor(parsed, 'Googlebot')).toEqual([{ allow: false, path: '/three' }]);
    expect(groupFor(parsed, 'GoogleOther')).toEqual([{ allow: false, path: '/two' }]);
  });

  it("does not add the * group's rules to a crawler's own (Google's grouping of rules)", () => {
    const parsed = robots('user-agent: googlebot-news', 'disallow: /fish', '', 'user-agent: *', 'disallow: /carrots', '', 'user-agent: googlebot-news', 'disallow: /shrimp');
    expect(groupFor(parsed, 'googlebot-news')).toEqual([
      { allow: false, path: '/fish' },
      { allow: false, path: '/shrimp' },
    ]);
    expect(isAllowed(parsed, 'googlebot-news', '/carrots')).toBe(true);
  });

  it('matches product tokens in any case', () => {
    const parsed = robots('User-Agent: GoogleBot', 'Disallow: /private');
    expect(isAllowed(parsed, 'googlebot', '/private')).toBe(false);
    expect(isAllowed(parsed, 'GOOGLEBOT', '/private')).toBe(false);
    expect(isAllowed(parsed, 'bingbot', '/private')).toBe(true);
  });

  it("gives Applebot Googlebot's group when no group names Applebot", () => {
    const google = ['User-agent: Googlebot', 'Disallow: /private/', '', 'User-agent: *', 'Disallow: /'];
    expect(isAllowed(robots(...google), 'Applebot', '/private/x')).toBe(false);
    expect(isAllowed(robots(...google), 'Applebot', '/public')).toBe(true);
    expect(isAllowed(robots(...google, '', 'User-agent: Applebot', 'Disallow: /apple-only/'), 'Applebot', '/private/x')).toBe(true);
    expect(isAllowed(robots('User-agent: *', 'Disallow: /'), 'Applebot', '/public')).toBe(false);
  });

  it('never gives the aipref policy token the * group (draft-kelley-aipref, 4.2)', () => {
    const star = robots('User-agent: *', 'Disallow: /');
    expect(groupFor(star, '__usage_ai-training')).toBeNull();
    expect(isAllowed(star, '__usage_ai-training', '/')).toBe(true);
    // The draft's figure 1: against training everywhere but the press kit.
    const figure1 = robots('User-Agent: __usage_ai-training', 'Disallow: /', 'Allow: /press-kit/');
    expect(isAllowed(figure1, '__usage_ai-training', '/blog/post')).toBe(false);
    expect(isAllowed(figure1, '__usage_ai-training', '/press-kit/logo.png')).toBe(true);
    expect(isAllowed(figure1, 'Googlebot', '/blog/post')).toBe(true);
  });
});

describe('whether a crawler may fetch a path', () => {
  // RFC 9309, 5.1.
  const simple = robots(
    'User-Agent: *',
    'Disallow: *.gif$',
    'Disallow: /example/',
    'Allow: /publications/',
    '',
    'User-Agent: foobot',
    'Disallow:/',
    'Allow:/example/page.html',
    'Allow:/example/allowed.gif',
    '',
    'User-Agent: barbot',
    'User-Agent: bazbot',
    'Disallow: /example/page.html',
    '',
    'User-Agent: quxbot',
  );

  it.each([
    ['otherbot', '/publications/2024.html', true],
    ['otherbot', '/example/page.html', false],
    ['otherbot', '/images/logo.gif', false],
    ['otherbot', '/images/logo.gif?size=2', true],
    ['otherbot', '/index.html', true],
    ['foobot', '/example/page.html', true],
    ['foobot', '/example/allowed.gif', true],
    ['foobot', '/example/other.html', false],
    ['foobot', '/', false],
    ['barbot', '/example/page.html', false],
    ['bazbot', '/example/page.html', false],
    ['barbot', '/example/other.html', true],
    ['barbot', '/logo.gif', true],
    ['quxbot', '/example/page.html', true],
    ['quxbot', '/logo.gif', true],
  ] as const)("RFC 9309's simple example: %s at %s -> %s", (token, path, allowed) => {
    expect(isAllowed(simple, token, path)).toBe(allowed);
  });

  it('uses the longest match (RFC 9309, 5.2)', () => {
    const parsed = robots('User-Agent: foobot', 'Allow: /example/page/', 'Disallow: /example/page/disallowed.gif');
    expect(isAllowed(parsed, 'foobot', '/example/page/disallowed.gif')).toBe(false);
    expect(isAllowed(parsed, 'foobot', '/example/page/allowed.gif')).toBe(true);
  });

  // Google's table of example path matches: each rule, the paths it matches and those it does not.
  it.each([
    ['/', ['/', '/fish', '/fish.html?id=1'], []],
    ['/*', ['/', '/fish'], []],
    ['/$', ['/'], ['/fish', '/index.html']],
    ['/fish', ['/fish', '/fish.html', '/fish/salmon.html', '/fishheads', '/fishheads/yummy.html', '/fish.php?id=anything'], ['/Fish.asp', '/catfish', '/?id=fish', '/desert/fish']],
    ['/fish*', ['/fish', '/fish.html', '/fish/salmon.html', '/fishheads', '/fishheads/yummy.html', '/fish.php?id=anything'], ['/Fish.asp', '/catfish', '/?id=fish', '/desert/fish']],
    ['/fish/', ['/fish/', '/fish/?id=anything', '/fish/salmon.htm'], ['/fish', '/fish.html', '/animals/fish/', '/Fish/Salmon.asp']],
    ['/*.php', ['/index.php', '/filename.php', '/folder/filename.php', '/folder/filename.php?parameters', '/folder/any.php.file.html', '/filename.php/'], ['/', '/windows.PHP']],
    ['/*.php$', ['/filename.php', '/folder/filename.php'], ['/filename.php?parameters', '/filename.php/', '/filename.php5', '/windows.PHP']],
    ['/fish*.php', ['/fish.php', '/fishheads/catfish.php?parameters'], ['/Fish.PHP']],
  ] as const)("Google's path matches: %s", (rule, matched, unmatched) => {
    const parsed = robots('User-agent: *', `Disallow: ${rule}`);
    for (const path of matched) expect(isAllowed(parsed, 'anybot', path), path).toBe(false);
    for (const path of unmatched) expect(isAllowed(parsed, 'anybot', path), path).toBe(true);
  });

  // Google's sample situations for the order of precedence of rules.
  it.each([
    ['/page', ['allow: /p', 'disallow: /'], true],
    ['/folder/page', ['allow: /folder', 'disallow: /folder'], true],
    ['/page.htm', ['allow: /page', 'disallow: /*.htm'], false],
    ['/page.php5', ['allow: /page', 'disallow: /*.ph'], true],
    ['/', ['allow: /$', 'disallow: /'], true],
    ['/page.htm', ['allow: /$', 'disallow: /'], false],
  ] as const)("Google's precedence: %s with %j -> %s", (path, rules, allowed) => {
    expect(isAllowed(robots('user-agent: *', ...rules), 'anybot', path)).toBe(allowed);
  });

  it('compares percent-encoded paths as RFC 9309 says (figure 4)', () => {
    const raw = robots('User-agent: *', 'Disallow: /foo/bar/ツ');
    expect(isAllowed(raw, 'a', '/foo/bar/%E3%83%84')).toBe(false);
    expect(isAllowed(raw, 'a', '/foo/bar/%e3%83%84')).toBe(false);
    expect(isAllowed(raw, 'a', '/foo/bar/ツ')).toBe(false);
    expect(isAllowed(robots('User-agent: *', 'Disallow: /foo/bar/%e3%83%84'), 'a', '/foo/bar/ツ')).toBe(false);
    // An unreserved character's code means the character...
    expect(isAllowed(robots('User-agent: *', 'Disallow: /foo/bar/%62%61%7A'), 'a', '/foo/bar/baz')).toBe(false);
    expect(isAllowed(robots('User-agent: *', 'Disallow: /foo/bar/baz'), 'a', '/foo/bar/%62%61%7a')).toBe(false);
    // ...and a reserved one's does not.
    expect(isAllowed(robots('User-agent: *', 'Disallow: /a%2Fb'), 'a', '/a/b')).toBe(true);
    expect(isAllowed(robots('User-agent: *', 'Disallow: /a%2Fb'), 'a', '/a%2fb')).toBe(false);
    expect(isAllowed(robots('User-agent: *', 'Disallow: /foo/bar?baz=https%3A%2F%2Ffoo.bar'), 'a', '/foo/bar?baz=https%3a%2f%2ffoo.bar')).toBe(false);
  });

  it('matches a URL\'s own * and $ only by their codes (figure 6)', () => {
    const star = robots('User-agent: *', 'Disallow: /path/file-with-a-%2A.html');
    expect(isAllowed(star, 'a', '/path/file-with-a-*.html')).toBe(false);
    expect(isAllowed(star, 'a', '/path/file-with-a-x.html')).toBe(true);
    expect(isAllowed(robots('User-agent: *', 'Disallow: /path/foo-%24'), 'a', '/path/foo-$')).toBe(false);
    // A * in a rule is the wildcard, and a $ before the end is a character.
    expect(isAllowed(robots('User-agent: *', 'Disallow: /path/file-with-a-*.html'), 'a', '/path/file-with-a-x.html')).toBe(false);
    expect(isAllowed(robots('User-agent: *', 'Disallow: /a$b'), 'a', '/a$b')).toBe(false);
    expect(isAllowed(robots('User-agent: *', 'Disallow: /a$b'), 'a', '/a')).toBe(true);
  });

  it('ignores rules without a path, and always allows /robots.txt', () => {
    expect(isAllowed(robots('User-agent: *', 'Disallow:'), 'a', '/anything')).toBe(true);
    expect(isAllowed(robots('User-agent: *', 'Disallow: /', 'Allow:'), 'a', '/anything')).toBe(false);
    const closed = robots('User-agent: *', 'Disallow: /');
    expect(isAllowed(closed, 'a', '/robots.txt')).toBe(true);
    expect(isAllowed(closed, 'a', '/robots.txt?fresh=1')).toBe(true);
    expect(isAllowed(closed, 'a', '/robots.txt.bak')).toBe(false);
  });

  it('takes an empty path for the root, and never a fragment', () => {
    const parsed = robots('User-agent: *', 'Disallow: /$', 'Disallow: /page$');
    expect(isAllowed(parsed, 'a', '')).toBe(false);
    expect(isAllowed(parsed, 'a', '/page#top')).toBe(false);
    expect(isAllowed(parsed, 'a', '/page?top')).toBe(true);
  });
});

describe('a robots.txt made to take long', () => {
  const names = Array.from({ length: 12_000 }, (_, i) => `x-${[676, 26, 1].map((n) => String.fromCharCode(97 + (Math.floor(i / n) % 26))).join('')}`);

  it('is read as fast as any other of its size', () => {
    let parsed = robots();
    const agents = [...names.map((n) => `User-agent: ${n}`), 'Disallow: /', 'User-agent: x-aaa', 'User-agent: X-AAA', 'Allow: /'].join('\n');
    expect(cpuMs(() => (parsed = parseRobots(agents)))).toBeLessThan(300);
    expect(parsed.groups.map((g) => g.agents.length)).toEqual([names.length, 1]);
    const sitemaps = [...names, 'x-aaa'].map((n) => `Sitemap: https://example.com/${n}`).join('\n');
    expect(cpuMs(() => (parsed = parseRobots(sitemaps)))).toBeLessThan(300);
    expect(parsed.sitemaps).toHaveLength(names.length);
  });

  it.each([
    ['nothing but stars', '/', `/${'*'.repeat(900)}`, 500, true],
    ['a star before each letter, for a long folder', `/${'a'.repeat(300)}/`, `/${'*a'.repeat(450)}`, 100, false],
  ])('is judged as fast: %s', (_what, path, rule, times, blocked) => {
    const parsed = robots('User-agent: *', ...Array.from({ length: times }, () => `Disallow: ${rule}`));
    let checks: ReturnType<typeof checkCrawlers> = [];
    expect(cpuMs(() => (checks = checkCrawlers(parsed, [path])))).toBeLessThan(1000);
    expect(checks.filter((c) => c.purpose === 'search').map((c) => c.blocked.length > 0)).toEqual([blocked, blocked, blocked, blocked]);
  });
});

describe('what the status of a robots.txt fetch means', () => {
  it.each([
    [200, 'parse'],
    [204, 'parse'],
    [301, 'allow-all'],
    [308, 'allow-all'],
    [401, 'allow-all'],
    [403, 'allow-all'],
    [404, 'allow-all'],
    [410, 'allow-all'],
    [429, 'disallow-all'],
    [500, 'disallow-all'],
    [503, 'disallow-all'],
    [100, 'disallow-all'],
    [null, 'disallow-all'],
  ] as const)('%s -> %s', (status, verdict) => {
    expect(robotsVerdict(status)).toBe(verdict);
  });
});

describe('the crawlers', () => {
  it('lists each once, by a valid product token', () => {
    const tokens = CRAWLERS.map((c) => c.token.toLowerCase());
    expect(new Set(tokens).size).toBe(tokens.length);
    for (const c of CRAWLERS) expect(c.token).toMatch(/^[A-Za-z_-]+$/);
    const per = (purpose: string) => CRAWLERS.filter((c) => c.purpose === purpose).map((c) => c.token);
    expect(per('search')).toEqual(['Googlebot', 'bingbot', 'Applebot', 'DuckDuckBot']);
    expect(per('ai-search')).toEqual(['OAI-SearchBot', 'Claude-SearchBot', 'PerplexityBot', 'DuckAssistBot', 'meta-webindexer', 'Amzn-SearchBot', 'MistralAI-Index']);
    expect(per('training')).toEqual(['GPTBot', 'ClaudeBot', 'Google-Extended', 'Applebot-Extended', 'CCBot', 'meta-externalagent', 'MistralAI-Training', '__usage_ai-training']);
    expect(per('user')).toEqual(['ChatGPT-User', 'Claude-User', 'Perplexity-User', 'meta-externalfetcher', 'Amzn-User', 'MistralAI-User']);
    expect(CRAWLERS.filter((c) => c.tokenOnly).map((c) => c.token)).toEqual(['Google-Extended', 'Applebot-Extended', '__usage_ai-training']);
  });

  it('keeps out of AI training with AI_TRAINING_LINES, and nothing else', () => {
    expect(AI_TRAINING_LINES.join('\n')).toBe(
      [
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
      ].join('\n'),
    );
    const paths = ['/', '/wp-admin/', '/blog/hello-world/'];
    // As the hooks plugin adds them after WordPress's own (services/siteHooks.ts).
    const checked = checkCrawlers(parseRobots(`${WORDPRESS}\n${AI_TRAINING_LINES.join('\n')}\n`), paths);
    expect(checked).toHaveLength(CRAWLERS.length);
    for (const c of checked) {
      expect(c.blocked, c.token).toEqual(c.purpose === 'training' ? paths : ['/wp-admin/']);
    }
  });

  it('blocks nothing on allow-all and everything on disallow-all', () => {
    expect(checkCrawlers('allow-all', ['/', '/a']).every((c) => c.blocked.length === 0)).toBe(true);
    expect(checkCrawlers('disallow-all', ['/', '/a']).every((c) => c.blocked.join() === '/,/a')).toBe(true);
    expect(checkCrawlers('disallow-all', ['/'])[0]).toEqual({ token: 'Googlebot', company: 'Google', purpose: 'search', blocked: ['/'] });
  });
});

