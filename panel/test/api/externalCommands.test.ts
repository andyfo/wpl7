import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { siteConnections } from '../../src/db/schema.js';
import { makeApp } from '../helpers.js';
import { externalWorld, runJob } from '../connectWorld.js';

/**
 * Commands, REST requests, WP Godmode and logins on a site hosted elsewhere: the same calls as on
 * a hosted site, answered through WPL7 Connect (option B, registered commands).
 */

async function app(opts: Parameters<typeof externalWorld>[0] = {}) {
  const ext = await externalWorld(opts);
  const { app } = await makeApp(ext.w);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'correct-horse-battery' } });
  const c = login.cookies.find((x) => x.name === 'panel.sid')!;
  const headers = { cookie: `${c.name}=${c.value}`, 'x-csrf': '1' };
  return { ...ext, app, headers };
}

describe('commands and requests on a site hosted elsewhere', () => {
  it('runs a command a plugin registered, with its stdin and global flags passed on', async () => {
    const { app: a, headers, fake } = await app();
    const seen: { args: string[]; stdin: string | null }[] = [];
    fake.registerCommand('hello', 'Says hello', (args, stdin) => {
      seen.push({ args, stdin });
      return { stdout: `Hello ${args[1] ?? 'world'}\n`, stderr: '', exitCode: 0 };
    });
    const res = await a.inject({ method: 'POST', url: '/api/sites/shop/wp/cli', headers, payload: { args: ['hello', 'there', '--user=admin'], stdin: 'input' } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ stdout: 'Hello there\n', stderr: '', exitCode: 0 });
    expect(seen).toEqual([{ args: ['hello', 'there', '--user=admin'], stdin: 'input' }]);
  });

  it('answers a command nobody registered as WP-CLI answers an unknown one', async () => {
    const { app: a, headers } = await app();
    const res = await a.inject({ method: 'POST', url: '/api/sites/shop/wp/cli', headers, payload: { args: ['plugin', 'list'] } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ exitCode: 1, stdout: '' });
    expect(res.json().stderr).toBe(
      "Error: 'plugin' is not a registered wp command on this external site. Only commands a plugin registered with WPL7 Connect run here; GET /api/sites/shop/wp/cli/help lists them.\n",
    );
    // Godmode's endpoints turn that into the 409 a site without WP Godmode gets.
    const godmode = await a.inject({ method: 'GET', url: '/api/sites/shop/godmode/chats', headers });
    expect(godmode.statusCode).toBe(409);
    expect(godmode.json().error.message).toMatch(/WP Godmode is not installed/);
  });

  it('lists the registered commands and shows their help', async () => {
    const { app: a, headers, fake } = await app();
    fake.registerCommand('hello', 'Says hello', () => ({ stdout: '', stderr: '', exitCode: 0 }), 'NAME\n\n  wp hello\n');
    const list = await a.inject({ method: 'GET', url: '/api/sites/shop/wp/cli/help', headers });
    expect(list.statusCode).toBe(200);
    expect(list.json().help).toContain('hello  Says hello');
    const one = await a.inject({ method: 'GET', url: '/api/sites/shop/wp/cli/help?command=hello', headers });
    expect(one.json()).toEqual({ command: 'hello', help: 'NAME\n\n  wp hello' });
    const none = await a.inject({ method: 'GET', url: '/api/sites/shop/wp/cli/help?command=core', headers });
    expect(none.statusCode).toBe(404);
    expect(none.json().error.message).toMatch(/no plugin here registered it with WPL7 Connect/);
  });

  it('answers `wp help` as WP-CLI does, from the help a plugin registered, in the console and in a job', async () => {
    const { app: a, headers, fake, w } = await app();
    const ran: string[][] = [];
    fake.registerCommand(
      'hello',
      'Says hello',
      (args) => {
        ran.push(args);
        return { stdout: '', stderr: '', exitCode: 0 };
      },
      'NAME\n\n  wp hello\n',
    );
    const cli = (args: string[]) => a.inject({ method: 'POST', url: '/api/sites/shop/wp/cli', headers, payload: { args } });
    expect((await cli(['help', 'hello'])).json()).toEqual({ stdout: 'NAME\n\n  wp hello\n', stderr: '', exitCode: 0 });
    // A global flag anywhere is WP-CLI's, as it is to `wp help`.
    expect((await cli(['--user=admin', 'help', 'hello'])).json()).toEqual({ stdout: 'NAME\n\n  wp hello\n', stderr: '', exitCode: 0 });
    expect((await cli(['help'])).json()).toMatchObject({ exitCode: 0, stderr: '', stdout: expect.stringContaining('hello  Says hello') });
    const none = (await cli(['help', 'core'])).json();
    expect(none).toMatchObject({ exitCode: 1, stdout: '' });
    expect(none.stderr).toMatch(/^Error: 'core' is not a registered wp command on this external site\./);
    // WP-CLI's global flags as the plugin deals with them for any command: dropped, refused, or wanting a value.
    expect((await cli(['help', 'hello', '--quiet'])).json()).toEqual({ stdout: 'NAME\n\n  wp hello\n', stderr: '', exitCode: 0 });
    expect((await cli(['help', 'hello', '--path=/tmp'])).json()).toEqual({ stdout: '', stderr: 'Error: --path is not available through WPL7 Connect.\n', exitCode: 1 });
    expect((await cli(['help', 'hello', '--user'])).json()).toEqual({ stdout: '', stderr: 'Error: --user needs a value.\n', exitCode: 1 });

    const queued = await a.inject({ method: 'POST', url: '/api/sites/shop/wp/cli', headers, payload: { args: ['help', 'hello'], async: true } });
    expect(queued.statusCode, queued.body).toBe(202);
    const { job, log } = await runJob(w, queued.json().job.id as number);
    expect(job.status, log.join('\n')).toBe('succeeded');
    expect(log).toEqual(expect.arrayContaining(['info: NAME', 'info:   wp hello']));
    // Help never runs the command.
    expect(ran).toEqual([]);
  });

  it('asks for help once, within the caller\'s time, as it runs a command', async () => {
    const { app: a, headers, fake } = await app();
    fake.registerCommand('hello', 'Says hello', () => ({ stdout: '', stderr: '', exitCode: 0 }), 'NAME\n\n  wp hello\n');
    // A gateway that cuts the first request short: a second attempt would get the help.
    fake.gatewayTimeouts.set('help', 1);
    const cut = await a.inject({ method: 'POST', url: '/api/sites/shop/wp/cli', headers, payload: { args: ['help', 'hello'] } });
    expect(cut.statusCode, cut.body).not.toBe(200);
    expect(fake.gatewayTimeouts.get('help')).toBe(0);
    // The help endpoint, which has no caller's limit, still tries again.
    fake.gatewayTimeouts.set('help', 1);
    const read = await a.inject({ method: 'GET', url: '/api/sites/shop/wp/cli/help?command=hello', headers });
    expect(read.json()).toEqual({ command: 'hello', help: 'NAME\n\n  wp hello' });
  });

  it('queues a command as a job in the external lanes', async () => {
    const { app: a, headers, fake, w, site } = await app();
    fake.registerCommand('hello', 'Says hello', () => ({ stdout: 'one\ntwo\n', stderr: '', exitCode: 0 }));
    const res = await a.inject({ method: 'POST', url: '/api/sites/shop/wp/cli', headers, payload: { args: ['hello'], async: true } });
    expect(res.statusCode, res.body).toBe(202);
    const jobId = res.json().job.id as number;
    const { job, log } = await runJob(w, jobId);
    expect(job.lane).toBe(`external-${site.id % 2}`);
    expect(job.status, log.join('\n')).toBe('succeeded');
    expect(log).toEqual(expect.arrayContaining(['info: $ wp hello', 'info: one', 'info: two', 'info: Finished (exit code 0).']));
  });

  it("drives WP Godmode with the hosted site's calls, a long wait split into steps the host lets through", async () => {
    const { app: a, headers, fake } = await app();
    const calls: string[][] = [];
    let waits = 0;
    fake.registerCommand('godmode', 'Drive WP Godmode', (args) => {
      calls.push(args);
      if (args[2] === 'wait') {
        waits++;
        const state = waits < 2 ? 'working' : 'idle';
        return { stdout: `${JSON.stringify({ ok: true, state, after: waits })}\n`, stderr: '', exitCode: 0 };
      }
      return { stdout: `${JSON.stringify({ ok: true, chats: [] })}\n`, stderr: '', exitCode: 0 };
    });
    const list = await a.inject({ method: 'GET', url: '/api/sites/shop/godmode/chats', headers });
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json()).toEqual({ ok: true, chats: [] });
    const chat = '0d9a3d39-5c3b-4c55-9f2e-56a6f1a3e0b1';
    const wait = await a.inject({ method: 'GET', url: `/api/sites/shop/godmode/chats/${chat}?wait=40`, headers });
    expect(wait.statusCode, wait.body).toBe(200);
    expect(wait.json()).toMatchObject({ ok: true, state: 'idle' });
    const waitCalls = calls.filter((c) => c[2] === 'wait');
    expect(waitCalls).toHaveLength(2);
    expect(waitCalls[0]).toContain('--timeout=25');
    expect(waitCalls[1]!.find((x) => x.startsWith('--timeout='))).toMatch(/^--timeout=1[0-5]$/);
  });

  it('sends a REST request through the bridge, as the user the auth names', async () => {
    const { app: a, headers, fake } = await app();
    fake.restAnswers.set('GET /wp/v2/users/me', { status: 200, body: { id: 1, name: 'Admin' }, headers: { 'x-wp-total': '1' } });
    const res = await a.inject({
      method: 'POST',
      url: '/api/sites/shop/wp/rest',
      headers,
      payload: { method: 'GET', route: 'wp/v2/users/me?context=edit', auth: { username: 'admin', applicationPassword: 'not needed here' } },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ status: 200, contentType: 'application/json; charset=UTF-8', body: '{"id":1,"name":"Admin"}', truncated: false });
    expect(fake.restCalls).toEqual([{ method: 'GET', route: '/wp/v2/users/me', query: 'context=edit', body: undefined, user: 'admin' }]);
  });

  const pages = [{ id: 2, slug: 'home', status: 'publish' }, { id: 9, slug: 'pricing', status: 'draft' }];
  const reader = async (opts: Parameters<typeof app>[0] = {}) => {
    const site = await app({ pluginVersion: '1.2.0', ...opts });
    site.fake.restAnswers.set('GET /wp/v2/pages', { status: 200, body: pages, headers: { 'x-wp-total': '2', 'x-wp-totalpages': '1' } });
    const read = async (route: string) => {
      const res = await site.app.inject({ method: 'GET', url: `/api/sites/shop/wp/rest?${new URLSearchParams({ route })}`, headers: site.headers });
      return { status: res.statusCode, body: res.json(), error: res.json().error?.message as string | undefined };
    };
    return { ...site, read };
  };

  it("reads the site's content with the action that keeps its database read-only, as the administrator it acts as", async () => {
    const { fake, read } = await reader();
    expect(await read('wp/v2/pages/?status=any&_method=DELETE')).toMatchObject({ status: 200, body: { status: 200, total: 2, totalPages: 1, body: pages } });
    expect(fake.requests.at(-1)).toBe('read');
    expect(fake.restCalls).toEqual([{ method: 'GET', route: '/wp/v2/pages', query: 'status=any&_method=DELETE', body: undefined, user: 'admin' }]);
    // WordPress's own refusal is the answer, as on a hosted site.
    expect((await read('wp/v2/pages/99')).body).toMatchObject({ status: 404, total: null, body: { code: 'rest_no_route' } });
    expect((await read('wc/v3/orders')).status).toBe(400);
    expect(fake.restCalls).toHaveLength(2);
  });

  it('says why nothing was read: an older WPL7 Connect, a plugin that answers, a database that stays writable', async () => {
    const { fake, read } = await reader({ pluginVersion: '1.1.0' });
    expect(await read('wp/v2/pages')).toMatchObject({ status: 409, error: 'WPL7 Connect on the site is too old for this: update it to 1.2.0 or later' });

    fake.plugins.get('wpl7-connect')!.version = '1.2.0';
    fake.readRefusals.set('/wp/v2/notes', 'plugin_route').set('/wp/v2/tags', 'database');
    expect(await read('wp/v2/notes')).toMatchObject({ status: 400, error: expect.stringMatching(/^A plugin answers this route, .* POST \/api\/sites\/\{slug\}\/wp\/rest instead\.$/) });
    expect(await read('wp/v2/tags')).toMatchObject({ status: 409, error: "The site's database cannot be made read-only, so nothing was read" });
    // Neither was tried again as a request that could change something.
    expect(fake.restCalls).toEqual([]);
    expect(fake.requests).not.toContain('rest');
    expect((await read('wp/v2/pages')).status).toBe(200);
  });

  it('acts as the administrator chosen, also when their login is a number: reads, updates and logins', async () => {
    const admins = [{ id: 1, login: 'admin', name: 'Admin' }, { id: 2, login: '1', name: 'One' }];
    const { app: a, headers, fake, w, site, read } = await reader({ fake: { admins } });
    expect((await a.inject({ method: 'PATCH', url: '/api/sites/shop/connection', headers, payload: { actAs: 2 } })).statusCode).toBe(200);

    expect((await read('wp/v2/pages')).status).toBe(200);
    expect(fake.restCalls.at(-1)).toMatchObject({ user: '1' });
    expect((await a.inject({ method: 'POST', url: '/api/sites/shop/wp/admin-login', headers })).json()).toMatchObject({ user: '1' });
    const job = w.worker.enqueue('wp.bulkTask', { siteId: site.id, ops: [{ kind: 'plugin', slug: 'hello', action: 'activate' }], backupFirst: false, healthCheck: false }, { id: site.id, slug: site.slug, serverId: site.serverId });
    expect((await runJob(w, job.id)).job.status).toBe('succeeded');
    expect(fake.actedAs).toEqual(['activate:plugin:hello=1']);

    // One the site no longer has, and none chosen.
    fake.extra.admins = [admins[0]!];
    const nobody = { status: 409, error: '"shop" has no administrator to act as. Choose one on its Settings tab.' };
    expect(await read('wp/v2/pages')).toMatchObject(nobody);
    w.db.update(siteConnections).set({ actAsUserId: null, actAsLogin: null }).where(eq(siteConnections.siteId, site.id)).run();
    expect(await read('wp/v2/pages')).toMatchObject(nobody);
    expect(fake.restCalls).toHaveLength(1);
  });

  it('mints a login link as the administrator the site acts as', async () => {
    const { app: a, headers, fake } = await app();
    const res = await a.inject({ method: 'POST', url: '/api/sites/shop/wp/admin-login', headers });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ user: 'admin', expiresInSeconds: 120, url: expect.stringMatching(/^https:\/\/shop\.example\.org\/\?wpl7-connect-login=[0-9a-f]{24}\.[A-Za-z0-9_-]{43}$/) });
    expect(fake.logins).toHaveLength(1);
  });

  it('refuses the hosted-only WordPress routes', async () => {
    const { app: a, headers } = await app();
    for (const [method, url, payload] of [
      ['GET', '/api/sites/shop/wp/plugins', undefined],
      ['GET', '/api/sites/shop/wp/maintenance', undefined],
      ['POST', '/api/sites/shop/wp/users/reset-password', { user: 'admin' }],
      ['POST', '/api/sites/shop/wp/test-email', { to: 'someone@example.org' }],
    ] as const) {
      const res = await a.inject({ method, url, headers, ...(payload ? { payload } : {}) });
      expect([url, res.statusCode]).toEqual([url, 409]);
    }
  });
});
