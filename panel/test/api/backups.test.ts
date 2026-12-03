import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { backupCopies, backupDestinations, backups, jobs, servers, sites } from '../../src/db/schema.js';
import type { BackupIdsDto, BackupListDto, JobDto } from '../../shared/types.js';
import { makeApp, makeWorld, type TestWorld } from '../helpers.js';

async function authedApp() {
  const world = await makeWorld();
  const { app } = await makeApp(world);
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'admin', password: 'correct-horse-battery' },
  });
  const c = login.cookies.find((x) => x.name === 'panel.sid')!;
  const headers = { cookie: `${c.name}=${c.value}`, 'x-csrf': '1' };
  return { app, world, headers };
}

function addSite(w: TestWorld, slug: string, title = slug): number {
  const now = Date.now();
  return w.db
    .insert(sites)
    .values({
      slug,
      title,
      domains: JSON.stringify([`${slug}.test`]),
      phpVersion: '8.3',
      status: 'running',
      dbName: `wp_${slug}`,
      dbUser: `wp_${slug}`,
      dbPassword: 'x',
      containerName: `wp-${slug}`,
      createdAt: now,
      updatedAt: now,
    })
    .returning()
    .get().id;
}

/** A backup row only - nothing here reads the files. */
function addBackup(
  w: TestWorld,
  slug: string,
  values: Partial<typeof backups.$inferInsert> & { createdAt: number },
) {
  return w.db
    .insert(backups)
    .values({
      siteId: null,
      siteSlug: slug,
      serverId: 1,
      type: 'scheduled',
      status: 'complete',
      path: `${w.config.paths.backups}/${slug}/${values.createdAt}`,
      rootPath: w.config.paths.backups,
      sizeBytes: 1000,
      ...values,
    })
    .returning()
    .get();
}

const list = async (ctx: Awaited<ReturnType<typeof authedApp>>, query = ''): Promise<BackupListDto> => {
  const res = await ctx.app.inject({ method: 'GET', url: `/api/backups${query}`, headers: ctx.headers });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as BackupListDto;
};

describe('GET /api/backups', () => {
  it("lists every backup newest first - a deleted site's and the panel's own too", async () => {
    const ctx = await authedApp();
    const w = ctx.world;
    const shop = addSite(w, 'shop', 'The Shop');
    const kept = addBackup(w, 'shop', { siteId: shop, type: 'manual', createdAt: 3000 });
    const final = addBackup(w, 'gone', { type: 'final', createdAt: 2000, sizeBytes: 5000 });
    const older = addBackup(w, 'gone', { createdAt: 1000, sizeBytes: 2000 });
    const failed = addBackup(w, 'gone', { createdAt: 500, status: 'failed', sizeBytes: null });
    const panel = addBackup(w, 'panel', { type: 'panel', createdAt: 2500 });

    const all = await list(ctx);
    expect(all.total).toBe(5);
    expect(all.items.map((b) => b.id)).toEqual([kept.id, panel.id, final.id, older.id, failed.id]);
    expect(all.items[0]).toMatchObject({ siteSlug: 'shop', siteTitle: 'The Shop', siteDeleted: false, type: 'manual' });
    expect(all.items[1]).toMatchObject({ siteSlug: 'panel', siteTitle: null, siteDeleted: false, type: 'panel' });
    expect(all.items[2]).toMatchObject({ siteSlug: 'gone', siteTitle: null, siteDeleted: true, type: 'final' });
    // A deleted site is named here and nowhere else, so it is listed whatever the filters. The
    // failed attempt is a row of the list, but not a backup anybody could restore.
    expect(all.deletedSites).toEqual([{ slug: 'gone', backups: 3, complete: 2, lastBackupAt: 2000, sizeBytes: 7000 }]);
    expect((await list(ctx, '?type=manual')).deletedSites).toEqual(all.deletedSites);
  });

  it('filters by site, deleted or not, kind and server', async () => {
    const ctx = await authedApp();
    const w = ctx.world;
    const now = Date.now();
    w.db.insert(servers).values({ id: 2, name: 'fra', kind: 'ssh', sshHost: '10.0.0.2', createdAt: now, updatedAt: now }).run();
    const shop = addSite(w, 'shop');
    const onOne = addBackup(w, 'shop', { siteId: shop, createdAt: 4000 });
    const onTwo = addBackup(w, 'shop', { siteId: shop, serverId: 2, type: 'move', createdAt: 3000 });
    const gone = addBackup(w, 'gone', { type: 'final', createdAt: 2000 });
    const panel = addBackup(w, 'panel', { type: 'panel', createdAt: 1000 });

    const ids = async (query: string) => (await list(ctx, query)).items.map((b) => b.id);
    expect(await ids('?siteSlug=shop')).toEqual([onOne.id, onTwo.id]);
    expect(await ids('?siteSlug=gone')).toEqual([gone.id]);
    expect(await ids('?siteSlug=panel')).toEqual([panel.id]);
    expect(await ids('?deleted=true')).toEqual([gone.id]);
    // The complement: the sites there are, and the panel, which was never a site to delete.
    expect(await ids('?deleted=false')).toEqual([onOne.id, onTwo.id, panel.id]);
    expect(await ids('?type=final,move')).toEqual([onTwo.id, gone.id]);
    expect(await ids('?serverId=2')).toEqual([onTwo.id]);
    expect(await ids('?deleted=true&type=manual')).toEqual([]);
  });

  it('pages, with the total of the whole selection', async () => {
    const ctx = await authedApp();
    for (let i = 1; i <= 5; i++) addBackup(ctx.world, 'gone', { createdAt: i * 1000 });
    const page = await list(ctx, '?limit=2&offset=2');
    expect(page.total).toBe(5);
    expect(page.items.map((b) => b.createdAt)).toEqual([3000, 2000]);
  });

  it('carries each backup’s offsite copies', async () => {
    const ctx = await authedApp();
    const w = ctx.world;
    const now = Date.now();
    const dest = w.db
      .insert(backupDestinations)
      .values({
        name: 'bucket',
        provider: 's3',
        config: '{}',
        secrets: '{}',
        copyTypes: '["final"]',
        copyFromTs: 0,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    const gone = addBackup(w, 'gone', { type: 'final', createdAt: 1000, filesPresent: 0 });
    w.db
      .insert(backupCopies)
      .values({ backupId: gone.id, destinationId: dest.id, status: 'complete', remotePath: 'b/gone/1', completedAt: now, createdAt: now })
      .run();
    const [item] = (await list(ctx, '?deleted=true')).items;
    expect(item).toMatchObject({ filesPresent: false, siteDeleted: true });
    expect(item!.copies).toMatchObject([{ destinationName: 'bucket', status: 'complete' }]);
  });

  it('refuses a kind it does not know', async () => {
    const ctx = await authedApp();
    const res = await ctx.app.inject({ method: 'GET', url: '/api/backups?type=nightly', headers: ctx.headers });
    expect(res.statusCode).toBe(400);
  });
});

describe('DELETE /api/backups/:id', () => {
  it("refuses a deleted site's backup while a site that took its name restores it", async () => {
    const ctx = await authedApp();
    const w = ctx.world;
    // The site the backup was taken of is gone (site_id went NULL with it); a new one has the slug.
    const old = addBackup(w, 'shop', { type: 'final', createdAt: 1000 });
    const shop = addSite(w, 'shop');
    const restore = w.worker.enqueue(
      'backup.restore',
      { backupId: old.id, skipPreRestoreBackup: true },
      { id: shop, slug: 'shop', serverId: 1 },
    );
    const res = await ctx.app.inject({ method: 'DELETE', url: `/api/backups/${old.id}`, headers: ctx.headers });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toContain(`#${restore.id}`);
  });
});

const bulkDelete = (ctx: Awaited<ReturnType<typeof authedApp>>, payload: unknown) =>
  ctx.app.inject({ method: 'POST', url: '/api/backups/bulk-delete', headers: ctx.headers, payload });

/** The queued deletion: its lane, the site it shows under, and the ids it was handed. */
const queued = (w: TestWorld, job: JobDto) => {
  const row = w.db.select().from(jobs).where(eq(jobs.id, job.id)).get()!;
  return { type: row.type, lane: row.lane, siteSlug: row.siteSlug, ids: (JSON.parse(row.payload) as { backupIds: number[] }).backupIds };
};

describe('POST /api/backups/bulk-delete', () => {

  it('queues one deletion job for the backups named, oldest first, leaving out ids that do not exist', async () => {
    const ctx = await authedApp();
    const w = ctx.world;
    const newer = addBackup(w, 'gone', { createdAt: 3000 });
    const older = addBackup(w, 'gone', { type: 'final', createdAt: 1000 });
    const res = await bulkDelete(ctx, { ids: [newer.id, 999, older.id, newer.id] });
    expect(res.statusCode, res.body).toBe(202);
    const { job, count } = res.json() as { job: JobDto; count: number };
    expect(count).toBe(2);
    expect(res.headers.location).toBe(`/api/jobs/${job.id}`);
    // Its own lane, beside the servers' work; shown under the one site it is about.
    expect(queued(w, job)).toEqual({ type: 'backup.delete', lane: 'backup-delete', siteSlug: 'gone', ids: [older.id, newer.id] });
    expect(job.summary).toBe('2 backups');
  });

  it('passes on keeping each site’s newest, for the job to check as it goes', async () => {
    const ctx = await authedApp();
    const w = ctx.world;
    const a = addBackup(w, 'gone', { createdAt: 1000 });
    const res = await bulkDelete(ctx, { ids: [a.id], keepNewest: true });
    expect(res.statusCode, res.body).toBe(202);
    const job = w.db.select().from(jobs).where(eq(jobs.id, (res.json() as { job: JobDto }).job.id)).get()!;
    expect(JSON.parse(job.payload)).toEqual({ backupIds: [a.id], keepNewest: true });
  });

  it('names no site for backups of several, and answers 404 when none of the ids exist', async () => {
    const ctx = await authedApp();
    const w = ctx.world;
    const a = addBackup(w, 'one', { createdAt: 1000 });
    const b = addBackup(w, 'panel', { type: 'panel', createdAt: 2000 });
    const res = await bulkDelete(ctx, { ids: [a.id, b.id] });
    expect(res.statusCode).toBe(202);
    expect(queued(w, res.json().job).siteSlug).toBeNull();

    const none = await bulkDelete(ctx, { ids: [404] });
    expect(none.statusCode).toBe(404);
  });

  it('takes ids only: never a filter, which would be read again when the request arrives', async () => {
    const ctx = await authedApp();
    addBackup(ctx.world, 'gone', { createdAt: 1000 });
    for (const payload of [
      {},
      { ids: [] },
      // Regression: by filter, a site deleted after the list was read joined "deleted" and lost
      // backups nobody had been shown.
      { filter: { deleted: true } },
      { ids: [1], filter: { siteSlug: 'gone' } },
      { ids: [1], asOf: 5 },
      { ids: Array.from({ length: 5001 }, (_, i) => i + 1) },
    ]) {
      const res = await bulkDelete(ctx, payload);
      expect(res.statusCode, JSON.stringify(payload).slice(0, 80)).toBe(400);
    }
  });

  it('keeps a backup it is deleting from being restored, copied, fetched or deleted beside it', async () => {
    const ctx = await authedApp();
    const w = ctx.world;
    const shop = addSite(w, 'shop');
    const backup = addBackup(w, 'shop', { siteId: shop, type: 'manual', createdAt: 1000 });
    const res = await bulkDelete(ctx, { ids: [backup.id] });
    const jobId = (res.json() as { job: JobDto }).job.id;

    const tries = [
      { method: 'POST' as const, url: `/api/backups/${backup.id}/restore`, payload: {} },
      { method: 'POST' as const, url: `/api/backups/${backup.id}/offsite`, payload: {} },
      { method: 'DELETE' as const, url: `/api/backups/${backup.id}` },
    ];
    for (const t of tries) {
      const answer = await ctx.app.inject({ ...t, headers: ctx.headers });
      expect(answer.statusCode, t.url).toBe(409);
      expect(answer.json().error.message, t.url).toContain(`job #${jobId}`);
    }
  });
});

describe('GET /api/backups/ids', () => {
  const ids = async (ctx: Awaited<ReturnType<typeof authedApp>>, query = '') => {
    const res = await ctx.app.inject({ method: 'GET', url: `/api/backups/ids${query}`, headers: ctx.headers });
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as BackupIdsDto;
  };

  it('answers every backup the filters match, on every page, newest first', async () => {
    const ctx = await authedApp();
    const w = ctx.world;
    const shop = addSite(w, 'shop');
    const made = Array.from({ length: 60 }, (_, i) => addBackup(w, 'shop', { siteId: shop, createdAt: 1000 + i }));
    const gone = addBackup(w, 'gone', { type: 'final', createdAt: 500 });
    addBackup(w, 'panel', { type: 'panel', createdAt: 700 });

    const all = await ids(ctx, '?siteSlug=shop');
    // The list pages fifty at a time; Select all reaches past that.
    expect((await list(ctx, '?siteSlug=shop')).items).toHaveLength(50);
    expect(all.total).toBe(60);
    expect(all.items.map((b) => b.id)).toEqual(made.map((b) => b.id).reverse());
    expect(all.items[0]).toEqual({
      id: made[59]!.id,
      siteSlug: 'shop',
      siteDeleted: false,
      status: 'complete',
      sizeBytes: 1000,
      remoteCopies: 0,
    });
    expect(await ids(ctx, '?deleted=true')).toEqual({
      items: [{ id: gone.id, siteSlug: 'gone', siteDeleted: true, status: 'complete', sizeBytes: 1000, remoteCopies: 0 }],
      total: 1,
      leavesNone: ['gone'],
    });
  });

  // Delete old backups: several sites at once, only what was taken before a time, and the
  // newest of each left out when asked.
  it('takes several sites and an age, and leaves out each one’s newest when asked', async () => {
    const ctx = await authedApp();
    const w = ctx.world;
    const shop = addSite(w, 'shop');
    const blog = addSite(w, 'blog');
    const shop1 = addBackup(w, 'shop', { siteId: shop, createdAt: 1000 });
    const shop2 = addBackup(w, 'shop', { siteId: shop, type: 'manual', createdAt: 2000 });
    const shop3 = addBackup(w, 'shop', { siteId: shop, createdAt: 3000 });
    const blog1 = addBackup(w, 'blog', { siteId: blog, createdAt: 1500 });
    const blog2 = addBackup(w, 'blog', { siteId: blog, createdAt: 2500 });
    const gone = addBackup(w, 'gone', { type: 'final', createdAt: 500 });
    const panel1 = addBackup(w, 'panel', { type: 'panel', createdAt: 700 });
    const panel2 = addBackup(w, 'panel', { type: 'panel', createdAt: 800 });
    const idsOf = (res: BackupIdsDto) => res.items.map((b) => b.id);

    const old = await ids(ctx, '?siteSlugs=shop,gone&until=2500');
    expect(idsOf(old)).toEqual([shop2.id, shop1.id, gone.id]);
    // shop keeps the one from 3000; gone has nothing else.
    expect(old.leavesNone).toEqual(['gone']);

    const keeping = await ids(ctx, '?siteSlugs=shop,gone&until=2500&keepNewest=true');
    expect(idsOf(keeping)).toEqual([shop2.id, shop1.id]);
    expect(keeping.leavesNone).toEqual([]);

    // Everything, every site's newest and the panel's left out.
    expect(idsOf(await ids(ctx, '?keepNewest=true'))).toEqual([shop2.id, blog1.id, shop1.id, panel1.id]);
    const panel = await ids(ctx, '?siteSlug=panel');
    expect(idsOf(panel)).toEqual([panel2.id, panel1.id]);
    expect(panel.leavesNone).toEqual(['panel']);

    // The list takes the same filters.
    expect((await list(ctx, '?siteSlugs=blog,shop&until=2500')).items.map((b) => b.id)).toEqual([shop2.id, blog1.id, shop1.id]);
    expect(idsOf(await ids(ctx, '?siteSlugs=blog'))).toEqual([blog2.id, blog1.id]);
    expect(idsOf(await ids(ctx, `?siteSlugs=shop&until=${shop3.createdAt}`))).toEqual([shop2.id, shop1.id]);
  });

  it('refuses a site list that is not slugs, too long or empty, and an age that is not one', async () => {
    const ctx = await authedApp();
    for (const query of [
      '?siteSlugs=Not_A_Slug',
      '?siteSlugs=a',
      `?siteSlugs=${Array.from({ length: 201 }, (_, i) => `site-${i}`).join(',')}`,
      // Chosen sites that came out as none must not mean every site.
      '?siteSlugs=',
      '?siteSlugs=,',
      '?until=soon',
      '?olderThanDays=',
      '?olderThanDays=0',
      '?olderThanDays=3651',
      '?keepNewest=maybe',
    ]) {
      const res = await ctx.app.inject({ method: 'GET', url: `/api/backups/ids${query}`, headers: ctx.headers });
      expect(res.statusCode, query).toBe(400);
    }
  });

  it('counts an age in days by the panel’s clock, and matches nothing for a time given empty', async () => {
    const ctx = await authedApp();
    const w = ctx.world;
    const day = 24 * 3600_000;
    const old = addBackup(w, 'gone', { createdAt: Date.now() - 40 * day });
    addBackup(w, 'gone', { createdAt: Date.now() - 10 * day });
    expect((await ids(ctx, '?olderThanDays=30')).items.map((b) => b.id)).toEqual([old.id]);
    expect((await ids(ctx, '?until=')).items).toEqual([]);
  });

  it('counts no remote copy at a destination that manages its own retention: a delete leaves those', async () => {
    const ctx = await authedApp();
    const w = ctx.world;
    const now = Date.now();
    const backup = addBackup(w, 'gone', { createdAt: 1000 });
    const dest = (name: string, retentionMode: string) =>
      w.db
        .insert(backupDestinations)
        .values({ name, provider: 's3', config: '{}', secrets: '{}', copyTypes: '["scheduled"]', copyFromTs: 0, retentionMode, createdAt: now, updatedAt: now })
        .returning()
        .get().id;
    w.db
      .insert(backupCopies)
      .values([
        { backupId: backup.id, destinationId: dest('panel-pruned', 'panel'), status: 'complete', remotePath: 'p/1', createdAt: now },
        { backupId: backup.id, destinationId: dest('locked', 'external'), status: 'complete', remotePath: 'l/1', createdAt: now },
      ])
      .run();
    expect((await ids(ctx, '?siteSlug=gone')).items[0]!.remoteCopies).toBe(1);
  });

  it('says which sites deleting them leaves with no backup, counting a deletion already under way', async () => {
    const ctx = await authedApp();
    const w = ctx.world;
    const blog = addSite(w, 'blog');
    const older = addBackup(w, 'blog', { siteId: blog, createdAt: 1000 });
    const failed = addBackup(w, 'blog', { siteId: blog, createdAt: 1500, status: 'failed', sizeBytes: null });
    const newer = addBackup(w, 'blog', { siteId: blog, createdAt: 2000 });
    expect((await ids(ctx, '?siteSlug=blog&until=1600')).leavesNone).toEqual([]);

    // Its newest is on its way out already: the old one is all it has left.
    await bulkDelete(ctx, { ids: [newer.id] });
    const res = await ids(ctx, '?siteSlug=blog&until=1600');
    expect(res.items.map((b) => b.id)).toEqual([failed.id, older.id]);
    expect(res.leavesNone).toEqual(['blog']);
    // And it is the newest that stays, when the newest is kept.
    const keeping = await ids(ctx, '?siteSlug=blog&keepNewest=true');
    expect(keeping.items.map((b) => b.id)).toEqual([failed.id]);
    expect(keeping.leavesNone).toEqual([]);
  });

  it('leaves out what nothing could delete now, and counts the remote copies', async () => {
    const ctx = await authedApp();
    const w = ctx.world;
    const now = Date.now();
    const writing = addBackup(w, 'gone', { createdAt: 3000, status: 'creating' });
    const doomed = addBackup(w, 'gone', { createdAt: 2000 });
    const failed = addBackup(w, 'gone', { createdAt: 1500, status: 'failed', sizeBytes: null });
    const copied = addBackup(w, 'gone', { createdAt: 1000 });
    const dest = (name: string) =>
      w.db
        .insert(backupDestinations)
        .values({ name, provider: 's3', config: '{}', secrets: '{}', copyTypes: '["scheduled"]', copyFromTs: 0, createdAt: now, updatedAt: now })
        .returning()
        .get().id;
    // One copy made, one that never made it: only the first is something a delete removes.
    w.db
      .insert(backupCopies)
      .values([
        { backupId: copied.id, destinationId: dest('bucket'), status: 'complete', remotePath: 'b/gone/1', completedAt: now, createdAt: now },
        { backupId: copied.id, destinationId: dest('other'), status: 'failed', remotePath: 'o/gone/1', createdAt: now },
      ])
      .run();
    await bulkDelete(ctx, { ids: [doomed.id] });

    const res = await ids(ctx, '?siteSlug=gone');
    expect(res.items.map((b) => b.id)).toEqual([failed.id, copied.id]);
    expect(res.items.map((b) => b.id)).not.toContain(writing.id);
    expect(res.items.find((b) => b.id === copied.id)!.remoteCopies).toBe(1);
    expect(res.items.find((b) => b.id === failed.id)!.status).toBe('failed');
  });

  it('is what was selected, whatever the filters would match later', async () => {
    const ctx = await authedApp();
    const w = ctx.world;
    addBackup(w, 'gone', { type: 'final', createdAt: 1000 });
    const shop = addSite(w, 'shop');
    const shopsOld = addBackup(w, 'shop', { siteId: shop, createdAt: 500 });
    const selected = (await ids(ctx, '?deleted=true')).items.map((b) => b.id);
    // shop is deleted after "Select all": "deleted" now matches its backup as well...
    w.db.delete(sites).where(eq(sites.id, shop)).run();
    expect((await ids(ctx, '?deleted=true')).items.map((b) => b.id)).toContain(shopsOld.id);
    // ...but the deletion sent is the ids that were selected, and takes those only.
    const res = await bulkDelete(ctx, { ids: selected });
    expect(queued(w, res.json().job).ids).toEqual(selected);
    expect(queued(w, res.json().job).ids).not.toContain(shopsOld.id);
  });
});

describe('PUT /api/sites/:slug/backups-keep-days', () => {
  const put = (ctx: Awaited<ReturnType<typeof authedApp>>, slug: string, payload: unknown) =>
    ctx.app.inject({ method: 'PUT', url: `/api/sites/${slug}/backups-keep-days`, headers: ctx.headers, payload });

  it('sets a site’s own keep period, never, or the panel’s again', async () => {
    const ctx = await authedApp();
    addSite(ctx.world, 'shop');
    expect((await ctx.world.deps.sites.detail('shop')).backupKeepDays).toBeNull();

    for (const days of [45, 0, null]) {
      const res = await put(ctx, 'shop', { days });
      expect(res.statusCode, res.body).toBe(200);
      // The fresh site detail, like the other per-site backup switches answer.
      expect(res.json().backupKeepDays).toBe(days);
    }
    await put(ctx, 'shop', { days: 90 });
    const listed = await ctx.app.inject({ method: 'GET', url: '/api/sites', headers: ctx.headers });
    const items = (listed.json() as { items: { slug: string; backupKeepDays: number | null }[] }).items;
    expect(items.find((s) => s.slug === 'shop')?.backupKeepDays).toBe(90);
  });

  it('refuses what is not a number of days, and a site that does not exist', async () => {
    const ctx = await authedApp();
    addSite(ctx.world, 'shop');
    for (const payload of [{}, { days: -1 }, { days: 3651 }, { days: 1.5 }, { days: '30' }]) {
      expect((await put(ctx, 'shop', payload)).statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect((await put(ctx, 'nope', { days: 30 })).statusCode).toBe(404);
  });
});

describe('PUT /api/settings: how long backups are kept', () => {
  it('takes days for the backups before an update or a restore, 0 for never, and refuses the settings that are gone', async () => {
    const ctx = await authedApp();
    const settings = async (payload: unknown) =>
      ctx.app.inject({ method: 'PUT', url: '/api/settings', headers: ctx.headers, payload });
    // Off until somebody sets it: an update must not start deleting backups.
    const before = (await ctx.app.inject({ method: 'GET', url: '/api/settings', headers: ctx.headers })).json().settings;
    expect(before).toMatchObject({ backupKeepDays: 0 });
    for (const gone of ['backupKeepLocal', 'panelBackupKeepDays', 'remotePanelBackupKeepDays']) expect(before).not.toHaveProperty(gone);

    const res = await settings({ backupKeepDays: 30 });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().settings).toMatchObject({ backupKeepDays: 30 });
    for (const payload of [{ backupKeepDays: -1 }, { backupKeepDays: 3651 }, { backupKeepDays: 2.5 }]) {
      expect((await settings(payload)).statusCode, JSON.stringify(payload)).toBe(400);
    }
    // Refused rather than dropped: a client that sets one learns that it does nothing now.
    for (const [payload, instead] of [
      [{ backupKeepLocal: false }, /backupRetention 0 keeps no backups on the server/],
      [{ panelBackupKeepDays: 14 }, /kept by backupRetention/],
      [{ remotePanelBackupKeepDays: 90 }, /kept by remoteBackupRetention/],
    ] as const) {
      const refused = await settings(payload);
      expect(refused.statusCode, JSON.stringify(payload)).toBe(400);
      expect(refused.body).toMatch(instead);
    }
    expect((await settings({ backupKeepLocal: false, backupKeepDays: 7 })).statusCode).toBe(400);
    expect(ctx.world.deps.settings.get('backupKeepDays')).toBe(30);
  });

  it('keeps remote copies as on the server until told otherwise, and none on the server only with somewhere to keep them', async () => {
    const ctx = await authedApp();
    const settings = async (payload: unknown) =>
      ctx.app.inject({ method: 'PUT', url: '/api/settings', headers: ctx.headers, payload });
    const before = await ctx.app.inject({ method: 'GET', url: '/api/settings', headers: ctx.headers });
    expect(before.json().settings).toMatchObject({ backupRetention: 10, remoteBackupRetention: null, remoteBackupKeepDays: null });

    const set = await settings({ remoteBackupRetention: 0, remoteBackupKeepDays: 365 });
    expect(set.statusCode, set.body).toBe(200);
    expect(set.json().settings).toMatchObject({ remoteBackupRetention: 0, remoteBackupKeepDays: 365 });
    // null is "as on the server" again.
    const cleared = await settings({ remoteBackupRetention: null, remoteBackupKeepDays: null });
    expect(cleared.json().settings).toMatchObject({ remoteBackupRetention: null, remoteBackupKeepDays: null });
    for (const payload of [{ remoteBackupRetention: -1 }, { remoteBackupRetention: 10_001 }, { remoteBackupKeepDays: 3651 }, { backupRetention: 366 }, { backupRetention: -1 }]) {
      expect((await settings(payload)).statusCode, JSON.stringify(payload)).toBe(400);
    }

    // None on the server: not without a destination to keep them at...
    const nowhere = await settings({ backupRetention: 0, remoteBackupRetention: 5 });
    expect(nowhere.statusCode).toBe(400);
    expect(nowhere.body).toMatch(/add a remote destination that copies scheduled backups first/);
    const dest = ctx.world.offsite.create({
      name: 'bucket',
      provider: 's3',
      config: { accessKeyId: 'AKIA', region: 'eu-central-1', bucket: 'b', prefix: 'p' },
      secrets: { secretAccessKey: 'sekrit' },
    });
    // ...nor with the remote count as on the server, which would be none too.
    const same = await settings({ backupRetention: 0 });
    expect(same.statusCode).toBe(400);
    expect(same.body).toMatch(/needs a number in remoteBackupRetention/);
    const none = await settings({ backupRetention: 0, remoteBackupRetention: 5 });
    expect(none.statusCode, none.body).toBe(200);
    expect(none.json().settings).toMatchObject({ backupRetention: 0, remoteBackupRetention: 5 });
    expect((await settings({ remoteBackupRetention: null })).statusCode).toBe(400);
    expect((await settings({ remoteBackupRetention: 0 })).statusCode).toBe(200);
    // A destination removed since blocks no other setting.
    ctx.world.db.delete(backupDestinations).where(eq(backupDestinations.id, dest.id)).run();
    expect((await settings({ backupKeepDays: 7 })).statusCode).toBe(200);
    expect((await settings({ backupRetention: 3, remoteBackupRetention: null })).statusCode).toBe(200);
  });

  it("tells a site's Backups tab whether its backups leave the server once copied", async () => {
    const ctx = await authedApp();
    const meta = async () => (await ctx.app.inject({ method: 'GET', url: '/api/meta', headers: ctx.headers })).json();
    const settings = async (payload: unknown) =>
      ctx.app.inject({ method: 'PUT', url: '/api/settings', headers: ctx.headers, payload });
    expect(await meta()).toMatchObject({ backupRetention: 10, remoteBackupRetention: null, remoteBackupKeepDays: null });
    for (const gone of ['backupKeepLocal', 'remoteRetentionOwn']) expect(await meta()).not.toHaveProperty(gone);
    ctx.world.offsite.create({
      name: 'bucket',
      provider: 's3',
      config: { accessKeyId: 'AKIA', region: 'eu-central-1', bucket: 'b', prefix: 'p' },
      secrets: { secretAccessKey: 'sekrit' },
    });
    expect((await settings({ backupRetention: 0, remoteBackupRetention: 5, remoteBackupKeepDays: 90 })).statusCode).toBe(200);
    expect(await meta()).toMatchObject({ backupRetention: 0, remoteBackupRetention: 5, remoteBackupKeepDays: 90 });
    expect((await settings({ backupRetention: 3, remoteBackupRetention: null })).statusCode).toBe(200);
    expect(await meta()).toMatchObject({ backupRetention: 3 });
  });

  it('tells it the kinds the destinations copy, and who deletes their copies', async () => {
    const ctx = await authedApp();
    const meta = async () => (await ctx.app.inject({ method: 'GET', url: '/api/meta', headers: ctx.headers })).json();
    expect(await meta()).toMatchObject({ offsiteCopyTypes: [], offsitePrunedCopyTypes: [], offsiteProviderCopyTypes: [], offsiteRetention: null });
    const add = (name: string, extra: Record<string, unknown>) =>
      ctx.world.offsite.create({
        name,
        provider: 's3',
        config: { accessKeyId: 'AKIA', region: 'eu-central-1', bucket: 'b', prefix: name },
        secrets: { secretAccessKey: 'sekrit' },
        ...extra,
      });
    add('one', { copyTypes: ['scheduled', 'manual'] });
    expect(await meta()).toMatchObject({
      offsiteCopyTypes: ['scheduled', 'manual'],
      offsitePrunedCopyTypes: ['scheduled', 'manual'],
      offsiteProviderCopyTypes: [],
      offsiteRetention: 'panel',
    });
    // Kept by the provider's own rules: copied, but no count or days of the panel's apply to them.
    const two = add('two', { copyTypes: ['pre_update'], retentionMode: 'external' });
    expect(await meta()).toMatchObject({
      offsiteCopyTypes: ['scheduled', 'manual', 'pre_update'],
      offsitePrunedCopyTypes: ['scheduled', 'manual'],
      offsiteProviderCopyTypes: ['pre_update'],
      offsiteRetention: 'mixed',
    });
    // A paused one copies nothing now.
    ctx.world.offsite.update(two.id, { enabled: false });
    expect(await meta()).toMatchObject({ offsiteCopyTypes: ['scheduled', 'manual'], offsiteProviderCopyTypes: [] });
  });
});

describe('GET /api/backups/:id/download while its files are being removed', () => {
  it('refuses, rather than stream a folder on its way out', async () => {
    const ctx = await authedApp();
    addSite(ctx.world, 'alpha');
    const root = ctx.world.config.paths.backups;
    const dir = path.join(root, 'alpha', '20260928-120000');
    fs.mkdirSync(dir, { recursive: true });
    const row = ctx.world.db
      .insert(backups)
      .values({ siteSlug: 'alpha', type: 'manual', status: 'complete', path: dir, rootPath: root, filesPresent: 1, createdAt: Date.now() })
      .returning()
      .get();
    // The removal waits on its server, as an rm over SSH does.
    const files = ctx.world.servers.handleFor(1).files;
    const rm = files.rm.bind(files);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    files.rm = async (p: string) => {
      await gate;
      return rm(p);
    };
    const removal = ctx.world.core.backup.removeLocalFiles(row);

    const res = await ctx.app.inject({ method: 'GET', url: `/api/backups/${row.id}/download`, headers: ctx.headers });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error.message).toMatch(/leaving its server/);
    release();
    await removal;
    expect(ctx.world.core.backup.isLosingFiles(row.id)).toBe(false);
  });
});

describe("PUT /api/sites/:slug/backup-settings: a site's own backup settings", () => {
  const bucket = (ctx: Awaited<ReturnType<typeof authedApp>>) =>
    ctx.world.offsite.create({
      name: 'bucket',
      provider: 's3',
      config: { accessKeyId: 'AKIA', region: 'eu-central-1', bucket: 'b', prefix: 'p' },
      secrets: { secretAccessKey: 'sekrit' },
    });

  it('sets its schedule, its counts and no remote copies, and puts each back on Settings with null', async () => {
    const ctx = await authedApp();
    addSite(ctx.world, 'alpha');
    const put = (payload: unknown) => ctx.app.inject({ method: 'PUT', url: '/api/sites/alpha/backup-settings', headers: ctx.headers, payload });
    const own = { backupsEnabled: true, backupCron: null, backupRetention: null, remoteBackupRetention: null, offsiteEnabled: true };
    expect((await ctx.app.inject({ method: 'GET', url: '/api/sites/alpha', headers: ctx.headers })).json()).toMatchObject(own);

    let res = await put({ schedule: '0 * * * *', onServer: 2, remoteCopies: 30 });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ backupsEnabled: true, backupCron: '0 * * * *', backupRetention: 2, remoteBackupRetention: 30, offsiteEnabled: true });
    const listed = (await ctx.app.inject({ method: 'GET', url: '/api/settings', headers: ctx.headers })).json().ownBackupSettings;
    expect(listed).toEqual([{ slug: 'alpha', title: expect.any(String), serverName: expect.any(String), schedule: '0 * * * *', onServer: 2, remoteCopies: 30, keepDays: null, remoteKeepDays: null, beforeUpdates: null }]);
    // Off keeps its schedule for when it is on again, and none keeps its count.
    res = await put({ schedule: 'off', remoteCopies: 'none' });
    expect(res.json()).toMatchObject({ backupsEnabled: false, backupCron: '0 * * * *', offsiteEnabled: false, remoteBackupRetention: 30 });
    res = await put({ schedule: null, onServer: null, remoteCopies: null });
    expect(res.json()).toMatchObject(own);
    // A schedule croner cannot run, or one whose runs come closer than five minutes, is refused.
    for (const schedule of ['not a cron', '* * * * *']) expect((await put({ schedule })).statusCode, schedule).toBe(400);
    for (const payload of [{ onServer: -1 }, { onServer: 366 }, { remoteCopies: 'some' }, { remoteCopies: 10_001 }, { other: 1 }]) {
      expect((await put(payload)).statusCode, JSON.stringify(payload)).toBe(400);
    }
  });

  it('sets its days, its remote days and whether an update backs it up first, in the same call, and lists them', async () => {
    const ctx = await authedApp();
    addSite(ctx.world, 'alpha');
    const put = (payload: unknown) => ctx.app.inject({ method: 'PUT', url: '/api/sites/alpha/backup-settings', headers: ctx.headers, payload });
    const own = async () => (await ctx.app.inject({ method: 'GET', url: '/api/settings', headers: ctx.headers })).json();

    let res = await put({ onServer: 4, keepDays: 14, remoteKeepDays: 0, beforeUpdates: 'never' });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ backupRetention: 4, backupKeepDays: 14, remoteBackupKeepDays: 0, backupBeforeUpdates: 'never' });
    expect((await own()).ownBackupSettings).toEqual([
      { slug: 'alpha', title: expect.any(String), serverName: expect.any(String), schedule: null, onServer: 4, remoteCopies: null, keepDays: 14, remoteKeepDays: 0, beforeUpdates: 'never' },
    ]);
    // The older lists say the same.
    expect((await own()).ownBackupKeepDays).toEqual([{ slug: 'alpha', days: 14 }]);
    expect((await own()).ownBackupBeforeUpdates).toEqual([{ slug: 'alpha', value: 'never' }]);
    // Left out, each stays as it is; null puts it back on Settings.
    res = await put({ remoteKeepDays: 90 });
    expect(res.json()).toMatchObject({ backupRetention: 4, backupKeepDays: 14, remoteBackupKeepDays: 90, backupBeforeUpdates: 'never' });
    res = await put({ onServer: null, keepDays: null, remoteKeepDays: null, beforeUpdates: null });
    expect(res.json()).toMatchObject({ backupRetention: null, backupKeepDays: null, remoteBackupKeepDays: null, backupBeforeUpdates: null });
    expect((await own()).ownBackupSettings).toEqual([]);
    for (const payload of [{ keepDays: -1 }, { keepDays: 3651 }, { remoteKeepDays: 1.5 }, { beforeUpdates: 'sometimes' }]) {
      expect((await put(payload)).statusCode, JSON.stringify(payload)).toBe(400);
    }
  });

  it('refuses what cannot be kept: none on the server needs a destination, its copies and a number of them', async () => {
    const ctx = await authedApp();
    addSite(ctx.world, 'alpha');
    const put = (payload: unknown) => ctx.app.inject({ method: 'PUT', url: '/api/sites/alpha/backup-settings', headers: ctx.headers, payload });
    const refused = async (payload: unknown, why: RegExp) => {
      const res = await put(payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(res.body).toMatch(why);
    };
    await refused({ onServer: 0, remoteCopies: 5 }, /needs a remote destination/);
    const dest = bucket(ctx);
    // Settings' remote count is "as on the server", which would be none too.
    await refused({ onServer: 0 }, /the remote copies need a number/);
    expect((await put({ onServer: 0, remoteCopies: 5 })).statusCode).toBe(200);
    await refused({ remoteCopies: 'none' }, /not copied, so it needs a count on the server/);
    await refused({ remoteCopies: null }, /the remote copies need a number/);
    // The old switch goes the same way.
    const off = await ctx.app.inject({ method: 'PUT', url: '/api/sites/alpha/offsite-enabled', headers: ctx.headers, payload: { enabled: false } });
    expect(off.statusCode).toBe(400);
    // A destination removed since blocks no change that leaves its counts as they are, from here or
    // from Settings, nor the old switch sent again.
    ctx.world.db.delete(backupDestinations).where(eq(backupDestinations.id, dest.id)).run();
    expect((await put({ schedule: '0 4 * * *' })).statusCode).toBe(200);
    expect((await put({ onServer: 0, remoteCopies: 5 })).statusCode).toBe(200);
    const again = await ctx.app.inject({ method: 'PUT', url: '/api/sites/alpha/offsite-enabled', headers: ctx.headers, payload: { enabled: true } });
    expect(again.statusCode, again.body).toBe(200);
    const settings = await ctx.app.inject({ method: 'PUT', url: '/api/settings', headers: ctx.headers, payload: { backupRetention: 20 } });
    expect(settings.statusCode, settings.body).toBe(200);
    // A paused destination copies nothing: none on the server is refused while it is the only one.
    const paused = bucket(ctx);
    ctx.world.offsite.update(paused.id, { enabled: false });
    await refused({ onServer: 0, remoteCopies: 6 }, /needs a remote destination that copies scheduled backups/);
  });

  it("refuses Settings' defaults that a site's own settings could not keep", async () => {
    const ctx = await authedApp();
    addSite(ctx.world, 'alpha');
    addSite(ctx.world, 'beta');
    bucket(ctx);
    const settings = (payload: unknown) => ctx.app.inject({ method: 'PUT', url: '/api/settings', headers: ctx.headers, payload });
    const put = (slug: string, payload: unknown) =>
      ctx.app.inject({ method: 'PUT', url: `/api/sites/${slug}/backup-settings`, headers: ctx.headers, payload });
    expect((await put('alpha', { remoteCopies: 'none' })).statusCode).toBe(200);
    expect((await put('beta', { onServer: 0, remoteCopies: 7 })).statusCode).toBe(200);

    // 0 by default would leave alpha's backups nowhere: they are not copied.
    const res = await settings({ backupRetention: 0, remoteBackupRetention: 5 });
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatch(/alpha: its backups are not copied/);
    expect((await put('alpha', { onServer: 3 })).statusCode).toBe(200);
    expect((await settings({ backupRetention: 0, remoteBackupRetention: 5 })).statusCode).toBe(200);
    // Beta's count is its own, so it keeps a number whatever Settings' remote count is.
    expect((await settings({ backupRetention: 4, remoteBackupRetention: null })).statusCode).toBe(200);
    expect((await put('beta', { remoteCopies: null })).statusCode).toBe(400);
  });
});
