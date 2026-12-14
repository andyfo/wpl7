import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { jobs } from '../../src/db/schema.js';
import { getRegistry, jobDeadline, type RegistryEntry } from '../../src/jobs/registry.js';
import type { JobType } from '../../shared/schemas.js';
import { offsiteLane } from '../../src/services/offsite.js';
import { addPhpSite, makeWorld, waitFor, type TestWorld } from '../helpers.js';
import { externalWorld } from '../connectWorld.js';

/** demo jobs here sleep 50ms per step - long enough to observe scheduling order. */
function enqueueDemo(
  w: TestWorld,
  steps: number,
  lanes?: { serverId?: number; auxServerId?: number; lane?: string },
) {
  return w.deps.worker.enqueue('demo', { steps, stepMs: 50 }, undefined, lanes);
}

async function runAll(w: TestWorld, ids: number[], timeoutMs = 20_000) {
  w.worker.start();
  await waitFor(() => {
    return ids.every((id) => {
      const row = w.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
      return row.status !== 'queued' && row.status !== 'running';
    });
  }, timeoutMs);
  await w.worker.stop();
  return ids.map((id) => w.db.select().from(jobs).where(eq(jobs.id, id)).get()!);
}

describe('per-server job lanes', () => {
  it('runs jobs on different servers in parallel', async () => {
    const w = await makeWorld();
    const s2 = w.addSshServer('s2');
    const a = enqueueDemo(w, 3, { serverId: 1 });
    const b = enqueueDemo(w, 3, { serverId: s2.id });
    const [ra, rb] = await runAll(w, [a.id, b.id]);
    expect(ra!.status).toBe('succeeded');
    expect(rb!.status).toBe('succeeded');
    // Both started before either finished => parallel execution.
    expect(rb!.startedAt!).toBeLessThan(ra!.finishedAt!);
    expect(ra!.startedAt!).toBeLessThan(rb!.finishedAt!);
  });

  it('serializes jobs on the same server lane', async () => {
    const w = await makeWorld();
    const a = enqueueDemo(w, 2, { serverId: 1 });
    const b = enqueueDemo(w, 2, { serverId: 1 });
    const [ra, rb] = await runAll(w, [a.id, b.id]);
    expect(rb!.startedAt!).toBeGreaterThanOrEqual(ra!.finishedAt!);
  });

  it('a two-lane job blocks both of its servers', async () => {
    const w = await makeWorld();
    const s2 = w.addSshServer('s2');
    const mover = enqueueDemo(w, 3, { serverId: 1, auxServerId: s2.id });
    const onSource = enqueueDemo(w, 1, { serverId: 1 });
    const onTarget = enqueueDemo(w, 1, { serverId: s2.id });
    const [rm, rs, rt] = await runAll(w, [mover.id, onSource.id, onTarget.id]);
    expect(rs!.startedAt!).toBeGreaterThanOrEqual(rm!.finishedAt!);
    expect(rt!.startedAt!).toBeGreaterThanOrEqual(rm!.finishedAt!);
  });

  it('lane-less jobs still serialize among themselves', async () => {
    const w = await makeWorld();
    const a = enqueueDemo(w, 2);
    const b = enqueueDemo(w, 2);
    const [ra, rb] = await runAll(w, [a.id, b.id]);
    expect(rb!.startedAt!).toBeGreaterThanOrEqual(ra!.finishedAt!);
  });

  it('a busy lane does not block other lanes from claiming newer jobs', async () => {
    const w = await makeWorld();
    const s2 = w.addSshServer('s2');
    const slow = enqueueDemo(w, 4, { serverId: 1 });
    const blocked = enqueueDemo(w, 1, { serverId: 1 }); // must wait for slow
    const free = enqueueDemo(w, 1, { serverId: s2.id }); // newer, other lane - should not wait
    const [rs, rb, rf] = await runAll(w, [slow.id, blocked.id, free.id]);
    expect(rf!.finishedAt!).toBeLessThan(rs!.finishedAt!);
    expect(rb!.startedAt!).toBeGreaterThanOrEqual(rs!.finishedAt!);
  });

  it('runs a named lane in parallel with the same server\'s lane', async () => {
    const w = await makeWorld();
    // An offsite upload can take hours. Holding server 1's lane for that would mean no site
    // on it could be restarted until the bucket had caught up.
    const upload = enqueueDemo(w, 4, { lane: offsiteLane(1) });
    const siteWork = enqueueDemo(w, 1, { serverId: 1 });
    const [ru, rs] = await runAll(w, [upload.id, siteWork.id]);
    expect(rs!.finishedAt!).toBeLessThan(ru!.finishedAt!);
    expect(rs!.startedAt!).toBeLessThan(ru!.finishedAt!);
  });

  it('serializes two uploads on one server, but not across servers', async () => {
    const w = await makeWorld();
    const s2 = w.addSshServer('s2');
    const a = enqueueDemo(w, 2, { lane: offsiteLane(1) });
    const b = enqueueDemo(w, 2, { lane: offsiteLane(1) });
    const other = enqueueDemo(w, 1, { lane: offsiteLane(s2.id) });
    const [ra, rb, ro] = await runAll(w, [a.id, b.id, other.id]);
    expect(rb!.startedAt!).toBeGreaterThanOrEqual(ra!.finishedAt!);
    expect(ro!.finishedAt!).toBeLessThan(rb!.finishedAt!);
  });

  it('a named lane does not block the lane-less queue', async () => {
    const w = await makeWorld();
    const upload = enqueueDemo(w, 4, { lane: offsiteLane(1) });
    const laneless = enqueueDemo(w, 1);
    const [ru, rl] = await runAll(w, [upload.id, laneless.id]);
    expect(rl!.finishedAt!).toBeLessThan(ru!.finishedAt!);
  });

  it('keeps the server lane reserved while a timed-out handler is still unwinding', async () => {
    const registry = getRegistry();
    const original = registry.demo!;
    let finishZombie!: () => void;
    const zombieDone = new Promise<void>((resolve) => (finishZombie = resolve));
    // steps === 1 -> a handler that ignores its 100ms timeout and keeps running.
    registry.demo = {
      payloadSchema: original.payloadSchema,
      timeoutMs: 100,
      handler: async (ctx: { payload: { steps: number } }) => {
        if (ctx.payload.steps === 1) await zombieDone;
      },
    } as unknown as RegistryEntry;

    try {
      const w = await makeWorld();
      const zombie = enqueueDemo(w, 1, { serverId: 1 });
      const next = enqueueDemo(w, 2, { serverId: 1 });
      const row = (id: number) => w.db.select().from(jobs).where(eq(jobs.id, id)).get()!;

      w.worker.start();
      await waitFor(() => row(zombie.id).status === 'failed', 10_000);
      expect(row(zombie.id).error).toMatch(/timed out/);

      // The row says failed, but the handler is still touching server 1.
      await new Promise((r) => setTimeout(r, 400));
      expect(row(next.id).status).toBe('queued');

      finishZombie();
      await waitFor(() => row(next.id).status === 'succeeded', 10_000);
      await w.worker.stop();
    } finally {
      registry.demo = original;
    }
  });
});

describe('job deadlines', () => {
  it('gives an update that backs the site up first the time of a backup on top of its own', () => {
    const registry = getRegistry();
    const minutes = (type: JobType, payload: Record<string, unknown>) => jobDeadline(registry[type], payload) / 60_000;
    expect(minutes('backup.create', {})).toBe(60);
    for (const [type, own] of [
      ['wp.pluginTask', 10],
      ['wp.themeTask', 10],
      ['wp.coreUpdate', 20],
      ['wp.bulkTask', 30],
    ] as const) {
      expect(minutes(type, { backupFirst: false }), type).toBe(own);
      expect(minutes(type, { backupFirst: true }), type).toBe(own + 60);
    }
  });

  it('gives a backup of a site hosted elsewhere twelve hours, also on top of an update that backs one up first', () => {
    const registry = getRegistry();
    const minutes = (type: JobType, payload: Record<string, unknown>, external: boolean) => jobDeadline(registry[type], payload, { external }) / 60_000;
    expect(minutes('backup.create', {}, true)).toBe(720);
    expect(minutes('backup.create', {}, false)).toBe(60);
    expect(minutes('wp.pluginTask', { backupFirst: false }, true)).toBe(10);
    expect(minutes('wp.pluginTask', { backupFirst: true }, true)).toBe(10 + 720);
    expect(minutes('wp.coreUpdate', { backupFirst: true }, false)).toBe(20 + 60);
  });

  it("reads the job's site for its deadline: hosted elsewhere or not", async () => {
    const registry = getRegistry();
    const original = registry.demo!;
    // A site hosted elsewhere: 10 s, which the handler's 300 ms fits in. A hosted one: 100 ms.
    registry.demo = {
      payloadSchema: original.payloadSchema,
      timeoutMs: (_payload: unknown, facts: { external?: boolean }) => (facts.external ? 10_000 : 100),
      handler: async () => {
        await new Promise((r) => setTimeout(r, 300));
      },
    } as unknown as RegistryEntry;
    try {
      const { w, site } = await externalWorld();
      const hosted = addPhpSite(w, 'blog');
      const ext = w.deps.worker.enqueue('demo', { steps: 1, stepMs: 0 }, { id: site.id, slug: site.slug });
      const own = w.deps.worker.enqueue('demo', { steps: 1, stepMs: 0 }, { id: hosted.id, slug: hosted.slug });
      const [re, ro] = await runAll(w, [ext.id, own.id]);
      expect(re!.status).toBe('succeeded');
      expect(ro!.status).toBe('failed');
      expect(ro!.error).toMatch(/timed out/);
    } finally {
      registry.demo = original;
    }
  });

  it('gives a recovery the time of one site for each site it brings back', () => {
    const hours = (payload: Record<string, unknown>) => jobDeadline(getRegistry()['site.recover'], payload) / 3600_000;
    expect(hours({})).toBe(15);
    expect(hours({ together: [] })).toBe(15);
    expect(hours({ together: [7, 8] })).toBe(45);
    // No longer than a timer takes: past that, Node fires it at once, and the job would time out as it starts.
    expect(jobDeadline(getRegistry()['site.recover'], { together: Array.from({ length: 40 }, (_, i) => i) })).toBe(2 ** 31 - 1);
  });

  it("holds each job to the deadline its own payload gives", async () => {
    const registry = getRegistry();
    const original = registry.demo!;
    // One step: 100 ms, which the handler's 300 ms outlasts. Two: plenty.
    registry.demo = {
      payloadSchema: original.payloadSchema,
      timeoutMs: (payload: { steps: number }) => (payload.steps === 1 ? 100 : 10_000),
      handler: async () => {
        await new Promise((r) => setTimeout(r, 300));
      },
    } as unknown as RegistryEntry;

    try {
      const w = await makeWorld();
      const short = enqueueDemo(w, 1);
      const long = enqueueDemo(w, 2);
      const [rs, rl] = await runAll(w, [short.id, long.id]);
      expect(rs!.status).toBe('failed');
      expect(rs!.error).toMatch(/timed out/);
      expect(rl!.status).toBe('succeeded');
    } finally {
      registry.demo = original;
    }
  });
});
