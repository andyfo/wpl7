/**
 * The addresses visitor statistics do not count: listed, added and taken off through the API,
 * and who may do which.
 */
import { describe, expect, it } from 'vitest';
import { sites } from '../../src/db/schema.js';
import type { AccessLevel } from '../../shared/access.js';
import type { TrafficExclusionDto } from '../../shared/types.js';
import { makeApp, makeWorld, type TestWorld } from '../helpers.js';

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
  const call = async (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown, as: Record<string, string> = headers) =>
    app.inject({ method, url, headers: as, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const list = async (query = '') => ((await call('GET', `/api/traffic/exclusions${query}`)).json() as { items: TrafficExclusionDto[] }).items;
  return { world, call, keyOf, list };
}

function addSite(w: TestWorld, slug: string): void {
  const now = Date.now();
  w.db
    .insert(sites)
    .values({
      slug,
      title: slug,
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

describe('addresses visitor statistics do not count', () => {
  it('adds one for a site or for all sites, lists them, and takes one off', async () => {
    const { world, call, list } = await panel();
    addSite(world, 'acme');
    addSite(world, 'other');

    const office = await call('POST', '/api/traffic/exclusions', { address: '203.0.113.7', siteSlug: 'acme', note: 'The office' });
    expect(office.statusCode, office.body).toBe(201);
    expect(office.json()).toMatchObject({ address: '203.0.113.7', siteSlug: 'acme', note: 'The office', createdBy: 'admin' });
    const monitor = await call('POST', '/api/traffic/exclusions', { address: '2001:db8:1:2:a:b:c:d/64' });
    expect(monitor.json()).toMatchObject({ address: '2001:db8:1:2::/64', siteSlug: null, note: null });
    await call('POST', '/api/traffic/exclusions', { address: '198.51.100.9', siteSlug: 'other' });

    expect((await list()).map((x) => x.address)).toEqual(['198.51.100.9', '2001:db8:1:2::/64', '203.0.113.7']);
    expect((await list('?siteSlug=acme')).map((x) => [x.address, x.siteSlug])).toEqual([
      ['2001:db8:1:2::/64', null],
      ['203.0.113.7', 'acme'],
    ]);

    expect((await call('DELETE', `/api/traffic/exclusions/${office.json().id}`)).statusCode).toBe(204);
    expect((await list('?siteSlug=acme')).map((x) => x.address)).toEqual(['2001:db8:1:2::/64']);
    expect((await call('DELETE', `/api/traffic/exclusions/${office.json().id}`)).statusCode).toBe(404);
  });

  it('says why it refuses one', async () => {
    const { world, call } = await panel();
    addSite(world, 'acme');
    const refused = async (body: Record<string, unknown>) => {
      const res = await call('POST', '/api/traffic/exclusions', body);
      return [res.statusCode, (res.json() as { error: { message: string } }).error.message];
    };
    expect(await refused({ address: 'not-an-address' })).toEqual([400, expect.stringMatching(/not an IP address/)]);
    expect(await refused({ address: '203.0.113.7', siteSlug: 'nope' })).toEqual([404, 'Site "nope" not found']);
    await call('POST', '/api/traffic/exclusions', { address: '203.0.113.0/24' });
    expect(await refused({ address: '203.0.113.7', siteSlug: 'acme' })).toEqual([409, 'Already not counted: 203.0.113.0/24 on all sites']);
    expect((await call('GET', '/api/traffic/exclusions?siteSlug=nope')).statusCode).toBe(404);
  });

  it('lets a Read key list them and a Manage key change them', async () => {
    const { call, keyOf } = await panel();
    const read = keyOf('read');
    const manage = keyOf('manage');
    expect((await call('POST', '/api/traffic/exclusions', { address: '192.0.2.1' }, read)).statusCode).toBe(403);
    const added = await call('POST', '/api/traffic/exclusions', { address: '192.0.2.1' }, manage);
    expect(added.statusCode).toBe(201);
    expect(added.json()).toMatchObject({ createdBy: 'API key "key-manage"' });
    expect((await call('GET', '/api/traffic/exclusions', undefined, read)).statusCode).toBe(200);
    expect((await call('DELETE', `/api/traffic/exclusions/${added.json().id}`, undefined, read)).statusCode).toBe(403);
    expect((await call('DELETE', `/api/traffic/exclusions/${added.json().id}`, undefined, manage)).statusCode).toBe(204);
  });
});
