// @docs reference/modules
import type { SiteRow } from '../db/schema.js';
import { sha256Hex } from '../lib/crypto.js';
import { Turns } from '../lib/turns.js';
import type { Hooks } from '../modules/hooks.js';
import type { PanelFiles } from './panelFiles.js';
import type { ServerHandle } from '../servers/registry.js';
import type { Logger } from './index.js';

/**
 * The panel's hooks inside a WordPress site: a must-use plugin that notes the pages that change
 * while search engines are let in, for the panel to pick up, and adds the panel's lines to
 * robots.txt, meta tags to the pages' head and hub links to the feeds. A site has it only while a
 * module wants one of these for it (the filters `site.noteChanges`, `site.robotsRules`,
 * `site.headTags` and `site.feedHubs`), and it is taken away when none does.
 *
 * The pages come back with the panel's own `wp cron event run`, every 5 minutes (Schedulers.wpCronTick):
 * the plugin prints them after that command, so picking them up costs no call of its own. The
 * same tick puts the plugin right first, so new lines, tags or hubs reach the site within 5 minutes.
 *
 * It goes on noting until it is taken away, and what it noted stays in the site after that. So it notes
 * when each page changed, and only what changed since a module wanted it is passed on.
 */

export const HOOKS_MU_PLUGIN_FILE = 'wpl7-hooks.php';
/** Where it is, relative to the site's WordPress folder: what a malware scan holds to it. */
export const HOOKS_MU_PLUGIN_PATH = `wp-content/mu-plugins/${HOOKS_MU_PLUGIN_FILE}`;
/** How a line of the plugin's output starts. */
export const EVENT_PREFIX = 'WPL7-EVENT ';
/** Pages the plugin keeps between two runs; past that it says "everything changed". */
export const MAX_NOTED = 500;

/** A PHP single-quoted string of `text`: only `\` and `'` mean anything inside one. */
function phpString(text: string): string {
  return `'${text.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/** One robots.txt line, as it may go in: printable, one line, of reasonable length. */
export function robotsLine(line: string): string | null {
  const clean = line.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return clean.length <= 500 ? clean : null;
}

/** A meta tag as it may go in: a plain name, and printable content of reasonable length. */
export function headTag(tag: { name: string; content: string }): { name: string; content: string } | null {
  const content = tag.content.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return /^[A-Za-z0-9._:-]{1,100}$/.test(tag.name) && content.length > 0 && content.length <= 500 ? { name: tag.name, content } : null;
}

/** A hub's address as it may go in: https, no more. */
export function hubUrl(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && url.length <= 500 && !/[\s"'<>]/.test(url) ? u.href : null;
  } catch {
    return null;
  }
}

export interface DropInParts {
  /** Note the pages that change. */
  content: boolean;
  /** Lines robots.txt gets after WordPress's own, when WordPress makes it (a robots.txt file in the web root is served instead, and has none of them). */
  robots: readonly string[];
  /** Meta tags in every page's head. */
  head?: readonly { name: string; content: string }[];
  /** WebSub hubs named in the RSS and Atom feeds. */
  hubs?: readonly string[];
}

/** The plugin's source. */
export function renderHooksDropIn(opts: DropInParts): string {
  const lines = opts.robots.map(robotsLine).filter((l): l is string => l !== null);
  const tags = (opts.head ?? []).map(headTag).filter((t): t is { name: string; content: string } => t !== null);
  const hubs = (opts.hubs ?? []).map(hubUrl).filter((h): h is string => h !== null);
  const parts: string[] = [
    String.raw`<?php
/**
 * Plugin Name: WPL7 hooks
 * Description: Written by the WPL7 control panel: notes which pages change, for the panel to pick up, and adds the panel's lines to robots.txt, pages and feeds. Changes here are put back.
 */

if (!defined('ABSPATH')) {
    exit;
}
`,
  ];
  if (lines.length > 0) {
    parts.push(`
add_filter('robots_txt', function ($output) {
    $output = rtrim((string) $output);
    // A last group with user-agent lines and no rule yet would take the panel's first group in, and
    // its Disallow: / with it (a blank line ends no group). A rule without a path ends it, blocking nothing.
    $open = false;
    foreach (preg_split('/\\R/', $output) as $line) {
        $line = trim(preg_replace('/#.*/', '', $line));
        if (preg_match('/^user-agent\\s*:/i', $line)) $open = true;
        elseif (preg_match('/^(dis)?allow\\s*:/i', $line)) $open = false;
    }
    return $output . "\\n\\n" . ($open ? "Disallow:\\n" : '') . ${phpString(lines.join('\n'))} . "\\n";
}, 99);
`);
  }
  if (tags.length > 0) {
    const echo = tags.map((t) => `    echo '<meta name="' . esc_attr(${phpString(t.name)}) . '" content="' . esc_attr(${phpString(t.content)}) . '" />' . "\\n";`);
    parts.push(`
add_action('wp_head', function () {
${echo.join('\n')}
}, 1);
`);
  }
  if (hubs.length > 0) {
    const rss = hubs.map((h) => `    echo '<atom:link rel="hub" href="' . esc_url(${phpString(h)}) . '" />' . "\\n";`);
    const atom = hubs.map((h) => `    echo '<link rel="hub" href="' . esc_url(${phpString(h)}) . '" />' . "\\n";`);
    parts.push(`
add_action('rss2_head', function () {
${rss.join('\n')}
});
add_action('atom_head', function () {
${atom.join('\n')}
});
`);
  }
  if (opts.content) {
    parts.push(String.raw`
/** Pages changed since the panel last asked: address => array('changed' | 'removed', when). */
const WPL7_HOOKS_OPTION = 'wpl7_hooks_pages';
const WPL7_HOOKS_MAX = ${MAX_NOTED};

function wpl7_hooks_public($post) {
    $post = get_post($post);
    if (!$post || $post->post_type === 'attachment' || wp_is_post_revision($post) || wp_is_post_autosave($post)) {
        return false;
    }
    $type = get_post_type_object($post->post_type);
    return $type && is_post_type_viewable($type);
}

/** Settings, Reading: only 1 lets search engines in. */
function wpl7_hooks_search_engines() {
    return (string) get_option('blog_public') === '1';
}

function wpl7_hooks_note($url, $what) {
    // What changes while they are kept out stays unsaid, also once they are let in again.
    if (!is_string($url) || $url === '' || !wpl7_hooks_search_engines()) {
        return;
    }
    $pages = get_option(WPL7_HOOKS_OPTION);
    if (!is_array($pages) || !isset($pages['urls']) || !is_array($pages['urls'])) {
        $pages = array('urls' => array(), 'overflow' => 0);
    }
    $now = microtime(true);
    if (!empty($pages['overflow']) || (!isset($pages['urls'][$url]) && count($pages['urls']) >= WPL7_HOOKS_MAX)) {
        // More than the list takes: only when the last of them changed.
        $pages = array('urls' => array(), 'overflow' => $now);
    } else {
        $pages['urls'][$url] = array($what, $now);
    }
    update_option(WPL7_HOOKS_OPTION, $pages, false);
}

/** The address a published post had before this change. Trashing renames it, so it is read first. */
$GLOBALS['wpl7_hooks_before'] = array();
function wpl7_hooks_remember($id) {
    $post = get_post($id);
    if ($post && $post->post_status === 'publish' && !isset($GLOBALS['wpl7_hooks_before'][$post->ID]) && wpl7_hooks_public($post)) {
        $GLOBALS['wpl7_hooks_before'][$post->ID] = get_permalink($post);
    }
}
add_action('wp_trash_post', 'wpl7_hooks_remember', 1);
add_action('pre_post_update', 'wpl7_hooks_remember', 1);

add_action('transition_post_status', function ($new, $old, $post) {
    if (!wpl7_hooks_public($post)) {
        return;
    }
    $before = isset($GLOBALS['wpl7_hooks_before'][$post->ID]) ? $GLOBALS['wpl7_hooks_before'][$post->ID] : null;
    unset($GLOBALS['wpl7_hooks_before'][$post->ID]);
    if ($new === 'publish') {
        $url = get_permalink($post);
        wpl7_hooks_note($url, 'changed');
        if ($before && $before !== $url) {
            wpl7_hooks_note($before, 'removed');
        }
    } elseif ($old === 'publish' && $before) {
        wpl7_hooks_note($before, 'removed');
    }
}, 99, 3);

add_action('before_delete_post', function ($id) {
    $post = get_post($id);
    if ($post && $post->post_status === 'publish' && wpl7_hooks_public($post)) {
        wpl7_hooks_note(get_permalink($post), 'removed');
    }
}, 1);

if (defined('WP_CLI') && WP_CLI && class_exists('WP_CLI')) {
    WP_CLI::add_hook('after_invoke:cron event run', function ($arg = null) {
        $pages = get_option(WPL7_HOOKS_OPTION);
        if (is_array($pages) && (!empty($pages['urls']) || !empty($pages['overflow']))) {
            delete_option(WPL7_HOOKS_OPTION);
            // How many seconds ago, not when: the panel may be on another server, with another clock.
            $now = microtime(true);
            $ago = function ($at) use ($now) {
                return round(max(0, $now - (float) $at), 3);
            };
            $said = array('changed' => array(), 'removed' => array());
            foreach ((array) $pages['urls'] as $url => $noted) {
                if (is_array($noted) && count($noted) === 2) {
                    $said[$noted[0] === 'removed' ? 'removed' : 'changed'][$url] = $ago($noted[1]);
                }
            }
            WP_CLI::line('${EVENT_PREFIX}content ' . wp_json_encode(array(
                'changed' => (object) $said['changed'],
                'removed' => (object) $said['removed'],
                'overflow' => empty($pages['overflow']) ? null : $ago($pages['overflow']),
                'searchEngines' => wpl7_hooks_search_engines(),
            )));
        }
        return $arg;
    });
}
`);
  }
  return parts.join('');
}

export interface ContentEvent {
  changed: string[];
  removed: string[];
  overflow: boolean;
  searchEngines: boolean;
}

const httpUrl = (u: unknown): u is string => typeof u === 'string' && /^https?:\/\//i.test(u) && u.length <= 2048;

/**
 * The pages a run of `wp cron event run` just reported that changed at `since` (ms) or later, or null when it
 * reported none. It says of each how many seconds ago it changed.
 */
export function parseContentEvent(stdout: string, since = 0): ContentEvent | null {
  const now = Date.now();
  const wanted = (ago: unknown) => typeof ago === 'number' && now - ago * 1000 >= since;
  const urls = (pages: unknown): string[] => (pages && typeof pages === 'object' ? Object.entries(pages).flatMap(([url, ago]) => (httpUrl(url) && wanted(ago) ? [url] : [])) : []);
  const changed = new Set<string>();
  const removed = new Set<string>();
  let overflow = false;
  let searchEngines = true;
  for (const line of stdout.split('\n')) {
    if (!line.startsWith(`${EVENT_PREFIX}content `)) continue;
    try {
      const raw = JSON.parse(line.slice(`${EVENT_PREFIX}content `.length)) as { [K in keyof ContentEvent]?: unknown };
      for (const url of urls(raw.changed)) changed.add(url);
      for (const url of urls(raw.removed)) removed.add(url);
      if (wanted(raw.overflow)) overflow = true;
      if (raw.searchEngines !== true) searchEngines = false;
    } catch {
      /* a line cut short says nothing */
    }
  }
  if (changed.size === 0 && removed.size === 0 && !overflow) return null;
  return { changed: [...changed].slice(0, MAX_NOTED), removed: [...removed].slice(0, MAX_NOTED), overflow, searchEngines };
}

export interface SiteHooksDeps {
  hooks: Pick<Hooks, 'apply' | 'emit' | 'on'>;
  panelFiles?: Pick<PanelFiles, 'wrote'>;
  log: Logger;
  /** Empty a site's page cache: what its pages show changed (their tags, robots.txt, feeds). */
  clearCaches?: (site: SiteRow) => Promise<void>;
}

/**
 * What `ensure` did: wrote it, found it as it should be, took it away, had nothing to do, or
 * left it for now, as the same write failed less than an hour ago.
 */
export type HooksOutcome = 'written' | 'same' | 'removed' | 'absent' | 'waiting';

/** A write that failed is tried again this much later; meanwhile the sweep neither calls nor warns. */
const RETRY_FAILED_MS = 60 * 60_000;

interface HooksParts {
  content: boolean;
  robots: string[];
  head: { name: string; content: string }[];
  hubs: string[];
}

export class SiteHooks {
  /** What each site's plugin was last seen to hold (its hash, or '' for none), so a sweep calls only where that changed. */
  private readonly known = new Map<number, string>();
  /** What each site's pages last got from the plugin (robots lines, tags, hubs): a change empties the page cache. */
  private readonly served = new Map<number, string>();
  /** The last write that failed, by site: its hash and when. */
  private readonly failed = new Map<number, { hash: string; at: number }>();
  /** One write at a time in each site. */
  private readonly turns = new Turns<number>();

  constructor(private readonly s: SiteHooksDeps) {
    // A job on a site may have put other files in place (a restore, a move, an import): look again.
    s.hooks.on('job.finished', 'core', (e) => {
      if (e.siteId !== null) this.forget(e.siteId);
    });
  }

  /** The plugin `site` should have now, or null for none. */
  desired(site: Pick<SiteRow, 'id' | 'app' | 'kind'>): string | null {
    const parts = this.parts(site);
    return parts ? renderHooksDropIn(parts) : null;
  }

  private parts(site: Pick<SiteRow, 'id' | 'app' | 'kind'>): HooksParts | null {
    if (site.kind === 'external' || site.app !== 'wordpress') return null;
    const ctx = { siteId: site.id };
    const content = this.s.hooks.apply('site.noteChanges', null, ctx) !== null;
    const robots = this.s.hooks.apply('site.robotsRules', [], ctx).map(robotsLine).filter((l): l is string => !!l);
    const head = this.s.hooks.apply('site.headTags', [], ctx).map(headTag).filter((t): t is { name: string; content: string } => t !== null);
    const hubs = this.s.hooks.apply('site.feedHubs', [], ctx).map(hubUrl).filter((h): h is string => h !== null);
    if (!content && robots.length === 0 && head.length === 0 && hubs.length === 0) return null;
    return { content, robots, head, hubs };
  }

  /**
   * Whether the plugin last put in the site holds what it should now. False until a sweep has
   * looked since the panel started, or since what the site needs changed: the next WordPress cron
   * run puts it right, within 5 minutes.
   */
  isCurrent(site: Pick<SiteRow, 'id' | 'app' | 'kind'>): boolean {
    const content = this.desired(site);
    return this.known.get(site.id) === (content === null ? '' : sha256Hex(content));
  }

  /** Forget what a site's plugin holds: the next sweep looks again (a restore, a move, a put-back). */
  forget(siteId: number): void {
    this.known.delete(siteId);
    this.failed.delete(siteId);
  }

  /** Forget every site's: what they need changed (a module switched, a setting that adds robots lines). */
  forgetAll(): void {
    this.known.clear();
    this.failed.clear();
  }

  /**
   * Put the plugin right in one running site. `force`: write it even when it was last seen right.
   * A write that fails throws once; the same write is then tried again hourly, quietly. When what
   * the pages show changes, the site's page cache is emptied, or it would serve the old pages for hours.
   */
  ensure(server: Pick<ServerHandle, 'siteFiles'>, site: SiteRow, opts: { force?: boolean } = {}): Promise<HooksOutcome> {
    return this.turns.take(site.id, () => this.putRight(server, site, opts));
  }

  private async putRight(server: Pick<ServerHandle, 'siteFiles'>, site: SiteRow, opts: { force?: boolean }): Promise<HooksOutcome> {
    const parts = this.parts(site);
    const content = parts ? renderHooksDropIn(parts) : null;
    const hash = content === null ? '' : sha256Hex(content);
    if (!opts.force && this.known.get(site.id) === hash) return content === null ? 'absent' : 'same';
    const failed = this.failed.get(site.id);
    if (!opts.force && failed?.hash === hash && Date.now() - failed.at < RETRY_FAILED_MS) return 'waiting';
    let done: HooksOutcome;
    try {
      done = await server.siteFiles.putDropIn(site.containerName, HOOKS_MU_PLUGIN_FILE, content);
    } catch (err) {
      this.failed.set(site.id, { hash, at: Date.now() });
      if (failed?.hash === hash) return 'waiting';
      throw err;
    }
    this.failed.delete(site.id);
    if (content !== null && (done === 'written' || done === 'same')) this.s.panelFiles?.wrote(site.id, HOOKS_MU_PLUGIN_PATH, content);
    this.known.set(site.id, hash);
    const served = parts && (parts.robots.length > 0 || parts.head.length > 0 || parts.hubs.length > 0) ? JSON.stringify([parts.robots, parts.head, parts.hubs]) : '';
    const before = this.served.get(site.id) ?? '';
    this.served.set(site.id, served);
    if ((done === 'written' || done === 'removed') && served !== before) await this.s.clearCaches?.(site);
    return done;
  }

  /**
   * What a site's `wp cron event run` printed: its changed pages, told to whoever listens. The plugin may have
   * been there before anybody wanted them, or long since nobody did: only those since then are.
   */
  fromCron(site: Pick<SiteRow, 'id' | 'slug'>, stdout: string): void {
    const since = this.s.hooks.apply('site.noteChanges', null, { siteId: site.id });
    const event = since === null ? null : parseContentEvent(stdout, since);
    if (event) this.s.hooks.emit('site.contentChanged', { siteId: site.id, slug: site.slug, ...event });
  }
}
