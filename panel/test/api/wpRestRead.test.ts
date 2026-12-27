/**
 * Reading a site's own content - pages, posts, users - with `GET /api/sites/:slug/wp/rest`. Manage,
 * and reached through the MCP tool that reads, so an AI app can list a site's pages without being
 * asked, while WP-CLI and every other REST request still go through the tool that asks. The PHP it
 * runs is tested in test/unit/wpRest.test.ts, on real WordPress in test/engine/siteStack.test.ts,
 * and a site hosted elsewhere in externalCommands.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { jobs, sites } from '../../src/db/schema.js';
import type { RunResult } from '../../src/services/docker.js';
import { endpointFor, mcpToolGroup } from '../../shared/apiDocs.js';
import type { AccessLevel } from '../../shared/access.js';
import { makeApp, makeWorld, mcpClient, type TestWorld } from '../helpers.js';

async function panel() {
  const world = await makeWorld();
  const { app } = await makeApp(world);
  world.deps.settings.set('mcpEnabled', true);
  const key = (access: AccessLevel) => ({ authorization: `Bearer ${world.deps.apiKeys.create(`key-${access}`, access).token}` });
  const get = (url: string, access: AccessLevel = 'manage') => app.inject({ method: 'GET', url, headers: key(access) });
  const read = (route: string, access?: AccessLevel) => get(`/api/sites/alpha/wp/rest?${new URLSearchParams({ route })}`, access);
  return { app, world, get, read, mcp: (access: AccessLevel) => mcpClient(app, key(access)) };
}

function addSite(w: TestWorld, slug: string, state: 'running' | 'exited' = 'running'): void {
  const now = Date.now();
  w.db
    .insert(sites)
    .values({
      slug,
      title: slug,
      domains: JSON.stringify([`${slug}.test`]),
      phpVersion: '8.3',
      status: state === 'running' ? 'running' : 'stopped',
      dbName: slug,
      dbUser: slug,
      dbPassword: 'x',
      containerName: `wp-${slug}`,
      wpAdminUser: 'boss',
      createdAt: now,
      updatedAt: now,
    })
    .run();
  w.docker.containers.set(`wp-${slug}`, state);
}

/** What the PHP of a read prints for WordPress's answer. */
const answered = (answer: { status?: number; total?: number | null; totalPages?: number | null; body: unknown }): RunResult => ({
  stdout: `\n@@wpl7-reading@@${JSON.stringify({ status: 200, total: null, totalPages: null, ...answer })}\n`,
  stderr: '',
  exitCode: 0,
});

type ExecCall = { args: [string, string[], Record<string, unknown>] };
const reads = (w: TestWorld) => w.docker.calls.filter((c) => c.method === 'execWithInput') as unknown as ExecCall[];

const PAGES = [
  { id: 2, slug: 'home', status: 'publish', title: { rendered: 'Home' } },
  { id: 9, slug: 'pricing', status: 'draft', title: { rendered: 'Pricing' } },
];

describe("reading a site's content", () => {
  it("runs one GET inside WordPress as the site's administrator, and answers with what WordPress said", async () => {
    const { world, read } = await panel();
    addSite(world, 'alpha');
    world.docker.execQueue.push(answered({ total: 2, totalPages: 1, body: PAGES }));

    const res = await read('/wp-json/wp/v2/pages/?status=any&per_page=100&search=a%26b');

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ status: 200, total: 2, totalPages: 1, body: PAGES });
    const [name, cmd, opts] = reads(world).at(-1)!.args;
    expect(name).toBe('wp-alpha');
    expect(cmd.slice(0, 2)).toEqual(['wp', 'eval']);
    expect(opts).toMatchObject({ user: '33:33', timeoutMs: 45_000 });
    // On stdin, so that nothing of the request is on a command line, or in the code that runs.
    expect(JSON.parse(world.docker.inputs.at(-1)!.toString())).toEqual({ route: '/wp/v2/pages', query: 'status=any&per_page=100&search=a%26b', admin: 'boss' });
    expect(cmd).toHaveLength(3);
    expect(cmd[2]).not.toContain('per_page');
    // Nothing is queued for it.
    expect(world.db.select().from(jobs).all()).toEqual([]);

    // WordPress's own refusal is the answer too, as with every other request to a site.
    const missing = { code: 'rest_post_invalid_id', message: 'Invalid post ID.', data: { status: 404 } };
    world.docker.execQueue.push(answered({ status: 404, body: missing }));
    const none = await read('wp/v2/pages/99');
    expect(none.statusCode).toBe(200);
    expect(none.json()).toEqual({ status: 404, total: null, totalPages: null, body: missing });
  });

  it('refuses a route it cannot be sure only reads, before anything runs', async () => {
    const { world, get, read } = await panel();
    addSite(world, 'alpha');
    for (const route of ['wc/v3/orders', 'wp-block-editor/v1/navigation-fallback', 'wp/v2/block-renderer/core/rss', '']) {
      const res = await read(route);
      expect(res.statusCode, route).toBe(400);
      expect(res.json().error.code, route).toBe('validation_error');
    }
    expect((await read('wc/v3/orders')).body).toContain('send any other request with POST /api/sites/{slug}/wp/rest');
    const spilled = await get('/api/sites/alpha/wp/rest?route=wp/v2/pages?status=any&per_page=50');
    expect(spilled.statusCode).toBe(400);
    expect(spilled.body).toContain("WordPress's own parameters go inside route");
    expect((await get('/api/sites/alpha/wp/rest')).statusCode).toBe(400);
    expect(reads(world)).toHaveLength(0);
  });

  it('says why there is no answer: a stopped site, a broken WordPress, or one that refused', async () => {
    const { world, get, read } = await panel();
    addSite(world, 'alpha');
    addSite(world, 'asleep', 'exited');
    expect((await get('/api/sites/asleep/wp/rest?route=wp/v2/pages')).statusCode).toBe(409);
    expect(reads(world)).toHaveLength(0);
    expect(world.docker.calls.some((c) => c.method === 'startContainer')).toBe(false);

    world.docker.execQueue.push({ stdout: '', stderr: 'PHP Fatal error:  Uncaught Error in y.php:3', exitCode: 255 });
    const broken = await read('wp/v2/pages');
    expect(broken.statusCode).toBe(502);
    expect(broken.json().error).toMatchObject({ message: 'WordPress did not answer (exit 255)', details: { stderr: 'PHP Fatal error:  Uncaught Error in y.php:3' } });

    const refused = async (why: string) => {
      world.docker.execQueue.push({ stdout: `\n@@wpl7-reading@@${why}\n`, stderr: '', exitCode: 0 });
      const res = await read('wp/v2/notes');
      return [res.statusCode, res.json().error.message];
    };
    expect(await refused('too_much')).toEqual([400, expect.stringMatching(/more than 1 MB/)]);
    expect(await refused('plugin_route')).toEqual([400, expect.stringMatching(/^A plugin answers this route/)]);
    expect(await refused('database')).toEqual([409, expect.stringMatching(/cannot be made read-only/)]);
  });

  it("lists a site's pages over MCP with the tool that reads, from Manage up", async () => {
    const { world, mcp } = await panel();
    addSite(world, 'alpha');
    const endpoint = endpointFor('GET', '/api/sites/:slug/wp/rest')!;
    expect(endpoint).toMatchObject({ level: 'manage' });
    expect(mcpToolGroup(endpoint)).toBe('get');
    // The same path sent to is still one that asks: it can carry anything.
    expect(mcpToolGroup(endpointFor('POST', '/api/sites/:slug/wp/rest')!)).toBe('dangerous');

    const call = { path: '/api/sites/alpha/wp/rest', query: { route: 'wp/v2/pages?status=any&per_page=100&_fields=id,slug,status,title' } };
    world.docker.execQueue.push(answered({ total: 2, totalPages: 1, body: PAGES }));
    const listed = await mcp('manage').call('wpl7_api_get', call);
    expect(listed).toEqual({
      isError: false,
      value: { status: 200, endpoint: 'GET /api/sites/:slug/wp/rest', body: { status: 200, total: 2, totalPages: 1, body: PAGES } },
    });
    expect(JSON.parse(world.docker.inputs.at(-1)!.toString())).toMatchObject({ query: 'status=any&per_page=100&_fields=id,slug,status,title' });

    // `select` reaches the list inside, and a long one is cut to size with its count.
    world.docker.execQueue.push(answered({ total: 2, totalPages: 1, body: PAGES }));
    const trimmed = await mcp('manage').call('wpl7_api_get', { ...call, select: ['slug', 'title.rendered'] });
    expect(trimmed.value.body.body).toEqual([
      { slug: 'home', title: { rendered: 'Home' } },
      { slug: 'pricing', title: { rendered: 'Pricing' } },
    ]);
    const many = Array.from({ length: 100 }, (_, id) => ({ id, content: 'x'.repeat(1000) }));
    world.docker.execQueue.push(answered({ total: 100, totalPages: 1, body: many }));
    const cut = await mcp('manage').call('wpl7_api_get', call);
    expect(cut.value.truncated).toEqual([{ field: 'body.body', returned: cut.value.body.body.length, total: 100 }]);

    const readOnly = await mcp('read').call('wpl7_api_get', call);
    expect(readOnly.isError).toBe(true);
    expect(readOnly.value.error.message).toBe('This key is Read only; GET /api/sites/:slug/wp/rest needs Manage');
    expect(reads(world)).toHaveLength(3);
  });

  it('shows in an app as a read, and points there from the tool that asks', async () => {
    const { mcp } = await panel();
    const { message } = await mcp('manage').send('tools/list');
    const tools = message!.result!.tools as { name: string; title: string; description: string; annotations: Record<string, unknown> }[];
    const tool = (name: string) => tools.find((t) => t.name === name)!;
    expect(tool('wpl7_api_get')).toMatchObject({ title: 'Read from WPL7', annotations: { readOnlyHint: true } });
    expect(tool('wpl7_api_get').description).toContain('/api/sites/my-shop/wp/rest');
    expect(tool('wpl7_api_dangerous').description).toContain('use wpl7_api_get on /api/sites/{site}/wp/rest instead');
    // What an app shows while it works says what happens, and calls nobody's work destructive.
    expect(tool('wpl7_api_dangerous').title).toBe('Run, delete or overwrite in WPL7');
  });
});
