import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Hooks } from '../../src/modules/hooks.js';
import { checkCrawlers, parseRobots } from '../../src/modules/marketing/robots.js';
import { headTag, HOOKS_MU_PLUGIN_FILE, HOOKS_MU_PLUGIN_PATH, hubUrl, MAX_NOTED, parseContentEvent, renderHooksDropIn, SiteHooks } from '../../src/services/siteHooks.js';
import type { SiteRow } from '../../src/db/schema.js';

const silent = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined } as never;

/** What the plugin prints: each page with how many seconds ago it changed. */
const printed = (event: { changed?: unknown; removed?: unknown; overflow?: unknown; searchEngines?: unknown }) =>
  `WPL7-EVENT content ${JSON.stringify({ changed: {}, removed: {}, overflow: null, searchEngines: true, ...event })}`;

describe('the hooks plugin: what the cron run prints', () => {
  it('reads the changed and removed pages, and ignores everything else', () => {
    const out = [
      'Executed the cron event wp_version_check in 0.1s.',
      printed({ changed: { 'https://example.com/a/': 3, 'javascript:alert(1)': 3 }, removed: { 'https://example.com/b/': 0.25 } }),
      printed({ changed: { 'https://example.com/a/': 0, 'https://example.com/c/': 0, 'https://example.com/d/': 'now', 'https://example.com/e/': null }, removed: [] }),
      'WPL7-EVENT content {"changed": {', // cut short
      'Success: Executed a total of 1 cron event.',
    ].join('\n');
    expect(parseContentEvent(out)).toEqual({
      changed: ['https://example.com/a/', 'https://example.com/c/'],
      removed: ['https://example.com/b/'],
      overflow: false,
      searchEngines: true,
    });
  });

  it('lets search engines in only when all it printed says so', () => {
    const line = (searchEngines?: unknown) => printed({ changed: { 'https://example.com/': 1 }, searchEngines });
    expect(parseContentEvent(line(true))!.searchEngines).toBe(true);
    for (const out of [line(false), line(), line('1'), `${line(true)}\n${line(false)}`, `${line(false)}\n${line(true)}`]) {
      expect([out, parseContentEvent(out)!.searchEngines]).toEqual([out, false]);
    }
  });

  it('says nothing when nothing changed', () => {
    expect(parseContentEvent('Success: Executed a total of 0 cron events.')).toBeNull();
    expect(parseContentEvent(printed({}))).toBeNull();
    expect(parseContentEvent(printed({ changed: null, removed: 'https://example.com/', overflow: false }))).toBeNull();
  });

  it('passes on "everything changed"', () => {
    expect(parseContentEvent(printed({ overflow: 12.5 }))).toEqual({ changed: [], removed: [], overflow: true, searchEngines: true });
  });

  it('leaves out what changed before it was wanted', () => {
    const minuteAgo = Date.now() - 60_000;
    const out = printed({
      changed: { 'https://example.com/before/': 61, 'https://example.com/after/': 59 },
      removed: { 'https://example.com/gone-before/': 3600, 'https://example.com/gone-after/': 0 },
      overflow: 61,
    });
    expect(parseContentEvent(out, minuteAgo)).toEqual({ changed: ['https://example.com/after/'], removed: ['https://example.com/gone-after/'], overflow: false, searchEngines: true });
    expect(parseContentEvent(printed({ changed: { 'https://example.com/before/': 61 }, overflow: 61 }), minuteAgo)).toBeNull();
    // More than it keeps a list of, and the last of them since then: any page may have changed.
    expect(parseContentEvent(printed({ overflow: 59 }), minuteAgo)).toMatchObject({ overflow: true });
  });
});

describe('the hooks plugin: when a site has it', () => {
  const site = { id: 7, slug: 'shop', app: 'wordpress', kind: 'hosted', containerName: 'wp-shop' } as SiteRow;

  /** `noted`: the sites the module wants the changed pages of, from the time `since`. */
  function world(noted: number[] = [site.id], since = 1) {
    let on = true;
    const hooks = new Hooks(silent, (owner) => owner === 'core' || on);
    hooks.addFilter('site.noteChanges', 'marketing', (before, { siteId }) => (noted.includes(siteId) ? since : before));
    const writes: { name: string; content: string | null }[] = [];
    const fail = { next: false };
    const server = {
      siteFiles: {
        putDropIn: async (_container: string, name: string, content: string | null) => {
          if (fail.next) throw new Error('No such container');
          writes.push({ name, content });
          return content === null ? ('removed' as const) : ('written' as const);
        },
      },
    };
    const wrote: string[] = [];
    const cleared: number[] = [];
    const siteHooks = new SiteHooks({
      hooks,
      panelFiles: { wrote: (_id, p) => wrote.push(p) },
      log: silent,
      clearCaches: async (s) => void cleared.push(s.id),
    });
    return { hooks, server, writes, wrote, cleared, fail, siteHooks, noted, off: () => (on = false) };
  }

  it('has none while nothing needs it, and calls the site once to make sure', async () => {
    const w = world([8]);
    // A module that listens is not one that asked for this site's pages.
    w.hooks.on('site.contentChanged', 'marketing', () => undefined);
    expect(w.siteHooks.desired(site)).toBeNull();
    expect(await w.siteHooks.ensure(w.server as never, site)).toBe('removed');
    expect(await w.siteHooks.ensure(w.server as never, site)).toBe('absent');
    expect(w.writes).toEqual([{ name: HOOKS_MU_PLUGIN_FILE, content: null }]);
  });

  it('gets it once a module wants its changed pages, and loses it when the module is off', async () => {
    const w = world([]);
    expect(await w.siteHooks.ensure(w.server as never, site)).toBe('removed');
    w.writes.length = 0;
    w.noted.push(site.id);
    expect(await w.siteHooks.ensure(w.server as never, site)).toBe('written');
    expect(w.writes[0]!.content).toContain('after_invoke:cron event run');
    expect(w.wrote).toEqual([HOOKS_MU_PLUGIN_PATH]);
    // Known: no call until something changes.
    expect(await w.siteHooks.ensure(w.server as never, site)).toBe('same');
    expect(w.writes).toHaveLength(1);
    w.off();
    expect(await w.siteHooks.ensure(w.server as never, site)).toBe('removed');
    expect(w.writes[1]).toEqual({ name: HOOKS_MU_PLUGIN_FILE, content: null });
    // Nothing the pages show changed: the page cache stays.
    expect(w.cleared).toEqual([]);
  });

  it('is there in the end when it is wanted again while the panel takes it away', async () => {
    const w = world([]);
    let inSite: string | null = 'as before';
    let removal!: () => void;
    const slow = new Promise<void>((resolve) => (removal = resolve));
    w.server.siteFiles.putDropIn = async (_container, _name, content) => {
      if (content === null) await slow;
      inSite = content;
      return content === null ? 'removed' : 'written';
    };
    const moment = () => new Promise((r) => setTimeout(r, 0));
    const sweep = w.siteHooks.ensure(w.server as never, site);
    await moment();
    w.noted.push(site.id);
    const turnedOn = w.siteHooks.ensure(w.server as never, site);
    await moment();
    removal();
    expect([await sweep, await turnedOn]).toEqual(['removed', 'written']);
    expect(inSite).toBe(w.siteHooks.desired(site));
    expect(w.siteHooks.isCurrent(site)).toBe(true);
  });

  it("empties the site's page cache when what its pages show changes", async () => {
    const w = world();
    await w.siteHooks.ensure(w.server as never, site);
    let tags = [{ name: 'yandex-verification', content: 'abc' }];
    w.hooks.addFilter('site.headTags', 'marketing', (list) => [...list, ...tags]);
    w.siteHooks.forget(site.id);
    expect(await w.siteHooks.ensure(w.server as never, site)).toBe('written');
    expect(w.cleared).toEqual([7]);
    // Written again as it was (a restore brought another copy back): nothing new to show.
    w.siteHooks.forget(site.id);
    await w.siteHooks.ensure(w.server as never, site);
    expect(w.cleared).toEqual([7]);
    tags = [];
    w.siteHooks.forget(site.id);
    await w.siteHooks.ensure(w.server as never, site);
    expect(w.cleared).toEqual([7, 7]);
  });

  it('says a failed write once, then tries it again hourly without a word', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 1), toFake: ['Date'] });
    try {
      const w = world();
      w.fail.next = true;
      await expect(w.siteHooks.ensure(w.server as never, site)).rejects.toThrow('No such container');
      expect(await w.siteHooks.ensure(w.server as never, site)).toBe('waiting');
      vi.setSystemTime(Date.UTC(2026, 11, 1, 1, 1));
      // Tried again, failed again: quietly.
      expect(await w.siteHooks.ensure(w.server as never, site)).toBe('waiting');
      w.fail.next = false;
      vi.setSystemTime(Date.UTC(2026, 11, 1, 2, 2));
      expect(await w.siteHooks.ensure(w.server as never, site)).toBe('written');
    } finally {
      vi.useRealTimers();
    }
  });

  it('carries robots lines a module adds, without the page notes nobody asked for', async () => {
    const w = world([]);
    w.hooks.addFilter('site.robotsRules', 'marketing', (lines, { siteId }) => (siteId === 7 ? [...lines, 'User-agent: GPTBot', 'Disallow: /'] : lines));
    const php = w.siteHooks.desired(site)!;
    expect(php).toContain("'User-agent: GPTBot\nDisallow: /'");
    expect(php).not.toContain('after_invoke');
    expect(w.siteHooks.desired({ ...site, id: 8 })).toBeNull();
  });

  it('never goes into a PHP site or one hosted elsewhere', () => {
    const w = world();
    expect(w.siteHooks.desired(site)).not.toBeNull();
    expect(w.siteHooks.desired({ ...site, app: 'php' })).toBeNull();
    expect(w.siteHooks.desired({ ...site, kind: 'external' })).toBeNull();
  });

  it('looks again after a job on the site: a restore may have brought another copy back', async () => {
    const w = world();
    await w.siteHooks.ensure(w.server as never, site);
    await w.hooks.emitAndWait('job.finished', { id: 1, type: 'backup.restore', siteId: 7, status: 'succeeded' });
    expect(await w.siteHooks.ensure(w.server as never, site)).toBe('written');
    expect(w.writes).toHaveLength(2);
  });

  it('tells the listeners what a cron run printed', async () => {
    const w = world();
    const heard: unknown[] = [];
    w.hooks.on('site.contentChanged', 'marketing', (e) => void heard.push(e));
    w.siteHooks.fromCron(site, printed({ changed: { 'https://example.com/': 1 } }));
    await new Promise((r) => setTimeout(r, 0));
    expect(heard).toEqual([{ siteId: 7, slug: 'shop', changed: ['https://example.com/'], removed: [], overflow: false, searchEngines: true }]);
  });

  it('tells them nothing of what changed before a module wanted it, nor while none does', async () => {
    const w = world([site.id], Date.now() - 60_000);
    const heard: string[][] = [];
    w.hooks.on('site.contentChanged', 'core', (e) => void heard.push(e.changed));
    const run = async () => {
      w.siteHooks.fromCron(site, printed({ changed: { 'https://example.com/before/': 61, 'https://example.com/after/': 59 } }));
      await new Promise((r) => setTimeout(r, 0));
      return heard.splice(0);
    };
    expect(await run()).toEqual([['https://example.com/after/']]);
    // The plugin is still in the site: the run that takes it away comes later.
    w.noted.length = 0;
    expect(await run()).toEqual([]);
    w.noted.push(site.id);
    w.off();
    expect(await run()).toEqual([]);
  });

  it('keeps a robots line on one line', () => {
    const php = renderHooksDropIn({ content: false, robots: ["Disallow: /x\n<?php evil(); ?>'"] });
    expect(php).toContain("'Disallow: /x<?php evil(); ?>\\''");
  });

  it('takes meta tags with a plain name and short content, and https hubs, and nothing else', () => {
    expect(headTag({ name: 'yandex-verification', content: ' 0123\nabcd ' })).toEqual({ name: 'yandex-verification', content: '0123abcd' });
    expect(headTag({ name: 'bad name', content: 'x' })).toBeNull();
    expect(headTag({ name: 'x"><script>', content: 'x' })).toBeNull();
    expect(headTag({ name: 'p:domain_verify', content: 'x'.repeat(501) })).toBeNull();
    expect(hubUrl('https://pubsubhubbub.appspot.com/')).toBe('https://pubsubhubbub.appspot.com/');
    expect(hubUrl('http://hub.example.com/')).toBeNull();
    expect(hubUrl('https://hub.example.com/"onload="x')).toBeNull();
    const php = renderHooksDropIn({ content: false, robots: [], head: [{ name: 'bad name', content: 'x' }], hubs: ['http://hub.example.com/'] });
    expect(php).not.toContain('wp_head');
    expect(php).not.toContain('rss2_head');
  });
});

/**
 * The plugin itself, run by PHP against small stand-ins for the WordPress functions it calls and
 * for WP-CLI. Skipped where PHP is not installed; the engine tests run it in a real site.
 */
const php = spawnSync('php', ['-v']).status === 0;

describe.skipIf(!php)('the hooks plugin in PHP', () => {
  const STUBS = String.raw`<?php
define('ABSPATH', '/tmp/');
define('WP_CLI', true);
$GLOBALS['opts'] = array('blog_public' => '1');
$GLOBALS['posts'] = array();
$GLOBALS['actions'] = array();
class WP_Post { public $ID; public $post_type; public $post_status; public $post_name; }
function get_post($p) { if (is_object($p)) return $p; return isset($GLOBALS['posts'][$p]) ? $GLOBALS['posts'][$p] : null; }
function wp_is_post_revision($p) { return false; }
function wp_is_post_autosave($p) { return false; }
function get_post_type_object($t) { return in_array($t, array('post', 'page', 'attachment'), true) ? (object) array('name' => $t) : null; }
function is_post_type_viewable($t) { return true; }
function get_permalink($p) { $p = get_post($p); return 'https://example.com/' . $p->post_name . '/'; }
function get_option($k) { return isset($GLOBALS['opts'][$k]) ? $GLOBALS['opts'][$k] : false; }
function update_option($k, $v, $a = null) { $GLOBALS['opts'][$k] = $v; return true; }
function delete_option($k) { unset($GLOBALS['opts'][$k]); return true; }
function wp_json_encode($v) { return json_encode($v, JSON_UNESCAPED_SLASHES); }
function add_action($h, $fn, $prio = 10, $args = 1) { $GLOBALS['actions'][$h][] = array($fn, $args); }
function add_filter($h, $fn, $prio = 10, $args = 1) { $GLOBALS['actions'][$h][] = array($fn, $args); }
function do_action($h, ...$a) { foreach (isset($GLOBALS['actions'][$h]) ? $GLOBALS['actions'][$h] : array() as $x) call_user_func_array($x[0], array_slice($a, 0, $x[1])); }
function apply_filters($h, $v, ...$a) { foreach (isset($GLOBALS['actions'][$h]) ? $GLOBALS['actions'][$h] : array() as $x) $v = call_user_func_array($x[0], array_slice(array_merge(array($v), $a), 0, $x[1])); return $v; }
class WP_CLI {
  static $hooks = array();
  static function add_hook($w, $fn) { self::$hooks[$w][] = $fn; }
  static function line($s) { echo $s, "\n"; }
  static function run($w) { foreach (isset(self::$hooks[$w]) ? self::$hooks[$w] : array() as $fn) { if ($fn('arg') !== 'arg') echo "HOOK DID NOT RETURN ITS ARGUMENT\n"; } }
}
function post($id, $name, $status, $type = 'post') { $p = new WP_Post(); $p->ID = $id; $p->post_name = $name; $p->post_status = $status; $p->post_type = $type; $GLOBALS['posts'][$id] = $p; return $p; }
require $argv[1];
`;

  function run(scenario: string, plugin = renderHooksDropIn({ content: true, robots: ['User-agent: GPTBot', 'Disallow: /'] })): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wpl7-hooks-'));
    try {
      fs.writeFileSync(path.join(dir, 'plugin.php'), plugin);
      fs.writeFileSync(path.join(dir, 'run.php'), STUBS + scenario);
      return execFileSync('php', [path.join(dir, 'run.php'), path.join(dir, 'plugin.php')], { encoding: 'utf8' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it('notes published, renamed, unpublished, trashed and deleted pages, once', () => {
    const out = run(String.raw`
// Published.
$p = post(1, 'hello', 'publish'); do_action('transition_post_status', 'publish', 'draft', $p);
// Renamed: the old address is gone.
post(2, 'old-slug', 'publish'); do_action('pre_post_update', 2);
$p = post(2, 'new-slug', 'publish'); do_action('transition_post_status', 'publish', 'publish', $p);
// Trashed: WordPress renames it before the update, so the address is read when trashing starts.
post(3, 'gone', 'publish'); do_action('wp_trash_post', 3);
post(3, 'gone__trashed', 'publish'); do_action('pre_post_update', 3);
$p = post(3, 'gone__trashed', 'trash'); do_action('transition_post_status', 'trash', 'publish', $p);
// Unpublished.
post(4, 'private-now', 'publish'); do_action('pre_post_update', 4);
$p = post(4, 'private-now', 'private'); do_action('transition_post_status', 'private', 'publish', $p);
// Deleted for good.
post(5, 'deleted', 'publish'); do_action('before_delete_post', 5);
// A draft saved, and an attachment: nothing.
$p = post(6, 'draft', 'draft'); do_action('transition_post_status', 'draft', 'draft', $p);
$p = post(7, 'image', 'inherit', 'attachment'); do_action('transition_post_status', 'publish', 'inherit', $p);
WP_CLI::run('after_invoke:cron event run');
echo "--\n";
WP_CLI::run('after_invoke:cron event run');
`);
    const [first, second] = out.split('--\n');
    expect(parseContentEvent(first!)).toEqual({
      changed: ['https://example.com/hello/', 'https://example.com/new-slug/'],
      removed: ['https://example.com/old-slug/', 'https://example.com/gone/', 'https://example.com/private-now/', 'https://example.com/deleted/'],
      overflow: false,
      searchEngines: true,
    });
    expect(second).toBe('');
    expect(out).not.toContain('HOOK DID NOT RETURN');
  });

  it(`says "everything changed" past ${MAX_NOTED} pages`, () => {
    const out = run(String.raw`
for ($i = 1; $i <= ${MAX_NOTED + 1}; $i++) { $p = post($i, "p$i", 'publish'); do_action('transition_post_status', 'publish', 'draft', $p); }
WP_CLI::run('after_invoke:cron event run');
`);
    expect(parseContentEvent(out)).toEqual({ changed: [], removed: [], overflow: true, searchEngines: true });
  });

  it('says how long ago each page last changed, so what changed before the panel wanted it is left out', () => {
    const out = run(String.raw`
function publish($id, $name) { do_action('transition_post_status', 'publish', 'draft', post($id, $name, 'publish')); }
function an_hour_passes() {
  $pages = &$GLOBALS['opts']['wpl7_hooks_pages'];
  foreach ($pages['urls'] as $url => $noted) $pages['urls'][$url][1] -= 3600;
  if ($pages['overflow']) $pages['overflow'] -= 3600;
}
publish(1, 'before');
publish(2, 'before-and-after');
do_action('before_delete_post', 1);
an_hour_passes();
publish(2, 'before-and-after');
publish(3, 'after');
WP_CLI::run('after_invoke:cron event run');
echo "--
";
for ($i = 0; $i <= ${MAX_NOTED}; $i++) publish(100 + $i, "p$i");
an_hour_passes();
WP_CLI::run('after_invoke:cron event run');
echo "--
";
for ($i = 0; $i <= ${MAX_NOTED}; $i++) publish(100 + $i, "p$i");
an_hour_passes();
publish(3, 'after');
WP_CLI::run('after_invoke:cron event run');
`);
    const [list, tooMany, oneMore] = out.split('--\n').map((o) => [parseContentEvent(o), parseContentEvent(o, Date.now() - 60_000)]);
    const [after, before] = [['https://example.com/before-and-after/', 'https://example.com/after/'], ['https://example.com/before/']];
    expect(list).toMatchObject([{ changed: after, removed: before }, { changed: after, removed: [] }]);
    expect(tooMany).toMatchObject([{ overflow: true }, null]);
    expect(oneMore).toMatchObject([{ overflow: true }, { overflow: true }]);
  });

  it.each([
    ['1', "'1'", true],
    ['1, just set in the same run', '1', true],
    ['0: discouraged', "'0'", false],
    ['2: Restricted Site Access, for people who are signed in only', "'2'", false],
    ['nothing', 'null', false],
  ])('says whether WordPress lets search engines in when it is asked: %s', (_what, value, allowed) => {
    const out = run(String.raw`
$p = post(1, 'hello', 'publish'); do_action('transition_post_status', 'publish', 'draft', $p);
$GLOBALS['opts']['blog_public'] = ${value};
WP_CLI::run('after_invoke:cron event run');
`);
    expect(parseContentEvent(out)).toEqual({ changed: ['https://example.com/hello/'], removed: [], overflow: false, searchEngines: allowed });
  });

  it('notes nothing of what changes while search engines are kept out, also once they are let in again', () => {
    const out = run(String.raw`
function publish($id, $name) { do_action('transition_post_status', 'publish', 'draft', post($id, $name, 'publish')); }
publish(1, 'before');
$GLOBALS['opts']['blog_public'] = '0';
publish(2, 'meanwhile');
do_action('before_delete_post', 1);
// More than it keeps a list of: this must not make it "everything changed" either.
for ($i = 0; $i <= ${MAX_NOTED}; $i++) publish(100 + $i, "p$i");
$GLOBALS['opts']['blog_public'] = '1';
publish(3, 'after');
WP_CLI::run('after_invoke:cron event run');
`);
    expect(parseContentEvent(out)).toEqual({
      changed: ['https://example.com/before/', 'https://example.com/after/'],
      removed: [],
      overflow: false,
      searchEngines: true,
    });
  });

  it('puts the meta tags in the head, and the hub in the feeds, escaped', () => {
    const plugin = renderHooksDropIn({
      content: false,
      robots: [],
      head: [{ name: 'yandex-verification', content: `0123'"<b>` }],
      hubs: ['https://pubsubhubbub.appspot.com/'],
    });
    const out = run(
      String.raw`
function esc_attr($s) { return htmlspecialchars($s, ENT_QUOTES); }
function esc_url($s) { return htmlspecialchars($s, ENT_QUOTES); }
do_action('wp_head'); echo "--
"; do_action('rss2_head'); echo "--
"; do_action('atom_head');
`,
      plugin,
    );
    expect(out.split('--\n')).toEqual([
      '<meta name="yandex-verification" content="0123&#039;&quot;&lt;b&gt;" />\n',
      '<atom:link rel="hub" href="https://pubsubhubbub.appspot.com/" />\n',
      '<link rel="hub" href="https://pubsubhubbub.appspot.com/" />\n',
    ]);
  });

  it("adds the panel's lines after WordPress's own robots.txt", () => {
    const out = run(String.raw`echo apply_filters('robots_txt', "User-agent: *\nDisallow: /wp-admin/\n", true);`);
    expect(out).toBe('User-agent: *\nDisallow: /wp-admin/\n\nUser-agent: GPTBot\nDisallow: /\n');
  });

  it("ends an open group first, so the panel's Disallow: / does not join it", () => {
    // An SEO plugin's robots.txt that lets everyone in with a user-agent line and no rule.
    const out = run(String.raw`echo apply_filters('robots_txt', "User-agent: * # all\nSitemap: https://example.com/sitemap.xml\n", true);`);
    expect(out).toBe('User-agent: * # all\nSitemap: https://example.com/sitemap.xml\n\nDisallow:\nUser-agent: GPTBot\nDisallow: /\n');
    const crawlers = checkCrawlers(parseRobots(out), ['/']);
    expect(crawlers.find((c) => c.token === 'Googlebot')!.blocked).toEqual([]);
    expect(crawlers.find((c) => c.token === 'GPTBot')!.blocked).toEqual(['/']);
  });
});
