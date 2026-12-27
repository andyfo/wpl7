/**
 * A site's sitemaps (modules/marketing/sitemaps.ts): the XML and text formats sitemaps.org and Google
 * describe, the W3C dates in them, reading a site's sitemaps through a fake internet with every cap
 * and redirect, finding them, what changed between two reads, and in which of them that is all news.
 */
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { parseRobots } from '../../../src/modules/marketing/robots.js';
import {
  diffPages,
  findSitemaps,
  normalizeLastmod,
  NOTHING_READ,
  offSiteUrls,
  parseSitemap,
  readSitemaps,
  readsSince,
  sitemapCandidates,
  type SitemapFile,
  type SitemapGet,
} from '../../../src/modules/marketing/sitemaps.js';
import { cpuMs } from '../../cpuTime.js';

const NS = 'http://www.sitemaps.org/schemas/sitemap/0.9';

type Entry = [loc: string, lastmod?: string];
const items = (tag: string, list: Entry[]) =>
  list.map(([loc, lastmod]) => `  <${tag}><loc>${loc}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ''}</${tag}>`).join('\n');
const urlset = (...list: Entry[]) => `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="${NS}">\n${items('url', list)}\n</urlset>\n`;
const sitemapIndex = (...list: Entry[]) => `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="${NS}">\n${items('sitemap', list)}\n</sitemapindex>\n`;

interface Page {
  status?: number;
  body?: string | Buffer;
  location?: string;
  /** Only the start of it, as there is more than one may get. */
  truncated?: boolean;
}

/** A fake internet: each URL's answer, a 404 for any other, and a thrown error for an Error. Every request is kept. */
function web(pages: Record<string, Page | Error>) {
  const calls: string[] = [];
  const get: SitemapGet = async (url) => {
    calls.push(url);
    const page = pages[url];
    if (page instanceof Error) throw page;
    if (!page) return { status: 404, body: Buffer.from('<html><body>Not found</body></html>'), contentType: 'text/html', location: null };
    const body = typeof page.body === 'string' ? Buffer.from(page.body) : (page.body ?? Buffer.alloc(0));
    return { status: page.status ?? 200, body, contentType: 'application/xml', location: page.location ?? null, truncated: page.truncated };
  };
  return { get, calls };
}

const iso = (date: string) => normalizeLastmod(date);

describe('dates in a sitemap', () => {
  it.each([
    ['2005', '2005-01-01T00:00:00.000Z'],
    ['2005-07', '2005-07-01T00:00:00.000Z'],
    ['2005-01-01', '2005-01-01T00:00:00.000Z'],
    ['2004-12-23T18:00:15+00:00', '2004-12-23T18:00:15.000Z'],
    ['1997-07-16T19:20+01:00', '1997-07-16T18:20:00.000Z'],
    ['1997-07-16T19:20:30.45+01:00', '1997-07-16T18:20:30.450Z'],
    ['1994-11-05T08:15:30-05:00', '1994-11-05T13:15:30.000Z'],
    ['1994-11-05T13:15:30Z', '1994-11-05T13:15:30.000Z'],
    ['2026-02-21T18:00:15.123456Z', '2026-02-21T18:00:15.123Z'],
    ['2024-02-29', '2024-02-29T00:00:00.000Z'],
    ['  2026-02-21\n', '2026-02-21T00:00:00.000Z'],
    ['0099-01-01', '0099-01-01T00:00:00.000Z'],
  ])('reads %j as %s', (value, expected) => {
    expect(normalizeLastmod(value)).toBe(expected);
  });

  it.each([
    '2026-02-21T18:00:15',
    '2026-02-21T18:00',
    '2026-02-21 18:00:15+00:00',
    '2026-02-21t18:00:15z',
    '2023-02-29',
    '2026-04-31',
    '2026-13-01',
    '2026-00-10',
    '2026-01-01T24:00Z',
    '2026-01-01T12:60Z',
    '2026-01-01T12:00:60Z',
    '2026-01-01T12:00+24:00',
    '2026-01-01T12:00+0100',
    '0000-01-01T00:00+01:00',
    '26-01-01',
    '2026-1-1',
    'yesterday',
    '',
  ])('takes %j for no date', (value) => {
    expect(normalizeLastmod(value)).toBeNull();
  });
});

describe('parsing a sitemap', () => {
  it("reads sitemaps.org's example, its entities and dates", () => {
    const parsed = parseSitemap(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
   <url>
      <loc>http://www.example.com/</loc>
      <lastmod>2005-01-01</lastmod>
      <changefreq>monthly</changefreq>
      <priority>0.8</priority>
   </url>
   <url>
      <loc>http://www.example.com/catalog?item=12&amp;desc=vacation_hawaii</loc>
      <changefreq>weekly</changefreq>
   </url>
   <url>
      <loc>http://www.example.com/catalog?item=73&amp;desc=vacation_new_zealand</loc>
      <lastmod>2004-12-23</lastmod>
      <changefreq>weekly</changefreq>
   </url>
   <url>
      <loc>http://www.example.com/catalog?item=74&amp;desc=vacation_newfoundland</loc>
      <lastmod>2004-12-23T18:00:15+00:00</lastmod>
      <priority>0.3</priority>
   </url>
   <url>
      <loc>http://www.example.com/catalog?item=83&amp;desc=vacation_usa</loc>
      <lastmod>2004-11-23</lastmod>
   </url>
</urlset>`);
    expect(parsed).toEqual({
      kind: 'urlset',
      error: null,
      entries: [
        { loc: 'http://www.example.com/', lastmod: '2005-01-01T00:00:00.000Z' },
        { loc: 'http://www.example.com/catalog?item=12&desc=vacation_hawaii', lastmod: null },
        { loc: 'http://www.example.com/catalog?item=73&desc=vacation_new_zealand', lastmod: '2004-12-23T00:00:00.000Z' },
        { loc: 'http://www.example.com/catalog?item=74&desc=vacation_newfoundland', lastmod: '2004-12-23T18:00:15.000Z' },
        { loc: 'http://www.example.com/catalog?item=83&desc=vacation_usa', lastmod: '2004-11-23T00:00:00.000Z' },
      ],
    });
  });

  it("reads sitemaps.org's index example", () => {
    const parsed = parseSitemap(`<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
   <sitemap>
      <loc>http://www.example.com/sitemap1.xml.gz</loc>
      <lastmod>2004-10-01T18:23:17+00:00</lastmod>
   </sitemap>
   <sitemap>
      <loc>http://www.example.com/sitemap2.xml.gz</loc>
      <lastmod>2005-01-01</lastmod>
   </sitemap>
</sitemapindex>`);
    expect(parsed).toEqual({
      kind: 'sitemapindex',
      error: null,
      entries: [
        { loc: 'http://www.example.com/sitemap1.xml.gz', lastmod: '2004-10-01T18:23:17.000Z' },
        { loc: 'http://www.example.com/sitemap2.xml.gz', lastmod: '2005-01-01T00:00:00.000Z' },
      ],
    });
  });

  it("decodes XML's five entities and character references, and trims", () => {
    const parsed = parseSitemap(
      urlset(
        ['https://example.com/?a=1&amp;b=2&#38;c=3&#x26;d=4'],
        ['https://example.com/it&apos;s-&quot;q&quot;-&lt;b&gt;'],
        ['\n    https://example.com/spaced/ \n  ', ' 2026-01-02 '],
      ),
    );
    expect(parsed.error).toBeNull();
    expect(parsed.entries).toEqual([
      { loc: 'https://example.com/?a=1&b=2&c=3&d=4', lastmod: null },
      { loc: "https://example.com/it's-%22q%22-%3Cb%3E", lastmod: null },
      { loc: 'https://example.com/spaced/', lastmod: '2026-01-02T00:00:00.000Z' },
    ]);
  });

  it('expands no entity of its own: a DOCTYPE may define them, using one is an error', () => {
    const lol = `<?xml version="1.0"?>
<!DOCTYPE urlset [
  <!ENTITY lol "lol">
  <!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">
  <!-- ] > a comment that looks like the end -->
]>
<urlset xmlns="${NS}">
  <url><loc>https://example.com/first</loc></url>
  <url><loc>https://example.com/&lol2;</loc></url>
</urlset>`;
    const parsed = parseSitemap(lol);
    expect(parsed.kind).toBe('urlset');
    expect(parsed.entries).toEqual([{ loc: 'https://example.com/first', lastmod: null }]);
    expect(parsed.error).toMatch(/^Not valid XML at line 9: .*entity/);
    expect(parseSitemap(lol.replace('&lol2;', 'second')).entries).toHaveLength(2);
    expect(parseSitemap(urlset(['https://example.com/&nbsp;'])).error).toMatch(/entity/);
    expect(parseSitemap(urlset(['https://example.com/?a=1&b=2'])).error).toMatch(/stray &/);
    expect(parseSitemap(urlset(['https://example.com/&#X26;'])).error).toMatch(/stray &/);
    expect(parseSitemap(urlset(['https://example.com/&#0;'])).error).toMatch(/entity/);
  });

  it('takes CDATA as it is', () => {
    const parsed = parseSitemap(`<urlset xmlns="${NS}"><url><loc> <![CDATA[https://example.com/?a=1&b=<2>]]> </loc></url></urlset>`);
    expect(parsed).toEqual({ kind: 'urlset', error: null, entries: [{ loc: 'https://example.com/?a=1&b=%3C2%3E', lastmod: null }] });
  });

  it('reads elements by namespace, whatever their prefix', () => {
    const parsed = parseSitemap(`<?xml version="1.0"?>
<sm:urlset xmlns:sm="${NS}">
  <sm:url><sm:loc>https://example.com/a</sm:loc><sm:lastmod>2026-01-02</sm:lastmod></sm:url>
  <url><loc>https://example.com/no-namespace</loc></url>
</sm:urlset>`);
    expect(parsed).toEqual({ kind: 'urlset', error: null, entries: [{ loc: 'https://example.com/a', lastmod: '2026-01-02T00:00:00.000Z' }] });
    // Google's namespace from before sitemaps.org, and none at all.
    expect(parseSitemap(`<urlset xmlns="http://www.google.com/schemas/sitemap/0.84"><url><loc>https://example.com/old</loc></url></urlset>`).entries).toHaveLength(1);
    expect(parseSitemap(`<urlset><url><loc>https://example.com/bare</loc></url></urlset>`).entries).toHaveLength(1);
  });

  it("never takes an extension's loc for a page's", () => {
    const parsed = parseSitemap(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="${NS}"
        xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"
        xmlns:video="http://www.google.com/schemas/sitemap-video/1.1"
        xmlns:news="http://www.google.com/schemas/sitemap-news/0.9"
        xmlns:xhtml="http://www.w3.org/1999/xhtml">
  <url>
    <foo:loc xmlns:foo="urn:example:other">https://example.com/not-this</foo:loc>
    <image:loc>https://example.com/nor-this.jpg</image:loc>
    <loc>https://example.com/page</loc>
    <xhtml:link rel="alternate" hreflang="de" href="https://example.com/de/page"/>
    <image:image><image:loc>https://example.com/image.jpg</image:loc></image:image>
    <video:video>
      <video:thumbnail_loc>https://example.com/thumb.jpg</video:thumbnail_loc>
      <video:content_loc>https://example.com/video.mp4</video:content_loc>
    </video:video>
    <news:news>
      <news:publication><news:name>Example News</news:name><news:language>en</news:language></news:publication>
      <news:publication_date>2026-12-01</news:publication_date>
      <news:title>A title &amp; more</news:title>
    </news:news>
  </url>
</urlset>`);
    expect(parsed).toEqual({ kind: 'urlset', error: null, entries: [{ loc: 'https://example.com/page', lastmod: null }] });
  });

  it('skips a loc that is not a full http or https URL, and reads odd but valid XML', () => {
    const parsed = parseSitemap(`<urlset xmlns="${NS}" data-note='a > b'>
  <url><loc>/relative/</loc></url>
  <url><loc>mailto:someone@example.com</loc></url>
  <url/>
  <url><loc/><lastmod>2026-01-01</lastmod></url>
  <url ><loc >https://example.com/ok</loc ><!-- <url><loc>https://example.com/commented</loc></url> --></url>
  <?wpl7 ignore?>
</urlset >`);
    expect(parsed).toEqual({ kind: 'urlset', error: null, entries: [{ loc: 'https://example.com/ok', lastmod: null }] });
    expect(parseSitemap(`<urlset xmlns="${NS}"/>`)).toEqual({ kind: 'urlset', entries: [], error: null });
  });

  it('skips one the protocol calls too long, as it is written in a request', () => {
    const [longest, longer] = [2047, 2048].map((length) => 'https://example.com/'.padEnd(length, 'a')) as [string, string];
    // Each of these takes six characters there.
    const accents = `https://example.com/${'é'.repeat(400)}`;
    const kept = { kind: 'urlset', entries: [{ loc: longest, lastmod: null }], error: null };
    expect(parseSitemap(urlset([longer], [accents], [longest]))).toEqual(kept);
    expect(parseSitemap([longer, accents, longest].join('\n'))).toEqual(kept);
  });

  it('reads a text sitemap: one full URL a line', () => {
    const parsed = parseSitemap('\uFEFFhttps://example.com/a\r\nhttps://example.com/b\r\n\r\nnot a url\r\n/relative\r\n  https://example.com/c  ');
    expect(parsed).toEqual({
      kind: 'urlset',
      error: null,
      entries: ['https://example.com/a', 'https://example.com/b', 'https://example.com/c'].map((loc) => ({ loc, lastmod: null })),
    });
  });

  it('leaves out the last line of a text sitemap that was cut off: half an address is a page nobody has', () => {
    const text = 'https://example.com/a/\nhttps://example.com/b/\nhttps://example.com/categ';
    expect(parseSitemap(text, true)).toEqual({ kind: 'urlset', entries: ['a', 'b'].map((p) => ({ loc: `https://example.com/${p}/`, lastmod: null })), error: null });
    expect(parseSitemap(text).entries).toHaveLength(3);
    // Of XML, a page counts once its element is closed.
    const xml = urlset(['https://example.com/a/'], ['https://example.com/b/']);
    const cut = xml.slice(0, xml.indexOf('https://example.com/b/') + 21);
    expect(parseSitemap(cut, true).entries).toEqual([{ loc: 'https://example.com/a/', lastmod: null }]);
  });

  it('says why an HTML page, a feed, an empty file or plain words are not a sitemap', () => {
    const html = parseSitemap('<!doctype html>\n<html lang=en><head><meta charset=utf-8><title>Home</title></head><body>&nbsp;</body></html>');
    expect(html).toEqual({ kind: 'unknown', entries: [], error: 'Not a sitemap: the file is <html>, not <urlset> or <sitemapindex>.' });
    expect(parseSitemap('<?xml version="1.0"?><rss version="2.0"><channel></channel></rss>').error).toMatch(/<rss>/);
    expect(parseSitemap('<feed xmlns="http://www.w3.org/2005/Atom"></feed>').kind).toBe('unknown');
    expect(parseSitemap('  \n ')).toEqual({ kind: 'unknown', entries: [], error: 'The file is empty.' });
    expect(parseSitemap('Not Found')).toMatchObject({ kind: 'unknown', entries: [] });
  });

  it('says where XML breaks, and keeps the pages before it', () => {
    const mismatched = parseSitemap(`<urlset xmlns="${NS}">
  <url><loc>https://example.com/a</loc></url>
  <url><loc>https://example.com/b</lo></url>
</urlset>`);
    expect(mismatched).toEqual({
      kind: 'urlset',
      entries: [{ loc: 'https://example.com/a', lastmod: null }],
      error: 'Not valid XML at line 3: </lo> closes <loc>.',
    });
    const cut = parseSitemap(urlset(['https://example.com/a'], ['https://example.com/b']).slice(0, -30));
    expect(cut.entries).toEqual([{ loc: 'https://example.com/a', lastmod: null }]);
    expect(cut.error).toMatch(/the file ends inside <loc>/);
    expect(parseSitemap(`<urlset xmlns="${NS}"><url><loc>https://example.com/a</loc></url>`).error).toMatch(/ends inside <urlset>/);
    expect(parseSitemap(`<urlset xmlns="${NS}"><url a="1"b="2"/></urlset>`).error).toMatch(/no space before/);
    expect(parseSitemap(`<urlset xmlns="${NS}"><url a=1/></urlset>`).error).toMatch(/broken attribute/);
    expect(parseSitemap(`<urlset xmlns="${NS}"> 1 < 2 </urlset>`).error).toMatch(/starts no tag/);
    expect(parseSitemap(`<?xml version="1.0"?>\n<!-- nothing -->`).error).toMatch(/no root element/);
    expect(parseSitemap(`junk <urlset/>`).kind).toBe('unknown');
    expect(parseSitemap(`<?xml version="1.0"?>\ntext<urlset/>`).error).toMatch(/text outside the root element/);
  });
});

describe('a sitemap made to take long', () => {
  it('is read as fast as any other of its size, and only as deep as a sitemap goes', () => {
    const many = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i)).join('');
    let parsed = parseSitemap('');
    const nested = `<urlset xmlns="${NS}">${many(20_000, (i) => `<a xmlns:n${i}="x">`)}`;
    expect(cpuMs(() => (parsed = parseSitemap(nested)))).toBeLessThan(1000);
    expect(parsed.error).toMatch(/nested too deeply/);
    const declared = `<urlset xmlns="${NS}" ${many(20_000, (i) => `xmlns:n${i}="x" `)}>${many(20_000, () => '<a xmlns:b="y"/>')}<url><loc>https://example.com/a</loc></url></urlset>`;
    expect(cpuMs(() => (parsed = parseSitemap(declared)))).toBeLessThan(1000);
    expect(parsed).toEqual({ kind: 'urlset', entries: [{ loc: 'https://example.com/a', lastmod: null }], error: null });
  });

  it('takes the nearest declaration of a prefix, and forgets it where its element ends', () => {
    const parsed = parseSitemap(`<s:urlset xmlns:s="${NS}" xmlns:o="urn:other">
      <o:url xmlns:o="${NS}"><o:loc>https://example.com/own</o:loc></o:url>
      <o:url><o:loc>https://example.com/other</o:loc></o:url>
      <s:url xmlns:s="urn:other"><s:loc>https://example.com/other</s:loc></s:url>
      <s:url><x:image xmlns:x="urn:x"><s:loc>https://example.com/image.jpg</s:loc></x:image><s:loc>https://example.com/last</s:loc></s:url>
    </s:urlset>`);
    expect(parsed.entries.map((e) => e.loc)).toEqual(['https://example.com/own', 'https://example.com/last']);
  });
});

describe("reading a site's sitemaps", () => {
  const ROOT = 'https://example.com/sitemap_index.xml';
  const POSTS = 'https://example.com/post-sitemap.xml';
  const PAGES = 'https://example.com/page-sitemap.xml';

  it('reads an index and its sitemaps, each page once with its newest lastmod', async () => {
    const { get, calls } = web({
      [ROOT]: { body: sitemapIndex([POSTS, '2026-12-01'], [PAGES], [POSTS]) },
      [POSTS]: { body: urlset(['https://example.com/a', '2026-01-01'], ['https://example.com/b', '2026-03-01']) },
      [PAGES]: { body: urlset(['https://example.com/a', '2026-02-01'], ['https://example.com/b'], ['https://example.com/c']) },
    });
    const read = await readSitemaps([ROOT], get);
    expect(calls).toEqual([ROOT, POSTS, PAGES]);
    expect(read.files).toEqual([
      { url: ROOT, via: null, alias: false, kind: 'sitemapindex', status: 200, urls: 3, cut: false, lastmod: null, error: null, later: false, skipped: false },
      { url: POSTS, via: ROOT, alias: false, kind: 'urlset', status: 200, urls: 2, cut: false, lastmod: iso('2026-12-01'), error: null, later: false, skipped: false },
      { url: PAGES, via: ROOT, alias: false, kind: 'urlset', status: 200, urls: 3, cut: false, lastmod: null, error: null, later: false, skipped: false },
    ]);
    expect(read.urls).toEqual([
      { loc: 'https://example.com/a', lastmod: iso('2026-02-01'), sitemaps: [POSTS, PAGES] },
      { loc: 'https://example.com/b', lastmod: iso('2026-03-01'), sitemaps: [POSTS, PAGES] },
      { loc: 'https://example.com/c', lastmod: null, sitemaps: [PAGES] },
    ]);
    expect(read).toMatchObject({ truncated: false, errors: [] });
  });

  it('unpacks gzip, and reads text sitemaps', async () => {
    const gz = 'https://example.com/sitemap1.xml.gz';
    const txt = 'https://example.com/sitemap.txt';
    const { get } = web({
      [ROOT]: { body: zlib.gzipSync(sitemapIndex([gz], [txt])) },
      [gz]: { body: zlib.gzipSync(urlset(['https://example.com/zipped'])) },
      [txt]: { body: 'https://example.com/listed\nhttps://example.com/too\n' },
    });
    const read = await readSitemaps([ROOT], get);
    expect(read.files.map((f) => [f.kind, f.urls, f.error])).toEqual([
      ['sitemapindex', 2, null],
      ['urlset', 1, null],
      ['urlset', 2, null],
    ]);
    expect(read.urls.map((u) => u.loc)).toEqual(['https://example.com/zipped', 'https://example.com/listed', 'https://example.com/too']);
  });

  it('refuses a file over maxBytes, packed or not, and gzip that does not unpack', async () => {
    const bomb = 'https://example.com/bomb.xml.gz';
    const big = 'https://example.com/big.xml';
    const broken = 'https://example.com/broken.xml.gz';
    const { get } = web({
      [ROOT]: { body: sitemapIndex([bomb], [big], [broken], [POSTS]) },
      // A few KiB that unpack to 5 MiB.
      [bomb]: { body: zlib.gzipSync(Buffer.alloc(5 * 1024 * 1024, 0x20)) },
      [big]: { body: urlset(...Array.from({ length: 40_000 }, (_, i): Entry => [`https://example.com/p${i}`])) },
      [broken]: { body: Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x01, 0x02]) },
      [POSTS]: { body: urlset(['https://example.com/a']) },
    });
    const read = await readSitemaps([ROOT], get, { maxBytes: 1024 * 1024 });
    expect(read.files.map((f) => [f.url, f.urls, f.cut, f.error])).toEqual([
      [ROOT, 4, false, null],
      [bomb, 0, true, 'Larger than 1 MiB unpacked.'],
      [big, 0, true, 'Larger than 1 MiB.'],
      [broken, 0, false, expect.stringMatching(/^Gzip that does not unpack: /)],
      [POSTS, 1, false, null],
    ]);
    expect(read.truncated).toBe(true);
    expect(read.errors).toHaveLength(3);
    expect(read.urls.map((u) => u.loc)).toEqual(['https://example.com/a']);
  });

  it('reads the start of a file that is too large to get whole', async () => {
    const packed = 'https://example.com/packed.xml.gz';
    const all = urlset(['https://example.com/1'], ['https://example.com/2']);
    const { get } = web({
      [POSTS]: { body: all.slice(0, all.indexOf('/2')), truncated: true },
      [packed]: { body: zlib.gzipSync(all).subarray(0, 40), truncated: true },
    });
    const read = await readSitemaps([POSTS, packed], get);
    const error = expect.stringMatching(/^Larger than .+: only its start was read\.$/);
    expect(read.files).toMatchObject([
      { url: POSTS, urls: 1, cut: true, error, later: false },
      { url: packed, urls: 0, cut: true, error, later: false },
    ]);
    expect(read.urls.map((u) => u.loc)).toEqual(['https://example.com/1']);
    expect(read.truncated).toBe(true);
  });

  it('reads the first maxUrlsPerFile URLs of a file that lists more', async () => {
    const { get } = web({ [POSTS]: { body: urlset(['https://example.com/1'], ['https://example.com/2'], ['https://example.com/3'], ['https://example.com/4']) } });
    const read = await readSitemaps([POSTS], get, { maxUrlsPerFile: 3 });
    expect(read.files[0]).toMatchObject({ urls: 4, cut: true, error: 'Lists more than 3 URLs: the first 3 were read.' });
    expect(read.urls.map((u) => u.loc)).toEqual(['https://example.com/1', 'https://example.com/2', 'https://example.com/3']);
    expect(read.truncated).toBe(true);
  });

  it('looks at as many sitemaps in all as one index may list, and says which one lists more', async () => {
    const [first, second, more] = ['first', 'second', 'more'].map((name) => `https://example.com/${name}.xml`) as [string, string, string];
    const others = Array.from({ length: 3 }, (_, i): Entry => [`https://other.example/${i}.xml`]);
    const { get } = web({ [first]: { body: sitemapIndex([POSTS], ...others.slice(0, 2)) }, [second]: { body: sitemapIndex([POSTS], ...others, [more]) }, [POSTS]: { body: urlset(['https://example.com/a']) } });
    const read = async (maxUrlsPerFile: number) => {
      const { files, truncated } = await readSitemaps([first, second], get, { maxUrlsPerFile, allowed: (url) => new URL(url).hostname === 'example.com' });
      return { files: files.map((f) => [f.url, f.cut]), truncated };
    };
    const seen = [[first, false], [second, false], [POSTS, false], ...others.map(([url]) => [url, false])];
    expect(await read(7)).toEqual({ files: [...seen, [more, false]], truncated: false });
    expect(await read(6)).toEqual({ files: seen.with(1, [second, true]), truncated: true });
  });

  it('stops at maxUrls pages in all', async () => {
    const third = 'https://example.com/third-sitemap.xml';
    const { get, calls } = web({
      [ROOT]: { body: sitemapIndex([POSTS], [PAGES], [third]) },
      [POSTS]: { body: urlset(['https://example.com/1'], ['https://example.com/2'], ['https://example.com/3']) },
      [PAGES]: { body: urlset(['https://example.com/3', '2026-01-01'], ['https://example.com/4'], ['https://example.com/5']) },
      [third]: { body: urlset(['https://example.com/6']) },
    });
    const read = await readSitemaps([ROOT], get, { maxUrls: 4 });
    expect(read.urls.map((u) => [u.loc, u.lastmod, u.sitemaps])).toEqual([
      ['https://example.com/1', null, [POSTS]],
      ['https://example.com/2', null, [POSTS]],
      // Listed again with a lastmod, in the file that went over: that is still kept.
      ['https://example.com/3', iso('2026-01-01'), [POSTS, PAGES]],
      ['https://example.com/4', null, [PAGES]],
    ]);
    expect(calls).not.toContain(third);
    expect(read.truncated).toBe(true);
    expect(read.errors).toEqual([`Stopped at 4 pages, in ${PAGES}: the rest were not read.`]);
    // The one it stops in, and the index of the one it does not get to.
    expect(read.files.map((f) => [f.url, f.cut, f.error])).toEqual([
      [ROOT, true, null],
      [POSTS, false, null],
      [PAGES, true, null],
    ]);
  });

  it('says which index a limit cut, and that it missed a start', async () => {
    const [index, listed, last] = ['index', 'listed', 'last'].map((name) => `https://example.com/${name}.xml`) as [string, string, string];
    const site = {
      [POSTS]: { body: urlset(['https://example.com/1']) },
      [PAGES]: { body: urlset(['https://example.com/2'], ['https://example.com/3']) },
      [index]: { body: sitemapIndex([listed]) },
      [listed]: { body: urlset(['https://example.com/4']) },
      [last]: { body: urlset(['https://example.com/5']) },
    };
    const read = async (starts: string[], opts: { maxFiles?: number; maxUrls?: number }, pages: Parameters<typeof web>[0] = site) => {
      const { files, missed, truncated, errors } = await readSitemaps(starts, web(pages).get, opts);
      return { files: files.map((f) => [f.url, f.cut, f.error]), missed, truncated, errors };
    };
    expect(await read([POSTS, PAGES, index, last], { maxUrls: 2 })).toEqual({
      files: [[POSTS, false, null], [PAGES, true, null]],
      missed: true,
      truncated: true,
      errors: [`Stopped at 2 pages, in ${PAGES}: the rest were not read.`],
    });
    expect(await read([POSTS, PAGES, index, last], { maxFiles: 3 })).toMatchObject({ files: [[POSTS, false, null], [PAGES, false, null], [index, true, null]], missed: true });
    expect(await read([POSTS, index], { maxFiles: 2 })).toMatchObject({ files: [[POSTS, false, null], [index, true, null]], missed: false, truncated: true });
    // What the index lists was read before the limit, as the one that leads there.
    expect(await read([POSTS, index, PAGES], { maxUrls: 2 }, { ...site, [POSTS]: { status: 301, location: listed } })).toMatchObject({
      files: [[POSTS, false, null], [index, false, null], [PAGES, true, null]],
      missed: false,
    });
    expect(await read([POSTS, PAGES, index, last], {})).toMatchObject({ missed: false, truncated: false, errors: [] });
  });

  it('fetches at most maxFiles files', async () => {
    const children = Array.from({ length: 5 }, (_, i) => `https://example.com/sitemap-${i}.xml`);
    const { get, calls } = web({
      [ROOT]: { body: sitemapIndex(...children.map((c): Entry => [c])) },
      ...Object.fromEntries(children.map((c, i) => [c, { body: urlset([`https://example.com/page-${i}`]) }])),
    });
    const read = await readSitemaps([ROOT], get, { maxFiles: 3 });
    expect(calls).toEqual([ROOT, children[0], children[1]]);
    expect(read.urls).toHaveLength(2);
    expect(read.truncated).toBe(true);
    expect(read.errors).toEqual(['Stopped after 3 files: 3 more were not read.']);
    expect(read.files.map((f) => [f.url, f.cut])).toEqual([[ROOT, true], [children[0], false], [children[1], false]]);
  });

  it('follows up to three redirects, a relative Location too, and only where allowed', async () => {
    const allowed = (url: string) => new URL(url).hostname === 'example.com';
    const { get, calls } = web({
      'https://example.com/sitemap.xml': { status: 301, location: '/sitemap_index.xml' },
      [ROOT]: { body: sitemapIndex(['https://example.com/hop-1.xml'], ['https://example.com/away.xml'], ['https://example.com/loop-1.xml'], ['https://example.com/nowhere.xml']) },
      'https://example.com/hop-1.xml': { status: 302, location: 'https://example.com/hop-2.xml' },
      'https://example.com/hop-2.xml': { status: 307, location: 'hop-3.xml' },
      'https://example.com/hop-3.xml': { status: 308, location: 'https://example.com/landed.xml#top' },
      'https://example.com/landed.xml': { body: urlset(['https://example.com/landed']) },
      'https://example.com/away.xml': { status: 301, location: 'https://elsewhere.example/sitemap.xml' },
      'https://example.com/loop-1.xml': { status: 301, location: '/loop-2.xml' },
      'https://example.com/loop-2.xml': { status: 301, location: '/loop-3.xml' },
      'https://example.com/loop-3.xml': { status: 301, location: '/loop-4.xml' },
      'https://example.com/loop-4.xml': { status: 301, location: '/loop-5.xml' },
      'https://example.com/nowhere.xml': { status: 302 },
    });
    const read = await readSitemaps(['https://example.com/sitemap.xml', 'https://elsewhere.example/sitemap.xml'], get, { allowed });
    expect(read.files.map((f) => [f.url, f.status, f.error])).toEqual([
      ['https://example.com/sitemap.xml', 200, null],
      ['https://elsewhere.example/sitemap.xml', null, 'Not fetched: the panel may not fetch this address.'],
      ['https://example.com/hop-1.xml', 200, null],
      ['https://example.com/away.xml', 301, 'Redirects to https://elsewhere.example/sitemap.xml, which the panel may not fetch.'],
      ['https://example.com/loop-1.xml', 301, 'Redirects more than 3 times.'],
      ['https://example.com/nowhere.xml', 302, 'HTTP 302 without saying where to.'],
    ]);
    expect(read.urls).toEqual([{ loc: 'https://example.com/landed', lastmod: null, sitemaps: ['https://example.com/hop-1.xml'] }]);
    expect(calls.filter((url) => !allowed(url))).toEqual([]);
    expect(calls.filter((url) => url.includes('loop-'))).toHaveLength(4);
  });

  it('reads one that leads to another of them by the address of that one', async () => {
    const [main, all, page] = ['https://example.com/main.xml', 'https://example.com/all.xml', 'https://example.com/a'];
    const { get, calls } = web({ [main]: { status: 301, location: all }, [all]: { body: urlset([page]) } });
    for (const starts of [[main, all], [all, main]]) {
      const read = await readSitemaps(starts, get);
      expect(read.files.map((f) => [f.url, f.alias, f.error])).toEqual(starts.map((url) => [url, url === main, null]));
      expect(read.urls).toEqual([{ loc: page, lastmod: null, sitemaps: [all] }]);
    }
    expect(calls).toEqual([main, all, all, main]);
    // In an index each is one of its own, whose pages are missing then. Two that lead to each other are none at all.
    for (const target of [ROOT, POSTS]) {
      const index = web({ [ROOT]: { body: sitemapIndex([PAGES], [POSTS]) }, [PAGES]: { status: 302, location: target }, [POSTS]: { body: urlset([page]) } });
      expect((await readSitemaps([ROOT], index.get)).errors).toEqual([`${PAGES}: Redirects to ${target}, another of the sitemaps.`]);
    }
    const circle = web({ [main]: { status: 301, location: all }, [all]: { status: 301, location: main } });
    expect((await readSitemaps([main, all], circle.get)).errors).toEqual([`${all}: Redirects to ${main}, another of the sitemaps.`]);
  });

  it('skips a sitemap whose lastmod in the index is the one seen last time', async () => {
    const same = 'https://example.com/same.xml';
    const moved = 'https://example.com/moved.xml';
    const undated = 'https://example.com/undated.xml';
    const { get, calls } = web({
      [ROOT]: { body: sitemapIndex([same, '2026-12-01'], [moved, '2026-12-20T10:00:00+01:00'], [undated]) },
      [same]: { body: urlset(['https://example.com/same']) },
      [moved]: { body: urlset(['https://example.com/moved']) },
      [undated]: { body: urlset(['https://example.com/undated']) },
    });
    const seen = new Map([
      [same, iso('2026-12-01')],
      [moved, iso('2026-12-01')],
      [undated, null],
    ]);
    const read = await readSitemaps([ROOT], get, { seen });
    expect(calls).toEqual([ROOT, moved, undated]);
    expect(read.files.find((f) => f.url === same)).toEqual({
      url: same,
      via: ROOT,
      alias: false,
      kind: 'unknown',
      status: null,
      urls: 0,
      cut: false,
      lastmod: '2026-12-01T00:00:00.000Z',
      error: null,
      later: false,
      skipped: true,
    });
    expect(read.files.find((f) => f.url === moved)).toMatchObject({ lastmod: '2026-12-20T09:00:00.000Z', skipped: false });
    expect(read.urls.map((u) => u.loc)).toEqual(['https://example.com/moved', 'https://example.com/undated']);
  });

  it('records a file that fails and reads on', async () => {
    const gone = 'https://example.com/gone.xml';
    const down = 'https://example.com/down.xml';
    const bad = 'https://example.com/bad.xml';
    const { get } = web({
      [ROOT]: { body: sitemapIndex([gone], [down], [bad], [POSTS]) },
      [down]: new Error('connect ECONNREFUSED 192.0.2.10:443'),
      [bad]: { body: `<urlset xmlns="${NS}"><url><loc>https://example.com/early</loc></url><url><loc>https://example.com/late` },
      [POSTS]: { body: urlset(['https://example.com/a']) },
    });
    const read = await readSitemaps([ROOT, 'ftp://example.com/sitemap.xml'], get);
    expect(read.files.map((f) => [f.url, f.status, f.urls, f.error])).toEqual([
      ['ftp://example.com/sitemap.xml', null, 0, 'Not an http or https address.'],
      [ROOT, 200, 4, null],
      [gone, 404, 0, 'The server answered HTTP 404.'],
      [down, null, 0, 'connect ECONNREFUSED 192.0.2.10:443'],
      [bad, 200, 1, 'Not valid XML at line 1: the file ends inside <loc>.'],
      [POSTS, 200, 1, null],
    ]);
    expect(read.errors).toHaveLength(4);
    expect(read.truncated).toBe(false);
    expect(read.urls.map((u) => u.loc)).toEqual(['https://example.com/early', 'https://example.com/a']);
  });

  it('never fetches a URL twice', async () => {
    const [circle, there] = ['https://example.com/circle.xml', 'https://example.com/there.xml'];
    const { get, calls } = web({
      [ROOT]: { body: sitemapIndex([POSTS], [ROOT], [`${POSTS}#again`], [PAGES], [circle]) },
      [POSTS]: { body: urlset(['https://example.com/a']) },
      [PAGES]: { status: 301, location: POSTS },
      [circle]: { status: 302, location: there },
      [there]: { status: 302, location: circle },
    });
    const read = await readSitemaps([ROOT, ROOT], get);
    expect(calls).toEqual([ROOT, POSTS, PAGES, circle, there]);
    expect(read.files.map((f) => [f.url, f.error])).toEqual([
      [ROOT, null],
      [POSTS, null],
      [PAGES, `Redirects to ${POSTS}, another of the sitemaps.`],
      [circle, `Redirects back to ${circle}.`],
    ]);
    expect(read.errors).toHaveLength(2);
  });

  it('reads an index inside an index, and no deeper', async () => {
    const nested = 'https://example.com/nested-index.xml';
    const deeper = 'https://example.com/deeper-index.xml';
    const { get, calls } = web({
      [ROOT]: { body: sitemapIndex([nested]) },
      [nested]: { body: sitemapIndex([POSTS], [deeper]) },
      [POSTS]: { body: urlset(['https://example.com/a']) },
      [deeper]: { body: sitemapIndex([PAGES]) },
      [PAGES]: { body: urlset(['https://example.com/b']) },
    });
    const read = await readSitemaps([ROOT], get);
    expect(calls).toEqual([ROOT, nested, POSTS, deeper]);
    // Each after the one that lists it.
    expect(read.files.map((f) => [f.url, f.via])).toEqual([
      [ROOT, null],
      [nested, ROOT],
      [POSTS, nested],
      [deeper, nested],
    ]);
    expect(read.files.at(-1)).toMatchObject({ url: deeper, kind: 'sitemapindex', cut: true, error: 'An index inside 2 other indexes: the sitemaps it lists were not read.' });
    expect(read.urls.map((u) => u.loc)).toEqual(['https://example.com/a']);
    expect(read.truncated).toBe(true);
  });
});

describe("finding a site's sitemaps", () => {
  it("lists the robots.txt's sitemaps and the usual addresses", () => {
    const robots = parseRobots(
      ['Sitemap: https://example.com/a.xml', 'Sitemap: https://example.com/a.xml#top', 'Sitemap: ftp://example.com/b.xml', 'Sitemap: /relative.xml', 'Sitemap: https://cdn.example.net/c.xml'].join('\n'),
    );
    expect(sitemapCandidates('https://example.com/', robots)).toEqual({
      fromRobots: ['https://example.com/a.xml', 'https://cdn.example.net/c.xml'],
      defaults: ['https://example.com/wp-sitemap.xml', 'https://example.com/sitemap_index.xml', 'https://example.com/sitemap.xml'],
    });
    expect(sitemapCandidates('https://example.com/blog', null).defaults[0]).toBe('https://example.com/blog/wp-sitemap.xml');
  });

  it("takes the robots.txt's sitemaps without fetching anything", async () => {
    const { get, calls } = web({});
    expect(await findSitemaps('https://example.com', parseRobots('Sitemap: https://example.com/s.xml'), get)).toEqual({ starts: ['https://example.com/s.xml'], unanswered: [], other: false });
    expect(calls).toEqual([]);
  });

  it('otherwise takes the first usual address that answers with a sitemap, where its redirects end', async () => {
    const { get, calls } = web({
      'https://example.com/sitemap_index.xml': { body: '<!DOCTYPE html><html><body>Home</body></html>' },
      'https://example.com/sitemap.xml': { status: 301, location: '/sitemap-main.xml' },
      'https://example.com/sitemap-main.xml': { body: urlset(['https://example.com/']) },
    });
    expect(await findSitemaps('https://example.com', null, get)).toEqual({ starts: ['https://example.com/sitemap-main.xml'], unanswered: [], other: true });
    expect(calls).toEqual([
      'https://example.com/wp-sitemap.xml',
      'https://example.com/sitemap_index.xml',
      'https://example.com/sitemap.xml',
      'https://example.com/sitemap-main.xml',
    ]);
    const wordpress = web({ 'https://example.com/wp-sitemap.xml': { body: sitemapIndex(['https://example.com/wp-sitemap-posts-post-1.xml']) } });
    expect((await findSitemaps('https://example.com', parseRobots('User-agent: *\nDisallow:'), wordpress.get)).starts).toEqual(['https://example.com/wp-sitemap.xml']);
    expect(wordpress.calls).toHaveLength(1);
  });

  it('names the usual addresses asked before that did not answer, for one may be there all the same', async () => {
    const { get, calls } = web({
      // Gone: there is no sitemap there.
      'https://example.com/wp-sitemap.xml': { status: 410 },
      'https://example.com/sitemap_index.xml': { status: 503 },
      'https://example.com/sitemap.xml': new Error('timeout'),
    });
    expect(await findSitemaps('https://example.com', null, get)).toEqual({
      starts: [],
      unanswered: [
        { url: 'https://example.com/sitemap_index.xml', error: 'The server answered HTTP 503.' },
        { url: 'https://example.com/sitemap.xml', error: 'timeout' },
      ],
      other: false,
    });
    expect(calls).toHaveLength(3);
    const later = web({ 'https://example.com/wp-sitemap.xml': { status: 429 }, 'https://example.com/sitemap.xml': { body: urlset(['https://example.com/']) } });
    expect(await findSitemaps('https://example.com', null, later.get)).toEqual({
      starts: ['https://example.com/sitemap.xml'],
      unanswered: [{ url: 'https://example.com/wp-sitemap.xml', error: 'The server answered HTTP 429.' }],
      other: false,
    });
  });

  it('asks only where allowed', async () => {
    const none = web({});
    expect(await findSitemaps('https://example.com', null, none.get, { allowed: () => false })).toEqual({ starts: [], unanswered: [], other: false });
    expect(none.calls).toEqual([]);
  });
});

describe('what changed between two reads', () => {
  it('finds pages added, changed and removed', () => {
    const previous = new Map<string, string | null>([
      ['https://example.com/a', iso('2026-01-01')],
      ['https://example.com/b', null],
      ['https://example.com/c', iso('2026-01-01')],
      ['https://example.com/d', iso('2026-03-01')],
      ['https://example.com/f', iso('2026-03-01')],
    ]);
    const current = [
      { loc: 'https://example.com/a', lastmod: iso('2026-02-01') },
      { loc: 'https://example.com/b', lastmod: iso('2026-01-05') },
      { loc: 'https://example.com/d', lastmod: iso('2026-02-01') },
      { loc: 'https://example.com/e', lastmod: null },
      { loc: 'https://example.com/e', lastmod: iso('2026-04-01') },
      { loc: 'https://example.com/f', lastmod: null },
    ];
    expect(diffPages(previous, current)).toEqual({
      added: ['https://example.com/e'],
      changed: ['https://example.com/a', 'https://example.com/b'],
      removed: ['https://example.com/c'],
    });
    expect(diffPages(new Map(), [])).toEqual({ added: [], changed: [], removed: [] });
  });
});

describe('what was read of the sitemaps since some time', () => {
  /** `cut` by a limit, also before a mistake it has (`both`), or before its first page (`cut off`). */
  type How = 'whole' | 'part' | 'cut' | 'both' | 'cut off' | 'nothing' | 'empty' | 'alias';
  type Files = [name: string, how: How, via?: string][];
  /**
   * Reads one after the other, each file as [its name, how it was read, the index that lists it]: which of them each
   * finds late, and what is left to read after the last. `named`: robots.txt names those without an index.
   */
  const reads = (...each: { named?: boolean; missed?: boolean; emptyCounts?: boolean; changesFrom?: 'wordpress' | 'sitemaps'; files: Files }[]) => {
    let before = NOTHING_READ;
    const late = each.map(({ named = true, missed = false, emptyCounts = true, changesFrom = 'sitemaps', files }) => {
      const read = files.map(
        ([url, how, via = null]): SitemapFile => ({
          url,
          via,
          alias: how === 'alias',
          kind: 'urlset',
          status: 200,
          urls: ['whole', 'part', 'cut', 'both'].includes(how) ? 1 : 0,
          cut: ['cut', 'both', 'cut off'].includes(how),
          lastmod: null,
          error: ['nothing', 'part', 'both'].includes(how) ? 'It has a mistake.' : null,
          later: false,
          skipped: false,
        }),
      );
      const now = readsSince(before, { files: read, missed }, { named, emptyCounts, changesFrom });
      before = now.reads;
      return [...now.late].join(' ');
    });
    return { late, left: [...before].filter(([url, how]) => url !== '' && how !== 'whole').map(([url, how]) => `${url}: ${how}`), kept: [...before.keys()].join(' ').trim() };
  };

  it('finds each late until it was read once', () => {
    const files = (posts: How, pages: How): Files => [['index', 'whole'], ['posts', posts, 'index'], ['pages', pages, 'index']];
    expect(reads({ files: files('whole', 'nothing') }, { files: files('nothing', 'nothing') }, { files: files('whole', 'whole') }, { files: files('whole', 'whole') })).toMatchObject({
      late: ['index posts pages', 'pages', 'pages', ''],
      left: [],
    });
    // One that fails later was read before.
    expect(reads({ files: files('whole', 'whole') }, { files: files('whole', 'nothing') }, { files: files('whole', 'whole') })).toMatchObject({ late: ['index posts pages', '', ''], left: [] });
  });

  it('takes one it has not heard of for new, unless what lists it was not read before', () => {
    const more: Files = [['index', 'whole'], ['old', 'whole', 'index'], ['new', 'whole', 'index']];
    expect(reads({ files: more.slice(0, 2) }, { files: more }).late).toEqual(['index old', '']);
    expect(reads({ files: [['index', 'nothing']] }, { files: more }, { files: more }).late).toEqual(['index', 'index old new', '']);
    // Nor one an index lists after a mistake it had.
    expect(reads({ files: [['index', 'part'], ['old', 'whole', 'index']] }, { files: more }, { files: more }).late).toEqual(['index old', 'index new', '']);
  });

  it('takes one robots.txt names for new only once it has named some, and one at a usual address never', () => {
    const [old, found, both]: { files: Files }[] = [{ files: [['old', 'whole']] }, { files: [['found', 'whole']] }, { files: [['old', 'whole'], ['found', 'whole']] }];
    const usual = { named: false };
    expect(reads({ ...old, ...usual }, both, both, { files: [['newer', 'whole']] }).late).toEqual(['old', 'found', '', '']);
    // However often robots.txt named none before.
    expect(reads({ ...old, ...usual }, { ...old, ...usual }, { ...old, ...usual }, both).late).toEqual(['old', '', '', 'found']);
    expect(reads(old, { ...found, ...usual }, { ...found, ...usual }).late).toEqual(['old', 'found', '']);
    // Read once, it stays so while robots.txt names others for a while.
    expect(reads(old, { ...found, ...usual }, old, { ...found, ...usual }).late).toEqual(['old', 'found', '', '']);
  });

  it('goes on with the part of one before its mistake, and finds it late once in all of it', () => {
    const file = (how: How) => ({ files: [['posts', how]] as Files });
    expect(reads(file('part'), file('part'), file('nothing'), file('whole'), file('part'), file('whole')).late).toEqual(['posts', '', '', 'posts', '', '']);
    expect(reads(file('nothing'), file('part'), file('whole'), file('whole')).late).toEqual(['posts', 'posts', 'posts', '']);
  });

  it('finds all of them late where WordPress says what is new, until each was read whole', () => {
    const wordPress = (...files: Files) => ({ files, changesFrom: 'wordpress' as const });
    // The one that fails has another name by the time it answers, or its pages are in the other.
    expect(reads(wordPress(['a', 'whole'], ['b', 'nothing']), wordPress(['a', 'whole'], ['c', 'whole']), wordPress(['a', 'whole'], ['c', 'whole'], ['b', 'whole']), wordPress(['a', 'whole'], ['d', 'whole'])).late).toEqual(['a b', 'a c', 'a c b', '']);
    const index = (...files: Files) => wordPress(['index', 'whole'], ...files.map(([name, how]): Files[number] => [name, how, 'index']));
    expect(reads(index(['a', 'whole'], ['b', 'nothing']), index(['a', 'whole'], ['c', 'part']), index(['a', 'whole'], ['b', 'whole'], ['c', 'whole']), index(['a', 'whole'], ['d', 'whole'])).late).toEqual(['index a b', 'index a c', 'index a b c', '']);
    // One that is named only then, and fails as well, stays to be read.
    expect(reads(wordPress(['a', 'nothing']), wordPress(['a', 'whole'], ['b', 'nothing']), wordPress(['a', 'whole'], ['b', 'whole'])).late).toEqual(['a', 'a b', 'a b']);
    // One read once counts, though it fails or is empty while another is left.
    expect(reads(index(['a', 'whole'], ['b', 'nothing']), index(['a', 'nothing'], ['b', 'whole']))).toMatchObject({ left: [], kept: 'index' });
    const empty = index(['a', 'empty'], ['b', 'empty']);
    expect(reads(index(['a', 'empty'], ['b', 'nothing']), empty, empty)).toMatchObject({ left: [], kept: 'index' });
    // A robots.txt that names none, for good, is no reason.
    const usual = { ...wordPress(['a', 'whole']), named: false };
    expect(reads(usual, usual).late).toEqual(['a', '']);
    // What comes before a mistake may have come after another one until now.
    const mistakes = (how: How) => wordPress(['posts', how]);
    expect(reads(mistakes('part'), mistakes('part'), mistakes('nothing'), mistakes('whole'), mistakes('part'), mistakes('whole')).late).toEqual(['posts', 'posts', 'posts', 'posts', '', '']);
  });

  it('finds one late as long as a limit cuts it: that comes at another place each time', () => {
    const file = (how: How) => ({ files: [['posts', how]] as Files });
    expect(reads(file('cut'), file('cut'), file('nothing'), file('cut'), file('whole'), file('cut')).late).toEqual(['posts', 'posts', 'posts', 'posts', 'posts', '']);
    // One that has a mistake too, further on: as far as that it is read once no limit cuts it.
    expect(reads(file('both'), file('part'), file('part'), file('whole')).late).toEqual(['posts', 'posts', '', 'posts']);
    // The mistake may be gone by the time a limit cuts it.
    expect(reads(file('part'), file('cut'), file('part')).late).toEqual(['posts', 'posts', '']);
    // Of one cut off before its first page nobody knows whether it is empty.
    expect(reads(file('cut off'), file('cut off'), file('whole'), file('whole')).late).toEqual(['posts', 'posts', 'posts', '']);
    // So too with an index, and what it lists that was not read. What was goes on.
    const [cut, more, all]: Files[] = [
      [['index', 'both'], ['a', 'whole', 'index']],
      [['index', 'cut'], ['a', 'whole', 'index'], ['b', 'whole', 'index']],
      [['index', 'whole'], ['a', 'whole', 'index'], ['b', 'whole', 'index'], ['c', 'whole', 'index']],
    ];
    expect(reads({ files: cut! }, { files: more! }, { files: all! }, { files: [...all!, ['d', 'whole', 'index']] }).late).toEqual(['index a', 'index b', 'index c', '']);
    const mistaken = all!.with(0, ['index', 'part']);
    expect(reads({ files: cut! }, { files: mistaken }, { files: [...mistaken, ['d', 'whole', 'index']] }).late).toEqual(['index a', 'index b c', '']);
    // And with robots.txt, when a limit kept some that it names from being read.
    const names = (...names: string[]): Files => names.map((name) => [name, 'whole']);
    const missed = true;
    expect(reads({ files: names('a'), missed }, { files: names('a', 'b'), missed }, { files: names('a', 'b', 'c') }, { files: names('a', 'b', 'c', 'd') }).late).toEqual(['a', 'b', 'c', '']);
    // Once it was read whole, one it names is new, also while another is missed.
    expect(reads({ files: names('a') }, { files: names('b', 'a'), missed }).late).toEqual(['a', '']);
  });

  it('takes an empty one for read when it is so twice in a row, where that counts', () => {
    const file = (how: How) => ({ files: [['news', how]] as Files });
    expect(reads(file('empty'), file('whole'), file('whole')).late).toEqual(['news', 'news', '']);
    expect(reads(file('empty'), file('empty'), file('whole')).late).toEqual(['news', 'news', '']);
    expect(reads(file('empty'), file('nothing'), file('empty'), file('whole'), file('whole')).late).toEqual(['news', 'news', 'news', 'news', '']);
    // One read in part was not empty: what comes after its mistake is still to be read.
    expect(reads(file('part'), file('empty'), file('empty'), file('whole'), file('whole')).late).toEqual(['news', '', '', 'news', '']);
    // So too an index, which lists its first sitemap later.
    const lists: Files = [['index', 'whole'], ['pages', 'whole', 'index']];
    expect(reads({ files: [['index', 'empty']] }, { files: [['index', 'empty']] }, { files: lists }).late).toEqual(['index', 'index', '']);
    // Where it does not, it stays to be read, however often it is empty.
    const no = { emptyCounts: false };
    expect(reads({ ...file('empty'), ...no }, { ...file('empty'), ...no }, { ...file('empty'), ...no }, { ...file('whole'), ...no }, { ...file('whole'), ...no }).late).toEqual(['news', 'news', 'news', 'news', '']);
  });

  it('takes none for read that leads to another, however often it does', () => {
    const file = (how: How) => ({ files: [['posts', 'whole'], ['pages', how]] as Files });
    expect(reads(file('alias'), file('alias'), file('alias'), file('whole'), file('whole')).late).toEqual(['posts pages', 'pages', 'pages', 'pages', '']);
  });

  it('remembers one that is not listed for a while, and what is left to read of it', () => {
    expect(reads({ files: [['a', 'whole'], ['b', 'nothing']] }, { files: [['a', 'whole']] }, { files: [['a', 'whole'], ['b', 'whole']] })).toMatchObject({ late: ['a b', '', 'b'], left: [] });
  });

  it('keeps the last 1,000 it was named: a site can name others at every read', () => {
    const files = (from: number, to: number): Files => Array.from({ length: to - from }, (_, i) => [`${from + i}`, 'nothing']);
    const names = (from: number, to: number) => files(from, to).map(([name]) => name).join(' ');
    // Of those named again it goes by the last time. One more is kept: what robots.txt says.
    expect(reads({ files: files(0, 600) }, { files: files(0, 100) }, { files: files(600, 1200) }).kept).toBe(`${names(301, 600)} ${names(0, 100)} ${names(600, 1200)}`);
  });

  it('keeps nothing of what an index lists once all were read, however deep that is', () => {
    const files = (last: How): Files => [['index', 'whole'], ['nested', 'whole', 'index'], ['a', 'whole', 'nested'], ['b', last, 'nested'], ['c', 'whole', 'index']];
    expect(reads({ files: files('nothing') })).toMatchObject({ left: ['b: nothing'], kept: 'index nested a b c' });
    expect(reads({ files: files('nothing') }, { files: files('whole') }, { files: files('nothing') }, { files: files('whole') })).toMatchObject({ late: ['index nested a b c', 'b', '', ''], kept: 'index' });
    // An index that a limit cut does not say which it lists were read.
    expect(reads({ files: [['index', 'cut'], ['a', 'whole', 'index']] }).kept).toBe('index a');
  });
});

describe("pages that are not the site's", () => {
  it('counts other hosts, most first, and the wrong scheme on its own', () => {
    const urls = [
      'https://example.com/',
      'https://EXAMPLE.com:8443/shop/',
      'http://example.com/old',
      'https://www.example.com/',
      'https://cdn.example.net/a.pdf',
      'https://cdn.example.net/b.pdf',
      'http://cdn.example.net/c.pdf',
      'https://shop.example.com/',
      'not a url',
    ].map((loc) => ({ loc, lastmod: null }));
    expect(offSiteUrls(urls, ['Example.COM.', 'shop.example.com'], 'https')).toEqual({
      otherHosts: [
        { host: 'cdn.example.net', count: 3 },
        { host: 'www.example.com', count: 1 },
      ],
      wrongScheme: 1,
    });
    expect(offSiteUrls(urls.slice(0, 3), ['example.com'], 'http')).toEqual({ otherHosts: [], wrongScheme: 2 });
  });
});
