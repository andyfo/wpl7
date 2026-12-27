import { describe, expect, it } from 'vitest';
import { canonicalOf, headerNoindex, metaContent, metaNoindex, readTags } from '../../../src/modules/marketing/pageTags.js';
import { problemOf, snapshotOf } from '../../../src/modules/marketing/watch.js';
import { cpuMs } from '../../cpuTime.js';

const page = (html: string, headers: Record<string, string> = {}) => ({ status: 200, location: null, contentType: 'text/html; charset=UTF-8', headers, body: Buffer.from(html) });
const image = (html: string) => snapshotOf(page(html), 'https://example.com/post/').ogImage;
const noindex = (html: string) => metaNoindex(readTags(html));

describe('the tags of a page', () => {
  it("takes a name only as a whole: a share image's width is not the image", () => {
    const size = '<meta property="og:image:width" content="1200"><meta property="og:image:alt" content="A cup">';
    expect(image(`${size}<meta property="og:image" content="https://example.com/cup.jpg">`)).toBe('https://example.com/cup.jpg');
    expect(image(size)).toBeNull();
    // The same image under its longer name.
    expect(image(`${size}<meta property="og:image:url" content="/cup.jpg">`)).toBe('https://example.com/cup.jpg');
    expect(metaContent(readTags('<meta name="description-old" content="No"><meta name="description" content="Yes">'), 'name', 'description')).toBe('Yes');
    // Another crawler's rule, and an attribute that only ends in "name".
    expect(noindex('<meta name="googlebot-news" content="noindex">')).toBe(false);
    expect(noindex('<meta data-name="robots" content="noindex">')).toBe(false);
    expect(canonicalOf(readTags('<link rel="canonical-old" href="https://other.example.org/">'))).toBeNull();
  });

  it('reads attributes in any order, quoted in any way or not at all', () => {
    for (const tag of [
      '<meta property="og:image" content="https://example.com/a.jpg?w=1&amp;h=2">',
      "<META CONTENT='https://example.com/a.jpg?w=1&h=2' PROPERTY='OG:Image' />",
      '<meta content=https://example.com/a.jpg?w=1&amp;h=2 property=og:image>',
      '<meta\n\tproperty = "og:image"\n\tcontent = "https://example.com/a.jpg?w=1&#38;h=2"\n>',
      '<meta property="og:image"content="https://example.com/a.jpg?w=1&#x26;h=2">',
      // Of two attributes of one name, the first counts.
      '<meta property="og:image" content="https://example.com/a.jpg?w=1&h=2" content="https://example.com/b.jpg">',
      '<meta itemprop="image" property="schema:image og:image" title="a > b" content="https://example.com/a.jpg?w=1&h=2">',
    ]) {
      expect(image(tag), tag).toBe('https://example.com/a.jpg?w=1&h=2');
    }
    expect(canonicalOf(readTags('<link href=/post/ rel="shortlink canonical">'))).toBe('/post/');
    // One that says nothing is passed over.
    expect(image('<meta property="og:image" content=""><meta property="og:image"><meta property="og:image" content="/b.jpg">')).toBe('https://example.com/b.jpg');
  });

  it('takes nothing in a comment, a script, a form field or an attribute for a tag', () => {
    const no = '<meta name="robots" content="noindex">';
    for (const html of [
      `<!-- ${no} -->`,
      `<!-- a -- b > ${no} -->`,
      `<!-- never closed ${no}`,
      `<script>document.write('${no}')</script>`,
      `<SCRIPT type="text/template">${no}</SCRIPT >`,
      `<style>/* ${no} */</style>`,
      `<textarea>${no}</textarea>`,
      `<title>How to write ${no}</title>`,
      `<iframe srcdoc='${no}'></iframe>`,
      `<p title='${no}'>`,
      `<? ${no.replace('>', '')} ?>`,
      // Cut in the middle of it.
      no.slice(0, -1),
      '<meta name="robots" content="noindex>',
    ]) {
      expect(noindex(html), html).toBe(false);
    }
    for (const html of [
      `<!-->${no}`,
      `<!--->${no}`,
      `<!-- a --!>${no}`,
      `<!-- a -->${no}`,
      `<!DOCTYPE html>${no}`,
      `</>${no}`,
      `</ x>${no}`,
      `a < b ${no}`,
      `<script>if (a </b/.test(c)) x("</scripts>")</script>${no}`,
      `<noscript>${no}</noscript>`,
      `<body><p>Text</p>${no}</body>`,
    ]) {
      expect(noindex(html), html).toBe(true);
    }
  });

  it("reads the page's own title, not a drawing's", () => {
    const title = (html: string) => readTags(html).title;
    expect(title('<title>\n  Tea &amp; Co&#8217;s &#x2013; Caf\u00e9&nbsp;shop\n</title>')).toBe('Tea & Co\u2019s \u2013 Caf\u00e9 shop');
    expect(title('<svg viewBox="0 0 1 1"><title>Logo</title><style/></svg><title data-x>Shop</title><title>Second</title>')).toBe('Shop');
    expect(title('<svg/><title>Shop</title>')).toBe('Shop');
    expect(title('<title></title><title>Second</title>')).toBeNull();
    expect(title('<title>Never closed')).toBeNull();
    // Numbers of no character, which used to make the page one that "did not answer".
    expect(title('<title>A&#0;B&#xD800;C&#99999999999;D&#x110000;E&unknown;</title>')).toBe('A\uFFFDB\uFFFDC\uFFFDD\uFFFDE&unknown;');
  });

  it('reads what a robots tag says as Google does', () => {
    for (const [name, content, out] of [
      ['robots', 'noindex', true],
      ['ROBOTS', 'NoIndex, nofollow', true],
      ['robots', 'none', true],
      ['googlebot', 'nofollow,noindex', true],
      ['bingbot', 'noindex', true],
      ['robots', 'noindex max-image-preview:large', true],
      ['robots', 'index, follow, max-image-preview:large, max-snippet:-1', false],
      ['robots', 'max-image-preview:none', false],
      ['robots', 'max-image-preview: none, index', false],
      ['robots', 'noindexifembedded', false],
      ['robots', 'noimageindex', false],
      ['otherbot', 'noindex', false],
      ['description', 'What noindex means', false],
    ] as const) {
      expect(noindex(`<meta name="${name}" content="${content}">`), `${name}: ${content}`).toBe(out);
    }
    // The strictest of several counts.
    expect(noindex('<meta name="robots" content="index"><meta name="googlebot" content="noindex">')).toBe(true);
  });

  it('reads an X-Robots-Tag header for the crawler it is for', () => {
    for (const [header, out] of [
      ['noindex', true],
      ['nofollow, NONE', true],
      ['googlebot: noindex', true],
      ['BingBot: nofollow, noindex', true],
      ['otherbot: noindex, nofollow', false],
      ['googlebot-news: noindex', false],
      ['googlebot: nofollow, otherbot: noindex, nofollow', false],
      ['otherbot: nofollow, googlebot: noindex', true],
      ['max-image-preview: none', false],
      ['max-snippet: 20, noindex', true],
      ['unavailable_after: 25 Jun 2010 15:00:00 PST', false],
      // Two headers: the second is not the first one's crawler's.
      ['googlebot-news: nosnippet\nnoindex', true],
      ['noindex\nobogus: index', true],
      ['', false],
    ] as const) {
      expect(headerNoindex(header), header).toBe(out);
    }
    expect(headerNoindex(undefined)).toBe(false);
    expect(problemOf(snapshotOf(page('<title>Post</title>', { 'x-robots-tag': 'otherbot: noindex' }), 'https://example.com/post/'), ['example.com'])).toBeNull();
    expect(problemOf(snapshotOf(page('<title>Post</title>', { 'x-robots-tag': 'none' }), 'https://example.com/post/'), ['example.com'])).toBe('Says noindex: search engines leave it out');
  });

  it('takes a page no longer to read for how it is written', () => {
    const fill = (piece: string) => piece.repeat(Math.ceil((128 * 1024) / piece.length));
    for (const piece of [
      '<',
      '<meta ',
      '<meta name="robots" ',
      '<meta name="robots">',
      '<link rel=canonical ',
      '<title>',
      '<title',
      '<!--',
      '<!-- -',
      '<script>',
      '<svg><title/>',
      '</',
      '<a =',
      "<a b='",
      '&#x1',
      ' ',
      '<meta name=robots content="none:',
    ]) {
      const html = `<meta name="robots" content="${piece === ' ' ? fill(' ') : ''}">${fill(piece)}`;
      expect(cpuMs(() => snapshotOf(page(html, { 'x-robots-tag': fill(piece).slice(0, 16_384) }), 'https://example.com/')), piece).toBeLessThan(500);
    }
  });
});
