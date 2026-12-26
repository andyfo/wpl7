import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { splitRestRoute, wpRestReadQuery } from '../../shared/schemas.js';
import { jobLogs, jobs, sites, type SiteRow } from '../../src/db/schema.js';
import { execLane } from '../../src/jobs/lanes.js';
import { jobToDto } from '../../src/lib/dto.js';
import type { RunResult } from '../../src/services/docker.js';
import {
  curlConfig,
  parseCurlOutput,
  readingOf,
  readRefusal,
  readWpRest,
  restRequestUrl,
  wpErrorOf,
  type WpRestCall,
} from '../../src/services/wpRest.js';
import type { RestAnswer } from '../../src/services/connectClient.js';
import { curlAnswer, makeWorld, waitFor, type TestWorld } from '../helpers.js';

const PASSWORD = 'abcd EFGH ijkl MNOP qrst UVWX';

/** The value of a quoted curl config line, unescaped the way curl(1) reads it. */
function configValue(config: string, option: string, nth = 0): string | undefined {
  const lines = config.split('\n').filter((l) => l.startsWith(`${option} = "`));
  const line = lines[nth];
  if (!line) return undefined;
  const quoted = line.slice(option.length + 4, -1);
  return quoted.replace(/\\(.)/g, (_, c: string) => ({ n: '\n', r: '\r', t: '\t', v: '\v' })[c] ?? c);
}

const headersOf = (config: string) =>
  config
    .split('\n')
    .filter((l) => l.startsWith('header = '))
    .map((_, i) => configValue(config, 'header', i)!);

const call = (over: Partial<WpRestCall> = {}): WpRestCall => ({
  method: 'GET',
  route: 'wp/v2/posts',
  host: 'shop.example.com',
  https: true,
  timeoutMs: 60_000,
  bodyCap: 1024 * 1024,
  ...over,
});

describe('the request curl is given', () => {
  it('asks the site itself through ?rest_route=, which needs no pretty permalinks', () => {
    expect(restRequestUrl('wp/v2/posts?per_page=5')).toBe('http://127.0.0.1/?rest_route=/wp/v2/posts&per_page=5');
    expect(restRequestUrl('/wp-json/wp/v2/posts')).toBe('http://127.0.0.1/?rest_route=/wp/v2/posts');
    expect(restRequestUrl('wp-json')).toBe('http://127.0.0.1/?rest_route=/');
    // What would end the value early is escaped; an escape already there is left alone.
    expect(restRequestUrl('shop/v1/a+b&c=d/caf%C3%A9')).toBe('http://127.0.0.1/?rest_route=/shop/v1/a%2Bb%26c%3Dd/caf%C3%A9');
    expect(restRequestUrl('shop/v1/café')).toBe('http://127.0.0.1/?rest_route=/shop/v1/caf%C3%A9');
    // The query string is the caller's, brackets and all (curl's globbing is off).
    expect(restRequestUrl('wp/v2/posts?filter[status]=draft')).toBe(
      'http://127.0.0.1/?rest_route=/wp/v2/posts&filter[status]=draft',
    );
  });

  it("sends the site's hostname, JSON, and nothing it was not asked for", () => {
    const config = curlConfig(call());
    expect(configValue(config, 'url')).toBe('http://127.0.0.1/?rest_route=/wp/v2/posts');
    expect(configValue(config, 'request')).toBe('GET');
    expect(headersOf(config)).toEqual(['Host: shop.example.com', 'Accept: application/json', 'X-Forwarded-Proto: https']);
    expect(config).not.toContain('data-raw');
    expect(config.split('\n')).toEqual(expect.arrayContaining(['globoff', 'noproxy = "*"', 'max-time = 60']));
    // Plain HTTP and nobody signed in: nothing claims otherwise.
    expect(headersOf(curlConfig(call({ https: false })))).not.toContain('X-Forwarded-Proto: https');
  });

  it('signs in with HTTP Basic, and says HTTPS so WordPress accepts the application password', () => {
    const config = curlConfig(call({ https: false, auth: { username: 'editor', applicationPassword: PASSWORD } }));
    const headers = headersOf(config);
    expect(headers).toContain('X-Forwarded-Proto: https');
    const basic = headers.find((h) => h.startsWith('Authorization: Basic '))!;
    expect(Buffer.from(basic.slice('Authorization: Basic '.length), 'base64').toString()).toBe(`editor:${PASSWORD}`);
  });

  it('carries a JSON body through the config quoting unchanged', () => {
    const body = { title: 'He said "hi"', path: 'C:\\temp\\new', lines: 'one\ntwo\ttab', at: '@/etc/passwd' };
    const config = curlConfig(call({ method: 'POST', body }));
    expect(configValue(config, 'request')).toBe('POST');
    expect(headersOf(config)).toContain('Content-Type: application/json');
    expect(JSON.parse(configValue(config, 'data-raw')!)).toEqual(body);
    // One option per line: nothing in the body can start a line of its own.
    expect(config.split('\n').filter((l) => l.startsWith('data-raw'))).toHaveLength(1);
  });
});

describe("reading curl's answer", () => {
  it('takes the status, the headers and the body', () => {
    const res = parseCurlOutput(
      curlAnswer({ body: '[{"id":1}]', headers: { 'x-wp-total': ['12'], link: ['<a>; rel="next"', '<b>; rel="last"'] } }),
    );
    expect(res).toMatchObject({
      status: 200,
      statusText: 'OK',
      contentType: 'application/json; charset=UTF-8',
      body: '[{"id":1}]',
      truncated: false,
      sizeBytes: 10,
      durationMs: 42,
      error: null,
    });
    expect(res.headers).toMatchObject({ 'x-wp-total': '12', link: '<a>; rel="next", <b>; rel="last"' });
  });

  it('tells no answer at all from an answer', () => {
    const refused = parseCurlOutput(
      curlAnswer({ status: 0, exitCode: 7, errormsg: 'Failed to connect to 127.0.0.1 port 80 after 0 ms: Could not connect to server' }),
    );
    expect(refused).toMatchObject({ status: null, error: expect.stringMatching(/^Failed to connect/) });
    // curl missing from the image: no write-out at all, only the runtime's complaint.
    const missing = parseCurlOutput({ stdout: '', stderr: 'exec: "curl": executable file not found in $PATH', exitCode: 127 });
    expect(missing).toMatchObject({ status: null, error: 'exec: "curl": executable file not found in $PATH' });
  });

  it('knows when the body was cut', () => {
    const cut = parseCurlOutput({ ...curlAnswer({ body: 'x'.repeat(10), sizeDownload: 5000 }), stdout: `${'x'.repeat(10)}\n…[output truncated]` });
    expect(cut).toMatchObject({ body: 'x'.repeat(10), truncated: true, sizeBytes: 5000 });
  });

  it("puts WordPress's own error into words", () => {
    const body = JSON.stringify({ code: 'rest_forbidden', message: 'Sorry, you are not allowed to do that.', data: { status: 401 } });
    expect(wpErrorOf({ body, contentType: 'application/json' })).toBe('Sorry, you are not allowed to do that. (rest_forbidden)');
    expect(wpErrorOf({ body: '<h1>Error</h1>', contentType: 'text/html' })).toBeNull();
  });
});

// ---------------------------------------------------------------------------- reading

describe('the routes a read takes', () => {
  const read = (query: unknown) => wpRestReadQuery.safeParse(query);
  const refusal = (query: unknown) => read(query).error?.issues.map((i) => i.message);

  it("are WordPress's own wp/v2, as the caller writes them", () => {
    for (const route of ['wp/v2/pages', 'wp/v2/pages/2', '/wp-json/wp/v2/users/me?context=edit', 'wp/v2', 'wp/v2/templates/twentytwentyfive//home']) {
      expect(read({ route }).data, route).toEqual({ route });
    }
    // WordPress takes a slash off the end only when it is asked over HTTP. One in the query stays.
    expect(read({ route: 'wp/v2/pages/?status=any&search=a/' }).data).toEqual({ route: 'wp/v2/pages?status=any&search=a/' });
    expect(read({ route: '/wp/v2/pages//' }).data).toEqual({ route: '/wp/v2/pages' });
  });

  it('are no others: a GET there may change something, or fetch an address it is given', () => {
    for (const route of [
      'wc/v3/orders',
      'wp-block-editor/v1/navigation-fallback',
      'oembed/1.0/proxy?url=https://example.com/',
      'wp/v2/block-renderer/core/rss?attributes[feedURL]=https://example.com/',
      '/wp/v2/BLOCK-Renderer/core/rss',
      'wp/v20/pages',
      'wp/v2beta/pages',
      'wp-json',
      'shop/v1/x?rest_route=/wp/v2/pages',
    ]) {
      expect(refusal({ route }), route).toEqual([expect.stringMatching(/^only wp\/v2 routes are read here/)]);
    }
    expect(refusal({ route: 'https://example.com/wp-json/wp/v2/pages' })![0]).toMatch(/not a whole address/);
  });

  it("have WordPress's own parameters inside them", () => {
    // What `?route=wp/v2/pages&per_page=50` turns into: WordPress would never see the second one.
    expect(refusal({ route: 'wp/v2/pages', per_page: '50' })).toEqual([expect.stringMatching(/^WordPress's own parameters go inside route/)]);
    expect(read({}).success).toBe(false);
  });
});

/**
 * What a read uses of WordPress, as files: the folder a class comes from is what tells WordPress's
 * own from a plugin's. Every answer says what was asked, as whom, and what came of the menu a
 * page's Navigation block tries to publish as it is rendered.
 */
const STAND_IN = {
  'wp-includes/functions.php': String.raw`<?php
function add_filter($hook, $do, $priority = 10, $takes = 1) { $GLOBALS['hooks'][$hook][$priority][] = array($do, $takes); }
function remove_filter($hook, $do, $priority = 10) {
  $GLOBALS['hooks'][$hook][$priority] = array_filter($GLOBALS['hooks'][$hook][$priority], function ($f) use ($do) { return $f[0] !== $do; });
}
function apply_filters($hook, $value, ...$more) {
  // What a callback adds for later is still run.
  for ($done = array(); $left = array_diff(array_keys($GLOBALS['hooks'][$hook] ?? array()), $done); $done[] = $priority) {
    $priority = min($left);
    foreach ($GLOBALS['hooks'][$hook][$priority] as $f) $value = $f[0](...array_slice(array($value, ...$more), 0, $f[1]));
  }
  return $value;
}
function add_action($hook, $do, $priority = 10) { add_filter($hook, $do, $priority); }
function remove_action($hook, $do) { remove_filter($hook, $do); }
register_shutdown_function(function () { apply_filters('shutdown', null); });
function get_option($name) { return $name === 'blog_charset' ? 'UTF-8' : false; }
/** Since WordPress 6.7 the cache notes the option as gone, whatever the database answered. */
function delete_option($name) {
  apply_filters('delete_option', $name);
  $GLOBALS['wpdb']->query("DELETE FROM wp_options WHERE option_name = '$name'");
}
function wp_cache_delete($key, $group) { fwrite(STDERR, "read $key anew\n"); }
class WP_Error { public $code; function __construct($code, $message, $data) { $this->code = $code; } }
function is_wp_error($thing) { return $thing instanceof WP_Error; }
// Since PHP 8.1 mysqli throws what the database refuses, until it is told not to, as WordPress does since 5.9.
if (!function_exists('mysqli_report')) {
  define('MYSQLI_REPORT_OFF', 0);
  function mysqli_report($mode) { $GLOBALS['throws'] = $mode; }
}
if (!getenv('BEFORE_5_9')) mysqli_report(MYSQLI_REPORT_OFF);
function refused($why) {
  if (class_exists('mysqli_driver') ? (new mysqli_driver())->report_mode : $GLOBALS['throws'] ?? 3) throw new Exception($why);
  return false;
}
/** DB: 'deaf' says yes to READ ONLY and stays writable, 'old' does not know it. */
class wpdb {
  public $options = 'wp_options'; public $reconnect_retries = 5; public $quiet = false; public $read_only = false;
  function suppress_errors($quiet) { $was = $this->quiet; $this->quiet = $quiet; return $was; }
  function query($sql) {
    if (!$this->quiet) fwrite(STDERR, "In the site's log: $sql\n");
    if ($sql === 'SET SESSION TRANSACTION READ ONLY') {
      if (getenv('DB') === 'old') return refused('You have an error in your SQL syntax');
      $this->read_only = getenv('DB') !== 'deaf';
      return true;
    }
    if ($sql === 'SET SESSION TRANSACTION READ WRITE') { $this->read_only = false; return true; }
    if (!$this->read_only) {
      if (strpos($sql, 'WHERE 1 = 0')) return 0;
      fwrite(STDERR, "changed: $sql\n");
      return 1;
    }
    return refused('Cannot execute statement in a READ ONLY transaction');
  }
}
$wpdb = new wpdb();
$people = json_decode(getenv('PEOPLE'), true);
function get_user_by($field, $value) {
  foreach ($GLOBALS['people'] as $p) if ($p[$field === 'id' ? 'ID' : $field] === $value) return (object) $p;
  return false;
}
function get_users($args) {
  $found = array_filter($GLOBALS['people'], function ($p) use ($args) { return in_array($args['role'], $p['roles'], true); });
  usort($found, function ($a, $b) { return $a['ID'] - $b['ID']; });
  return array_map(function ($p) { return (object) $p; }, array_slice($found, 0, $args['number']));
}
function user_can($user, $what) {
  if (!$GLOBALS['wpdb']->read_only) fwrite(STDERR, 'plugins asked what someone may do while the database takes changes');
  return $what === 'manage_options' && in_array('administrator', $user->roles, true);
}
function wp_set_current_user($id) {
  $GLOBALS['me'] = $id;
  if (!$GLOBALS['wpdb']->read_only) fwrite(STDERR, 'signed in while the database takes changes');
}
function wp_parse_str($text, &$into) { parse_str((string) $text, $into); }
function wp_json_encode($value, $options = 0) { return json_encode($value, $options); }
if (!getenv('BEFORE_5_4')) { function rest_parse_embed_param($value) { return explode(',', $value); } }
`,
  'wp-includes/rest-api/class-wp-rest-server.php': String.raw`<?php
class WP_REST_Request {
  public $method; public $route; public $query = array();
  function __construct($method, $route) { $this->method = $method; $this->route = $route; }
  function set_query_params($query) { $this->query = $query; }
  function get_route() { return $this->route; }
}
class WP_REST_Response {
  public $data; public $status; public $matched;
  function __construct($data, $status = 200) { $this->data = $data; $this->status = $status; }
  function get_status() { return $this->status; }
  function get_headers() { return array('X-WP-Total' => 12, 'X-WP-TotalPages' => 3); }
}
class WP_REST_Posts_Controller {
  function get_items($request) {
    $menu = $GLOBALS['wpdb']->query("INSERT INTO wp_posts (post_type) VALUES ('wp_navigation')");
    $data = array(
      'method' => $request->method, 'route' => $request->route, 'query' => $request->query, 'as' => $GLOBALS['me'], 'menu' => $menu,
      'text' => str_repeat('x', (int) getenv('SIZE')),
    );
    if (isset($request->query['once'])) delete_option('welcome');
    if (isset($request->query['later'])) add_action('shutdown', function () { delete_option('welcome'); });
    // A block that asks a plugin's routes for its numbers, one of which breaks.
    if (isset($request->query['block'])) foreach (array('count', 'broken', 'count') as $route) {
      try { $data['block'] = rest_do_request(new WP_REST_Request('GET', "/notes/v1/$route"))->data; } catch (Exception $e) {}
    }
    return new WP_REST_Response($data, isset($request->query['status']) ? 200 : 404);
  }
}
class WP_REST_Server {
  /** A route's handlers are under numbers, or it is one; its options are under names. */
  function get_routes() {
    return array_map(function ($handlers) {
      return isset($handlers['callback']) ? array($handlers) : array_filter($handlers, 'is_int', ARRAY_FILTER_USE_KEY);
    }, apply_filters('rest_endpoints', $GLOBALS['routes']));
  }
  /** What was asked is checked and cleaned first, then the permission. */
  function dispatch($request) {
    foreach ($this->get_routes() as $route => $handlers) {
      if (!preg_match("@^$route$@i", $request->route)) continue;
      $handler = $handlers[0] + array('args' => array());
      $given = array_intersect_key($handler['args'], $request->query);
      foreach ($given as $name => $arg) $arg['validate_callback']($request->query[$name]);
      if (isset($handler['validate_callback'])) $handler['validate_callback']($request);
      foreach ($given as $name => $arg) $request->query[$name] = $arg['sanitize_callback']($request->query[$name]);
      $response = apply_filters('rest_request_before_callbacks', null, $handler, $request);
      if (!is_wp_error($response) && isset($handler['permission_callback'])) $handler['permission_callback']($request);
      if (!is_wp_error($response)) $response = $handler['callback']($request);
      $response = apply_filters('rest_request_after_callbacks', $response, $handler, $request);
      if (is_wp_error($response)) $response = new WP_REST_Response(array('code' => $response->code), 400);
      $response->matched = $route;
      return $response;
    }
    return new WP_REST_Response(array('code' => 'rest_no_route'), 404);
  }
  function response_to_data($response, $embed) {
    if (!is_array($response->data)) return $response->data;
    $data = $response->data + array('embed' => $embed);
    foreach (is_array($embed) ? $embed : array() as $link) {
      $request = new WP_REST_Request('GET', "/$link");
      $data['embedded'][$link] = apply_filters('rest_post_dispatch', $this->dispatch($request), $this, $request)->data;
    }
    return $data;
  }
}
/** The Allow header: which of the route's methods the user may use. */
function rest_send_allow_header($response, $server, $request) {
  foreach ($response->matched ? $server->get_routes()[$response->matched] : array() as $handler) {
    if (isset($handler['permission_callback'])) $handler['permission_callback']($request);
  }
  return $response;
}
add_filter('rest_post_dispatch', 'rest_send_allow_header', 10, 3);
function rest_get_server() { return new WP_REST_Server(); }
function rest_ensure_response($response) { return $response; }
function rest_do_request($request) { return rest_get_server()->dispatch($request); }
$routes = array();
foreach (array('pages', 'pages/(?P<id>[\d]+)', 'tags', 'recipes') as $route) {
  $routes["/wp/v2/$route"] = array('namespace' => 'wp/v2', array('methods' => 'GET', 'callback' => array(new WP_REST_Posts_Controller(), 'get_items'), 'permission_callback' => 'is_object'));
}
`,
  'wp-content/plugins/notes/notes.php': String.raw`<?php
class Notes_Controller extends WP_REST_Posts_Controller {
  function get_item($request) { fwrite(STDERR, "ran $request->route"); return new WP_REST_Response(array('notes' => 3)); }
}
/** A route's handler, with every callback it can have. */
function handler($callback) {
  $ran = function ($what) { return function ($value) use ($what) { fwrite(STDERR, "ran its $what callback"); return $value; }; };
  return array(
    'methods' => 'GET',
    'callback' => $callback,
    'permission_callback' => $ran('permission'),
    'validate_callback' => $ran('validate'),
    'args' => array('status' => array('validate_callback' => $ran("argument's validate"), 'sanitize_callback' => $ran("argument's sanitize"))),
  );
}
$notes = new Notes_Controller();
$routes += array(
  '/wp/v2/notes' => array('namespace' => 'wp/v2', 'schema' => array($notes, 'get_items'), handler(array($notes, 'get_items'))),
  '/wp/v2/notes/gone' => array('namespace' => 'wp/v2', handler(array('Gone_Controller', 'get_items')), array('methods' => 'POST')),
  '/notes/v1/count' => array(array('methods' => 'GET', 'callback' => array($notes, 'get_item'))),
  '/notes/v1/broken' => array(array('methods' => 'GET', 'callback' => function () { throw new Exception('broken'); })),
);
// Its last one comes late, as WordPress looks a route up.
add_filter('rest_endpoints', function ($routes) {
  $routes['/wp/v2/notes/late'] = handler(function ($request) { fwrite(STDERR, "ran $request->route"); return new WP_REST_Response(array('notes' => 3)); });
  return $routes;
}, 99);
`,
};

const HAS_PHP = spawnSync('php', ['-v']).status === 0;
const CONNECT = fileURLToPath(new URL('../../connect-plugin/wpl7-connect', import.meta.url));
const PEOPLE = [
  { ID: 7, login: 'second', roles: ['administrator'] },
  { ID: 3, login: 'first', roles: ['administrator'] },
  { ID: 1, login: 'writer', roles: ['editor'] },
];

interface Here {
  people?: unknown[];
  size?: number;
  /** Code of another plugin. */
  plugin?: string;
  db?: 'deaf' | 'old';
  /** WordPress before 5.4, or before 5.9. */
  before?: '5_4' | '5_9';
}

describe.skipIf(!HAS_PHP)('reading a route inside WordPress', () => {
  let wordpress = '';
  let stderr = '';
  beforeAll(() => {
    wordpress = fs.mkdtempSync(path.join(os.tmpdir(), 'wpl7-stand-in-'));
    for (const [file, php] of Object.entries(STAND_IN)) {
      fs.mkdirSync(path.join(wordpress, path.dirname(file)), { recursive: true });
      fs.writeFileSync(path.join(wordpress, file), php);
    }
  });
  afterAll(() => fs.rmSync(wordpress, { recursive: true, force: true }));

  function php(code: string, input: string | undefined, opts: Here): RunResult {
    const load = Object.keys(STAND_IN).map((f) => `require '${path.join(wordpress, f)}';`).join('\n');
    const res = spawnSync('php', ['-d', 'display_errors=stderr', '-r', `${load}\n${opts.plugin ?? ''}\n${code}`], {
      input,
      encoding: 'utf8',
      maxBuffer: 1 << 26,
      env: { ...process.env, PEOPLE: JSON.stringify(opts.people ?? PEOPLE), SIZE: String(opts.size ?? 0), DB: opts.db ?? '', ...(opts.before ? { [`BEFORE_${opts.before}`]: '1' } : {}) },
    });
    stderr = res.stderr;
    return { stdout: res.stdout, stderr: res.stderr, exitCode: res.status ?? -1 };
  }

  /** On a site the panel hosts: WP-CLI, here the local PHP, runs the panel's own code. */
  function hosted(route: string, opts: Here & { admin?: string | null } = {}) {
    const run = (_container: string, args: string[], _timeoutMs?: number, exec?: { input?: string }) => {
      expect(args[0]).toBe('eval');
      return Promise.resolve(php(args[1]!, exec?.input, opts));
    };
    return readWpRest({ run }, 'wp-shop', { route, admin: opts.admin === undefined ? 'second' : opts.admin, timeoutMs: 45_000 });
  }

  /** On a site hosted elsewhere: WPL7 Connect's own class. */
  async function connected(route: string, opts: Here = {}) {
    const code = String.raw`define('ABSPATH', __DIR__);
foreach (array('plugin', 'server', 'rest') as $class) require "${CONNECT}/includes/class-wpl7-connect-$class.php";
function _wp_cron() { fwrite(STDERR, "asked itself for cron\n"); }
add_action('shutdown', '_wp_cron');
$filters = function () use (&$hooks) {
  foreach (array('rest_endpoints', 'rest_request_before_callbacks', 'rest_request_after_callbacks') as $hook) $n[] = count(array_merge(array(), ...array_values($hooks[$hook] ?? array())));
  return $n;
};
$before = $filters();
try { $out = array('answer' => WPL7_Connect_Rest::read(json_decode(stream_get_contents(STDIN), true))); }
catch (WPL7_Connect_Error $e) { $out = array('refused' => $e->fields['detail']); }
$out['left'] = array($wpdb->quiet, $wpdb->reconnect_retries, $wpdb->read_only, $filters() === $before);
echo json_encode($out);`;
    const { stdout } = php(code, JSON.stringify({ ...splitRestRoute(route), user: '7' }), opts);
    const out = JSON.parse(stdout) as { answer?: RestAnswer; refused?: string; left: unknown[] };
    // Everything is as it was: the plugin writes its log after the answer.
    expect(out.left).toEqual([false, 5, false, true]);
    if (out.refused) throw readRefusal(out.refused)!;
    return readingOf(out.answer!);
  }

  describe.each([
    ['WP-CLI', hosted],
    ['WPL7 Connect', connected],
  ])('with %s', (_with, read) => {
    it('asks with a GET whatever the query says, and answers with the JSON, its status and its counts', async () => {
      const answer = await read('/wp-json/wp/v2/pages?status=any&_method=DELETE&slug[]=a%26b&_embed=wp/v2/tags');
      expect(answer).toMatchObject({
        status: 200,
        total: 12,
        totalPages: 3,
        body: {
          method: 'GET',
          route: '/wp/v2/pages',
          query: { status: 'any', _method: 'DELETE', slug: ['a&b'], _embed: 'wp/v2/tags' },
          as: 7,
          embed: ['wp/v2/tags'],
          embedded: { 'wp/v2/tags': { route: '/wp/v2/tags' } },
        },
      });
      // WordPress's own refusal is an answer like any other.
      expect(await read('wp/v2/pages/99')).toMatchObject({ status: 404, body: { embed: false } });
      expect(stderr).toBe('');
    });

    it('changes nothing in the database, whatever a page does as it is rendered', async () => {
      // Read-only before anyone is signed in, and quietly: neither what is tried nor what is refused is in the site's log.
      expect(await read('wp/v2/pages?status=any')).toMatchObject({ body: { as: 7, menu: false } });
      expect(stderr).toBe('');
      // Nor afterwards, when the request ends. An option it deletes is still there, so WordPress must not go by its cache.
      for (const when of ['once', 'later']) {
        await read(`wp/v2/pages?status=any&${when}=1`);
        expect(stderr, when).toBe('read alloptions anew\nread notoptions anew\n');
      }
      // A lost connection ends the read: WordPress would open one that takes changes.
      const plugin = `add_filter('rest_post_dispatch', function ($r) { $r->data['retries'] = $GLOBALS['wpdb']->reconnect_retries; return $r; });`;
      expect(await read('wp/v2/pages?status=any', { plugin })).toMatchObject({ body: { retries: 0 } });
      // Before WordPress 5.9 too, where what the database refuses would throw, and end the page.
      expect(await read('wp/v2/pages?status=any&later=1', { before: '5_9' })).toMatchObject({ body: { menu: false } });
      expect(stderr).toBe('read alloptions anew\nread notoptions anew\n');
      for (const db of ['deaf', 'old'] as const) {
        for (const before of [undefined, '5_9'] as const) {
          await expect(read('wp/v2/pages?status=any', { db, before }), db).rejects.toMatchObject({
            statusCode: 409,
            message: "The site's database cannot be made read-only, so nothing was read",
          });
        }
      }
    });

    it("leaves a plugin's own handlers alone: the route's, and one _embed would add", async () => {
      // None of its callbacks runs, those that check and clean what was asked included.
      for (const route of ['wp/v2/notes', 'wp/v2/notes/late', 'wp/v2/notes/gone']) {
        await expect(read(`${route}?status=any`), route).rejects.toMatchObject({
          statusCode: 400,
          message: expect.stringMatching(/^A plugin answers this route, .* Send it with POST \/api\/sites\/\{slug\}\/wp\/rest instead\.$/),
        });
        expect(stderr, route).toBe('');
      }
      // A post type of a plugin's that WordPress's own controller answers for is read like any other.
      expect(await read('wp/v2/recipes?status=any&_embed=wp/v2/tags,wp/v2/notes,notes/v1/count')).toMatchObject({
        status: 200,
        body: {
          route: '/wp/v2/recipes',
          embedded: { 'wp/v2/tags': { route: '/wp/v2/tags' }, 'wp/v2/notes': { code: 'wpl7_plugin_route' }, 'notes/v1/count': { code: 'wpl7_plugin_route' } },
        },
      });
      expect(stderr).toBe('');
      // What a page's block asks for is part of the page.
      expect(await read('wp/v2/pages?status=any&block=1&_embed=notes/v1/count')).toMatchObject({
        body: { block: { notes: 3 }, embedded: { 'notes/v1/count': { code: 'wpl7_plugin_route' } } },
      });
      expect(stderr).toBe('ran /notes/v1/count'.repeat(2));
    });

    it('embeds everything before WordPress 5.4, which cannot tell what was asked for', async () => {
      expect(await read('wp/v2/pages?status=any&_embed=author', { before: '5_4' })).toMatchObject({ status: 200, body: { embed: true } });
    });

    it('sends up to 1 MB, and says how to ask for less past that', async () => {
      expect(((await read('wp/v2/pages?status=any', { size: 1_000_000 })).body as { text: string }).text).toHaveLength(1_000_000);
      await expect(read('wp/v2/pages?status=any', { size: 1_100_000 })).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringMatching(/more than 1 MB\. Ask for less inside route/),
      });
    });
  });

  it("reads as the administrator the panel knows, or as the site's first when that is none", async () => {
    const as = async (admin: string | null) => ((await hosted('wp/v2/pages', { admin })).body as { as: number }).as;
    expect(await as('second')).toBe(7);
    for (const admin of ['gone', 'writer', null]) expect(await as(admin), String(admin)).toBe(3);
    await expect(hosted('wp/v2/pages', { people: [PEOPLE[2]] })).rejects.toMatchObject({ statusCode: 409, message: 'The site has no administrator to read as' });
  });

  it('reads through WPL7 Connect only as someone who still manages the site', async () => {
    for (const people of [[{ ...PEOPLE[0]!, roles: ['subscriber'] }, PEOPLE[1]!], [PEOPLE[1]!]]) {
      await expect(connected('wp/v2/pages', { people })).rejects.toMatchObject({ statusCode: 409, message: 'The site has no administrator to read as' });
      expect(stderr).toBe('');
    }
  });

  it("finds WP-CLI's answer among a plugin's output, also where the plugin catches all output", async () => {
    const noisy = await hosted('wp/v2/pages?status=any', {
      plugin: `echo "Notice: too early"; ob_start(function () { return 'swallowed'; });
        register_shutdown_function(function () { echo "{}"; ob_end_flush(); echo "<!-- served in 0.1 s -->"; });`,
    });
    expect(noisy).toMatchObject({ status: 200, body: { route: '/wp/v2/pages' } });
  });
});

describe('the answer to a read', () => {
  const run = (res: Partial<RunResult>) =>
    readWpRest({ run: () => Promise.resolve({ stdout: '', stderr: '', exitCode: 0, ...res }) }, 'wp-shop', { route: 'wp/v2/pages', admin: null, timeoutMs: 1000 });

  it('is a 502 when WordPress broke before it, or it was cut short, with what was printed', async () => {
    await expect(run({ stdout: 'There has been a critical error.', stderr: 'PHP Fatal error: x', exitCode: 255 })).rejects.toMatchObject({
      statusCode: 502,
      message: 'WordPress did not answer (exit 255)',
      details: { stdout: 'There has been a critical error.', stderr: 'PHP Fatal error: x' },
    });
    await expect(run({ stdout: '\n@@wpl7-reading@@{"status":200,"total":null,"bo\n…[output truncated]' })).rejects.toMatchObject({ statusCode: 502 });
    await expect(run({ stdout: '\n@@wpl7-reading@@\n' })).rejects.toMatchObject({ statusCode: 502 });
  });

  it('is taken from the answer WPL7 Connect sends, for a site hosted elsewhere', () => {
    const sent = (over: Partial<RestAnswer> = {}): RestAnswer => ({
      status: 200,
      headers: { 'content-type': 'application/json; charset=UTF-8', 'x-wp-total': '12', 'x-wp-totalpages': '3' },
      body: '[{"id":1}]',
      truncated: false,
      ...over,
    });
    expect(readingOf(sent())).toEqual({ status: 200, total: 12, totalPages: 3, body: [{ id: 1 }] });
    expect(readingOf(sent({ status: 404, headers: {}, body: '{"code":"rest_no_route"}' }))).toEqual({
      status: 404,
      total: null,
      totalPages: null,
      body: { code: 'rest_no_route' },
    });
    expect(() => readingOf(sent({ body: '[{"id":1},{"i', truncated: true }))).toThrow(/more than 1 MB/);
    expect(() => readingOf(sent({ body: '<h1>Error</h1>' }))).toThrow('The site answered with something other than JSON');
  });
});

// ---------------------------------------------------------------------------- as a job

function addSite(w: TestWorld, slug: string, status = 'running'): SiteRow {
  const now = Date.now();
  const site = w.db
    .insert(sites)
    .values({
      slug,
      title: slug,
      domains: JSON.stringify([`${slug}.example.com`, `www.${slug}.example.com`]),
      phpVersion: '8.3',
      status,
      dbName: slug,
      dbUser: slug,
      dbPassword: 'x',
      containerName: `wp-${slug}`,
      createdAt: now,
      updatedAt: now,
    })
    .returning()
    .get();
  w.docker.containers.set(site.containerName, status === 'running' ? 'running' : 'exited');
  return site;
}

function queue(w: TestWorld, site: SiteRow, payload: Record<string, unknown>) {
  return w.worker.enqueue('wp.rest', { siteId: site.id, method: 'GET', timeoutMin: 10, ...payload }, { id: site.id, slug: site.slug }, {
    lane: execLane(site.serverId),
    siteSlug: site.slug,
  });
}

async function run(w: TestWorld, id: number) {
  w.worker.start();
  await waitFor(() => !['queued', 'running'].includes(w.db.select().from(jobs).where(eq(jobs.id, id)).get()!.status), 10_000);
  await w.worker.stop();
  return w.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
}

const logOf = (w: TestWorld, jobId: number) =>
  w.db.select().from(jobLogs).where(eq(jobLogs.jobId, jobId)).orderBy(asc(jobLogs.id)).all().map((l) => l.message);

const curlCalls = (w: TestWorld) =>
  w.docker.calls.filter((c) => c.method === 'execWithInput') as { method: string; args: [string, string[], Record<string, unknown>] }[];

describe('REST requests as jobs', () => {
  it("asks the site from inside its container and keeps the answer in the log", async () => {
    const w = await makeWorld();
    const site = addSite(w, 'shop');
    w.docker.execQueue.push(curlAnswer({ body: '[{"id":1,"title":"Hello"}]', headers: { 'x-wp-total': ['1'], 'x-wp-totalpages': ['1'] } }));
    const job = queue(w, site, { route: 'wp/v2/posts?per_page=1' });
    expect(job.summary).toBe('GET /wp-json/wp/v2/posts?per_page=1');
    const done = await run(w, job.id);

    expect(done.status, done.error ?? '').toBe('succeeded');
    expect(JSON.parse(done.result!)).toEqual({ status: 200, contentType: 'application/json; charset=UTF-8', sizeBytes: 26, truncated: false });
    const [name, cmd, opts] = curlCalls(w).at(-1)!.args;
    expect(name).toBe('wp-shop');
    expect(cmd).toEqual(['curl', '-q', '--config', '-']);
    expect(opts).toMatchObject({ user: '33:33', env: ['HOME=/tmp'] });
    const config = w.docker.inputs.at(-1)!.toString();
    // The primary hostname - what the site's WordPress URLs are - not an alias.
    expect(headersOf(config)).toContain('Host: shop.example.com');
    expect(configValue(config, 'url')).toBe('http://127.0.0.1/?rest_route=/wp/v2/posts&per_page=1');

    const log = logOf(w, job.id);
    expect(log[0]).toBe('GET /wp-json/wp/v2/posts?per_page=1 · not signed in');
    expect(log[1]).toMatch(/^HTTP 200 OK · application\/json; charset=UTF-8 · 26 bytes · 42 ms$/);
    expect(log).toContain('X-WP-Total: 1 · X-WP-TotalPages: 1');
    // Indented, one value per line.
    expect(log).toEqual(expect.arrayContaining(['[', '  {', '    "id": 1,', '    "title": "Hello"', '  }', ']']));
    expect(log.at(-1)).toBe('Finished (HTTP 200).');
  });

  it('signs in with the application password without ever showing it', async () => {
    const w = await makeWorld();
    const site = addSite(w, 'shop');
    // An endpoint that echoes what it was sent, credentials and all.
    const token = Buffer.from(`editor:${PASSWORD}`).toString('base64');
    w.docker.execQueue.push(
      curlAnswer({ status: 201, body: JSON.stringify({ id: 7, seen: `Basic ${token}`, pw: PASSWORD.replace(/ /g, '') }) }),
    );
    const job = queue(w, site, {
      method: 'POST',
      route: '/wp-json/shop/v1/sync?api_key=k-123456789',
      body: { since: '15m' },
      auth: { username: 'editor', applicationPassword: PASSWORD },
    });
    const done = await run(w, job.id);
    expect(done.status, done.error ?? '').toBe('succeeded');

    const config = w.docker.inputs.at(-1)!.toString();
    expect(headersOf(config)).toContain(`Authorization: Basic ${token}`);
    expect(JSON.parse(configValue(config, 'data-raw')!)).toEqual({ since: '15m' });
    // Nothing that is stored for reading or shown anywhere carries it.
    const log = logOf(w, job.id);
    const shown = JSON.stringify([log, jobToDto(done), curlCalls(w).map((c) => c.args)]);
    for (const secret of [PASSWORD, PASSWORD.replace(/ /g, ''), token, 'k-123456789']) {
      expect(shown).not.toContain(secret);
    }
    expect(done.summary).toBe('POST /wp-json/shop/v1/sync?api_key=••• as editor');
    expect(log[0]).toBe('POST /wp-json/shop/v1/sync?api_key=••• · as "editor" (application password) · JSON body, 15 bytes');
    // Nor is it kept once the job is over: the stored payload has no password left in it.
    expect(JSON.parse(done.payload)).not.toHaveProperty('auth');
    expect(done.payload).not.toContain(PASSWORD);
  });

  it("fails on anything but a 2xx answer, in WordPress's words", async () => {
    const w = await makeWorld();
    const site = addSite(w, 'shop');
    // What WordPress 7.1 answers a rejected application password with: as if none had been sent.
    const signedOut = { code: 'rest_not_logged_in', message: 'You are not currently logged in.', data: { status: 401 } };
    w.docker.execQueue.push(curlAnswer({ status: 401, body: JSON.stringify(signedOut) }));
    const job = queue(w, site, { route: 'wp/v2/users/me', auth: { username: 'editor', applicationPassword: 'wrong wrong wrong' } });
    const done = await run(w, job.id);
    expect(done.status).toBe('failed');
    expect(done.error).toBe(
      'The site answered HTTP 401 Unauthorized: You are not currently logged in. (rest_not_logged_in)' +
        ' - WordPress did not accept the application password for "editor"',
    );
    expect(JSON.parse(done.result!)).toMatchObject({ status: 401 });

    w.docker.execQueue.push(curlAnswer({ status: 404, body: JSON.stringify({ code: 'rest_no_route', message: 'No route was found.' }) }));
    const missing = await run(w, queue(w, site, { route: 'nope/v1/thing' }).id);
    expect(missing.error).toBe('The site answered HTTP 404 Not Found: No route was found. (rest_no_route)');
  });

  it('fails when nothing answers, with the reason', async () => {
    const w = await makeWorld();
    const site = addSite(w, 'shop');
    w.docker.execQueue.push(curlAnswer({ status: 0, exitCode: 28, errormsg: 'Operation timed out after 60001 milliseconds with 0 bytes received' }));
    const done = await run(w, queue(w, site, { route: 'slow/v1/report' }).id);
    expect(done.status).toBe('failed');
    expect(done.error).toBe('The request did not complete: Operation timed out after 60001 milliseconds with 0 bytes received');
  });

  it('refuses a stopped site instead of starting it', async () => {
    const w = await makeWorld();
    const site = addSite(w, 'asleep', 'stopped');
    const done = await run(w, queue(w, site, { route: 'wp/v2/posts' }).id);
    expect(done.status).toBe('failed');
    expect(done.error).toMatch(/not running; start the site first/);
    expect(curlCalls(w)).toHaveLength(0);
  });
});
