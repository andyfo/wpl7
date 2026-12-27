/**
 * A site hosted elsewhere, end to end: real WordPress on a real MariaDB or MySQL, WPL7 Connect from
 * this repository installed off the zip the panel hands out, and the panel's own enroll route,
 * jobs and API. What the panel reads is compared with what WP-CLI says; what it changes is checked
 * on the site; its backup is restored by hand into a fresh WordPress, as the docs tell people to.
 *
 * Opt-in: needs Docker (the images, and wordpress:cli-2.12 for WP-CLI). Run it when the plugin, the
 * protocol (docs/internal/connect-protocol.md) or the panel's side of it changes:
 *
 *   WPL7_CONNECT_E2E=1 npx vitest run test/e2e/connect
 *
 * WPL7_CONNECT_E2E_CASES=mysql8.0-wp5.2 runs some of the cases.
 *
 * The site is reached the way the panel reaches any: its address resolves to a public one (a
 * documentation address here) and the guard lets it through; only the last step, the socket, goes
 * to the container's published port instead. Updates come from packages the test puts on the site
 * and offers through a must-use plugin of its own, so nothing needs WordPress.org.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { backups, plugins, siteConnections, sites } from '../../../src/db/schema.js';
import { hostExec } from '../../../src/lib/exec.js';
import { zipOf } from '../../../src/lib/zipWriter.js';
import { ConnectClient } from '../../../src/services/connectClient.js';
import type { PullResponse, PullTransport } from '../../../src/services/pluginClient.js';
import { makeApp, makeWorld, type TestWorld } from '../../helpers.js';
import { runJob } from '../../connectWorld.js';

const ENABLED = process.env.WPL7_CONNECT_E2E === '1';
const ONLY = (process.env.WPL7_CONNECT_E2E_CASES ?? '').split(',').filter(Boolean);
const RUN = `wpl7-connect-e2e-${process.pid}`;
const HOST = 'shop.example';
const ADMIN_PASSWORD = 'e2e-Admin-Password-1';
const LOOKUP = async () => [{ address: '203.0.113.10', family: 4 }];

interface Case {
  name: string;
  db: string;
  client: 'mariadb' | 'mysql';
  dbArgs: string[];
  wp: string;
  permalinks: string;
}

const CASES: Case[] = [
  { name: 'mariadb10.6-wp-latest', db: 'mariadb:10.6', client: 'mariadb', dbArgs: [], wp: 'wordpress:latest', permalinks: '/%postname%/' },
  {
    name: 'mysql8.0-wp5.2',
    db: 'mysql:8.0',
    client: 'mysql',
    // PHP 7.1's mysqli predates MySQL 8's default authentication.
    dbArgs: ['--default-authentication-plugin=mysql_native_password'],
    // The oldest WordPress WPL7 Connect supports, on a PHP without sodium.
    wp: 'wordpress:5.2-php7.1',
    permalinks: '',
  },
];

// ---------------------------------------------------------------------------- docker

/** A docker command, without blocking: the panel answers the plugin's enroll from this same process. */
function docker(args: string[], opts: { input?: Buffer | string; allowFail?: boolean; timeoutMs?: number } = {}): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs ?? 10 * 60_000);
    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.stderr.on('data', (c: Buffer) => err.push(c));
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      const res = { status: code ?? -1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') };
      if (res.status !== 0 && !opts.allowFail) {
        reject(new Error(`docker ${args.slice(0, 4).join(' ')} … failed (${res.status}): ${(res.stderr || res.stdout).slice(0, 2000)}`));
      } else resolve(res);
    });
    child.stdin.end(opts.input);
  });
}

async function until(what: string, check: () => boolean | Promise<boolean>, timeoutMs = 180_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/**
 * WP-CLI 2.12, from the wordpress:cli image: the same phar runs on every PHP the cases have. WP-CLI 3
 * needs PHP 7.2.24, and the oldest case runs 7.1 (docs/internal/watchlist.md).
 */
const WP_CLI_IMAGE = 'wordpress:cli-2.12';

async function wpCliPhar(): Promise<string> {
  // Kept for the next run: outside the run's own temp folder (test/globalSetup.ts).
  const file = path.join(process.env.WPL7_TEST_CACHE ?? os.tmpdir(), 'wpl7-connect-e2e-wp-cli-2.12.phar');
  if (fs.existsSync(file)) return file;
  const name = `${RUN}-cli`;
  await docker(['create', '--name', name, WP_CLI_IMAGE]);
  try {
    await docker(['cp', `${name}:/usr/local/bin/wp`, file]);
  } finally {
    await docker(['rm', name], { allowFail: true });
  }
  return file;
}

// ---------------------------------------------------------------------------- http to the site

interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function request(port: number, method: string, pathAndQuery: string, opts: { headers?: Record<string, string>; body?: Buffer | string } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const body = opts.body === undefined ? undefined : Buffer.from(opts.body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: pathAndQuery,
        headers: { host: HOST, ...(body ? { 'content-length': String(body.length) } : {}), ...opts.headers },
        timeout: 120_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

/** The panel's requests, carried to the container's published port: everything before the socket is the panel's own. */
function containerTransport(port: number): PullTransport {
  return async (req) => {
    const res = await request(port, 'POST', `${req.url.pathname}${req.url.search}`, {
      headers: { ...req.headers, host: req.url.host },
      body: req.body,
    });
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
    return { status: res.status, headers, body: res.body } satisfies PullResponse;
  };
}

/** The cookies a response sets, as a Cookie header adds them to the ones before. */
function withCookies(jar: Map<string, string>, res: Answer): string {
  for (const c of [res.headers['set-cookie'] ?? []].flat()) {
    const [pair] = c.split(';');
    const eq = pair!.indexOf('=');
    jar.set(pair!.slice(0, eq), pair!.slice(eq + 1));
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
}

const titleOf = (html: Buffer) => /<title>([^<]*)<\/title>/i.exec(html.toString('utf8'))?.[1]?.trim() ?? null;

// ---------------------------------------------------------------------------- the site's own test code

/** Update offers for the test's plugins, from packages on the site; and a registered command. */
const E2E_MU_PLUGIN = `<?php
// WPL7 Connect's end-to-end test: update offers from packages on this machine, and a command.
add_filter('site_transient_update_plugins', function ($value) {
    if (!is_object($value)) {
        $value = new stdClass();
    }
    if (!isset($value->response) || !is_array($value->response)) {
        $value->response = array();
    }
    foreach (array('e2e-sample' => '1.1', 'e2e-breaker' => '2.0') as $slug => $version) {
        $file = $slug . '/' . $slug . '.php';
        if (!is_file(WP_PLUGIN_DIR . '/' . $file)) {
            continue;
        }
        $data = get_file_data(WP_PLUGIN_DIR . '/' . $file, array('Version' => 'Version'));
        if (version_compare($data['Version'], $version, '<')) {
            $value->response[$file] = (object) array(
                'slug' => $slug,
                'plugin' => $file,
                'new_version' => $version,
                'package' => '/tmp/' . $slug . '-' . $version . '.zip',
                'url' => '',
            );
        }
    }
    return $value;
});
// Who an update ran as: the administrator the panel acts as, not no one.
add_action('upgrader_process_complete', function () {
    update_option('e2e_upgraded_by', get_current_user_id());
});
// The test's panel listens on a port of its own, which WordPress downloads from no other host on;
// a real panel answers on 443. (WordPress 5.9 added a filter for the ports; this works on 5.2 too.)
add_filter('http_request_args', function ($args, $url) {
    if (parse_url($url, PHP_URL_HOST) === 'host.docker.internal') {
        $args['reject_unsafe_urls'] = false;
    }
    return $args;
}, 10, 2);
add_filter('wpl7_connect_commands', function (array $commands) {
    $commands['hello'] = array(
        'summary' => 'Says hello',
        'help' => function (array $words) {
            return "NAME\\n\\n  wp hello\\n";
        },
        'run' => function (array $args, array $context) {
            return array('stdout' => 'Hello ' . (isset($args[1]) ? $args[1] : 'world') . "\\n", 'stderr' => '', 'exit_code' => 0);
        },
    );
    return $commands;
});
// A post type and a command set up on init, as plugins do: the query transport must wait for them.
add_action('init', function () {
    register_post_type('e2e_note', array('public' => true, 'show_in_rest' => true, 'label' => 'Notes'));
    add_filter('wpl7_connect_commands', function (array $commands) {
        $commands['e2e-notes'] = array(
            'summary' => 'Says whether the notes exist',
            'help' => function (array $words) {
                return "NAME\\n\\n  wp e2e-notes\\n";
            },
            'run' => function (array $args, array $context) {
                return array('stdout' => (post_type_exists('e2e_note') ? 'notes' : 'no notes') . "\\n", 'stderr' => '', 'exit_code' => 0);
            },
        );
        return $commands;
    });
    // A post type its plugin answers for itself, and a page that writes as it is rendered, and once more when the request ends.
    register_post_type('e2e_own', array('public' => true, 'show_in_rest' => true, 'rest_controller_class' => 'E2E_Own_Controller', 'label' => 'Own'));
    add_shortcode('e2e-writes', function () {
        add_action('shutdown', function () {
            update_option('e2e_wrote_later', microtime());
        });
        return 'wrote: ' . json_encode(update_option('e2e_wrote', microtime()));
    });
});
// Whatever WordPress calls of its route leaves a mark: the checks of what is asked and of who asks, and the answer.
class E2E_Own_Controller extends WP_REST_Posts_Controller
{
    public static function ran($answer)
    {
        touch(WP_CONTENT_DIR . '/e2e-own-ran');
        return $answer;
    }
    public function get_collection_params()
    {
        return array('e2e' => array('validate_callback' => array(__CLASS__, 'ran'), 'sanitize_callback' => array(__CLASS__, 'ran'))) + parent::get_collection_params();
    }
    public function get_items_permissions_check($request)
    {
        return self::ran(parent::get_items_permissions_check($request));
    }
    public function get_items($request)
    {
        return self::ran(parent::get_items($request));
    }
}
`;

const pluginFile = (slug: string, version: string, body = '') =>
  `<?php\n/**\n * Plugin Name: ${slug === 'e2e-breaker' ? 'E2E Breaker' : 'E2E Sample'}\n * Version: ${version}\n */\n${body}\n`;

/**
 * A plugin that ends PHP on its first activation, as Breakdance's does: it sends the browser to
 * its welcome page and exits, after WordPress has saved it as active. It counts its activations.
 */
const REDIRECTING_PLUGIN = `<?php
/**
 * Plugin Name: E2E Welcome Redirect
 * Version: 1.0
 */
register_activation_hook(__FILE__, function () {
    update_option('e2e_redirect_activations', (int) get_option('e2e_redirect_activations', 0) + 1);
    if (get_option('e2e_redirect_seen') === 'yes') {
        return;
    }
    update_option('e2e_redirect_seen', 'yes');
    add_action('activated_plugin', function ($plugin) {
        if ($plugin === plugin_basename(__FILE__)) {
            exit(wp_redirect(admin_url('admin.php?page=e2e-welcome')));
        }
    });
});
`;

/** Activations that go wrong: before WordPress saves the plugin as active, after it, and by printing. */
const CRASH_BEFORE = `<?php
/**
 * Plugin Name: E2E Crash Before
 * Version: 1.0
 */
register_activation_hook(__FILE__, function () {
    throw new RuntimeException('setup failed');
});
`;
const CRASH_AFTER = `<?php
/**
 * Plugin Name: E2E Crash After
 * Version: 1.0
 */
add_action('activated_plugin', function ($plugin) {
    if ($plugin === plugin_basename(__FILE__)) {
        throw new RuntimeException('welcome page failed');
    }
});
`;
const NOISY = `<?php
/**
 * Plugin Name: E2E Noisy
 * Version: 1.0
 */
register_activation_hook(__FILE__, function () {
    echo 'Thanks for installing!';
});
`;
/** A fatal error that is no exception: PHP ends, after WordPress saved the plugin as active. */
const FATAL_AFTER = `<?php
/**
 * Plugin Name: E2E Fatal After
 * Version: 1.0
 */
add_action('activated_plugin', function ($plugin) {
    if ($plugin === plugin_basename(__FILE__)) {
        @trigger_error('welcome page broke', E_USER_ERROR);
    }
});
`;

const PRETTY_HTACCESS = `# BEGIN WordPress
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteBase /
RewriteRule ^index\\.php$ - [L]
RewriteCond %{REQUEST_FILENAME} !-f
RewriteCond %{REQUEST_FILENAME} !-d
RewriteRule . /index.php [L]
</IfModule>
# END WordPress
`;

// ---------------------------------------------------------------------------- the cases

const cases = CASES.filter((c) => ONLY.length === 0 || ONLY.includes(c.name));

describe.skipIf(!ENABLED).each(cases)('a site on $wp with $db, through WPL7 Connect', (c) => {
  const label = `wpl7-connect-e2e=${RUN}-${c.name}`;
  const names = {
    net: `${RUN}-${c.name}`,
    db: `${RUN}-${c.name}-db`,
    wp: `${RUN}-${c.name}-wp`,
    net2: `${RUN}-${c.name}-restored`,
    db2: `${RUN}-${c.name}-db2`,
    wp2: `${RUN}-${c.name}-wp2`,
  };
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'wpl7-connect-e2e-'));
  let port = 0;
  let w: TestWorld;
  let app: Awaited<ReturnType<typeof makeApp>>['app'];
  let headers: Record<string, string> = {};
  let scanJobId = 0;
  let close: () => Promise<void> = async () => undefined;
  let connectionId = 0;
  const dbEnv =
    c.client === 'mariadb'
      ? ['-e', 'MARIADB_ROOT_PASSWORD=rootpw', '-e', 'MARIADB_DATABASE=wp', '-e', 'MARIADB_USER=wp', '-e', 'MARIADB_PASSWORD=wppw']
      : ['-e', 'MYSQL_ROOT_PASSWORD=rootpw', '-e', 'MYSQL_DATABASE=wp', '-e', 'MYSQL_USER=wp', '-e', 'MYSQL_PASSWORD=wppw'];
  const wpEnv = (dbHost: string) => [
    '-e', `WORDPRESS_DB_HOST=${dbHost}`, '-e', 'WORDPRESS_DB_USER=wp', '-e', 'WORDPRESS_DB_PASSWORD=wppw', '-e', 'WORDPRESS_DB_NAME=wp',
    '-e', 'WORDPRESS_TABLE_PREFIX=shp_',
  ];

  const wp = (args: string[], opts: { allowFail?: boolean; container?: string } = {}) =>
    docker(['exec', '-u', 'www-data', '-w', '/var/www/html', opts.container ?? names.wp, 'php', '/usr/local/bin/wp', ...args], opts);
  const sh = (script: string, container = names.wp) => docker(['exec', '-u', 'www-data', '-w', '/var/www/html', container, 'sh', '-c', script]);
  const put = async (file: string, data: Buffer | string, container = names.wp) => {
    const local = path.join(work, path.basename(file));
    fs.writeFileSync(local, data);
    await docker(['cp', local, `${container}:${file}`]);
    await docker(['exec', container, 'chown', 'www-data:www-data', file]);
  };
  const api = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url, headers, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
  const site = () => w.db.select().from(sites).where(eq(sites.slug, 'shop')).get()!;
  /** Check again on the plugin's page, as the admin presses it: the error it leaves for the page, or false. */
  const checkAgain = async () => {
    const code = [
      '$_REQUEST["_wpnonce"] = wp_create_nonce("wpl7_connect_check");',
      'add_filter("wp_redirect", function () { echo wp_json_encode(get_transient("wpl7_connect_flash_" . get_current_user_id())); exit; });',
      'WPL7_Connect_Admin::handle_check();',
    ].join(' ');
    const out = (await wp(['eval', code, '--user=admin'])).stdout;
    return JSON.parse(out.trim().split('\n').at(-1)!) as string | false;
  };
  const pluginVersion = async (slug: string) => (await wp(['plugin', 'get', slug, '--field=version'])).stdout.trim();
  const isActive = async (slug: string) => (await wp(['plugin', 'is-active', slug], { allowFail: true })).status === 0;
  /** A zip of one plugin file in the panel's catalog, by its folder; its catalog id. */
  const catalogZip = (folder: string, php: string) => {
    const zipPath = path.join(w.config.paths.plugins, `${folder}-1a2b3c4d.zip`);
    fs.mkdirSync(path.dirname(zipPath), { recursive: true });
    fs.writeFileSync(zipPath, zipOf([{ name: `${folder}/` }, { name: `${folder}/${folder}.php`, data: php }]));
    return w.db.insert(plugins).values({ kind: 'zip', slug: folder, name: folder, zipPath, isDefault: 0, createdAt: Date.now() }).returning().get().id;
  };
  const installFromCatalog = async (id: number) => {
    const res = await api('POST', '/api/sites/shop/wp/plugins', { source: { kind: 'catalog', id }, activate: true });
    expect(res.statusCode, res.body).toBe(202);
    return runJob(w, res.json().job.id, 5 * 60_000);
  };
  /**
   * The component requests the panel sends while `work` runs. A redirect in place of the plugin's
   * answer had it ask again the other way in.
   */
  const componentRequests = async (work: () => Promise<void>) => {
    const asked: string[] = [];
    const transport = w.core.connections.transport!;
    w.core.connections.transport = (req) => {
      if (req.url.href.includes('component')) asked.push(req.url.href);
      return transport(req);
    };
    try {
      await work();
    } finally {
      w.core.connections.transport = transport;
    }
    return asked;
  };

  beforeAll(async () => {
    // -------------------------------------------------------------- the site
    await docker(['network', 'create', '--label', label, names.net]);
    await docker(['run', '-d', '--name', names.db, '--label', label, '--network', names.net, ...dbEnv, c.db, ...c.dbArgs]);
    await until("the site's database", async () => (await docker(['exec', '-e', 'MYSQL_PWD=wppw', names.db, c.client, '-uwp', '-e', 'SELECT 1', 'wp'], { allowFail: true })).status === 0);
    await docker([
      'run', '-d', '--name', names.wp, '--label', label, '--network', names.net,
      '-p', '127.0.0.1::80', '--add-host', 'host.docker.internal:host-gateway',
      ...wpEnv(names.db),
      c.wp,
    ]);
    port = Number((await docker(['port', names.wp, '80/tcp'])).stdout.trim().split('\n')[0]!.split(':').at(-1));
    await until('WordPress', async () => (await request(port, 'GET', '/wp-admin/install.php').catch(() => ({ status: 0 }))).status === 200);

    await docker(['cp', await wpCliPhar(), `${names.wp}:/usr/local/bin/wp`]);
    await docker(['exec', names.wp, 'chmod', '755', '/usr/local/bin/wp']);
    await wp(['core', 'install', `--url=http://${HOST}`, '--title=Example Shop', '--admin_user=admin', `--admin_password=${ADMIN_PASSWORD}`, '--admin_email=admin@example.com', '--skip-email']);
    if (c.permalinks) {
      await wp(['rewrite', 'structure', c.permalinks]);
      await put('/var/www/html/.htaccess', PRETTY_HTACCESS);
    }
    await wp(['post', 'generate', '--count=20']);
    await wp(['post', 'create', '--post_title=Opening hours', '--post_status=publish', '--post_content=Monday to Friday']);
    await sh('mkdir -p wp-content/uploads/2026/10 wp-content/mu-plugins && printf photo > wp-content/uploads/2026/10/photo.jpg && printf gone > wp-content/uploads/2026/10/old.jpg');
    await put('/var/www/html/wp-content/mu-plugins/e2e.php', E2E_MU_PLUGIN);
    for (const slug of ['e2e-sample', 'e2e-breaker']) {
      await sh(`mkdir -p wp-content/plugins/${slug}`);
      await put(`/var/www/html/wp-content/plugins/${slug}/${slug}.php`, pluginFile(slug, '1.0'));
      await wp(['plugin', 'activate', slug]);
    }
    await put('/tmp/e2e-sample-1.1.zip', zipOf([{ name: 'e2e-sample/' }, { name: 'e2e-sample/e2e-sample.php', data: pluginFile('e2e-sample', '1.1') }]));
    // Fatal on every request once it is loaded: the update the health check must catch.
    await put(
      '/tmp/e2e-breaker-2.0.zip',
      zipOf([{ name: 'e2e-breaker/' }, { name: 'e2e-breaker/e2e-breaker.php', data: pluginFile('e2e-breaker', '2.0', 'e2e_breaker_no_such_function();') }]),
    );

    // -------------------------------------------------------------- the panel
    w = await makeWorld({ exec: hostExec });
    (w.config as { connectPluginDir: string }).connectPluginDir = path.resolve('connect-plugin');
    app = (await makeApp(w)).app;
    await app.listen({ host: process.platform === 'darwin' ? '127.0.0.1' : '0.0.0.0', port: 0 });
    close = () => app.close();
    const panelPort = (app.server.address() as AddressInfo).port;
    w.core.connections.origin = () => `http://host.docker.internal:${panelPort}`;
    w.core.connections.lookup = LOOKUP;
    w.core.connections.transport = containerTransport(port);
    w.core.connections.probe = async (url) => {
      const started = Date.now();
      const u = new URL(url);
      try {
        const res = await request(port, 'GET', `${u.pathname}${u.search}`, { headers: { host: u.host } });
        return { ok: res.status < 400, status: res.status, ms: Date.now() - started, certExpiresAt: null };
      } catch (err) {
        return { ok: false, status: null, ms: Date.now() - started, certExpiresAt: null, error: String(err) };
      }
    };
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'correct-horse-battery' } });
    const cookie = login.cookies.find((x) => x.name === 'panel.sid')!;
    headers = { cookie: `${cookie.name}=${cookie.value}`, 'x-csrf': '1' };
    connectionId = w.core.connections.create({ allowHttp: true }, 'admin').id;
  }, 20 * 60_000);

  afterAll(async () => {
    await close();
    for (const kind of ['container', 'network'] as const) {
      const ids = (await docker([kind, 'ls', ...(kind === 'container' ? ['-a'] : []), '-q', '--filter', `label=${label}`], { allowFail: true })).stdout.split('\n').filter(Boolean);
      // -v: the images declare volumes, which would otherwise stay behind, one per container.
      if (ids.length > 0) await docker([kind === 'container' ? 'rm' : 'network', ...(kind === 'container' ? ['-f', '-v'] : ['rm']), ...ids], { allowFail: true });
    }
    fs.rmSync(work, { recursive: true, force: true });
  }, 5 * 60_000);

  it("enrolls from the plugin installed off the panel's zip, and is added", async () => {
    await put('/tmp/wpl7-connect.zip', w.core.connections.pluginZip(connectionId).data);
    await wp(['plugin', 'install', '/tmp/wpl7-connect.zip', '--activate']);
    expect((await sh('test -e wp-content/plugins/wpl7-connect/connection.php || echo gone')).stdout.trim()).toBe('gone');
    expect((await sh('test -e wp-content/mu-plugins/wpl7-connect-loader.php && echo there')).stdout.trim()).toBe('there');
    const enroll = (await wp(['eval', 'echo wp_json_encode(WPL7_Connect_Client::enroll());'])).stdout;
    expect(JSON.parse(enroll.trim().split('\n').at(-1)!), enroll).toEqual({ ok: true, message: '' });

    const dto = w.core.connections.toDto(w.core.connections.get(connectionId));
    expect(dto.status).toBe('enrolled');
    expect(dto.report).toMatchObject({ home: `http://${HOST}`, tablePrefix: 'shp_', title: 'Example Shop', loader: true, fsMethod: 'direct', fileMods: true });
    expect(dto.report!.admins.map((a) => a.login)).toEqual(['admin']);
    expect(dto.blockedReason).toBeNull();
    // Check again while the site waits to be added sends the report again.
    await wp(['option', 'delete', 'wpl7_connect_enrolled']);
    expect(await checkAgain()).toBe(false);
    expect(JSON.parse((await wp(['option', 'get', 'wpl7_connect_enrolled', '--format=json'])).stdout)).toHaveProperty('panel_version');

    const check = await api('POST', `/api/connections/${connectionId}/check`);
    expect(check.statusCode, check.body).toBe(200);
    expect(check.json().check).toMatchObject({ reachable: true, error: null });
    const added = await api('POST', `/api/connections/${connectionId}/add`, { slug: 'shop', backups: true });
    expect(added.statusCode, added.body).toBe(201);
    const jobs = added.json().jobs as { id: number; type: string }[];
    expect(jobs.map((j) => j.type)).toEqual(['wp.scanAll', 'backup.create']);
    scanJobId = jobs[0]!.id;
    // The backups are the backup test's.
    await api('POST', `/api/jobs/${jobs[1]!.id}/cancel`);
    expect((await wp(['option', 'get', 'wpl7_connect_state'])).stdout.trim()).toBe('connected');
    // Check again on a page opened before the site was added: the token is gone, and no error shows.
    expect(await checkAgain()).toBe(false);
  }, 20 * 60_000);

  it('reads the plugins and themes as WP-CLI lists them', async () => {
    const scan = await runJob(w, scanJobId, 5 * 60_000);
    expect(scan.job.status, scan.log.join('\n')).toBe('succeeded');
    const status = (await api('GET', '/api/sites/shop/wp/status')).json() as {
      core: { version: string };
      plugins: { slug: string; status: string; version: string; updateVersion: string | null }[];
      themes: { slug: string; status: string; version: string }[];
    };
    const cli = (kind: 'plugin' | 'theme') =>
      wp([kind, 'list', '--format=json', '--fields=name,status,version']).then(
        (r) => (JSON.parse(r.stdout.trim().split('\n').at(-1)!) as { name: string; status: string; version: string }[]).map((p) => `${p.name}:${p.status}:${p.version}`).sort(),
      );
    expect(status.plugins.map((p) => `${p.slug}:${p.status}:${p.version}`).sort()).toEqual(await cli('plugin'));
    expect(status.themes.map((t) => `${t.slug}:${t.status}:${t.version}`).sort()).toEqual(await cli('theme'));
    expect(status.core.version).toBe((await wp(['core', 'version'])).stdout.trim());
    expect(status.plugins.find((p) => p.slug === 'e2e-sample')).toMatchObject({ updateVersion: '1.1' });
  }, 20 * 60_000);

  it('updates a plugin, and rolls back one whose update breaks the site', async () => {
    const good = await api('POST', '/api/sites/shop/wp/bulk', { ops: [{ kind: 'plugin', slug: 'e2e-sample', action: 'update' }], backupFirst: false, healthCheck: true });
    expect(good.statusCode, good.body).toBe(202);
    const first = await runJob(w, good.json().job.id, 5 * 60_000);
    expect(first.job.status, first.log.join('\n')).toBe('succeeded');
    expect(await pluginVersion('e2e-sample')).toBe('1.1');
    expect((await wp(['option', 'get', 'e2e_upgraded_by'])).stdout.trim()).toBe('1');
    // The copy kept for a rollback is gone once the site answered; the folder keeps its guard.
    expect((await sh('ls wp-content/wpl7-rollback 2>/dev/null | grep -v "^index.php$" | wc -l')).stdout.trim()).toBe('0');

    const bad = await api('POST', '/api/sites/shop/wp/bulk', { ops: [{ kind: 'plugin', slug: 'e2e-breaker', action: 'update' }], backupFirst: false, healthCheck: true });
    expect(bad.statusCode, bad.body).toBe(202);
    const second = await runJob(w, bad.json().job.id, 5 * 60_000);
    expect(second.job.status, second.log.join('\n')).toBe('failed');
    expect(second.log.join('\n')).toMatch(/put back/);
    expect(await pluginVersion('e2e-breaker')).toBe('1.0');
    expect((await request(port, 'GET', '/')).status).toBe(200);
    expect((await wp(['plugin', 'is-active', 'e2e-breaker'], { allowFail: true })).status).toBe(0);
  }, 20 * 60_000);

  let firstBackup = 0;
  let secondBackup = 0;

  it('backs the site up, and the next backup pulls what changed and drops what is gone', async () => {
    const queued = await api('POST', '/api/sites/shop/backups', { note: 'e2e' });
    expect(queued.statusCode, queued.body).toBe(202);
    const one = await runJob(w, queued.json().job.id, 10 * 60_000);
    expect(one.job.status, one.log.join('\n')).toBe('succeeded');
    firstBackup = w.db.select().from(backups).where(eq(backups.siteSlug, 'shop')).all().at(-1)!.id;

    await sh('printf changed > wp-content/uploads/2026/10/photo.jpg && rm wp-content/uploads/2026/10/old.jpg');
    await wp(['post', 'create', '--post_title=Written after the first backup', '--post_status=publish']);
    const again = await api('POST', '/api/sites/shop/backups', {});
    const two = await runJob(w, again.json().job.id, 10 * 60_000);
    expect(two.job.status, two.log.join('\n')).toBe('succeeded');
    const rows = w.db.select().from(backups).where(eq(backups.siteSlug, 'shop')).all();
    secondBackup = rows.at(-1)!.id;
    expect(secondBackup).not.toBe(firstBackup);
    expect(rows.find((b) => b.id === secondBackup)).toMatchObject({ status: 'complete', type: 'manual' });
    expect(w.db.select().from(siteConnections).where(eq(siteConnections.siteId, site().id)).get()!.lastBackupAt).not.toBeNull();
  }, 20 * 60_000);

  it('hands out the files and the database as two downloads, and they restore by hand', async () => {
    const files = await api('GET', `/api/backups/${secondBackup}/download?part=files`);
    expect(files.statusCode).toBe(200);
    expect(files.headers['content-disposition']).toMatch(/files\.tar\.gz/);
    const database = await api('GET', `/api/backups/${secondBackup}/download?part=database`);
    expect(database.statusCode).toBe(200);
    expect(database.headers['content-disposition']).toMatch(/database\.sql\.gz/);
    const tarball = path.join(work, 'files.tar.gz');
    fs.writeFileSync(tarball, files.rawPayload);
    const sql = zlib.gunzipSync(database.rawPayload).toString('utf8');
    expect(sql).toContain('Written after the first backup');
    expect(sql).not.toMatch(/shp_wpl7_connect_(files|nonces)/);

    const unpacked = path.join(work, 'restored');
    fs.mkdirSync(unpacked);
    const untar = spawnSync('tar', ['-xzf', tarball, '-C', unpacked]);
    expect(untar.status, untar.stderr.toString()).toBe(0);
    // As in every WPL7 backup, the site's files are the archive's `wordpress` folder.
    const tree = path.join(unpacked, 'wordpress');
    expect(fs.readFileSync(path.join(tree, 'wp-content/uploads/2026/10/photo.jpg'), 'utf8')).toBe('changed');
    expect(fs.existsSync(path.join(tree, 'wp-content/uploads/2026/10/old.jpg'))).toBe(false);
    expect(fs.existsSync(path.join(tree, 'wp-config.php'))).toBe(true);

    // A fresh host: its database answers to the old one's name, so wp-config.php works as it is.
    await docker(['network', 'create', '--label', label, names.net2]);
    await docker(['run', '-d', '--name', names.db2, '--label', label, '--network', names.net2, '--network-alias', names.db, ...dbEnv, c.db, ...c.dbArgs]);
    // Over TCP: the image's first-start server listens on its socket only, and stops before the real one starts.
    await until('the new database', async () => (await docker(['exec', '-e', 'MYSQL_PWD=wppw', names.db2, c.client, '-uwp', '-h127.0.0.1', '-e', 'SELECT 1', 'wp'], { allowFail: true })).status === 0);
    await docker(['exec', '-i', '-e', 'MYSQL_PWD=rootpw', names.db2, c.client, '-uroot', '--default-character-set=utf8mb4', 'wp'], { input: sql });
    await docker(['run', '-d', '--name', names.wp2, '--label', label, '--network', names.net2, '-p', '127.0.0.1::80', ...wpEnv(names.db), c.wp]);
    const port2 = Number((await docker(['port', names.wp2, '80/tcp'])).stdout.trim().split('\n')[0]!.split(':').at(-1));
    await until('the new WordPress', async () => (await request(port2, 'GET', '/wp-login.php').catch(() => ({ status: 0 }))).status === 200);
    await docker(['cp', `${tree}/.`, `${names.wp2}:/var/www/html/`]);
    await docker(['exec', names.wp2, 'chown', '-R', 'www-data:www-data', '/var/www/html']);

    for (const page of ['/', '/?p=1', '/?s=Opening']) {
      const [was, now] = await Promise.all([request(port, 'GET', page), request(port2, 'GET', page)]);
      expect([page, now.status]).toEqual([page, was.status]);
      expect(titleOf(now.body)).toBe(titleOf(was.body));
    }
  }, 20 * 60_000);

  it('runs a registered command, and lists it', async () => {
    const res = await api('POST', '/api/sites/shop/wp/cli', { args: ['hello', 'there'] });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ stdout: 'Hello there\n', stderr: '', exitCode: 0 });
    const unknown = (await api('POST', '/api/sites/shop/wp/cli', { args: ['plugin', 'list'] })).json();
    expect(unknown).toMatchObject({ exitCode: 1 });
    const help = await api('GET', '/api/sites/shop/wp/cli/help');
    expect(help.json().help).toContain('hello');
  }, 20 * 60_000);

  it('runs commands and REST requests once WordPress has loaded, also through ?wpl7-connect=', async () => {
    // As on a host that keeps the REST API to itself: what answers there, at /wp-json/ or with plain
    // permalinks at ?rest_route=, is not the plugin.
    const transport = w.core.connections.transport!;
    const viaQuery: string[] = [];
    w.core.connections.transport = (req) => {
      if (req.url.pathname.includes('/wp-json/') || req.url.searchParams.has('rest_route')) {
        return Promise.resolve({ status: 404, headers: { 'content-type': 'text/html' }, body: Buffer.from('<h1>Not here</h1>') });
      }
      if (req.url.searchParams.has('wpl7-connect')) viaQuery.push(req.url.searchParams.get('wpl7-connect')!);
      return transport(req);
    };
    try {
      const run = await api('POST', '/api/sites/shop/wp/cli', { args: ['e2e-notes'] });
      expect(run.json(), run.body).toEqual({ stdout: 'notes\n', stderr: '', exitCode: 0 });
      const help = await api('GET', '/api/sites/shop/wp/cli/help?command=e2e-notes');
      expect(help.json(), help.body).toMatchObject({ help: 'NAME\n\n  wp e2e-notes' });
      const list = await api('GET', '/api/sites/shop/wp/cli/help');
      expect(list.json().help).toContain('e2e-notes');
      const rest = await api('POST', '/api/sites/shop/wp/rest', { method: 'GET', route: 'wp/v2/e2e_note' });
      expect(rest.json(), rest.body).toMatchObject({ status: 200, body: '[]' });
      const read = await api('GET', '/api/sites/shop/wp/rest?route=wp/v2/e2e_note');
      expect(read.json(), read.body).toMatchObject({ status: 200, total: 0, body: [] });
      expect(viaQuery).toEqual(expect.arrayContaining(['run', 'help', 'rest', 'read']));
    } finally {
      w.core.connections.transport = transport;
      // The tests after this one go the usual way in again.
      w.db.update(siteConnections).set({ transport: 'rest' }).where(eq(siteConnections.siteId, site().id)).run();
    }
  }, 20 * 60_000);

  it('sends a REST request as the user the auth names', async () => {
    const res = await api('POST', '/api/sites/shop/wp/rest', { method: 'GET', route: 'wp/v2/users/me', auth: { username: 'admin', applicationPassword: 'not needed here' } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().status).toBe(200);
    expect(JSON.parse(res.json().body)).toMatchObject({ slug: 'admin' });
  }, 20 * 60_000);

  it('reads its content as the administrator it acts as, and its database stays as it was', async () => {
    const read = (route: string) => api('GET', `/api/sites/shop/wp/rest?${new URLSearchParams({ route })}`);
    await wp(['post', 'create', '--post_type=page', '--post_status=draft', '--post_title=Quince', '--post_content=[e2e-writes]']);
    const pages = await read('wp/v2/pages?status=draft&search=Quince&_embed');
    expect(pages.json(), pages.body).toMatchObject({ status: 200, total: 1, body: [{ status: 'draft', content: { rendered: expect.stringContaining('wrote: false') } }] });
    for (const option of ['e2e_wrote', 'e2e_wrote_later']) expect((await wp(['option', 'get', option], { allowFail: true })).status, option).not.toBe(0);
    expect((await read('wp/v2/users/me?context=edit')).json()).toMatchObject({ status: 200, body: { username: 'admin' } });

    const ran = async () => (await docker(['exec', names.wp, 'test', '-e', '/var/www/html/wp-content/e2e-own-ran'], { allowFail: true })).status === 0;
    const own = await read('wp/v2/e2e_own?e2e=1');
    expect(own.statusCode, own.body).toBe(400);
    expect(own.json().error.message).toMatch(/^A plugin answers this route/);
    expect(await ran()).toBe(false);
    // Asked for by name, it does run: with the request that asks first.
    expect((await api('POST', '/api/sites/shop/wp/rest', { method: 'GET', route: 'wp/v2/e2e_own?e2e=1' })).json()).toMatchObject({ status: 200, body: '[]' });
    expect(await ran()).toBe(true);
  }, 20 * 60_000);

  it('logs in to wp-admin once through a login link', async () => {
    const res = await api('POST', '/api/sites/shop/wp/admin-login');
    expect(res.statusCode, res.body).toBe(200);
    const link = new URL(res.json().url as string);
    expect(link.host).toBe(HOST);
    const jar = new Map<string, string>();
    const open = await request(port, 'GET', `${link.pathname}${link.search}`);
    expect(open.status, open.body.toString('utf8').slice(0, 300)).toBe(302);
    const admin = await request(port, 'GET', '/wp-admin/', { headers: { cookie: withCookies(jar, open) } });
    expect(admin.status).toBe(200);
    // Once only.
    const twice = await request(port, 'GET', `${link.pathname}${link.search}`);
    expect(withCookies(new Map(), twice)).not.toMatch(/wordpress_logged_in/);
  }, 20 * 60_000);

  it('installs and activates a plugin that ends PHP on its first activation, and asks the site once', async () => {
    const activations = async () => (await wp(['option', 'get', 'e2e_redirect_activations'])).stdout.trim();
    const id = catalogZip('e2e-welcome-redirect', REDIRECTING_PLUGIN);
    let asked = await componentRequests(async () => {
      const installed = await installFromCatalog(id);
      expect(installed.job.status, installed.log.join('\n')).toBe('succeeded');
    });
    expect(asked).toHaveLength(1);
    expect(await isActive('e2e-welcome-redirect')).toBe(true);
    expect(await activations()).toBe('1');

    // Its first activation again, on its own: the redirect comes back with it.
    await wp(['plugin', 'deactivate', 'e2e-welcome-redirect']);
    await wp(['option', 'delete', 'e2e_redirect_seen']);
    asked = await componentRequests(async () => {
      const activate = await api('POST', '/api/sites/shop/wp/plugins/e2e-welcome-redirect/activate');
      expect(activate.statusCode, activate.body).toBe(202);
      const activated = await runJob(w, activate.json().job.id, 5 * 60_000);
      expect(activated.job.status, activated.log.join('\n')).toBe('succeeded');
    });
    expect(asked).toHaveLength(1);
    expect(await isActive('e2e-welcome-redirect')).toBe(true);
    expect(await activations()).toBe('2');
  }, 20 * 60_000);

  it('says how an activation that went wrong came out: a failure while inactive, a warning while active', async () => {
    let before: Awaited<ReturnType<typeof installFromCatalog>> | undefined;
    let asked = await componentRequests(async () => {
      before = await installFromCatalog(catalogZip('e2e-crash-before', CRASH_BEFORE));
    });
    expect(before!.job.status, before!.log.join('\n')).toBe('failed');
    expect(before!.job.error).toMatch(/^Plugin "e2e-crash-before" was installed but not activated: RuntimeException: setup failed in \S+\/e2e-crash-before\.php:\d+$/);
    expect(asked).toHaveLength(1);
    expect(await isActive('e2e-crash-before')).toBe(false);

    let after: Awaited<ReturnType<typeof installFromCatalog>> | undefined;
    asked = await componentRequests(async () => {
      after = await installFromCatalog(catalogZip('e2e-crash-after', CRASH_AFTER));
    });
    expect(after!.job.status, after!.log.join('\n')).toBe('succeeded');
    expect(after!.log.join('\n')).toMatch(/warn: Plugin "e2e-crash-after" was installed and activated\. RuntimeException: welcome page failed in \S+\/e2e-crash-after\.php:\d+$/m);
    expect(asked).toHaveLength(1);
    expect(await isActive('e2e-crash-after')).toBe(true);

    const noisy = await installFromCatalog(catalogZip('e2e-noisy', NOISY));
    expect(noisy.job.status, noisy.log.join('\n')).toBe('succeeded');
    expect(noisy.log).toContain('warn: Plugin "e2e-noisy" was installed and activated. The plugin generated unexpected output.');
    expect(await isActive('e2e-noisy')).toBe(true);

    let fatal: Awaited<ReturnType<typeof installFromCatalog>> | undefined;
    asked = await componentRequests(async () => {
      fatal = await installFromCatalog(catalogZip('e2e-fatal-after', FATAL_AFTER));
    });
    expect(fatal!.job.status, fatal!.log.join('\n')).toBe('succeeded');
    expect(fatal!.log).toContain('warn: Plugin "e2e-fatal-after" was installed and activated. PHP stopped: welcome page broke');
    expect(asked).toHaveLength(1);
    expect(await isActive('e2e-fatal-after')).toBe(true);
  }, 20 * 60_000);

  /** A request with a raw body, as the Files tab sends a save or an upload chunk. */
  const raw = (method: 'PUT', url: string, body: Buffer, extra: Record<string, string> = {}) =>
    app.inject({ method, url, headers: { ...headers, 'content-type': 'application/octet-stream', ...extra }, payload: body });
  const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
  const onSite = async (file: string) => (await sh(`sha256sum ${file} | cut -d' ' -f1`)).stdout.trim();
  /** A query's first column, through WordPress's own connection: the image has no mysql client for `wp db query`. */
  const column = async (sql: string) =>
    (await wp(['eval', `echo implode("\\n", $GLOBALS['wpdb']->get_col(${JSON.stringify(sql)}));`])).stdout.trim();
  /** wp-config.php changed: PHP's opcode cache looks at it again after opcache.revalidate_freq (2 s in the image). */
  const configChanged = () => new Promise((r) => setTimeout(r, 3000));

  it("works on the site's files: browse, edit, upload, search, archives and downloads", async () => {
    const root = await api('GET', '/api/sites/shop/files?path=');
    expect(root.statusCode, root.body).toBe(200);
    expect((root.json().entries as { name: string }[]).map((e) => e.name)).toEqual(expect.arrayContaining(['wp-config.php', 'wp-content', 'index.php']));

    // The editor: read with an ETag, save on it, and a stale one refused.
    const config = await app.inject({ method: 'GET', url: '/api/sites/shop/files/content?path=wp-config.php', headers });
    expect(config.statusCode, config.body).toBe(200);
    expect(config.rawPayload.toString('utf8')).toContain('DB_NAME');
    expect(config.headers.etag).toBe(`"${sha(config.rawPayload)}"`);
    const created = await raw('PUT', '/api/sites/shop/files/content?path=wp-content/e2e-note.txt', Buffer.from('first\n'), { 'if-none-match': '*' });
    expect(created.statusCode, created.body).toBe(200);
    const saved = await raw('PUT', '/api/sites/shop/files/content?path=wp-content/e2e-note.txt', Buffer.from('second\n'), { 'if-match': `"${created.json().etag}"` });
    expect(saved.statusCode, saved.body).toBe(200);
    const stale = await raw('PUT', '/api/sites/shop/files/content?path=wp-content/e2e-note.txt', Buffer.from('third\n'), { 'if-match': `"${created.json().etag}"` });
    expect(stale.statusCode, stale.body).toBe(412);
    expect((await sh('cat wp-content/e2e-note.txt')).stdout).toBe('second\n');
    const again = await raw('PUT', '/api/sites/shop/files/content?path=wp-content/e2e-note.txt', Buffer.from('x'), { 'if-none-match': '*' });
    expect(again.statusCode, again.body).toBe(412);

    // PHP that does not parse never takes the place of anything.
    const broken = await raw('PUT', '/api/sites/shop/files/content?path=wp-content/e2e-broken.php&lint=php', Buffer.from('<?php echo "x" '), { 'if-none-match': '*' });
    expect(broken.statusCode, broken.body).toBe(422);
    expect(broken.json().error.message).toMatch(/does not parse as PHP/);
    expect((await sh('ls wp-content | grep -c "e2e-broken\\|wpl7-upload" || true')).stdout.trim()).toBe('0');

    // An upload larger than a piece, in two chunks as the browser sends them; then the same last chunk again.
    const big = crypto.randomBytes(5 * 1024 * 1024 + 12345);
    const id = 'e2eUpload0123456789';
    const first = await raw('PUT', `/api/sites/shop/files/uploads/${id}?path=wp-content/uploads/e2e-big.bin&offset=0&size=${big.length}&overwrite=false`, big.subarray(0, 4 * 1024 * 1024));
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toMatchObject({ received: 4 * 1024 * 1024, written: null });
    const lastChunk = big.subarray(4 * 1024 * 1024);
    const done = await raw('PUT', `/api/sites/shop/files/uploads/${id}?path=wp-content/uploads/e2e-big.bin&offset=${4 * 1024 * 1024}&size=${big.length}&overwrite=false`, lastChunk);
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json().written.etag).toBe(sha(big));
    expect(await onSite('wp-content/uploads/e2e-big.bin')).toBe(sha(big));
    const replay = await raw('PUT', `/api/sites/shop/files/uploads/${id}?path=wp-content/uploads/e2e-big.bin&offset=${4 * 1024 * 1024}&size=${big.length}&overwrite=false`, lastChunk);
    expect(replay.statusCode, replay.body).toBe(200);
    // The download is the file, range by range.
    const down = await app.inject({ method: 'GET', url: '/api/sites/shop/files/download?path=wp-content/uploads/e2e-big.bin', headers });
    expect(down.statusCode).toBe(200);
    expect(sha(down.rawPayload)).toBe(sha(big));

    // Folders: make, move, copy, permissions, delete.
    expect((await api('POST', '/api/sites/shop/files/mkdir', { path: 'wp-content/e2e-dir' })).statusCode).toBe(200);
    expect((await raw('PUT', '/api/sites/shop/files/content?path=wp-content/e2e-dir/a.txt', Buffer.from('a'), { 'if-none-match': '*' })).statusCode).toBe(200);
    const moved = await api('POST', '/api/sites/shop/files/move', { from: 'wp-content/e2e-dir', to: 'wp-content/e2e-moved', overwrite: false });
    expect(moved.statusCode, moved.body).toBe(200);
    expect(moved.json().entry).toMatchObject({ name: 'e2e-moved', type: 'dir' });
    const copied = await api('POST', '/api/sites/shop/files/copy', { from: 'wp-content/e2e-moved', to: 'wp-content/e2e-copy' });
    expect(copied.statusCode, copied.body).toBe(200);
    expect((await sh('cat wp-content/e2e-copy/a.txt')).stdout).toBe('a');
    const chmod = await api('POST', '/api/sites/shop/files/chmod', { path: 'wp-content/e2e-copy/a.txt', mode: '600' });
    expect(chmod.statusCode, chmod.body).toBe(200);
    expect(chmod.json().entry.mode).toBe('600');
    const intoItself = await api('POST', '/api/sites/shop/files/move', { from: 'wp-content/e2e-moved', to: 'wp-content/e2e-moved/inside', overwrite: false });
    expect(intoItself.statusCode, intoItself.body).toBe(400);
    // A folder with one PHP cannot read inside: no copy at all, rather than one with an empty folder.
    await sh('mkdir -p wp-content/e2e-locked/inner && printf a > wp-content/e2e-locked/inner/a.txt && chmod 000 wp-content/e2e-locked/inner');
    const lockedCopy = await api('POST', '/api/sites/shop/files/copy', { from: 'wp-content/e2e-locked', to: 'wp-content/e2e-locked-copy' });
    expect(lockedCopy.statusCode, lockedCopy.body).toBe(403);
    expect((await sh('test -e wp-content/e2e-locked-copy || echo none')).stdout.trim()).toBe('none');
    await sh('chmod 755 wp-content/e2e-locked/inner && rm -rf wp-content/e2e-locked');
    // A read-only folder copies whole, and keeps its permissions; the copy's temporary name is gone.
    expect((await api('POST', '/api/sites/shop/files/mkdir', { path: 'wp-content/e2e-ro-src' })).statusCode).toBe(200);
    expect((await api('POST', '/api/sites/shop/files/mkdir', { path: 'wp-content/e2e-ro-src/ro' })).statusCode).toBe(200);
    expect((await raw('PUT', '/api/sites/shop/files/content?path=wp-content/e2e-ro-src/ro/f.txt', Buffer.from('f'), { 'if-none-match': '*' })).statusCode).toBe(200);
    expect((await api('POST', '/api/sites/shop/files/chmod', { path: 'wp-content/e2e-ro-src/ro', mode: '555' })).statusCode).toBe(200);
    const roCopy = await api('POST', '/api/sites/shop/files/copy', { from: 'wp-content/e2e-ro-src', to: 'wp-content/e2e-ro-copy' });
    expect(roCopy.statusCode, roCopy.body).toBe(200);
    expect((await sh('stat -c %a wp-content/e2e-ro-copy/ro && cat wp-content/e2e-ro-copy/ro/f.txt')).stdout).toBe('555\nf');
    expect((await sh('ls -a wp-content | grep -c "^.wpl7-copy" || true')).stdout.trim()).toBe('0');
    for (const path of ['wp-content/e2e-ro-src/ro', 'wp-content/e2e-ro-copy/ro']) {
      expect((await api('POST', '/api/sites/shop/files/chmod', { path, mode: '755' })).statusCode).toBe(200);
    }
    expect((await api('POST', '/api/sites/shop/files/delete', { paths: ['wp-content/e2e-ro-src', 'wp-content/e2e-ro-copy'] })).statusCode).toBe(200);

    // Search, by name and by content.
    const byName = await api('GET', '/api/sites/shop/files/search?path=wp-content&q=e2e-note&mode=name');
    expect(byName.statusCode, byName.body).toBe(200);
    expect(byName.json().matches).toEqual([{ path: 'wp-content/e2e-note.txt', type: 'file' }]);
    const byContent = await api('GET', '/api/sites/shop/files/search?path=&q=DB_NAME&mode=content&include=wp-config.php');
    expect(byContent.statusCode, byContent.body).toBe(200);
    expect(byContent.json().matches[0]).toMatchObject({ path: 'wp-config.php' });
    expect((await api('GET', '/api/sites/shop/files/search?path=&q=(&mode=content&regex=true')).statusCode).toBe(400);
    // A search whose time runs out inside a file goes on there: 1 ms a request, 1024 lines at a time.
    const lines = Array.from({ length: 5000 }, (_, i) => ([10, 1500, 3000, 4999].includes(i + 1) ? `NEEDLE ${i + 1}` : `line ${i + 1}`));
    await sh('mkdir -p wp-content/e2e-search');
    await put('/var/www/html/wp-content/e2e-search/big.txt', `${lines.join('\n')}\n`);
    const slow = w.core.connections.clientForSite(site());
    slow.state.budgetMs = 1;
    const found: number[] = [];
    let cursor: string | null = null;
    let rounds = 0;
    do {
      const page = await slow.fsSearch({ path: 'wp-content/e2e-search', q: 'NEEDLE', mode: 'content', case: true, regex: false, include: [], cursor, max: 1000 });
      found.push(...page.matches.map((m) => m.n!));
      cursor = page.next;
      rounds++;
    } while (cursor !== null && rounds < 50);
    slow.close();
    expect(found).toEqual([10, 1500, 3000, 4999]);
    expect(rounds).toBeGreaterThan(1);
    await sh('rm -rf wp-content/e2e-search');

    // A folder as .tar.gz, built by the panel from the site's walk.
    const tgz = await app.inject({ method: 'GET', url: '/api/sites/shop/files/download?path=wp-content/e2e-copy', headers });
    expect(tgz.statusCode).toBe(200);
    const listing = spawnSync('tar', ['-tzf', '-'], { input: tgz.rawPayload }).stdout.toString();
    expect(listing.split('\n').filter(Boolean).sort()).toEqual(['e2e-copy/', 'e2e-copy/a.txt']);
    // A folder PHP cannot list is refused before the download starts, never sent as an empty archive.
    await sh('mkdir -p wp-content/e2e-unread/x && chmod 000 wp-content/e2e-unread');
    const unread = await app.inject({ method: 'GET', url: '/api/sites/shop/files/download?path=wp-content/e2e-unread', headers });
    expect(unread.statusCode, unread.body).toBe(403);
    await sh('chmod 755 wp-content/e2e-unread && rm -rf wp-content/e2e-unread');
    // Paths past the API's 2,048 bytes, up to the plugin's 4,096, go into a folder's archive.
    const deep = Array.from({ length: 9 }, (_, i) => `${i}${'d'.repeat(249)}`).join('/');
    await sh(`mkdir -p wp-content/e2e-deep/${deep} && printf deep > wp-content/e2e-deep/${deep}/long.txt`);
    const deepTgz = await app.inject({ method: 'GET', url: '/api/sites/shop/files/download?path=wp-content/e2e-deep', headers });
    expect(deepTgz.statusCode).toBe(200);
    expect(spawnSync('tar', ['-tzf', '-'], { input: deepTgz.rawPayload }).stdout.toString().split('\n')).toContain(`e2e-deep/${deep}/long.txt`);
    await sh('rm -rf wp-content/e2e-deep');

    // Archives: compressed and extracted on the site, as jobs.
    const zipJob = await api('POST', '/api/sites/shop/files/compress', { paths: ['wp-content/e2e-copy'], to: 'wp-content/e2e-copy.zip', overwrite: false });
    expect(zipJob.statusCode, zipJob.body).toBe(202);
    const zipped = await runJob(w, zipJob.json().job.id, 5 * 60_000);
    expect(zipped.job.status, zipped.log.join('\n')).toBe('succeeded');
    expect((await api('POST', '/api/sites/shop/files/mkdir', { path: 'wp-content/e2e-dir' })).statusCode).toBe(200);
    const unzipped = await runJob(w, (await api('POST', '/api/sites/shop/files/extract', { path: 'wp-content/e2e-copy.zip', to: 'wp-content/e2e-dir', overwrite: false })).json().job.id, 5 * 60_000);
    expect(unzipped.job.status, unzipped.log.join('\n')).toBe('succeeded');
    expect((await sh('cat wp-content/e2e-dir/e2e-copy/a.txt')).stdout).toBe('a');
    // Over the file it came from, with overwrite: a.txt keeps its 600.
    const over = await runJob(w, (await api('POST', '/api/sites/shop/files/extract', { path: 'wp-content/e2e-copy.zip', to: 'wp-content', overwrite: true })).json().job.id, 5 * 60_000);
    expect(over.job.status, over.log.join('\n')).toBe('succeeded');
    expect((await sh('stat -c %a wp-content/e2e-copy/a.txt')).stdout.trim()).toBe('600');
    // A zip whose own names do not fit together ("one", and "one/two") is refused before anything is written.
    await sh(`php -r '$z = new ZipArchive(); $z->open("wp-content/e2e-clash.zip", ZipArchive::CREATE); $z->addFromString("one", "1"); $z->addFromString("one/two", "2"); $z->close();'`);
    const clash = await runJob(w, (await api('POST', '/api/sites/shop/files/extract', { path: 'wp-content/e2e-clash.zip', to: 'wp-content/e2e-dir', overwrite: false })).json().job.id, 5 * 60_000);
    expect(clash.job.status).toBe('failed');
    expect(clash.log.join('\n')).toMatch(/cannot all be extracted: one \(a file, and a folder of other entries\)/);
    expect((await sh('test -e wp-content/e2e-dir/one || echo none')).stdout.trim()).toBe('none');
    // A zip whose entry climbs out is refused whole.
    await sh(`php -r '$z = new ZipArchive(); $z->open("wp-content/e2e-slip.zip", ZipArchive::CREATE); $z->addFromString("ok.txt", "ok"); $z->addFromString("x/../../../escaped.txt", "no"); $z->close();'`);
    const slip = await runJob(w, (await api('POST', '/api/sites/shop/files/extract', { path: 'wp-content/e2e-slip.zip', to: 'wp-content/e2e-dir', overwrite: false })).json().job.id, 5 * 60_000);
    expect(slip.job.status).toBe('failed');
    expect(slip.log.join('\n')).toMatch(/outside the folder/);
    expect((await sh('test -e wp-content/e2e-dir/ok.txt || echo none')).stdout.trim()).toBe('none');

    const deleted = await api('POST', '/api/sites/shop/files/delete', {
      paths: ['wp-content/e2e-moved', 'wp-content/e2e-copy', 'wp-content/e2e-copy.zip', 'wp-content/e2e-dir', 'wp-content/e2e-slip.zip', 'wp-content/e2e-clash.zip', 'wp-content/uploads/e2e-big.bin'],
    });
    expect(deleted.statusCode, deleted.body).toBe(200);
    expect((await sh('ls wp-content | grep -c "^e2e-" || true')).stdout.trim()).toBe('1');
  }, 20 * 60_000);

  it('refuses what the Files tab must not do there: outside the folder, WPL7 Connect itself, and DISALLOW_FILE_MODS', async () => {
    await sh('ln -s /etc wp-content/e2e-escape');
    const outside = await api('GET', '/api/sites/shop/files?path=wp-content/e2e-escape');
    expect(outside.statusCode, outside.body).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/sites/shop/files/content?path=wp-content/e2e-escape/passwd', headers })).statusCode).toBe(403);
    // The link itself is the site's, and goes like any other entry; what it points at stays.
    expect((await api('POST', '/api/sites/shop/files/delete', { paths: ['wp-content/e2e-escape'] })).statusCode).toBe(200);

    const own = await api('POST', '/api/sites/shop/files/delete', { paths: ['wp-content/plugins/wpl7-connect'] });
    expect(own.statusCode, own.body).toBe(409);
    expect((await api('POST', '/api/sites/shop/files/move', { from: 'wp-content/plugins', to: 'wp-content/plugins-moved', overwrite: false })).statusCode).toBe(409);
    expect((await raw('PUT', '/api/sites/shop/files/content?path=wp-content/plugins/wpl7-connect/wpl7-connect.php', Buffer.from('<?php'), { 'if-match': '*' })).statusCode).toBe(409);
    expect((await sh('test -e wp-content/plugins/wpl7-connect/wpl7-connect.php && echo there')).stdout.trim()).toBe('there');

    await wp(['config', 'set', 'DISALLOW_FILE_MODS', 'true', '--raw']);
    await configChanged();
    try {
      const readOnly = await api('GET', '/api/sites/shop/files?path=wp-content');
      expect(readOnly.statusCode).toBe(200);
      expect(readOnly.json()).toMatchObject({ writable: false, lockedReason: expect.stringMatching(/DISALLOW_FILE_MODS/) });
      const locked = await raw('PUT', '/api/sites/shop/files/content?path=wp-content/e2e-locked.txt', Buffer.from('no'), { 'if-none-match': '*' });
      expect(locked.statusCode, locked.body).toBe(409);
      expect(locked.json().error.message).toMatch(/DISALLOW_FILE_MODS/);
    } finally {
      await wp(['config', 'delete', 'DISALLOW_FILE_MODS']);
      await configChanged();
    }
    // Every change is in the plugin's own log, by its path.
    const log = await column('SELECT summary FROM shp_wpl7_connect_log ORDER BY id');
    expect(log).toMatch(/Wrote wp-content\/e2e-note\.txt/);
    expect(log).toMatch(/Could not delete wp-content\/plugins\/wpl7-connect/);
  }, 20 * 60_000);

  it("browses and changes the site's database, as the site's own database user", async () => {
    const info = await api('GET', '/api/sites/shop/databases');
    expect(info.statusCode, info.body).toBe(200);
    expect(info.json()).toMatchObject({ name: 'wp', tablePrefix: 'shp_', external: { problem: null } });
    expect(info.json().external.server).toMatch(c.client === 'mariadb' ? /^MariaDB 10\.6\./ : /^MySQL 8\.0\./);
    const tables = await api('GET', '/api/sites/shop/databases/wp/tables');
    expect(tables.statusCode, tables.body).toBe(200);
    expect((tables.json().items as { name: string }[]).map((t) => t.name)).toEqual(expect.arrayContaining(['shp_posts', 'shp_options']));
    const structure = await api('GET', '/api/sites/shop/databases/wp/tables/shp_options');
    expect(structure.json()).toMatchObject({ key: ['option_id'], type: 'table' });
    const filters = encodeURIComponent(JSON.stringify([{ column: 'post_title', op: 'eq', value: 'Opening hours' }]));
    const rows = await api('GET', `/api/sites/shop/databases/wp/tables/shp_posts/rows?offset=0&limit=5&filters=${filters}`);
    expect(rows.statusCode, rows.body).toBe(200);
    expect(rows.json().rows).toHaveLength(1);
    expect((await api('GET', '/api/sites/shop/databases/other/tables')).statusCode).toBe(404);

    // The SQL editor: one session for its statements, quotes kept, bytes shown as bytes.
    const sql = await api('POST', '/api/sites/shop/databases/wp/query', {
      sql: "CREATE TABLE e2e_notes (id INT PRIMARY KEY AUTO_INCREMENT, note VARCHAR(100), data VARBINARY(16)); INSERT INTO e2e_notes (note, data) VALUES ('one', X'00ff'), ('it''s two', NULL); SELECT ROW_COUNT() AS n; SET @x = 41; SELECT @x + 1 AS answer;",
    });
    expect(sql.statusCode, sql.body).toBe(200);
    const results = sql.json().results as { kind: string; affected?: number; rows?: unknown[][] }[];
    expect(results.map((r) => r.kind)).toEqual(['ok', 'ok', 'rows', 'ok', 'rows']);
    expect(results[1]!.affected).toBe(2);
    // Nothing of the panel's own runs between two statements: ROW_COUNT() is the INSERT's.
    expect(results[2]!.rows).toEqual([['2']]);
    expect(results[4]!.rows).toEqual([['42']]);
    // A value too long to show comes cut, with its whole length.
    const long = await api('POST', '/api/sites/shop/databases/wp/query', { sql: "SELECT REPEAT('x', 300000) AS v" });
    expect(long.json().results[0].rows[0][0]).toMatchObject({ length: 300000 });
    const page = await api('GET', '/api/sites/shop/databases/wp/tables/e2e_notes/rows?offset=0&limit=10');
    expect(page.json().rows).toEqual([
      ['1', 'one', { binary: 2, hex: '00ff' }],
      ['2', "it's two", null],
    ]);

    // Rows edited by key, values never pasted into the SQL.
    const added = await api('POST', '/api/sites/shop/databases/wp/tables/e2e_notes/rows', { values: { note: "x'); DROP TABLE e2e_notes; --" } });
    expect(added.statusCode, added.body).toBe(200);
    const id = added.json().insertId as string;
    const same = await api('PATCH', '/api/sites/shop/databases/wp/tables/e2e_notes/rows', { key: { id }, values: { note: "x'); DROP TABLE e2e_notes; --" } });
    expect(same.statusCode, same.body).toBe(200);
    expect((await api('PATCH', '/api/sites/shop/databases/wp/tables/e2e_notes/rows', { key: { id: '999' }, values: { note: 'gone' } })).statusCode).toBe(404);
    const removed = await api('POST', '/api/sites/shop/databases/wp/tables/e2e_notes/rows/delete', { keys: [{ id }, { id: '1' }] });
    expect(removed.json()).toMatchObject({ affected: 2 });

    // A result past the row limit is cut there, and the server stops sending the rest.
    const many = await api('POST', '/api/sites/shop/databases/wp/query', { sql: 'SELECT a.ID FROM shp_posts a, shp_posts b, shp_posts c' });
    const cut = many.json().results[0] as { rows: unknown[]; truncated: boolean };
    expect(cut.rows).toHaveLength(1000);
    expect(cut.truncated).toBe(true);
    const err = await api('POST', '/api/sites/shop/databases/wp/query', { sql: 'SELECT * FROM e2e_missing' });
    expect(err.json().results[0]).toMatchObject({ kind: 'error', code: 'ER_NO_SUCH_TABLE' });

    // A structure change, tried on a temporary copy first, then run as a job.
    const bad = await api('POST', '/api/sites/shop/databases/wp/tables/e2e_notes/alter', {
      changes: [{ op: 'addColumn', column: { name: 'n', type: 'INT', nullable: false, default: { kind: 'value', value: 'abc' } }, position: null }],
    });
    expect(bad.statusCode, bad.body).toBe(400);
    const alter = await api('POST', '/api/sites/shop/databases/wp/tables/e2e_notes/alter', {
      changes: [{ op: 'addColumn', column: { name: 'n', type: 'INT', nullable: true, default: { kind: 'null' } }, position: null }],
    });
    expect(alter.statusCode, alter.body).toBe(202);
    const altered = await runJob(w, alter.json().job.id, 5 * 60_000);
    expect(altered.job.status, altered.log.join('\n')).toBe('succeeded');
    expect((await api('GET', '/api/sites/shop/databases/wp/tables/e2e_notes')).json().columns.map((col: { name: string }) => col.name)).toEqual(['id', 'note', 'data', 'n']);
    if (c.client === 'mysql') {
      // An index on an expression (MySQL 8) is never a row's key: the grid opens, read only.
      await api('POST', '/api/sites/shop/databases/wp/query', { sql: "CREATE TABLE e2e_fx (title VARCHAR(50) NOT NULL, UNIQUE KEY u ((LOWER(title)))); INSERT INTO e2e_fx VALUES ('A')" });
      const fx = await api('GET', '/api/sites/shop/databases/wp/tables/e2e_fx/rows?offset=0&limit=10');
      expect(fx.statusCode, fx.body).toBe(200);
      expect(fx.json()).toMatchObject({ key: null, rows: [['A']] });
      await api('POST', '/api/sites/shop/databases/wp/query', { sql: 'DROP TABLE e2e_fx' });
    }
    // Straight to the plugin: a batch for another database than wp-config.php names runs nothing; a
    // stop with nothing running stops nothing; a wide first row fits the answer as its JSON measures.
    const direct = w.core.connections.clientForSite(site());
    try {
      await expect(direct.dbQuery(['SELECT 1'], { database: 'not_this_one' })).rejects.toMatchObject({ code: 'database' });
      expect(await direct.dbKill('e2eidleop00000000')).toBe(false);
      // A failed transaction's ROLLBACK: MyISAM keeps what came before, and the answer says so.
      await api('POST', '/api/sites/shop/databases/wp/query', {
        sql: 'CREATE TABLE e2e_my (id INT PRIMARY KEY) ENGINE=MyISAM; INSERT INTO e2e_my VALUES (1), (2); CREATE TABLE e2e_inno (id INT PRIMARY KEY) ENGINE=InnoDB; INSERT INTO e2e_inno VALUES (1), (2)',
      });
      const myisam = await direct.dbQuery(['DELETE FROM e2e_my WHERE id = 1', 'DELETE FROM e2e_nope'], { database: 'wp', transaction: true });
      const innodb = await direct.dbQuery(['DELETE FROM e2e_inno WHERE id = 1', 'DELETE FROM e2e_nope'], { database: 'wp', transaction: true });
      expect([myisam.rolledBack, innodb.rolledBack]).toEqual([false, true]);
      expect([await column('SELECT COUNT(*) FROM e2e_my'), await column('SELECT COUNT(*) FROM e2e_inno')]).toEqual(['1', '2']);
      await api('POST', '/api/sites/shop/databases/wp/query', { sql: 'DROP TABLE e2e_my, e2e_inno' });
      // Deleting rows through the grid, where a trigger fails on the second: an InnoDB table has both
      // back (its trigger's MyISAM table keeps its own change), a MyISAM table keeps the first gone.
      const asRoot = (sql: string) => docker(['exec', '-e', 'MYSQL_PWD=rootpw', names.db, c.client, '-uroot', 'wp', '-e', sql]);
      await asRoot(
        'CREATE TABLE e2e_side (id INT PRIMARY KEY) ENGINE=MyISAM; INSERT INTO e2e_side VALUES (2); ' +
          'CREATE TABLE e2e_side2 (id INT PRIMARY KEY) ENGINE=MyISAM; INSERT INTO e2e_side2 VALUES (2); ' +
          'CREATE TABLE e2e_t (id INT PRIMARY KEY) ENGINE=InnoDB; INSERT INTO e2e_t VALUES (1), (2); ' +
          'CREATE TABLE e2e_m (id INT PRIMARY KEY) ENGINE=MyISAM; INSERT INTO e2e_m VALUES (1), (2); ' +
          'CREATE TRIGGER e2e_tr BEFORE DELETE ON e2e_t FOR EACH ROW INSERT INTO e2e_side (id) VALUES (OLD.id); ' +
          'CREATE TRIGGER e2e_tm BEFORE DELETE ON e2e_m FOR EACH ROW INSERT INTO e2e_side2 (id) VALUES (OLD.id)',
      );
      const both = [{ id: '1' }, { id: '2' }];
      const viaTrigger = await api('POST', '/api/sites/shop/databases/wp/tables/e2e_t/rows/delete', { keys: both });
      expect(viaTrigger.statusCode, viaTrigger.body).toBe(409);
      expect(viaTrigger.json().error.message).toMatch(/^No row was deleted, but a trigger changed another table, which cannot undo it: Duplicate entry/);
      const keptOne = await api('POST', '/api/sites/shop/databases/wp/tables/e2e_m/rows/delete', { keys: both });
      expect(keptOne.statusCode, keptOne.body).toBe(409);
      expect(keptOne.json().error).toMatchObject({ message: expect.stringMatching(/^1 of 2 rows were deleted before this error, and this table cannot undo that: Duplicate entry/), details: { deleted: 1 } });
      expect([await column('SELECT COUNT(*) FROM e2e_t'), await column('SELECT COUNT(*) FROM e2e_m')]).toEqual(['2', '1']);
      await asRoot('DROP TABLE e2e_t, e2e_m, e2e_side, e2e_side2');
      const wide = await direct.dbQuery(["SELECT REPEAT(CONVERT(CHAR(1) USING utf8mb4), 300000) AS a, REPEAT('é', 100000) AS b, 'short' AS c"], { database: 'wp', maxBytes: 262144 });
      const first = wide.results[0] as Extract<(typeof wide.results)[number], { kind: 'rows' }>;
      expect(first.kind).toBe('rows');
      expect(Buffer.byteLength(JSON.stringify(first.rows))).toBeLessThanOrEqual(262144);
      expect(first.rows[0]).toMatchObject([{ n: 300000 }, { n: 200000 }, 'short']);
    } finally {
      direct.close();
    }
    // Cancel stops the statement on the site (db_kill), on MySQL too. Four copies of the ~800
    // columns cross-joined run for hours; three can finish on MariaDB before the cancel arrives.
    const slowJob = w.worker.enqueue(
      'database.alter',
      {
        siteId: site().id,
        database: 'wp',
        summary: 'A long statement',
        statements: ['SELECT COUNT(*) FROM information_schema.COLUMNS a, information_schema.COLUMNS b, information_schema.COLUMNS c, information_schema.COLUMNS d'],
      },
      site(),
    );
    const running = runJob(w, slowJob.id, 120_000);
    await new Promise((r) => setTimeout(r, 4000));
    // A running job answers 409 with cancelRequested: it stops at its next safe step.
    const asked = await api('POST', `/api/jobs/${slowJob.id}/cancel`);
    expect(asked.statusCode, asked.body).toBe(409);
    expect(asked.json().error.details).toEqual({ cancelRequested: true });
    const canceled = await running;
    expect(canceled.job.status, canceled.log.join('\n')).toBe('canceled');
    expect(await column('SELECT summary FROM shp_wpl7_connect_log ORDER BY id')).toMatch(/Stopped a running SQL statement/);
    const drop = await api('DELETE', '/api/sites/shop/databases/wp/tables/e2e_notes');
    expect(drop.statusCode, drop.body).toBe(202);
    expect((await runJob(w, drop.json().job.id, 5 * 60_000)).job.status).toBe('succeeded');
    expect(await column("SHOW TABLES LIKE 'e2e_notes'")).toBe('');
    // What the site's own admins see: each change in the plugin's log, never its SQL.
    const log = await column('SELECT summary FROM shp_wpl7_connect_log ORDER BY id');
    // The drop and its SHOW WARNINGS: the time limit is the plugin's own, not a statement.
    expect(log.split('\n').at(-1)).toBe('Ran SQL: 2 statements');
    expect(log).not.toMatch(/DROP TABLE e2e_notes/);
  }, 20 * 60_000);

  it('lets go on Disconnect: the plugin refuses the key afterwards', async () => {
    const conn = w.db.select().from(siteConnections).where(eq(siteConnections.siteId, site().id)).get()!;
    const res = await api('POST', '/api/sites/shop/connection/disconnect');
    expect(res.statusCode, res.body).toBe(200);
    expect(site().status).toBe('disconnected');
    expect((await wp(['option', 'get', 'wpl7_connect_state'])).stdout.trim()).toBe('disconnected');
    // And on a page opened before the disconnect.
    expect(await checkAgain()).toBe(false);
    const client = new ConnectClient({
      connectionId: conn.id,
      privateKey: conn.privateKey!,
      home: conn.homeUrl!,
      endpoint: conn.endpointUrl!,
      allowHttp: true,
      transport: containerTransport(port),
      lookup: LOOKUP,
      sleep: async () => undefined,
    });
    try {
      await expect(client.ping()).rejects.toThrow();
    } finally {
      client.close();
    }
    expect((await request(port, 'GET', '/')).status).toBe(200);
  }, 20 * 60_000);
});
