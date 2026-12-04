/**
 * Site groups: the lists of the Sites page, made, filled, ordered and removed through the API,
 * and through the MCP tools, which call the same routes.
 */
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { sites } from '../../src/db/schema.js';
import type { SiteGroupDto, SiteGroupsDto } from '../../shared/siteGroups.js';
import type { AccessLevel } from '../../shared/access.js';
import { makeApp, makeWorld, mcpClient, type TestWorld } from '../helpers.js';
import { changeFields } from '../../src/routes/siteGroups.js';

async function panel() {
  const world = await makeWorld();
  const { app } = await makeApp(world);
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'admin', password: 'correct-horse-battery' },
  });
  const c = login.cookies.find((x) => x.name === 'panel.sid')!;
  const headers = { cookie: `${c.name}=${c.value}`, 'x-csrf': '1' };
  const keyOf = (access: AccessLevel) => ({ authorization: `Bearer ${world.deps.apiKeys.create(`key-${access}`, access).token}` });
  const call = async (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: unknown, as = headers) =>
    app.inject({ method, url, headers: as, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const list = async () => (await call('GET', '/api/site-groups')).json() as SiteGroupsDto;
  const create = async (body: Record<string, unknown>) => {
    const res = await call('POST', '/api/site-groups', body);
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as { group: SiteGroupDto }).group;
  };
  return { app, world, headers, keyOf, call, list, create };
}

function addSite(w: TestWorld, slug: string, title = slug): void {
  const now = Date.now();
  w.db
    .insert(sites)
    .values({
      slug,
      title,
      domains: JSON.stringify([`${slug}.test`]),
      phpVersion: '8.3',
      status: 'running',
      dbName: slug,
      dbUser: slug,
      dbPassword: 'x',
      containerName: `wp-${slug}`,
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

const groupOf = (res: { json: () => unknown }) => (res.json() as { group: SiteGroupDto }).group;

describe('site groups', () => {
  it('lists All websites with every site, oldest first, before any group exists', async () => {
    const p = await panel();
    for (const slug of ['alpha', 'bravo', 'charlie']) addSite(p.world, slug);
    expect(await p.list()).toEqual({
      all: { id: 'all', name: 'All websites', sort: 'custom', sites: ['alpha', 'bravo', 'charlie'] },
      items: [],
    });
  });

  it('makes a group with sites in order, and refuses a name in use, All websites, a site twice and a site that is not there', async () => {
    const p = await panel();
    for (const slug of ['alpha', 'bravo', 'charlie']) addSite(p.world, slug);
    const clients = await p.create({ name: '  Clients ', sites: ['charlie', 'alpha'] });
    expect(clients).toEqual({ id: expect.any(Number), name: 'Clients', sort: 'custom', sites: ['charlie', 'alpha'] });

    const taken = await p.call('POST', '/api/site-groups', { name: 'clients' });
    expect(taken.statusCode).toBe(409);
    expect(taken.json().error.message).toBe('There is a group called "Clients" already');
    expect((await p.call('POST', '/api/site-groups', { name: 'ALL WEBSITES' })).statusCode).toBe(409);
    expect((await p.call('POST', '/api/site-groups', { name: 'Twice', sites: ['alpha', 'alpha'] })).statusCode).toBe(400);
    const missing = await p.call('POST', '/api/site-groups', { name: 'Missing', sites: ['alpha', 'zulu'] });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.message).toBe('Site "zulu" not found');
    // A typo in a field is an error, not a group made without what was asked.
    expect((await p.call('POST', '/api/site-groups', { name: 'Typo', slugs: ['alpha'] })).statusCode).toBe(400);
    expect((await p.list()).items.map((g) => g.name)).toEqual(['Clients']);
  });

  it('puts sites in a group at its end or in front of another, moves them within it, and moves them from one group to another', async () => {
    const p = await panel();
    for (const slug of ['alpha', 'bravo', 'charlie', 'delta']) addSite(p.world, slug);
    const a = await p.create({ name: 'A', sites: ['alpha'] });
    const b = await p.create({ name: 'B', sites: ['bravo'] });

    const added = await p.call('POST', `/api/site-groups/${a.id}/sites`, { sites: ['charlie'] });
    expect(groupOf(added).sites).toEqual(['alpha', 'charlie']);
    const inFront = await p.call('POST', `/api/site-groups/${a.id}/sites`, { sites: ['delta'], before: 'alpha' });
    expect(groupOf(inFront).sites).toEqual(['delta', 'alpha', 'charlie']);
    const within = await p.call('POST', `/api/site-groups/${a.id}/sites`, { sites: ['delta'], before: null });
    expect(groupOf(within).sites).toEqual(['alpha', 'charlie', 'delta']);

    const moved = await p.call('POST', `/api/site-groups/${b.id}/sites`, { sites: ['charlie'], before: 'bravo', from: a.id });
    expect(groupOf(moved).sites).toEqual(['charlie', 'bravo']);
    expect((await p.list()).items).toMatchObject([
      { name: 'A', sites: ['alpha', 'delta'] },
      { name: 'B', sites: ['charlie', 'bravo'] },
    ]);

    const outside = await p.call('POST', `/api/site-groups/${b.id}/sites`, { sites: ['alpha'], before: 'delta' });
    expect(outside.statusCode).toBe(400);
    expect(outside.json().error.message).toBe('"delta" is not in B');
    expect((await p.call('POST', `/api/site-groups/${b.id}/sites`, { sites: [] })).statusCode).toBe(400);
    expect((await p.call('POST', '/api/site-groups/999/sites', { sites: ['alpha'] })).statusCode).toBe(404);
  });

  it('keeps a site in several groups, and takes it out of one alone', async () => {
    const p = await panel();
    for (const slug of ['alpha', 'bravo']) addSite(p.world, slug);
    const a = await p.create({ name: 'A', sites: ['alpha', 'bravo'] });
    const b = await p.create({ name: 'B', sites: ['alpha'] });

    const out = await p.call('DELETE', `/api/site-groups/${a.id}/sites/alpha`);
    expect(out.statusCode).toBe(200);
    expect(groupOf(out).sites).toEqual(['bravo']);
    // Again: no change, no error.
    expect(groupOf(await p.call('DELETE', `/api/site-groups/${a.id}/sites/alpha`)).sites).toEqual(['bravo']);
    expect((await p.list()).items.find((g) => g.id === b.id)!.sites).toEqual(['alpha']);
    expect((await p.call('DELETE', '/api/site-groups/all/sites/alpha')).statusCode).toBe(409);
  });

  it('renames a group, sorts it and replaces its sites; deleting it leaves its sites', async () => {
    const p = await panel();
    for (const slug of ['alpha', 'bravo', 'charlie']) addSite(p.world, slug);
    const g = await p.create({ name: 'Old', sites: ['alpha'] });
    const changed = await p.call('PATCH', `/api/site-groups/${g.id}`, { name: 'New', sort: 'za', sites: ['charlie', 'bravo'] });
    expect(groupOf(changed)).toEqual({ id: g.id, name: 'New', sort: 'za', sites: ['charlie', 'bravo'] });
    expect((await p.call('PATCH', `/api/site-groups/${g.id}`, { sort: 'newest' })).statusCode).toBe(400);

    expect((await p.call('DELETE', `/api/site-groups/${g.id}`)).statusCode).toBe(204);
    expect((await p.call('GET', `/api/site-groups/${g.id}`)).statusCode).toBe(404);
    expect((await p.list()).all.sites).toEqual(['alpha', 'bravo', 'charlie']);
  });

  it('sorts and reorders All websites, and never renames, deletes or empties it', async () => {
    const p = await panel();
    for (const slug of ['alpha', 'bravo', 'charlie', 'delta']) addSite(p.world, slug);
    const reordered = await p.call('POST', '/api/site-groups/all/sites', { sites: ['delta'], before: 'alpha' });
    expect(groupOf(reordered).sites).toEqual(['delta', 'alpha', 'bravo', 'charlie']);
    // The ones named go first, the rest after them as they were.
    const first = await p.call('PATCH', '/api/site-groups/all', { order: ['charlie'], sort: 'az' });
    expect(groupOf(first)).toEqual({ id: 'all', name: 'All websites', sort: 'az', sites: ['charlie', 'delta', 'alpha', 'bravo'] });
    // A site made later joins it at the end.
    addSite(p.world, 'echo');
    expect((await p.list()).all.sites).toEqual(['charlie', 'delta', 'alpha', 'bravo', 'echo']);

    expect((await p.call('PATCH', '/api/site-groups/all', { name: 'Everything' })).statusCode).toBe(409);
    for (const body of [{ sites: ['alpha'] }, { add: ['alpha'] }, { remove: ['alpha'] }]) {
      expect((await p.call('PATCH', '/api/site-groups/all', body)).statusCode).toBe(400);
    }
    expect((await p.call('PATCH', '/api/site-groups/all', { name: 'all websites' })).statusCode).toBe(200);
    expect((await p.call('DELETE', '/api/site-groups/all')).statusCode).toBe(409);
    const g = await p.create({ name: 'G', sites: ['alpha'] });
    expect((await p.call('POST', '/api/site-groups/all/sites', { sites: ['alpha'], from: g.id })).statusCode).toBe(400);
  });

  it('changes a group from what it is now: a rename, or another admin\'s edit, leaves the sites someone else added', async () => {
    const p = await panel();
    for (const slug of ['alpha', 'bravo', 'charlie', 'delta', 'echo']) addSite(p.world, slug);
    const g = await p.create({ name: 'Clients', sites: ['alpha', 'bravo'] });
    // Another admin adds charlie after this one opened Edit.
    await p.call('POST', `/api/site-groups/${g.id}/sites`, { sites: ['charlie'] });

    const renamed = await p.call('PATCH', `/api/site-groups/${g.id}`, { name: 'Customers' });
    expect(groupOf(renamed)).toMatchObject({ name: 'Customers', sites: ['alpha', 'bravo', 'charlie'] });

    // This admin ticked delta and unticked alpha: only that changes.
    const edited = await p.call('PATCH', `/api/site-groups/${g.id}`, { add: ['delta', 'bravo'], remove: ['alpha'] });
    expect(groupOf(edited).sites).toEqual(['bravo', 'charlie', 'delta']);
    // Taking out what is not in it, or a site deleted since, is no change; adding a site that is not there is.
    expect(groupOf(await p.call('PATCH', `/api/site-groups/${g.id}`, { remove: ['echo', 'gone-site'] })).sites).toEqual(['bravo', 'charlie', 'delta']);
    expect((await p.call('PATCH', `/api/site-groups/${g.id}`, { add: ['gone-site'] })).statusCode).toBe(404);

    // An order puts these first and keeps the rest after, a site added since included; one not in the group is left out.
    const ordered = await p.call('PATCH', `/api/site-groups/${g.id}`, { sort: 'custom', order: ['delta', 'echo', 'bravo', 'gone-site'] });
    expect(groupOf(ordered).sites).toEqual(['delta', 'bravo', 'charlie']);

    const both = await p.call('PATCH', `/api/site-groups/${g.id}`, { sites: ['alpha'], add: ['bravo'] });
    expect(both.statusCode).toBe(400);
    expect(JSON.stringify(both.json().error.details)).toMatch(/sites replaces the whole list/);
  });

  it('says in the audit line what a change did: the sites added and taken out, and how many for a whole list', () => {
    const group = { id: 3, name: 'Clients', sort: 'custom' as const, sites: ['alpha', 'bravo'] };
    expect(changeFields({ add: ['alpha'], remove: ['charlie'] }, group)).toEqual({ add: ['alpha'], remove: ['charlie'] });
    expect(changeFields({ name: 'Clients', sort: 'custom', order: ['bravo', 'alpha'] }, group)).toEqual({ name: 'Clients', sort: 'custom', order: 2 });
    expect(changeFields({ sites: ['alpha', 'bravo'] }, group)).toEqual({ sites: 2 });
  });

  it('orders the groups on the page, the ones left out after', async () => {
    const p = await panel();
    const a = await p.create({ name: 'A' });
    const b = await p.create({ name: 'B' });
    const c = await p.create({ name: 'C' });
    const res = await p.call('PUT', '/api/site-groups/order', { ids: [c.id, a.id] });
    expect(res.statusCode).toBe(200);
    expect((res.json() as SiteGroupsDto).items.map((g) => g.name)).toEqual(['C', 'A', 'B']);
    expect((await p.list()).items.map((g) => g.id)).toEqual([c.id, a.id, b.id]);
    expect((await p.call('PUT', '/api/site-groups/order', { ids: [999] })).statusCode).toBe(404);
    expect((await p.call('PUT', '/api/site-groups/order', { ids: [a.id, a.id] })).statusCode).toBe(400);
  });

  it('forgets a deleted site in every group', async () => {
    const p = await panel();
    for (const slug of ['alpha', 'bravo']) addSite(p.world, slug);
    await p.create({ name: 'A', sites: ['alpha', 'bravo'] });
    await p.call('POST', '/api/site-groups/all/sites', { sites: ['bravo'], before: 'alpha' });
    // What the delete job does last.
    p.world.db.delete(sites).where(eq(sites.slug, 'alpha')).run();
    const after = await p.list();
    expect(after.all.sites).toEqual(['bravo']);
    expect(after.items[0]!.sites).toEqual(['bravo']);
  });

  it('lets a Read only key list the groups and a Manage key change them', async () => {
    const p = await panel();
    addSite(p.world, 'alpha');
    const read = p.keyOf('read');
    expect((await p.call('GET', '/api/site-groups', undefined, read)).statusCode).toBe(200);
    const refused = await p.call('POST', '/api/site-groups', { name: 'Clients' }, read);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error.message).toMatch(/needs Manage/);
    const manage = p.keyOf('manage');
    const made = await p.call('POST', '/api/site-groups', { name: 'Clients', sites: ['alpha'] }, manage);
    expect(made.statusCode).toBe(201);
    expect((await p.call('DELETE', `/api/site-groups/${groupOf(made).id}`, undefined, manage)).statusCode).toBe(204);
  });

  it('is managed over MCP: found in the docs, changed through the change tool, deleted through the one that asks first', async () => {
    const p = await panel();
    p.world.deps.settings.set('mcpEnabled', true);
    addSite(p.world, 'alpha');
    addSite(p.world, 'bravo');
    const mcp = mcpClient(p.app, { authorization: `Bearer ${p.world.deps.apiKeys.create('ci', 'manage').token}` });

    const docs = await mcp.call('wpl7_api_docs', { query: 'group' });
    const endpoints = (docs.value as { matches: { endpoint: string; tool: string }[] }).matches;
    expect(endpoints).toContainEqual({ endpoint: 'POST /api/site-groups/:id/sites', tool: 'wpl7_api_change', summary: expect.any(String), input: expect.any(String), returns: '{group}' });
    expect(endpoints.find((e) => e.endpoint === 'DELETE /api/site-groups/:id')!.tool).toBe('wpl7_api_dangerous');

    const made = await mcp.call('wpl7_api_change', { method: 'POST', path: '/api/site-groups', body: { name: 'Clients', sites: ['bravo'] } });
    expect(made).toMatchObject({ isError: false, value: { status: 201, body: { group: { name: 'Clients', sites: ['bravo'] } } } });
    const id = (made.value as { body: { group: SiteGroupDto } }).body.group.id;
    const placed = await mcp.call('wpl7_api_change', { method: 'POST', path: `/api/site-groups/${id}/sites`, body: { sites: ['alpha'], before: 'bravo' } });
    expect(placed.value).toMatchObject({ status: 200, body: { group: { sites: ['alpha', 'bravo'] } } });

    const wrongTool = await mcp.call('wpl7_api_change', { method: 'DELETE', path: `/api/site-groups/${id}` });
    expect(wrongTool.value).toMatchObject({ status: 403 });
    const deleted = await mcp.call('wpl7_api_dangerous', { method: 'DELETE', path: `/api/site-groups/${id}` });
    expect(deleted.value).toMatchObject({ status: 204 });
    expect((await p.list()).items).toEqual([]);
  });
});
