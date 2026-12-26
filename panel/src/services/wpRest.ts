// @docs automations/custom-jobs, integrations/mcp
import { STATUS_CODES } from 'node:http';
import { splitRestRoute, type WpRestMethod } from '../../shared/schemas.js';
import type { Config } from '../config.js';
import type { SiteRow } from '../db/schema.js';
import { badGateway, badRequest, conflict, type AppError } from '../lib/errors.js';
import type { RestAnswer } from './connectClient.js';
import type { DockerPort, RunResult } from './docker.js';
import { siteScheme } from './labels.js';
import type { WpService } from './wp.js';

/**
 * A request to a site's WordPress REST API, made from inside the site's own container: curl
 * against its Apache on 127.0.0.1, with the site's hostname in `Host`.
 *
 * From inside rather than through Traefik, so that nothing in between can decide the outcome -
 * DNS not pointing here yet, a certificate still being issued, a CDN in front - and so that the
 * request and its credentials ride the same `docker exec` as every wp-cli call: over the pinned
 * SSH connection for a remote server, never across the internet to a certificate the probe
 * would have to leave unverified.
 *
 * The route goes in as `/?rest_route=`, which WordPress answers whatever the site's permalink
 * setting - `/wp-json/` exists only with pretty permalinks and the rewrite rules behind them.
 *
 * The whole request - address, headers, the application password, the body - reaches curl as
 * its config file on stdin (`--config -`), never on its command line, which anything in the
 * container can read in /proc. `-q` comes first so that no `.curlrc` a plugin managed to drop
 * in $HOME is read on top of it.
 */

export interface WpRestCall {
  method: WpRestMethod;
  /** As the user typed it: `wp/v2/posts?per_page=5`, or with `/wp-json/` in front. */
  route: string;
  /** Sent as JSON. */
  body?: unknown;
  auth?: { username: string; applicationPassword: string };
  /** The site's primary hostname, which is what its WordPress URLs are. */
  host: string;
  /** The site is served over HTTPS. */
  https: boolean;
  /** How long curl waits for the whole answer. */
  timeoutMs: number;
  /** Bytes of the body kept; the rest is counted, not held. */
  bodyCap: number;
}

export interface WpRestResponse {
  /** null when no answer came at all (nothing listening, a timeout before the headers). */
  status: number | null;
  statusText: string;
  contentType: string | null;
  /** Response headers, lower-case names; a repeated one joined with ", ". */
  headers: Record<string, string>;
  body: string;
  /** The body went past `bodyCap` and was cut there. */
  truncated: boolean;
  /** The whole body's size, whether or not all of it was kept. */
  sizeBytes: number;
  durationMs: number;
  /** curl's reason when the exchange did not complete - with or without a status. */
  error: string | null;
}

const CURL = ['curl', '-q', '--config', '-'];
const META = '@@wpl7-meta@@';
const HEADERS = '@@wpl7-headers@@';
/** What lib/demux.ts appends to output it had to cut. */
const CUT_MARK = '\n…[output truncated]';
/** Beyond curl's own limit: the exec's deadline is only there for a curl that hangs anyway. */
const EXEC_GRACE_MS = 10_000;

/** Where a site's requests are addressed: its primary hostname, and the scheme it is served on. */
export function restTargetOf(site: Pick<SiteRow, 'domains'>, config: Pick<Config, 'tlsMode'>): { host: string; https: boolean } {
  const [host] = JSON.parse(site.domains) as string[];
  if (!host) throw new Error('The site has no hostname');
  return { host, https: siteScheme(config.tlsMode) === 'https' };
}

/** A value in curl's config file: double-quoted, with the escapes curl(1) documents for -K. */
function quote(value: string): string {
  const escapes: Record<string, string> = { '\\': '\\\\', '"': '\\"', '\n': '\\n', '\r': '\\r', '\t': '\\t', '\v': '\\v' };
  return `"${value.replace(/[\\"\n\r\t\v]/g, (c) => escapes[c]!)}"`;
}

/**
 * The route as a query value: every character that would mean something else there is
 * escaped, `%XX` escapes already in it are kept - WordPress decodes the value once, as it
 * would have decoded the path.
 */
const routeValue = (route: string) => route.replace(/[^A-Za-z0-9\-._~!$'()*,;:@/%]/gu, (c) => encodeURIComponent(c));
/** The typed query string as it is, only anything outside printable ASCII escaped. */
const queryValue = (query: string) => query.replace(/[^\x21-\x7e]/gu, (c) => encodeURIComponent(c));

export function restRequestUrl(input: string): string {
  const { route, query } = splitRestRoute(input);
  return `http://127.0.0.1/?rest_route=${routeValue(route)}${query ? `&${queryValue(query)}` : ''}`;
}

/** What curl reads on stdin: one option per line. */
export function curlConfig(call: WpRestCall): string {
  const lines = [
    `url = ${quote(restRequestUrl(call.route))}`,
    `request = ${quote(call.method)}`,
    `header = ${quote(`Host: ${call.host}`)}`,
    'header = "Accept: application/json"',
    `user-agent = "wpl7"`,
  ];
  // What Traefik would have said for a site behind TLS. Said for a signed-in request on a plain
  // HTTP install too: WordPress accepts application passwords only on a request it believes is
  // HTTPS (wp_is_application_passwords_supported), and ignores them *silently* otherwise, so the
  // request would run as nobody. One that never leaves the container is as private as HTTPS.
  if (call.https || call.auth) lines.push('header = "X-Forwarded-Proto: https"');
  if (call.auth) {
    const token = Buffer.from(`${call.auth.username}:${call.auth.applicationPassword}`, 'utf8').toString('base64');
    lines.push(`header = ${quote(`Authorization: Basic ${token}`)}`);
  }
  if (call.body !== undefined) {
    lines.push('header = "Content-Type: application/json"');
    // --data-raw, not --data: a body starting with "@" must be sent, not read from a file.
    lines.push(`data-raw = ${quote(JSON.stringify(call.body))}`);
  }
  lines.push(
    // [ ] { } in a query string (filter[status]=draft) are data, not curl's URL globbing.
    'globoff',
    // An HTTP_PROXY Docker handed the container must not carry a request for 127.0.0.1 away.
    'noproxy = "*"',
    'silent',
    'show-error',
    'connect-timeout = 10',
    `max-time = ${Math.max(1, Math.round(call.timeoutMs / 1000))}`,
    // The body goes to stdout; everything about the exchange to stderr, after markers, so a
    // body can never be mistaken for it.
    `write-out = ${quote(`%{stderr}\n${META}%{json}\n${HEADERS}%{header_json}\n`)}`,
  );
  return `${lines.join('\n')}\n`;
}

const record = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Read curl's answer: the body from stdout, the rest from the markers on stderr. */
export function parseCurlOutput(res: RunResult): WpRestResponse {
  const at = res.stderr.lastIndexOf(META);
  const own = (at === -1 ? res.stderr : res.stderr.slice(0, at)).trim();
  let meta: Record<string, unknown> = {};
  const headers: Record<string, string> = {};
  if (at !== -1) {
    const rest = res.stderr.slice(at + META.length);
    const split = rest.indexOf(HEADERS);
    meta = record(parseJson((split === -1 ? rest : rest.slice(0, split)).trim()));
    if (split !== -1) {
      for (const [name, value] of Object.entries(record(parseJson(rest.slice(split + HEADERS.length).trim())))) {
        headers[name.toLowerCase()] = Array.isArray(value) ? value.map(String).join(', ') : String(value);
      }
    }
  }

  let body = res.stdout;
  const cut = body.endsWith(CUT_MARK);
  if (cut) body = body.slice(0, -CUT_MARK.length);
  const kept = Buffer.byteLength(body);
  const sizeBytes = typeof meta.size_download === 'number' ? meta.size_download : kept;
  const code = typeof meta.http_code === 'number' ? meta.http_code : 0;
  const status = code > 0 ? code : null;

  let error: string | null = null;
  if (res.exitCode !== 0) {
    error =
      (typeof meta.errormsg === 'string' && meta.errormsg) ||
      own.replace(/^curl: \(\d+\)\s*/, '') ||
      `curl exited with code ${res.exitCode}`;
  }
  return {
    status,
    statusText: status !== null ? (STATUS_CODES[status] ?? '') : '',
    contentType: typeof meta.content_type === 'string' && meta.content_type ? meta.content_type : null,
    headers,
    body,
    truncated: cut || sizeBytes > kept,
    sizeBytes,
    durationMs: typeof meta.time_total === 'number' ? Math.round(meta.time_total * 1000) : 0,
    error,
  };
}

/** Make the request. Throws only when the container could not be reached at all. */
export async function sendWpRest(docker: DockerPort, container: string, call: WpRestCall): Promise<WpRestResponse> {
  const res = await docker.execWithInput(container, CURL, Buffer.from(curlConfig(call), 'utf8'), {
    // www-data, like wp-cli: curl needs nothing more, and the container has no-new-privileges.
    user: '33:33',
    env: ['HOME=/tmp'],
    timeoutMs: call.timeoutMs + EXEC_GRACE_MS,
    outputCap: call.bodyCap,
  });
  return parseCurlOutput(res);
}

/** `Sorry, you are not allowed to do that. (rest_forbidden)` - WordPress's own error, if the body is one. */
export function wpErrorOf(res: Pick<WpRestResponse, 'body' | 'contentType'>): string | null {
  if (!res.contentType?.includes('json')) return null;
  const err = record(parseJson(res.body));
  const message = typeof err.message === 'string' ? err.message.trim() : '';
  const code = typeof err.code === 'string' ? err.code : '';
  if (!message && !code) return null;
  return code && message ? `${message} (${code})` : message || code;
}

// ---------------------------------------------------------------------------
// Reading

/** What WordPress answered a read with. */
export interface WpRestReading {
  status: number;
  /** How many items there are in all, and pages of them (`per_page`); null for an answer that is no list. */
  total: number | null;
  totalPages: number | null;
  /** Its JSON. */
  body: unknown;
}

/** The most of an answer a read takes: as much as WPL7 Connect sends. */
const READ_CAP = 1024 * 1024;
const READING = '@@wpl7-reading@@';

/** Why there is no answer, by the word the PHP below prints instead of one, and WPL7 Connect sends as `detail`. */
const REFUSED: Record<string, () => AppError> = {
  too_much: () =>
    badRequest('WordPress answered with more than 1 MB. Ask for less inside route: only some fields (_fields=id,slug,status,title), or a smaller per_page.'),
  plugin_route: () =>
    badRequest("A plugin answers this route, not WordPress, and a plugin's GET may change something. Send it with POST /api/sites/{slug}/wp/rest instead."),
  database: () => conflict("The site's database cannot be made read-only, so nothing was read"),
  user: () => conflict('The site has no administrator to read as'),
};
export const readRefusal = (why: unknown): AppError | null => (typeof why === 'string' && Object.hasOwn(REFUSED, why) ? REFUSED[why]!() : null);

/**
 * One GET of the site's REST API from inside WordPress, as its administrator: drafts and private
 * pages are there, and no application password is needed. An AI app can use it without asking, so
 * nothing in the database may change, and no route of a plugin's may run:
 *
 * - The database takes no changes from before anyone is signed in until WP-CLI ends, and that is
 *   tried, not assumed. WordPress renders a page's blocks and shortcodes as it reads it, and those
 *   may write: an empty Navigation block publishes a menu.
 * - WordPress notes an option it deletes as gone in its cache, also where the database kept it. In
 *   a cache that lasts (Redis) the site would go without it, so the options are read anew then.
 * - Only WordPress's own controllers answer, for the route and for what `_embed` adds to it: a
 *   post type can bring its plugin's controller into wp/v2. Any other handler is swapped for a
 *   refusal when WordPress looks the route up. Any later, and its callbacks that check what was
 *   asked would have run.
 * - It is no HTTP request, as sendWpRest makes: there WordPress takes `?_method=DELETE` on a GET,
 *   under any spelling PHP reads as that name.
 *
 * What a page does outside the database as it is rendered, such as sending an email, still happens.
 *
 * WPL7 Connect does the same on a site hosted elsewhere (read() in class-wpl7-connect-rest.php): a
 * fix to one is made in the other. Whom it reads as is WpService.siteAdministrator's choice, made
 * here to spare the site a second start of WP-CLI. The answer goes straight to stdout, past any
 * plugin's output buffer, on a line of its own.
 */
const READ_PHP = String.raw`$in = json_decode((string) stream_get_contents(STDIN), true);
$answer = function ($line) { fwrite(STDOUT, "\n${READING}$line\n"); exit; };
global $wpdb;
$wpdb->suppress_errors(true);
$wpdb->reconnect_retries = 0; // A new connection would take changes again.
if (function_exists('mysqli_report')) mysqli_report(MYSQLI_REPORT_OFF); // As WordPress does since 5.9: a refused query would throw, and end the page.
$wpdb->query('SET SESSION TRANSACTION READ ONLY');
if ($wpdb->query("UPDATE $wpdb->options SET option_id = option_id WHERE 1 = 0") !== false) $answer('database');
$forget = function () { wp_cache_delete('alloptions', 'options'); wp_cache_delete('notoptions', 'options'); };
add_action('delete_option', function () use ($forget) { add_action('shutdown', $forget, PHP_INT_MAX); });
$own = dirname((new ReflectionClass('WP_REST_Server'))->getFileName()) . '/';
$refuse = function ($request) use ($in, $answer) {
  if ($request->get_route() === $in['route']) $answer('plugin_route');
  return new WP_Error('wpl7_plugin_route', 'A plugin answers this route, not WordPress.', array('status' => 400)); // In place of what _embed adds.
};
$asked = null;
add_filter('rest_endpoints', function ($routes) use ($own, $refuse, &$asked) {
  if ($asked) return $routes; // What a page asks for as it is rendered is part of the page.
  foreach ($routes as $route => $handlers) {
    if (isset($handlers['callback'])) $handlers = array($handlers);
    foreach ($handlers as $key => $handler) {
      if (!is_numeric($key)) continue; // An option of the route.
      $by = isset($handler['callback']) && is_array($handler['callback']) ? reset($handler['callback']) : null;
      if (is_object($by) && strpos((string) (new ReflectionClass($by))->getFileName(), $own) === 0) continue;
      $handlers[$key] = array('callback' => $refuse) + array_intersect_key($handler, array('methods' => 1));
    }
    $routes[$route] = $handlers;
  }
  return $routes;
}, PHP_INT_MAX);
add_filter('rest_request_before_callbacks', function ($response, $handler, $request) use (&$asked) {
  if (!$asked) $asked = $request;
  return $response;
}, PHP_INT_MIN, 3);
add_filter('rest_request_after_callbacks', function ($response, $handler, $request) use (&$asked) {
  if ($request === $asked) $asked = null;
  return $response;
}, PHP_INT_MAX, 3);
$admin = get_user_by('login', $in['admin']);
if (!$admin || !in_array('administrator', $admin->roles, true)) {
  $admins = get_users(array('role' => 'administrator', 'orderby' => 'ID', 'order' => 'ASC', 'number' => 1));
  $admin = $admins ? $admins[0] : null;
}
if (!$admin) $answer('user');
wp_set_current_user($admin->ID);
wp_parse_str($in['query'], $query);
$request = new WP_REST_Request('GET', $in['route']);
$request->set_query_params($query);
$server = rest_get_server();
$response = rest_do_request($request);
$response = apply_filters('rest_post_dispatch', rest_ensure_response($response), $server, $request);
$embed = isset($query['_embed']) ? (function_exists('rest_parse_embed_param') ? rest_parse_embed_param($query['_embed']) : true) : false;
$headers = array_change_key_case($response->get_headers());
$json = wp_json_encode(array(
  'status' => $response->get_status(),
  'total' => isset($headers['x-wp-total']) ? (int) $headers['x-wp-total'] : null,
  'totalPages' => isset($headers['x-wp-totalpages']) ? (int) $headers['x-wp-totalpages'] : null,
  'body' => apply_filters('rest_pre_echo_response', $server->response_to_data($response, $embed), $server, $request),
));
if (!is_string($json)) { fwrite(STDERR, 'WordPress could not write its answer as JSON: ' . json_last_error_msg()); exit(1); }
$answer(strlen($json) > ${READ_CAP} ? 'too_much' : $json);`;

/** Read a route of the site's REST API in its container. `admin`: the administrator the panel knows. */
export async function readWpRest(
  wp: Pick<WpService, 'run'>,
  container: string,
  call: { route: string; admin: string | null; timeoutMs: number },
): Promise<WpRestReading> {
  const { route, query } = splitRestRoute(call.route);
  const input = JSON.stringify({ route, query, admin: call.admin ?? '' });
  // Room beside the answer for what plugins print as they load.
  const res = await wp.run(container, ['eval', READ_PHP], call.timeoutMs, { input, outputCap: 2 * READ_CAP });
  // The last one: JSON holds no line break of its own, so nothing in the content can look like it.
  const at = res.stdout.lastIndexOf(`\n${READING}`);
  const line = at === -1 ? '' : res.stdout.slice(at + 1 + READING.length).split('\n', 1)[0]!;
  const refusal = readRefusal(line);
  if (refusal) throw refusal;
  const answer = parseJson(line) as WpRestReading | null;
  if (answer === null) {
    throw badGateway(`WordPress did not answer (exit ${res.exitCode})`, {
      stdout: res.stdout.trim().slice(0, 2000),
      stderr: res.stderr.trim().slice(0, 2000),
    });
  }
  return answer;
}

/** The same from what WPL7 Connect answers for a site hosted elsewhere. */
export function readingOf(res: RestAnswer): WpRestReading {
  if (res.truncated) throw REFUSED.too_much!();
  const count = (name: string) => (res.headers[name] === undefined ? null : Number(res.headers[name]));
  try {
    const body: unknown = res.body === '' ? null : JSON.parse(res.body);
    return { status: res.status, total: count('x-wp-total'), totalPages: count('x-wp-totalpages'), body };
  } catch {
    throw badGateway('The site answered with something other than JSON', res.body.slice(0, 500));
  }
}
