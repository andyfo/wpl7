import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { backupCopies, backupDestinations, backups, jobs, moveCleanups, servers, siteDatabases, sites, type SiteRow } from '../../src/db/schema.js';
import { addContainerApp, addPhpSite, domainsHeard, FakeDnsProvider, fakeExecOk, makeApp, makeWorld, waitFor, type FakeServerPorts, type TestWorld } from '../helpers.js';
import { sitePaths } from '../../src/services/siteSpec.js';
import { hostExec, type ExecPort } from '../../src/lib/exec.js';
import { externalWorld } from '../connectWorld.js';
import { autoFinalizeMoves, checkMove } from '../../src/services/housekeeping.js';
import { jobConflict } from '../../src/lib/errors.js';
import { alertStates } from '../../src/db/schema.js';
import { JobContext } from '../../src/jobs/context.js';
import { getRegistry } from '../../src/jobs/registry.js';
import { ExtraDbLeftError } from '../../src/services/dbAdmin.js';
import { panelSnapshot } from '../../src/jobs/handlers/offsite.js';
import { seed } from '../../src/db/seed.js';
import { createTestDb, makeTestConfig } from '../helpers.js';
import type { EphemeralOpts, RunResult } from '../../src/services/docker.js';
import {
  queueDeletedSiteRestore,
  queueServerRecovery,
  queueSiteRecovery,
  serverRecoveryReport,
  siteRecoveryReport,
} from '../../src/services/recovery.js';

function seedCoreFilesOnStart(w: TestWorld): void {
  w.docker.onStart = (name) => {
    if (!name.startsWith('wp-')) return;
    const p = sitePaths(w.config, name.slice(3));
    fs.mkdirSync(path.join(p.wordpress, 'wp-includes'), { recursive: true });
    fs.writeFileSync(path.join(p.wordpress, 'wp-config.php'), '<?php // config');
    fs.writeFileSync(path.join(p.wordpress, 'wp-includes', 'version.php'), "<?php $wp_version = '6.9';");
  };
}

async function runJob(w: TestWorld, jobId: number, timeoutMs = 30_000) {
  w.worker.start();
  await waitFor(() => {
    const row = w.db.select().from(jobs).where(eq(jobs.id, jobId)).get();
    return row!.status !== 'queued' && row!.status !== 'running';
  }, timeoutMs);
  await w.worker.stop();
  const row = w.db.select().from(jobs).where(eq(jobs.id, jobId)).get()!;
  if (row.status === 'failed' && process.env.DEBUG_JOB_LOGS) {
    const { jobLogs } = await import('../../src/db/schema.js');
    for (const l of w.db.select().from(jobLogs).where(eq(jobLogs.jobId, jobId)).all()) console.log(`[job ${jobId}] ${l.level}: ${l.message}`);
  }
  return row;
}

async function logOf(w: TestWorld, jobId: number): Promise<string> {
  const { jobLogs } = await import('../../src/db/schema.js');
  return w.db.select().from(jobLogs).where(eq(jobLogs.jobId, jobId)).all().map((l) => l.message).join('\n');
}

async function makeSite(w: TestWorld, title = 'Bakery'): Promise<SiteRow> {
  seedCoreFilesOnStart(w);
  const { site, job } = w.deps.sites.create({
    title,
    domainMode: 'dev',
    adminUser: 'boss',
    adminEmail: 'boss@example.com',
    plugins: { catalogIds: [], extraWporgSlugs: [] },
  } as never);
  expect((await runJob(w, job.id)).status).toBe('succeeded');
  return w.db.select().from(sites).where(eq(sites.id, site.id)).get()!;
}

/** A server whose SSH does not answer until `down` is cleared; `error` is what the connection says. */
function switchableExec(): ExecPort & { down: boolean; error: string } {
  const fail = () => new Error(exec.error);
  const exec = {
    down: true,
    error: 'connect ETIMEDOUT 203.0.113.66:22',
    async run(cmd: string, args: string[], opts?: Parameters<ExecPort['run']>[2]) {
      if (exec.down) throw fail();
      return fakeExecOk.run(cmd, args, opts);
    },
    async runWithInput(...args: Parameters<ExecPort['runWithInput']>) {
      if (exec.down) {
        args[2].resume();
        throw fail();
      }
      return fakeExecOk.runWithInput(...args);
    },
    async runToStream(...args: Parameters<ExecPort['runToStream']>) {
      if (exec.down) throw fail();
      return fakeExecOk.runToStream(...args);
    },
  };
  return exec;
}

/**
 * A destination with a complete copy of `backupId`, whose files are in `remote`; `server` downloads
 * from it. `destinationId` puts it at a destination made before, `remotePath` where it is there.
 */
function offsiteCopy(
  w: TestWorld,
  backupId: number,
  remote: string,
  server: FakeServerPorts | null,
  opts: { destinationId?: number; remotePath?: string } = {},
): number {
  const destinationId =
    opts.destinationId ??
    w.offsite.create({
      name: 'bucket',
      provider: 's3',
      config: { accessKeyId: 'AKIA', region: 'eu-central-1', bucket: 'b', prefix: 'panel.example.com' },
      secrets: { secretAccessKey: 'sekrit' },
    }).id;
  const remotePath = opts.remotePath ?? 'b/panel.example.com/x';
  w.db.insert(backupCopies).values({ backupId, destinationId, status: 'complete', remotePath, createdAt: Date.now() }).run();
  const docker = server?.docker ?? w.docker;
  const real = docker.runEphemeral.bind(docker);
  docker.runEphemeral = async (opts: EphemeralOpts): Promise<RunResult> => {
    const res = await real(opts);
    if (opts.cmd.join(' ').includes(`rclone copy DEST:${remotePath} `)) {
      const bind = opts.binds![0]!.split(':')[0]!;
      const into = server?.root ? path.join(server.root, path.relative(w.config.srvRoot, bind)) : bind;
      fs.cpSync(remote, into, { recursive: true });
    }
    return res;
  };
  return destinationId;
}

/**
 * A site that lived on a server that is gone now: its row and its backup's row point there, the
 * server does not answer, and nothing of it is left anywhere but the backup's offsite copy.
 */
async function siteOnLostServer(w: TestWorld, target: FakeServerPorts, extras: string[] = []) {
  const site = await makeSite(w);
  for (const name of extras) {
    w.db.insert(siteDatabases).values({ siteId: site.id, name, createdAt: Date.now() }).run();
    w.dbAdmin.databases.add(name);
  }
  const backup = await w.core.backup.create(site, 'scheduled', {});
  const remote = fs.mkdtempSync(path.join(w.config.srvRoot, 'remote-'));
  fs.cpSync(backup.path, remote, { recursive: true });
  const destinationId = offsiteCopy(w, backup.id, remote, target);
  const exec = switchableExec();
  const lost = w.addSshServer('lost', { exec, publicIp: '203.0.113.66' });
  w.db.update(servers).set({ status: 'unreachable' }).where(eq(servers.id, lost.id)).run();
  w.db.update(sites).set({ serverId: lost.id }).where(eq(sites.id, site.id)).run();
  w.db.update(backups).set({ serverId: lost.id }).where(eq(backups.id, backup.id)).run();
  // Nothing of it on server 1, which only stood in for the lost server while it was made.
  fs.rmSync(sitePaths(w.config, site.slug).root, { recursive: true, force: true });
  fs.rmSync(backup.path, { recursive: true, force: true });
  for (const name of [site.dbName, ...extras]) w.dbAdmin.databases.delete(name);
  w.docker.containers.delete(site.containerName);
  return { site: w.db.select().from(sites).where(eq(sites.id, site.id)).get()!, backup, destinationId, lost, exec };
}

/** Another site on the lost server of siteOnLostServer, its backup copied at the same destination. */
async function alsoOnLostServer(w: TestWorld, target: FakeServerPorts, lostId: number, destinationId: number, title: string) {
  const site = await makeSite(w, title);
  const backup = await w.core.backup.create(site, 'scheduled', {});
  const remote = fs.mkdtempSync(path.join(w.config.srvRoot, 'remote-'));
  fs.cpSync(backup.path, remote, { recursive: true });
  offsiteCopy(w, backup.id, remote, target, { destinationId, remotePath: `b/panel.example.com/${site.slug}` });
  w.db.update(sites).set({ serverId: lostId }).where(eq(sites.id, site.id)).run();
  w.db.update(backups).set({ serverId: lostId }).where(eq(backups.id, backup.id)).run();
  fs.rmSync(sitePaths(w.config, site.slug).root, { recursive: true, force: true });
  fs.rmSync(backup.path, { recursive: true, force: true });
  w.dbAdmin.databases.delete(site.dbName);
  w.docker.containers.delete(site.containerName);
  return { site: w.db.select().from(sites).where(eq(sites.id, site.id)).get()!, backup };
}

/** A deleted site whose last backup holds other databases of it, bakery_crm by default: row, databases, container and folder gone. */
async function deletedWithExtra(w: TestWorld, extras = ['bakery_crm']) {
  const site = await makeSite(w);
  for (const name of extras) {
    w.db.insert(siteDatabases).values({ siteId: site.id, name, createdAt: Date.now() }).run();
    w.dbAdmin.databases.add(name);
  }
  const backup = await w.core.backup.create(site, 'final', {});
  w.db.delete(sites).where(eq(sites.id, site.id)).run();
  for (const name of [site.dbName, ...extras]) w.dbAdmin.databases.delete(name);
  w.dbAdmin.users.delete(site.dbUser);
  w.docker.containers.delete(site.containerName);
  fs.rmSync(sitePaths(w.config, site.slug).root, { recursive: true, force: true });
  return { site, backup };
}

/** A recovery of `lead` that brings `follower` back with it, queued as Recover sites queues one (services/recovery.ts). */
function queueTogether(w: TestWorld, targetId: number, lead: { site: SiteRow; backupId: number; destinationId: number }, follower: { site: SiteRow; backupId: number; destinationId: number }) {
  const leader = w.worker.enqueue(
    'site.recover',
    { siteId: lead.site.id, backupId: lead.backupId, destinationId: lead.destinationId, targetServerId: targetId, asNew: false, together: [follower.site.id] },
    { id: lead.site.id, slug: lead.site.slug },
    { serverId: targetId },
  );
  const waiting = w.worker.enqueue(
    'site.recover',
    { siteId: follower.site.id, backupId: follower.backupId, destinationId: follower.destinationId, targetServerId: targetId, asNew: false, together: [lead.site.id], recoveredBy: leader.id },
    { id: follower.site.id, slug: follower.site.slug },
    { serverId: targetId },
  );
  return { leader, waiting };
}

describe('recovery', () => {
  it('brings a site back on another server from its offsite copy when its own does not answer', async () => {
    const dns = new FakeDnsProvider();
    dns.zones = ['dev.example.test'];
    const w = await makeWorld({ exec: hostExec, dnsProvider: dns });
    const s2 = w.addSshServer('s2', { real: true, publicIp: '203.0.113.20' });
    const { site, backup, destinationId, lost } = await siteOnLostServer(w, s2);

    const report = await siteRecoveryReport(w.core, site);
    expect(report.state).toBe('unreachable');
    expect(report.refusal).toBeNull();
    expect(report.targets.map((t) => t.id)).toEqual([1, s2.id]);
    expect(report.backups[0]).toMatchObject({ id: backup.id, copies: [{ destinationId }] });

    const job = await queueSiteRecovery(w.core, site, { backupId: backup.id, targetServerId: s2.id });
    expect(job.serverId).toBe(s2.id);
    expect(job.auxServerId).toBeNull();
    const done = await runJob(w, job.id);
    expect(done.error).toBeNull();
    expect(done.status).toBe('succeeded');

    const fresh = w.db.select().from(sites).where(eq(sites.id, site.id)).get()!;
    expect(fresh.serverId).toBe(s2.id);
    expect(fresh.status).toBe('running');
    expect(fs.existsSync(path.join(s2.root!, 'sites', site.slug, 'wordpress', 'wp-config.php'))).toBe(true);
    expect(s2.dbAdmin.databases.has(site.dbName)).toBe(true);
    expect(s2.dbAdmin.users.get(site.dbUser)).toBe(site.dbPassword);
    expect(s2.docker.containers.get(site.containerName)).toBe('running');
    // The backup came down onto the target, and is a local backup there now.
    const fetched = w.db.select().from(backups).where(eq(backups.id, backup.id)).get()!;
    expect(fetched).toMatchObject({ serverId: s2.id, filesPresent: 1 });
    // The lost server is owed its handover.
    const cleanup = w.db.select().from(moveCleanups).all();
    expect(cleanup).toHaveLength(1);
    expect(cleanup[0]).toMatchObject({ sourceServerId: lost.id, targetServerId: s2.id, status: 'pending', handover: 'pending' });
    expect(dns.records.get(site.devHostname!)).toBe('203.0.113.20');
    expect(await logOf(w, job.id)).toContain('"lost" does not answer');
  });

  it("stops before it changes anything when the backup's manifest.json can't be read", async () => {
    const w = await makeWorld({ exec: hostExec });
    const s2 = w.addSshServer('s2', { real: true, publicIp: '203.0.113.20' });
    const { site, backup, destinationId, lost } = await siteOnLostServer(w, s2);
    w.db.insert(siteDatabases).values({ siteId: site.id, name: 'shop_orders', createdBy: 'boss', createdAt: Date.now() }).run();
    // Fetched whole, its checksums pass: none covers manifest.json, which only reading it can judge.
    const original = s2.docker.runEphemeral.bind(s2.docker);
    s2.docker.runEphemeral = async (opts) => {
      const res = await original(opts);
      if (opts.cmd.join(' ').includes('rclone copy DEST:')) {
        const into = path.join(s2.root!, path.relative(w.config.srvRoot, opts.binds![0]!.split(':')[0]!));
        fs.writeFileSync(path.join(into, 'manifest.json'), '{"slug": "bakery",');
      }
      return res;
    };
    const job = await queueSiteRecovery(w.core, site, { backupId: backup.id, destinationId, targetServerId: s2.id });
    const done = await runJob(w, job.id);
    expect(done.status).toBe('failed');
    expect(done.error).toContain(`Backup #${backup.id}'s manifest.json can't be read, so what the backup holds can't be told`);
    expect(w.db.select().from(sites).where(eq(sites.id, site.id)).get()!.serverId).toBe(lost.id);
    expect(w.db.select().from(siteDatabases).where(eq(siteDatabases.siteId, site.id)).all().map((d) => d.name)).toEqual(['shop_orders']);
    expect(s2.docker.containers.has(site.containerName)).toBe(false);
  });

  it('stops the old copy once the lost server answers again, and keeps it a day from then', async () => {
    const w = await makeWorld({ exec: hostExec });
    const s2 = w.addSshServer('s2', { real: true, publicIp: '203.0.113.20' });
    const { site, backup, lost, exec } = await siteOnLostServer(w, s2);
    lost.docker.containers.set(site.containerName, 'running');
    const recovered = await queueSiteRecovery(w.core, site, { backupId: backup.id, targetServerId: s2.id });
    expect((await runJob(w, recovered.id)).status).toBe('succeeded');

    // Too early for the nightly finalize, and for Check now: the old copy is not even stopped.
    w.db.update(moveCleanups).set({ createdAt: Date.now() - 48 * 3600_000 }).run();
    const resolvers = { resolve4: async () => ['203.0.113.20'], resolve6: async () => [] as string[] };
    expect(await autoFinalizeMoves(w.core, w.worker, w.core.log, resolvers)).toBe(0);
    expect((await checkMove(w.db.select().from(moveCleanups).get()!, resolvers)).ready).toBe(false);

    exec.down = false;
    w.servers.markReachable(lost.id);
    const handover = w.db.select().from(jobs).where(eq(jobs.type, 'site.recoverHandover')).get()!;
    expect(handover.serverId).toBe(lost.id);
    expect((await runJob(w, handover.id)).status).toBe('succeeded');
    expect(lost.docker.containers.has(site.containerName)).toBe(false);
    const proxyFile = path.join(w.config.srvRoot, 'traefik', 'dynamic', `move-${site.slug}.yml`);
    expect(fs.readFileSync(proxyFile, 'utf8')).toContain('203.0.113.20');
    const cleanup = w.db.select().from(moveCleanups).get()!;
    expect(cleanup.handover).toBe('done');
    expect(cleanup.handedOverAt).not.toBeNull();

    // The day counts from the handover, not from the recovery two days ago.
    expect(await checkMove(cleanup, resolvers)).toMatchObject({ ready: false, dueAt: cleanup.handedOverAt! + 24 * 3600_000 });
    expect(await autoFinalizeMoves(w.core, w.worker, w.core.log, resolvers)).toBe(0);
    w.db.update(moveCleanups).set({ handedOverAt: Date.now() - 25 * 3600_000 }).run();
    expect(await autoFinalizeMoves(w.core, w.worker, w.core.log, resolvers)).toBe(1);
  });

  it('leaves the handover owed when the forwarding cannot be written there, and queues it again', async () => {
    const w = await makeWorld({ exec: hostExec });
    const s2 = w.addSshServer('s2', { real: true, publicIp: '203.0.113.20' });
    const { site, backup, lost, exec } = await siteOnLostServer(w, s2);
    const recovered = await queueSiteRecovery(w.core, site, { backupId: backup.id, targetServerId: s2.id });
    expect((await runJob(w, recovered.id)).status).toBe('succeeded');

    // Its disk is full when it answers again.
    const writeFile = lost.files.writeFile.bind(lost.files);
    lost.files.writeFile = async (file: string, ...rest: unknown[]) => {
      if (file.endsWith(`move-${site.slug}.yml`)) throw new Error('No space left on device');
      return (writeFile as (...a: unknown[]) => Promise<void>)(file, ...rest);
    };
    exec.down = false;
    w.servers.markReachable(lost.id);
    const first = w.db.select().from(jobs).where(eq(jobs.type, 'site.recoverHandover')).get()!;
    const failed = await runJob(w, first.id);
    expect(failed.status).toBe('failed');
    expect(failed.error).toContain(`Could not write the forwarding config on "lost": No space left on device`);
    expect(w.db.select().from(moveCleanups).get()!.handover).toBe('pending');

    // The next start, or the night, queues it again; with room on the disk it is done.
    lost.files.writeFile = writeFile;
    const { queueDueHandovers } = await import('../../src/jobs/handlers/recover.js');
    expect(await queueDueHandovers(w.core)).toBe(1);
    const again = w.db.select().from(jobs).where(and(eq(jobs.type, 'site.recoverHandover'), eq(jobs.status, 'queued'))).get()!;
    expect((await runJob(w, again.id)).status).toBe('succeeded');
    expect(w.db.select().from(moveCleanups).get()!.handover).toBe('done');
  });

  it("recovers nothing from a server that answers but refuses the panel's SSH key", async () => {
    const w = await makeWorld({ exec: hostExec });
    const s2 = w.addSshServer('s2', { real: true, publicIp: '203.0.113.20' });
    const { site, backup, lost, exec } = await siteOnLostServer(w, s2);
    // A panel installed again, whose new key the server does not know yet.
    exec.error = 'Server "lost" (#2) is unreachable over SSH: All configured authentication methods failed';
    const refusal = `"lost" answers, but refuses the panel's SSH key, so its sites most likely still run there. Add the panel's key there instead, as its page shows.`;

    expect((await siteRecoveryReport(w.core, site)).refusal).toBe(refusal);
    expect((await serverRecoveryReport(w.core, lost.id)).sites[0]!.refusal).toBe(refusal);
    await expect(queueSiteRecovery(w.core, site, { backupId: backup.id, targetServerId: s2.id })).rejects.toThrow(refusal);
    await expect(queueServerRecovery(w.core, lost.id, { targetServerId: s2.id })).rejects.toThrow(refusal);
    expect(w.db.select().from(jobs).where(eq(jobs.type, 'site.recover')).all()).toEqual([]);

    // Another host key than the one pinned: a reinstall, or another machine at its address. Up either way.
    exec.error =
      'Server "lost" (#2) is unreachable over SSH: Host key for 203.0.113.66 changed (expected SHA256:old, got SHA256:new) - possible MITM or reinstalled server; re-trust it on the Servers page';
    const hostKey = `"lost" answers with another SSH host key than the panel pinned, so its sites may still run there. Check it is the same machine, reinstalled, then forget the pinned key under Edit settings on its page.`;
    expect((await siteRecoveryReport(w.core, site)).refusal).toBe(hostKey);
    await expect(queueServerRecovery(w.core, lost.id, { targetServerId: s2.id })).rejects.toThrow(hostKey);

    // A server that does not answer at all is another matter.
    exec.error = 'connect ETIMEDOUT 203.0.113.66:22';
    expect((await siteRecoveryReport(w.core, site)).refusal).toBeNull();
  });

  it("never picks unasked a backup of a deleted site whose name another site has since", async () => {
    const w = await makeWorld({ exec: hostExec });
    const s2 = w.addSshServer('s2', { real: true, publicIp: '203.0.113.20' });
    const { site, backup, destinationId, lost } = await siteOnLostServer(w, s2);
    // The backup is of the site that had the name before: deleted since, its backups keep the name.
    w.db.update(backups).set({ siteId: null }).where(eq(backups.id, backup.id)).run();

    const report = await siteRecoveryReport(w.core, site);
    expect(report.backups.map((b) => [b.id, b.formerSite])).toEqual([[backup.id, true]]);
    const { jobs: queued, skipped } = await queueServerRecovery(w.core, lost.id, { targetServerId: s2.id });
    expect(queued).toEqual([]);
    expect(skipped).toEqual([{ slug: site.slug, reason: 'It has no complete backup with an offsite copy.' }]);
    // Picked by hand, it goes.
    const job = await queueSiteRecovery(w.core, site, { backupId: backup.id, destinationId, targetServerId: s2.id });
    expect(JSON.parse(job.payload)).toMatchObject({ backupId: backup.id });
  });

  it('brings an app back only with the site whose hostname it routes on, in one job, both or neither', async () => {
    const w = await makeWorld({ exec: hostExec });
    const s2 = w.addSshServer('s2', { real: true, publicIp: '203.0.113.20' });
    const { site, backup, destinationId, lost } = await siteOnLostServer(w, s2);
    const host = site.devHostname!;
    const app = addContainerApp(w, 'shopapp', { serverId: lost.id, status: 'stopped', routes: [{ host, match: 'prefix', path: '/api' }] });
    // Its copy at the destination is gone: the app can't come back.
    const appBackup = w.db
      .insert(backups)
      .values({ siteId: app.id, siteSlug: app.slug, type: 'scheduled', status: 'complete', path: path.join(w.config.paths.backups, 'shopapp', '20261201-030000'), serverId: lost.id, filesPresent: 1, createdAt: Date.now() })
      .returning()
      .get();
    w.db.insert(backupCopies).values({ backupId: appBackup.id, destinationId, status: 'complete', remotePath: 'b/panel.example.com/shopapp', createdAt: Date.now() }).run();

    // Either alone would leave the app's routes on a hostname that leads to another server.
    await expect(queueSiteRecovery(w.core, site, { backupId: backup.id, targetServerId: s2.id })).rejects.toThrow(
      `The container app "shopapp" has routes on ${host}, which belongs to it, and is not on "s2": recover them together with Recover sites, or change those routes first.`,
    );
    await expect(queueSiteRecovery(w.core, app, { backupId: appBackup.id, targetServerId: s2.id })).rejects.toThrow(
      `It has routes on ${host}, which "${site.slug}" holds, and that is not on "s2": recover them together with Recover sites, or take those routes off first.`,
    );
    const alone = await queueServerRecovery(w.core, lost.id, { targetServerId: s2.id, slugs: ['shopapp'] });
    expect(alone.jobs).toEqual([]);
    expect(alone.skipped.map((skip) => skip.slug)).toEqual(['shopapp']);

    // Together: one job brings both, and the app's own job waits on it.
    const both = await queueServerRecovery(w.core, lost.id, { targetServerId: s2.id });
    expect(both.skipped).toEqual([]);
    const [lead, waiting] = both.jobs;
    expect(JSON.parse(lead!.payload)).toMatchObject({ siteId: site.id, together: [app.id] });
    // Its job names the site it waits with: neither starts while a change to either is under way.
    expect(JSON.parse(waiting!.payload)).toMatchObject({ siteId: app.id, recoveredBy: lead!.id, together: [site.id] });
    // The app does not come back, so neither does the site: what was built of it is undone.
    const done = await runJob(w, lead!.id);
    expect(done.status).toBe('failed');
    expect(w.db.select().from(sites).where(eq(sites.id, site.id)).get()!.serverId).toBe(lost.id);
    expect(s2.docker.containers.has(site.containerName)).toBe(false);
    expect(s2.dbAdmin.databases.has(site.dbName)).toBe(false);
    expect(w.db.select().from(moveCleanups).all()).toEqual([]);
    expect(await logOf(w, lead!.id)).toContain(`Nothing of "${site.slug}" is left on "s2"; the site is as it was.`);
    expect(w.db.select().from(jobs).where(eq(jobs.id, waiting!.id)).get()).toMatchObject({
      status: 'failed',
      error: `It comes back only with "${site.slug}", in job #${lead!.id}, which failed. Nothing was changed.`,
    });
  });

  it('cuts over the sites of one recovery together, and ends their jobs with it', async () => {
    const w = await makeWorld({ exec: hostExec });
    const s2 = w.addSshServer('s2', { real: true, publicIp: '203.0.113.20' });
    const first = await siteOnLostServer(w, s2);
    const second = await alsoOnLostServer(w, s2, first.lost.id, first.destinationId, 'Cafe');
    const { leader, waiting } = queueTogether(
      w,
      s2.id,
      { site: first.site, backupId: first.backup.id, destinationId: first.destinationId },
      { site: second.site, backupId: second.backup.id, destinationId: first.destinationId },
    );

    const done = await runJob(w, leader.id);
    expect(done.error).toBeNull();
    for (const site of [first.site, second.site]) {
      expect(w.db.select().from(sites).where(eq(sites.id, site.id)).get()).toMatchObject({ serverId: s2.id, status: 'running' });
      expect(s2.docker.containers.get(site.containerName)).toBe('running');
    }
    expect(w.db.select().from(moveCleanups).all().map((c) => c.siteSlug).sort()).toEqual([first.site.slug, second.site.slug].sort());
    // Its own job ran in that one, its site's steps after the cutover logged there, and ended with them.
    const theirs = w.db.select().from(jobs).where(eq(jobs.id, waiting.id)).get()!;
    expect(theirs.status).toBe('succeeded');
    expect(JSON.parse(theirs.result!)).toMatchObject({ recoveredBy: leader.id, slug: second.site.slug, toServerId: s2.id });
    const log = await logOf(w, waiting.id);
    expect(log).toContain(`"${second.site.slug}" came back on "s2" in job #${leader.id}, with "${first.site.slug}", whose routes it shares.`);
    expect(log).toContain(`"${second.site.slug}" now lives on "s2", as it was in backup #${second.backup.id}.`);
    expect(await logOf(w, leader.id)).toContain(`"${second.site.slug}" lives on "s2" too: its job #${waiting.id} has the steps after its cutover.`);
    expect(JSON.parse(done.result!)).toMatchObject({ slug: first.site.slug, together: [{ slug: second.site.slug, toServerId: s2.id }] });
  });

  it("ends each site's job with how its own steps after the cutover went", async () => {
    const w = await makeWorld({ exec: hostExec });
    const s2 = w.addSshServer('s2', { real: true, publicIp: '203.0.113.20' });
    const first = await siteOnLostServer(w, s2);
    const second = await alsoOnLostServer(w, s2, first.lost.id, first.destinationId, 'Cafe');
    const { leader, waiting } = queueTogether(
      w,
      s2.id,
      { site: first.site, backupId: first.backup.id, destinationId: first.destinationId },
      { site: second.site, backupId: second.backup.id, destinationId: first.destinationId },
    );
    // The disk is full by the time the second site's settings are written there, after its cutover.
    const writeFile = s2.files.writeFile.bind(s2.files);
    s2.files.writeFile = async (file: string, ...rest: unknown[]) => {
      if (file === sitePaths(w.config, second.site.slug).siteJson) throw new Error('No space left on device');
      return (writeFile as (...a: unknown[]) => Promise<void>)(file, ...rest);
    };

    const done = await runJob(w, leader.id);
    expect(done.status).toBe('succeeded');
    expect(await logOf(w, leader.id)).toContain(`"${second.site.slug}" lives on "s2", but a step after its cutover failed, as its job #${waiting.id} says: No space left on device`);
    expect(w.db.select().from(sites).where(eq(sites.id, second.site.id)).get()!.serverId).toBe(s2.id);
    expect(w.db.select().from(jobs).where(eq(jobs.id, waiting.id)).get()).toMatchObject({ status: 'failed', error: 'No space left on device' });
    expect(await logOf(w, waiting.id)).toContain(
      `The recovery itself SUCCEEDED - "${second.site.slug}" lives on "s2" - but a follow-up step (DNS, or the old server) failed. Nothing was rolled back. Check the DNS records above.`,
    );
    expect(JSON.parse(done.result!)).toMatchObject({ together: [{ slug: second.site.slug, error: 'No space left on device' }] });
  });

  it('waits while a site of the group is held for a change made outside the queue, as for its own', async () => {
    const w = await makeWorld({ exec: hostExec });
    const s2 = w.addSshServer('s2', { real: true, publicIp: '203.0.113.20' });
    const first = await siteOnLostServer(w, s2);
    const second = await alsoOnLostServer(w, s2, first.lost.id, first.destinationId, 'Cafe');
    const members = [
      { site: first.site, backupId: first.backup.id, destinationId: first.destinationId },
      { site: second.site, backupId: second.backup.id, destinationId: first.destinationId },
    ] as const;
    const status = (id: number) => w.db.select().from(jobs).where(eq(jobs.id, id)).get()!.status;
    /** Queued while a file save on `held` is under way: neither job has started once the worker had its go. */
    const queuedWhileHeld = async (held: SiteRow) => {
      const release = w.worker.holdSite(held, new Set(['backup.create']));
      const group = queueTogether(w, s2.id, ...members);
      // Queued after them, in a lane of its own: once it ran, the worker has passed them by.
      const after = w.worker.enqueue('demo', { steps: 1, stepMs: 0 });
      w.worker.start();
      try {
        await waitFor(() => status(after.id) === 'succeeded');
      } finally {
        await w.worker.stop();
      }
      expect([status(group.leader.id), status(group.waiting.id)]).toEqual(['queued', 'queued']);
      for (const site of [first.site, second.site]) expect(w.db.select().from(sites).where(eq(sites.id, site.id)).get()!.serverId).toBe(first.lost.id);
      return { ...group, release };
    };

    // The first site's: the other's job does not start before the one that brings it back.
    const before = await queuedWhileHeld(first.site);
    w.worker.cancel(before.leader.id);
    w.worker.cancel(before.waiting.id);
    before.release();

    // The other's: once the save is done, both come back.
    const { leader, waiting, release } = await queuedWhileHeld(second.site);
    release();
    expect((await runJob(w, leader.id)).status).toBe('succeeded');
    expect(status(waiting.id)).toBe('succeeded');
  });

  it('brings none of them back when the job of one was canceled, before the recovery started or while it ran', async () => {
    const w = await makeWorld({ exec: hostExec });
    const s2 = w.addSshServer('s2', { real: true, publicIp: '203.0.113.20' });
    const first = await siteOnLostServer(w, s2);
    const second = await alsoOnLostServer(w, s2, first.lost.id, first.destinationId, 'Cafe');
    const members = [
      { site: first.site, backupId: first.backup.id, destinationId: first.destinationId },
      { site: second.site, backupId: second.backup.id, destinationId: first.destinationId },
    ] as const;
    const untouched = () => {
      for (const site of [first.site, second.site]) {
        expect(w.db.select().from(sites).where(eq(sites.id, site.id)).get()!.serverId).toBe(first.lost.id);
        expect(s2.docker.containers.has(site.containerName)).toBe(false);
      }
      expect(w.db.select().from(moveCleanups).all()).toEqual([]);
    };

    const statusOf = (id: number) => w.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
    const free = () => {
      for (const site of [first.site, second.site]) expect(w.worker.activeSiteJob(site.id)).toBeNull();
    };

    // Canceled before it started, the first site's job or the other's: both end at once, and free their sites.
    for (const which of ['leader', 'waiting'] as const) {
      const before = queueTogether(w, s2.id, ...members);
      const other = which === 'leader' ? before.waiting : before.leader;
      expect(w.worker.cancelsWith(before[which].id).map((job) => job.id)).toEqual([other.id]);
      expect(w.worker.cancel(before[which].id)).toBe('canceled');
      expect(statusOf(other.id).status).toBe('canceled');
      expect(await logOf(w, other.id)).toBe(`Canceled with job #${before[which].id}, which it runs together with.`);
      free();
    }
    untouched();

    // Its job gone some other way before the recovery started: none of them comes back.
    const gone = queueTogether(w, s2.id, ...members);
    w.db.update(jobs).set({ status: 'canceled' }).where(eq(jobs.id, gone.waiting.id)).run();
    const refused = await runJob(w, gone.leader.id);
    expect(refused.error).toBe(
      `"${second.site.slug}" comes back only with "${first.site.slug}", and its job no longer waits for job #${gone.leader.id}: it was canceled, or ran. Nothing was changed.`,
    );
    untouched();

    // Canceled while the other was being built: the cancel is the recovery's, and the site stays the
    // recovery's until what it built there is undone - a file save does not get in meanwhile.
    // Its job runs in the recovery from the start: its page shows it under way, and a cancel of it says Stopping.
    const during = queueTogether(w, s2.id, ...members);
    const start = s2.docker.onStart;
    const seen: { status?: string; asked?: boolean; outcome?: string; stopping?: boolean; hold?: string } = {};
    s2.docker.onStart = (name) => {
      start?.(name);
      if (name !== second.site.containerName || seen.outcome) return;
      seen.status = statusOf(during.waiting.id).status;
      seen.asked = w.worker.cancelRequested(during.waiting.id);
      seen.outcome = w.worker.cancel(during.waiting.id);
      seen.stopping = w.worker.cancelRequested(during.waiting.id);
      try {
        w.worker.holdSite(second.site, new Set(['backup.create']))();
        seen.hold = 'taken';
      } catch (err) {
        seen.hold = (err as Error).message;
      }
    };
    const stopped = await runJob(w, during.leader.id);
    expect(seen).toEqual({
      status: 'running',
      asked: false,
      outcome: 'requested',
      stopping: true,
      hold: expect.stringContaining(`is busy with job #${during.waiting.id} (site.recover)`),
    });
    expect(stopped.status).toBe('canceled');
    expect(statusOf(during.waiting.id)).toMatchObject({ status: 'canceled', error: null });
    const log = await logOf(w, during.waiting.id);
    expect(log).toContain(`It comes back in job #${during.leader.id}, with "${first.site.slug}", whose routes it shares.`);
    expect(log).toContain(`It comes back only with "${first.site.slug}", in job #${during.leader.id}, which was canceled. Nothing was changed.`);
    untouched();

    // Canceled as the last of it is built - a stopped site stopped again there: the cutover is not reached.
    s2.docker.onStart = start;
    w.db.update(sites).set({ status: 'stopped' }).where(eq(sites.id, second.site.id)).run();
    const last = queueTogether(w, s2.id, ...members);
    const stop = s2.docker.stopContainer.bind(s2.docker);
    s2.docker.stopContainer = async (name: string, grace?: number) => {
      if (name === second.site.containerName) w.worker.cancel(last.waiting.id);
      return stop(name, grace);
    };
    expect((await runJob(w, last.leader.id)).status).toBe('canceled');
    expect(await logOf(w, last.leader.id)).toContain('The site was stopped; stopping it again.');
    untouched();
  });

  it('fails, and says what is left, when undoing the recovery does not finish; recovering onto that server again clears it', async () => {
    const w = await makeWorld({ exec: hostExec });
    const s2 = w.addSshServer('s2', { real: true, publicIp: '203.0.113.20' });
    const first = await siteOnLostServer(w, s2);
    const second = await alsoOnLostServer(w, s2, first.lost.id, first.destinationId, 'Cafe');
    const members = [
      { site: first.site, backupId: first.backup.id, destinationId: first.destinationId },
      { site: second.site, backupId: second.backup.id, destinationId: first.destinationId },
    ] as const;
    const { leader, waiting } = queueTogether(w, s2.id, ...members);
    // Canceled as the other is built, and Docker can't remove that one's container then.
    const start = s2.docker.onStart;
    s2.docker.onStart = (name) => {
      start?.(name);
      if (name === second.site.containerName) w.worker.cancel(waiting.id);
    };
    const remove = s2.docker.removeContainer.bind(s2.docker);
    s2.docker.removeContainer = async (name: string, opts?: { volumes?: boolean }) => {
      if (name === second.site.containerName && s2.docker.containers.has(name)) throw new Error('device or resource busy');
      return remove(name, opts);
    };

    const done = await runJob(w, leader.id);
    expect(done).toMatchObject({
      status: 'failed',
      error: `Canceled. Undoing it did not finish: remove container ${second.site.containerName} on "s2". Recover again onto "s2", which clears what is left there first, or remove it by hand.`,
    });
    expect(w.db.select().from(jobs).where(eq(jobs.id, waiting.id)).get()).toMatchObject({
      status: 'failed',
      error: `It comes back only with "${first.site.slug}", in job #${leader.id}, which was canceled, and undoing what that job built on "s2" did not finish: its log says what is left.`,
    });
    const log = await logOf(w, leader.id);
    expect(log).toContain(`Rollback step "remove container ${second.site.containerName} on "s2"" failed: device or resource busy`);
    expect(log).not.toContain('Nothing of');
    expect(s2.docker.containers.has(second.site.containerName)).toBe(true);
    for (const site of [first.site, second.site]) expect(w.db.select().from(sites).where(eq(sites.id, site.id)).get()!.serverId).toBe(first.lost.id);

    // Once Docker can remove it, the recovery again clears it first, and both come back.
    s2.docker.onStart = start;
    s2.docker.removeContainer = remove;
    const again = queueTogether(w, s2.id, ...members);
    expect((await runJob(w, again.leader.id)).status).toBe('succeeded');
    expect(await logOf(w, again.leader.id)).toContain(`Removing leftover container ${second.site.containerName} on "s2"`);
    for (const site of [first.site, second.site]) expect(w.db.select().from(sites).where(eq(sites.id, site.id)).get()!.serverId).toBe(s2.id);
  });

  it("keeps a deleted site that was being made again, marked as failed, when undoing it does not finish", async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const backup = await w.core.backup.create(site, 'final', {});
    w.db.delete(sites).where(eq(sites.id, site.id)).run();
    w.dbAdmin.databases.delete(site.dbName);
    w.dbAdmin.users.delete(site.dbUser);
    w.docker.containers.delete(site.containerName);
    fs.rmSync(sitePaths(w.config, site.slug).root, { recursive: true, force: true });
    let jobId = 0;
    const start = w.docker.onStart;
    w.docker.onStart = (name) => {
      start?.(name);
      if (name === site.containerName) w.worker.cancel(jobId);
    };
    const remove = w.docker.removeContainer.bind(w.docker);
    w.docker.removeContainer = async (name: string, opts?: { volumes?: boolean }) => {
      if (name === site.containerName && w.docker.containers.has(name)) throw new Error('device or resource busy');
      return remove(name, opts);
    };

    jobId = (await queueDeletedSiteRestore(w.core, backup.id, 1)).id;
    const done = await runJob(w, jobId);
    expect(done).toMatchObject({
      status: 'failed',
      error: `Canceled. Undoing it did not finish: remove container ${site.containerName} on "local". "${site.slug}" stays, marked as failed: delete it, which removes what is left of it, then restore its backup again.`,
    });
    // Delete takes it, as it takes a site whose making failed half-way.
    expect(w.db.select().from(sites).where(eq(sites.slug, site.slug)).get()).toMatchObject({ status: 'error', serverId: 1 });
  });

  it("ends the other sites' jobs as failed, not canceled, when the recovery runs out of time", async () => {
    const w = await makeWorld({ exec: hostExec });
    const s2 = w.addSshServer('s2', { real: true, publicIp: '203.0.113.20' });
    const first = await siteOnLostServer(w, s2);
    const second = await alsoOnLostServer(w, s2, first.lost.id, first.destinationId, 'Cafe');
    const entry = getRegistry()['site.recover']!;
    const deadline = entry.timeoutMs;
    entry.timeoutMs = 50;
    try {
      const { leader, waiting } = queueTogether(
        w,
        s2.id,
        { site: first.site, backupId: first.backup.id, destinationId: first.destinationId },
        { site: second.site, backupId: second.backup.id, destinationId: first.destinationId },
      );
      expect((await runJob(w, leader.id)).error).toMatch(/^Job timed out after/);
      // Asked to stop then, it undoes what it built, and ends the other's job as it ended.
      const theirs = () => w.db.select().from(jobs).where(eq(jobs.id, waiting.id)).get()!;
      await waitFor(() => theirs().status !== 'running', 60_000);
      expect(theirs()).toMatchObject({ status: 'failed', error: `It comes back only with "${first.site.slug}", in job #${leader.id}, which failed. Nothing was changed.` });
      expect(await logOf(w, leader.id)).toMatch(/Recovery failed: Job timed out after/);
    } finally {
      entry.timeoutMs = deadline;
    }
  });

  it('names on the job page the jobs a cancel ends with it', async () => {
    const w = await makeWorld({ exec: hostExec });
    const s2 = w.addSshServer('s2', { real: true, publicIp: '203.0.113.20' });
    const first = await siteOnLostServer(w, s2);
    const second = await alsoOnLostServer(w, s2, first.lost.id, first.destinationId, 'Cafe');
    const { leader, waiting } = queueTogether(
      w,
      s2.id,
      { site: first.site, backupId: first.backup.id, destinationId: first.destinationId },
      { site: second.site, backupId: second.backup.id, destinationId: first.destinationId },
    );
    const { app } = await makeApp(w);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'correct-horse-battery' } });
    const c = login.cookies.find((x) => x.name === 'panel.sid')!;
    const headers = { cookie: `${c.name}=${c.value}`, 'x-csrf': '1' };
    const page = async (id: number) => (await app.inject({ method: 'GET', url: `/api/jobs/${id}`, headers })).json().job;
    try {
      expect((await page(leader.id)).cancelsWith).toEqual([{ id: waiting.id, siteSlug: second.site.slug }]);
      expect((await page(waiting.id)).cancelsWith).toEqual([{ id: leader.id, siteSlug: first.site.slug }]);
      expect((await app.inject({ method: 'POST', url: `/api/jobs/${waiting.id}/cancel`, headers })).statusCode).toBe(200);
      const after = await page(leader.id);
      expect(after.status).toBe('canceled');
      expect(after).not.toHaveProperty('cancelsWith');
    } finally {
      await app.close();
    }
  });

  it("ends the other sites' jobs when the recovery stops before it starts, its target removed meanwhile", async () => {
    const w = await makeWorld({ exec: hostExec });
    const s2 = w.addSshServer('s2', { real: true, publicIp: '203.0.113.20' });
    const first = await siteOnLostServer(w, s2);
    const second = await alsoOnLostServer(w, s2, first.lost.id, first.destinationId, 'Cafe');
    const { leader, waiting } = queueTogether(
      w,
      s2.id,
      { site: first.site, backupId: first.backup.id, destinationId: first.destinationId },
      { site: second.site, backupId: second.backup.id, destinationId: first.destinationId },
    );
    // Nothing is on it yet, so the API lets it go while the group waits.
    const { app } = await makeApp(w);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'correct-horse-battery' } });
    const c = login.cookies.find((x) => x.name === 'panel.sid')!;
    try {
      const removed = await app.inject({ method: 'DELETE', url: `/api/servers/${s2.id}`, headers: { cookie: `${c.name}=${c.value}`, 'x-csrf': '1' } });
      expect(removed.statusCode).toBe(200);
    } finally {
      await app.close();
    }

    expect(await runJob(w, leader.id)).toMatchObject({ status: 'failed', error: `Server #${s2.id} not found` });
    expect(w.db.select().from(jobs).where(eq(jobs.id, waiting.id)).get()).toMatchObject({
      status: 'failed',
      error: `It comes back only with "${first.site.slug}", in job #${leader.id}, which failed. Nothing was changed.`,
    });
    expect(w.worker.activeSiteJob(second.site.id)).toBeNull();
  });

  it('ends, when it is canceled, the job of a linked site that nothing runs any more', async () => {
    const w = await makeWorld({ exec: hostExec });
    const s2 = w.addSshServer('s2', { real: true, publicIp: '203.0.113.20' });
    const first = await siteOnLostServer(w, s2);
    const second = await alsoOnLostServer(w, s2, first.lost.id, first.destinationId, 'Cafe');
    const { leader, waiting } = queueTogether(
      w,
      s2.id,
      { site: first.site, backupId: first.backup.id, destinationId: first.destinationId },
      { site: second.site, backupId: second.backup.id, destinationId: first.destinationId },
    );
    // Left behind: the recovery that took it over ended without ending it.
    w.db.update(jobs).set({ status: 'failed', error: 'gone' }).where(eq(jobs.id, leader.id)).run();
    w.db.update(jobs).set({ status: 'running', startedAt: Date.now() }).where(eq(jobs.id, waiting.id)).run();

    expect(w.worker.cancel(waiting.id)).toBe('canceled');
    expect(w.db.select().from(jobs).where(eq(jobs.id, waiting.id)).get()!.status).toBe('canceled');
    expect(await logOf(w, waiting.id)).toBe('Canceled: nothing ran it any more.');
    expect(w.worker.activeSiteJob(second.site.id)).toBeNull();
  });

  it("keeps a database that survives the undoing of a deleted site made again as its own, so that deleting the site removes it", async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    w.db.insert(siteDatabases).values({ siteId: site.id, name: 'bakery_crm', createdAt: Date.now() }).run();
    w.dbAdmin.databases.add('bakery_crm');
    const backup = await w.core.backup.create(site, 'final', {});
    // Deleted, its other database with it.
    w.db.delete(sites).where(eq(sites.id, site.id)).run();
    for (const name of [site.dbName, 'bakery_crm']) w.dbAdmin.databases.delete(name);
    w.dbAdmin.users.delete(site.dbUser);
    w.docker.containers.delete(site.containerName);
    fs.rmSync(sitePaths(w.config, site.slug).root, { recursive: true, force: true });
    // Canceled once it is built, and its other database can't be dropped then.
    let jobId = 0;
    const start = w.docker.onStart;
    w.docker.onStart = (name) => {
      start?.(name);
      if (name === site.containerName) w.worker.cancel(jobId);
    };
    const drop = w.dbAdmin.dropDb.bind(w.dbAdmin);
    let stuck = true;
    w.dbAdmin.dropDb = async (name: string) => {
      if (stuck && name === 'bakery_crm') throw new Error('Lock wait timeout exceeded');
      return drop(name);
    };

    jobId = (await queueDeletedSiteRestore(w.core, backup.id, 1)).id;
    const done = await runJob(w, jobId);
    expect(done.status).toBe('failed');
    expect(done.error).toContain('Undoing it did not finish: drop database bakery_crm on "local".');
    const kept = w.db.select().from(sites).where(eq(sites.slug, site.slug)).get()!;
    expect(kept.status).toBe('error');
    expect(w.db.select().from(siteDatabases).where(eq(siteDatabases.name, 'bakery_crm')).get()!.siteId).toBe(kept.id);

    // As the error says: delete the site, which removes what is left of it, then restore its backup again.
    stuck = false;
    w.docker.onStart = start;
    expect((await runJob(w, w.deps.sites.delete(site.slug, false).id)).status).toBe('succeeded');
    expect(w.dbAdmin.databases.has('bakery_crm')).toBe(false);
    expect((await runJob(w, (await queueDeletedSiteRestore(w.core, backup.id, 1)).id)).status).toBe('succeeded');
    expect(w.dbAdmin.databases.has('bakery_crm')).toBe(true);
  });

  it('drops with the rest a database it made part-way, whose create failed and was not undone, so the next restore works', async () => {
    const w = await makeWorld({ exec: hostExec });
    const { site, backup } = await deletedWithExtra(w);
    // Made, then the connection goes before its grant, and its own drop with it: the adapter says so.
    const create = w.dbAdmin.createExtraDb.bind(w.dbAdmin);
    let partly = true;
    w.dbAdmin.createExtraDb = async (name: string, user: string) => {
      if (name !== 'bakery_crm' || !partly) return create(name, user);
      partly = false;
      w.dbAdmin.databases.add(name);
      throw new ExtraDbLeftError(name, new Error('Lost connection to MySQL server during query'));
    };

    const first = await runJob(w, (await queueDeletedSiteRestore(w.core, backup.id, 1)).id);
    expect(first).toMatchObject({ status: 'failed', error: 'Lost connection to MySQL server during query' });
    expect(await logOf(w, first.id)).toContain(`Nothing of "${site.slug}" is left on "local"; its backups are as they were.`);
    expect(w.dbAdmin.databases.has('bakery_crm')).toBe(false);
    expect((await runJob(w, (await queueDeletedSiteRestore(w.core, backup.id, 1)).id)).status).toBe('succeeded');
  });

  it("never makes a database it did not make the site's own: one that took the name meanwhile stays someone else's", async () => {
    const w = await makeWorld({ exec: hostExec });
    const { site, backup } = await deletedWithExtra(w);
    // Another database takes the name as the restore gets to it, on a server that answers in German...
    const create = w.dbAdmin.createExtraDb.bind(w.dbAdmin);
    w.dbAdmin.createExtraDb = async (name: string, user: string) => {
      if (name !== 'bakery_crm') return create(name, user);
      w.dbAdmin.databases.add(name);
      throw new Error("Kann Datenbank 'bakery_crm' nicht erzeugen. Datenbank existiert");
    };
    // ...and the undoing does not finish, so the site stays, to be deleted.
    const dropSite = w.dbAdmin.dropSiteDb.bind(w.dbAdmin);
    let stuck = true;
    w.dbAdmin.dropSiteDb = async (dbName: string, dbUser: string) => {
      if (stuck && w.dbAdmin.databases.has(dbName)) throw new Error('Lock wait timeout exceeded');
      return dropSite(dbName, dbUser);
    };

    const done = await runJob(w, (await queueDeletedSiteRestore(w.core, backup.id, 1)).id);
    expect(done.status).toBe('failed');
    expect(done.error).toContain(`Undoing it did not finish: drop database ${site.dbName} on "local".`);
    expect(w.db.select().from(sites).where(eq(sites.slug, site.slug)).get()!.status).toBe('error');
    expect(w.dbAdmin.databases.has('bakery_crm')).toBe(true);
    expect(w.db.select().from(siteDatabases).where(eq(siteDatabases.name, 'bakery_crm')).get()).toBeUndefined();
    // Deleting the site leaves it alone.
    stuck = false;
    expect((await runJob(w, w.deps.sites.delete(site.slug, false).id)).status).toBe('succeeded');
    expect(w.dbAdmin.databases.has('bakery_crm')).toBe(true);
  });

  it("lets a name it did not make go even when its undoing can't read the server's databases", async () => {
    const w = await makeWorld({ exec: hostExec });
    const { site, backup } = await deletedWithExtra(w, ['bakery_crm', 'bakery_shop']);
    // The first is made; another database takes the second name as the restore gets to it...
    const create = w.dbAdmin.createExtraDb.bind(w.dbAdmin);
    let taken = false;
    w.dbAdmin.createExtraDb = async (name: string, user: string) => {
      if (name !== 'bakery_shop') return create(name, user);
      taken = true;
      w.dbAdmin.databases.add(name);
      throw new Error("Can't create database 'bakery_shop'; database exists");
    };
    // ...and the list of the server's databases can't be read while it is undone.
    const inventory = w.dbAdmin.inventory.bind(w.dbAdmin);
    let blind = true;
    w.dbAdmin.inventory = async () => {
      if (taken && blind) throw new Error('Too many connections');
      return inventory();
    };

    const done = await runJob(w, (await queueDeletedSiteRestore(w.core, backup.id, 1)).id);
    expect(done.status).toBe('failed');
    expect(done.error).toContain('Undoing it did not finish: forget the databases reserved for the recovery.');
    expect(w.db.select().from(siteDatabases).where(eq(siteDatabases.name, 'bakery_shop')).get()).toBeUndefined();
    // As the error says: deleting the site removes what is its own, and leaves the other database alone.
    blind = false;
    expect((await runJob(w, w.deps.sites.delete(site.slug, false).id)).status).toBe('succeeded');
    expect(w.dbAdmin.databases.has('bakery_shop')).toBe(true);
  });

  it("leaves alone a database user of a deleted site's name that is there again: someone's login", async () => {
    const w = await makeWorld({ exec: hostExec });
    const { site, backup } = await deletedWithExtra(w, []);
    w.dbAdmin.users.set(site.dbUser, 'someone-elses');

    const done = await runJob(w, (await queueDeletedSiteRestore(w.core, backup.id, 1)).id);
    expect(done).toMatchObject({
      status: 'failed',
      error: `A database user called ${site.dbUser} is on "local" and no site uses it. Remove it there, then try again. Nothing was changed.`,
    });
    expect(w.dbAdmin.users.get(site.dbUser)).toBe('someone-elses');
    expect(w.db.select().from(sites).where(eq(sites.slug, site.slug)).get()).toBeUndefined();
  });

  it("takes the names of a backup's other databases all at once: one taken by another site meanwhile leaves none behind", async () => {
    const w = await makeWorld({ exec: hostExec });
    const s2 = w.addSshServer('s2', { real: true, publicIp: '203.0.113.20' });
    const { site, backup } = await siteOnLostServer(w, s2, ['bakery_crm', 'bakery_shop']);
    // Gone from the site since its backup: the recovery brings them back as its own.
    w.db.delete(siteDatabases).where(eq(siteDatabases.siteId, site.id)).run();
    // The second name goes to another site as the recovery takes them.
    const reserve = w.core.databases.reserve.bind(w.core.databases);
    w.core.databases.reserve = (siteId: number, name: string, by: string | null) => (name === 'bakery_shop' ? null : reserve(siteId, name, by));

    const done = await runJob(w, (await queueSiteRecovery(w.core, site, { backupId: backup.id, targetServerId: s2.id })).id);
    expect(done.error).toBe("The backup's database bakery_shop is another site's now. Nothing was changed.");
    expect(w.core.databases.extraNames(site.id)).toEqual([]);
  });

  it('can be canceled until the sites are cut over, and says what that does; after, a cancel is refused, saying why', async () => {
    const w = await makeWorld({ exec: hostExec });
    const s2 = w.addSshServer('s2', { real: true, publicIp: '203.0.113.20' });
    const first = await siteOnLostServer(w, s2);
    const second = await alsoOnLostServer(w, s2, first.lost.id, first.destinationId, 'Cafe');
    const { leader, waiting } = queueTogether(
      w,
      s2.id,
      { site: first.site, backupId: first.backup.id, destinationId: first.destinationId },
      { site: second.site, backupId: second.backup.id, destinationId: first.destinationId },
    );
    const { app } = await makeApp(w);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'correct-horse-battery' } });
    const c = login.cookies.find((x) => x.name === 'panel.sid')!;
    const headers = { cookie: `${c.name}=${c.value}`, 'x-csrf': '1' };
    const closed = 'The sites are on "s2" now: the rest of the recovery finishes on its own.';

    const before: { note?: string | null } = {};
    const start = s2.docker.onStart;
    s2.docker.onStart = (name) => {
      start?.(name);
      if (name === second.site.containerName) before.note = w.worker.cancelInfo(waiting.id).note;
    };
    const after: { outcomes?: string[]; refused?: { status: number; message: string }; page?: Record<string, unknown> } = {};
    const writeFile = s2.files.writeFile.bind(s2.files);
    s2.files.writeFile = async (file: string, ...rest: unknown[]) => {
      const cutOver = w.db.select().from(sites).where(eq(sites.id, first.site.id)).get()!.serverId === s2.id;
      if (cutOver && !after.outcomes && file === sitePaths(w.config, first.site.slug).siteJson) {
        after.outcomes = [w.worker.cancel(waiting.id), w.worker.cancel(leader.id)];
        const refused = await app.inject({ method: 'POST', url: `/api/jobs/${waiting.id}/cancel`, headers });
        after.refused = { status: refused.statusCode, message: refused.json().error.message };
        after.page = (await app.inject({ method: 'GET', url: `/api/jobs/${waiting.id}`, headers })).json().job;
      }
      return (writeFile as (...a: unknown[]) => Promise<void>)(file, ...rest);
    };
    try {
      expect((await runJob(w, leader.id)).status).toBe('succeeded');
    } finally {
      await app.close();
    }
    expect(before.note).toBe('It stops at its next safe step, and removes what it built on "s2".');
    expect(after.outcomes).toEqual(['not_cancelable', 'not_cancelable']);
    expect(after.refused).toEqual({ status: 409, message: closed });
    expect(after.page).toMatchObject({ status: 'running', cancelRequested: false, cancelClosed: closed });
    expect(w.db.select().from(jobs).where(eq(jobs.id, waiting.id)).get()!.status).toBe('succeeded');
  });

  it('says which recoveries it queued: a site that gained a job meanwhile is left out, and a group not queued whole is none', async () => {
    const w = await makeWorld({ exec: hostExec });
    const s2 = w.addSshServer('s2', { real: true, publicIp: '203.0.113.20' });
    const first = await siteOnLostServer(w, s2);
    const second = await alsoOnLostServer(w, s2, first.lost.id, first.destinationId, 'Cafe');
    // A job of its own on the second site, started while the first was looked at.
    const busy = w.worker.enqueue('demo', { steps: 1 });
    const activeSiteJob = w.worker.activeSiteJob.bind(w.worker);
    let asked = 0;
    w.worker.activeSiteJob = (siteId: number) => (siteId === second.site.id && ++asked >= 2 ? busy : activeSiteJob(siteId));
    const res = await queueServerRecovery(w.core, first.lost.id, { targetServerId: s2.id });
    expect(res.jobs.map((job) => job.siteSlug)).toEqual([first.site.slug]);
    expect(res.skipped).toHaveLength(1);
    expect(res.skipped[0]!.slug).toBe(second.site.slug);
    expect(res.skipped[0]!.reason).toMatch(new RegExp(`^Job #${busy.id} \\(.+\\) is on it\\. Wait for it, or cancel it under Jobs\\.$`));
    w.worker.activeSiteJob = activeSiteJob;
    w.db.delete(jobs).run();

    // An app and the site it routes on, whose second job can't be queued: the first is taken back.
    const app = addContainerApp(w, 'shopapp', { serverId: first.lost.id, status: 'stopped', routes: [{ host: first.site.devHostname!, match: 'prefix', path: '/api' }] });
    const appBackup = w.db
      .insert(backups)
      .values({ siteId: app.id, siteSlug: app.slug, type: 'scheduled', status: 'complete', path: path.join(w.config.paths.backups, 'shopapp', '20261201-030000'), serverId: first.lost.id, filesPresent: 1, createdAt: Date.now() })
      .returning()
      .get();
    w.db.insert(backupCopies).values({ backupId: appBackup.id, destinationId: first.destinationId, status: 'complete', remotePath: 'b/panel.example.com/shopapp', createdAt: Date.now() }).run();
    const enqueue = w.worker.enqueue.bind(w.worker);
    w.worker.enqueue = ((type, payload, site, opts) => {
      if (site?.id === app.id) throw jobConflict('Site "shopapp" already has an active job');
      return enqueue(type, payload, site, opts);
    }) as typeof w.worker.enqueue;
    const group = await queueServerRecovery(w.core, first.lost.id, { targetServerId: s2.id, slugs: [first.site.slug, 'shopapp'] });
    expect(group.jobs).toEqual([]);
    expect(group.skipped.map((skip) => [skip.slug, skip.reason])).toEqual([
      [first.site.slug, 'Site "shopapp" already has an active job'],
      ['shopapp', 'Site "shopapp" already has an active job'],
    ]);
    expect(w.db.select().from(jobs).where(eq(jobs.type, 'site.recover')).all().map((job) => job.status)).toEqual(['canceled']);
  });

  it('refuses a site that is still on its server, and one whose server answers', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const report = await siteRecoveryReport(w.core, site);
    expect(report.state).toBe('present');
    expect(report.refusal).toMatch(/still on "local".*Change server, or Restore/);
    const backup = await w.core.backup.create(site, 'manual', {});
    await expect(queueSiteRecovery(w.core, site, { backupId: backup.id, targetServerId: 1 })).rejects.toThrow(/still on/);
  });

  it('brings a site back on its own server once it is gone from there, setting aside what was left', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const backup = await w.core.backup.create(site, 'manual', {});
    // A reinstalled server: no database, no container, and a WordPress folder a recreate seeded.
    w.dbAdmin.databases.delete(site.dbName);
    w.docker.containers.delete(site.containerName);
    const p = sitePaths(w.config, site.slug);
    fs.writeFileSync(path.join(p.wordpress, 'left-behind.txt'), 'was here');

    const report = await siteRecoveryReport(w.core, site);
    expect(report.state).toBe('missing');
    expect(report.targets[0]!.id).toBe(1);
    const job = await queueSiteRecovery(w.core, site, { backupId: backup.id, targetServerId: 1 });
    const done = await runJob(w, job.id);
    expect(done.error).toBeNull();
    expect(w.dbAdmin.databases.has(site.dbName)).toBe(true);
    expect(w.docker.containers.get(site.containerName)).toBe('running');
    // What was there is kept whole for a day beside the site, as <slug>.pre-recover-<time>.
    const kept = fs.readdirSync(w.config.paths.sites).find((e) => e.startsWith(`${site.slug}.pre-recover-`))!;
    expect(fs.readFileSync(path.join(w.config.paths.sites, kept, 'wordpress', 'left-behind.txt'), 'utf8')).toBe('was here');
    // Gone a day later, by the time in its name: the rename kept the folder's old mtime.
    await w.core.backup.gcSafetyCopies();
    expect(fs.existsSync(path.join(w.config.paths.sites, kept))).toBe(true);
    const old = kept.replace(/\d{8}-\d{6}$/, '20200101-000000');
    fs.renameSync(path.join(w.config.paths.sites, kept), path.join(w.config.paths.sites, old));
    await w.core.backup.gcSafetyCopies();
    expect(fs.existsSync(path.join(w.config.paths.sites, old))).toBe(false);
    expect(w.db.select().from(moveCleanups).all()).toHaveLength(0);
  });

  it('puts the set-aside folder back when the recovery fails, and changes nothing else', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const backup = await w.core.backup.create(site, 'manual', {});
    w.dbAdmin.databases.delete(site.dbName);
    w.docker.containers.delete(site.containerName);
    const p = sitePaths(w.config, site.slug);
    fs.writeFileSync(path.join(p.wordpress, 'left-behind.txt'), 'was here');
    const create = w.docker.createSiteContainer.bind(w.docker);
    w.docker.createSiteContainer = async (spec) => {
      if (spec.name === site.containerName) throw new Error('no space left on device');
      return create(spec);
    };

    const job = await queueSiteRecovery(w.core, site, { backupId: backup.id, targetServerId: 1 });
    const done = await runJob(w, job.id);
    expect(done.status).toBe('failed');
    expect(fs.readFileSync(path.join(p.wordpress, 'left-behind.txt'), 'utf8')).toBe('was here');
    expect(w.dbAdmin.databases.has(site.dbName)).toBe(false);
    expect(w.db.select().from(sites).where(eq(sites.id, site.id)).get()!.serverId).toBe(1);
  });

  it('deletes a site whose server does not answer, and removes its copy once it does', async () => {
    const w = await makeWorld({ exec: hostExec });
    const s2 = w.addSshServer('s2', { real: true });
    const { site, lost, exec } = await siteOnLostServer(w, s2);
    lost.dbAdmin.databases.add(site.dbName);
    lost.docker.containers.set(site.containerName, 'running');

    expect(() => w.deps.sites.delete(site.slug, true)).toThrow(/no final backup can be taken/);
    const job = w.deps.sites.delete(site.slug, false);
    expect((await runJob(w, job.id)).status).toBe('succeeded');
    expect(w.db.select().from(sites).where(eq(sites.slug, site.slug)).get()).toBeUndefined();
    const cleanup = w.db.select().from(moveCleanups).get()!;
    expect(cleanup).toMatchObject({ sourceServerId: lost.id, targetServerId: 0, handover: 'pending', status: 'pending' });

    exec.down = false;
    w.servers.markReachable(lost.id);
    const handover = w.db.select().from(jobs).where(eq(jobs.type, 'site.recoverHandover')).get()!;
    expect((await runJob(w, handover.id)).status).toBe('succeeded');
    expect(lost.docker.containers.has(site.containerName)).toBe(false);
    expect(lost.dbAdmin.databases.has(site.dbName)).toBe(false);
    expect(w.db.select().from(moveCleanups).get()!.status).toBe('done');
  });

  it('recovers every site of a lost server in one go, and switches what it kept for sites hosted elsewhere', async () => {
    const w = await makeWorld({ exec: hostExec });
    const s2 = w.addSshServer('s2', { real: true, publicIp: '203.0.113.20' });
    const { site, lost } = await siteOnLostServer(w, s2);
    // A site hosted elsewhere whose backups the lost server kept.
    const { site: shop } = await externalWorld({ world: w });
    w.db.update(sites).set({ serverId: lost.id }).where(eq(sites.id, shop.id)).run();

    const report = await serverRecoveryReport(w.core, lost.id);
    expect(report.server.answers).toBe(false);
    expect(report.sites.map((r) => [r.slug, r.state, r.refusal])).toEqual([[site.slug, 'unreachable', null]]);
    expect(report.external.map((e) => e.slug)).toEqual(['shop']);
    expect(report.targets.map((t) => t.id)).toEqual([1, s2.id]);

    await expect(queueServerRecovery(w.core, lost.id, { targetServerId: lost.id })).rejects.toThrow(/"lost" is unreachable/);
    const result = await queueServerRecovery(w.core, lost.id, { targetServerId: s2.id });
    expect(result.skipped).toEqual([]);
    expect(result.jobs).toHaveLength(1);
    expect(result.jobs[0]!.serverId).toBe(s2.id);
    expect(result.external).toEqual(['shop']);
    expect(w.db.select().from(sites).where(eq(sites.id, shop.id)).get()!.serverId).toBe(s2.id);
    expect((await runJob(w, result.jobs[0]!.id)).status).toBe('succeeded');
  });

  it('removes a lost server and keeps listing the backups that have an offsite copy', async () => {
    const w = await makeWorld({ exec: hostExec });
    const s2 = w.addSshServer('s2', { real: true, publicIp: '203.0.113.20' });
    const { site, backup, lost } = await siteOnLostServer(w, s2);
    // One more backup, kept only on the lost server.
    const onlyThere = w.db
      .insert(backups)
      .values({ siteSlug: site.slug, serverId: lost.id, type: 'manual', status: 'complete', path: '/srv/backups/x/1', createdAt: Date.now() })
      .returning()
      .get();
    // Its site was deleted elsewhere meanwhile: nothing keeps the server any more.
    w.db.delete(sites).where(eq(sites.id, site.id)).run();
    const { app } = await makeApp(w);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'correct-horse-battery' } });
    const c = login.cookies.find((x) => x.name === 'panel.sid')!;
    const headers = { cookie: `${c.name}=${c.value}`, 'x-csrf': '1' };
    try {
      const refused = await app.inject({ method: 'DELETE', url: `/api/servers/${lost.id}`, headers });
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.message).toMatch(/exist only on this server/);
      const removed = await app.inject({ method: 'DELETE', url: `/api/servers/${lost.id}?force=true`, headers });
      expect(removed.statusCode).toBe(200);
      expect(removed.json()).toMatchObject({ keptBackups: 1, droppedBackups: 1 });
    } finally {
      await app.close();
    }
    expect(w.db.select().from(backups).where(eq(backups.id, backup.id)).get()).toMatchObject({ serverId: 1, filesPresent: 0 });
    expect(w.db.select().from(backups).where(eq(backups.id, onlyThere.id)).get()).toBeUndefined();
    expect(w.db.select().from(backupCopies).where(eq(backupCopies.backupId, backup.id)).all()).toHaveLength(1);
  });

  it('makes a deleted site again from a backup kept only offsite', async () => {
    const w = await makeWorld({ exec: hostExec });
    const made = await makeSite(w);
    // Its backups' own settings, as its sheet saves them: they come back with it.
    const own = { backupCron: '15 4 * * 1', backupRetention: 3, remoteBackupRetention: 12, remoteBackupKeepDays: 40, backupKeepDays: 20 };
    w.db.update(sites).set(own).where(eq(sites.id, made.id)).run();
    const site = w.db.select().from(sites).where(eq(sites.id, made.id)).get()!;
    const backup = await w.core.backup.create(site, 'final', {});
    const remote = fs.mkdtempSync(path.join(w.config.srvRoot, 'remote-'));
    fs.cpSync(backup.path, remote, { recursive: true });
    offsiteCopy(w, backup.id, remote, null);
    await w.core.backup.removeLocalFiles(backup);
    // Deleted: no row, no database, no container, no files. Its backup stays.
    w.db.delete(sites).where(eq(sites.id, site.id)).run();
    w.dbAdmin.databases.delete(site.dbName);
    w.dbAdmin.users.delete(site.dbUser);
    w.docker.containers.delete(site.containerName);
    fs.rmSync(sitePaths(w.config, site.slug).root, { recursive: true, force: true });

    const job = await queueDeletedSiteRestore(w.core, backup.id, 1);
    await expect(queueDeletedSiteRestore(w.core, backup.id, 1)).rejects.toThrow(/making "bakery" again already/);
    const done = await runJob(w, job.id);
    expect(done.error).toBeNull();
    const back = w.db.select().from(sites).where(eq(sites.slug, site.slug)).get()!;
    expect(back).toMatchObject({
      title: 'Bakery',
      domains: site.domains,
      devHostname: site.devHostname,
      dbName: site.dbName,
      status: 'running',
      serverId: 1,
      wpAdminEmail: 'boss@example.com',
      ...own,
    });
    expect(back.dbPassword).not.toBe(site.dbPassword);
    // Its own dev hostname is its own, not "another site's".
    expect(await logOf(w, job.id)).not.toContain("another site's now");
    expect(w.dbAdmin.databases.has(site.dbName)).toBe(true);
    expect(w.docker.containers.get(site.containerName)).toBe('running');
    expect(w.db.select().from(jobs).where(eq(jobs.id, job.id)).get()!.siteId).toBe(back.id);
    // The backup it came from is the site's own again, for a recovery to pick unasked.
    expect(w.db.select().from(backups).where(eq(backups.id, backup.id)).get()!.siteId).toBe(back.id);
    await expect(queueDeletedSiteRestore(w.core, backup.id, 1)).rejects.toThrow(/is a site already/);
  });

  it("keeps a deleted PHP site that does not answer once it is back, for its config to get the database's new password", async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = addPhpSite(w, 'shop', { database: true });
    const p = sitePaths(w.config, site.slug);
    fs.mkdirSync(p.wordpress, { recursive: true });
    fs.mkdirSync(p.configDir, { recursive: true });
    fs.writeFileSync(path.join(p.wordpress, 'index.php'), "<?php new PDO('mysql:host=wpl7-mariadb;dbname=wp_shop', 'wp_shop', 'db-secret');");
    w.dbAdmin.databases.add(site.dbName);
    w.dbAdmin.users.set(site.dbUser, site.dbPassword);
    const backup = await w.core.backup.create(site, 'final', {});
    const remote = fs.mkdtempSync(path.join(w.config.srvRoot, 'remote-'));
    fs.cpSync(backup.path, remote, { recursive: true });
    offsiteCopy(w, backup.id, remote, null);
    await w.core.backup.removeLocalFiles(backup);
    w.db.delete(sites).where(eq(sites.id, site.id)).run();
    w.dbAdmin.databases.delete(site.dbName);
    w.dbAdmin.users.delete(site.dbUser);
    w.docker.containers.delete(site.containerName);
    fs.rmSync(p.root, { recursive: true, force: true });
    // Its config names the old password, so the site fails on every request: here, its container ends.
    w.docker.onStart = (name) => {
      if (name === site.containerName) w.docker.containers.set(name, 'exited');
    };

    const job = await queueDeletedSiteRestore(w.core, backup.id, 1);
    const done = await runJob(w, job.id);
    expect(done.status).toBe('succeeded');
    const back = w.db.select().from(sites).where(eq(sites.slug, site.slug)).get()!;
    expect(back).toMatchObject({ app: 'php', dbName: 'wp_shop', dbUser: 'wp_shop', serverId: 1 });
    expect(back.dbPassword).not.toBe('db-secret');
    expect(w.dbAdmin.users.get('wp_shop')).toBe(back.dbPassword);
    expect(w.dbAdmin.databases.has('wp_shop')).toBe(true);
    expect(fs.existsSync(path.join(p.wordpress, 'index.php'))).toBe(true);
    expect(await logOf(w, job.id)).toContain(
      "The site does not answer yet. Its database user has a new password: put it in the site's own config, from the Database tab.",
    );
  });

  it("keeps a deleted WordPress site that does not run once it is back, its URLs left as the backup had them", async () => {
    const w = await makeWorld({ exec: hostExec });
    const made = await makeSite(w);
    w.db.update(sites).set({ domains: JSON.stringify(['bakery.example', made.devHostname]), isLive: 1 }).where(eq(sites.id, made.id)).run();
    const site = w.db.select().from(sites).where(eq(sites.id, made.id)).get()!;
    const backup = await w.core.backup.create(site, 'final', {});
    w.db.delete(sites).where(eq(sites.id, site.id)).run();
    w.dbAdmin.databases.delete(site.dbName);
    w.dbAdmin.users.delete(site.dbUser);
    w.docker.containers.delete(site.containerName);
    fs.rmSync(sitePaths(w.config, site.slug).root, { recursive: true, force: true });
    // Its domain is another site's since, so it comes back on its dev address, and its URLs need rewriting.
    w.db
      .insert(sites)
      .values({ ...site, id: undefined, slug: 'thief', containerName: 'wp-thief', dbName: 'wp_thief', dbUser: 'wp_thief', domains: JSON.stringify(['bakery.example']), devHostname: null, createdAt: Date.now(), updatedAt: Date.now() })
      .run();
    // A plugin in the backup ends PHP on every request, wp-cli's too.
    w.docker.onStart = (name) => {
      if (name !== site.containerName) return;
      w.docker.containers.set(name, 'exited');
      w.docker.execDefault = { stdout: '', stderr: 'PHP Fatal error: Uncaught Error', exitCode: 255 };
    };

    const job = await queueDeletedSiteRestore(w.core, backup.id, 1);
    const done = await runJob(w, job.id);
    expect(done.status).toBe('succeeded');
    expect(w.db.select().from(sites).where(eq(sites.slug, site.slug)).get()).toMatchObject({ domains: JSON.stringify([site.devHostname]) });
    const log = await logOf(w, job.id);
    expect(log).toContain(`WordPress's URLs still say bakery.example, as they could not be rewritten to ${site.devHostname}`);
    expect(log).toContain('The site does not answer yet. It stays as the backup brought it back');
  });

  it("names a deleted site's database and user after it, whatever its manifest says", async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const backup = await w.core.backup.create(site, 'final', {});
    const other = addPhpSite(w, 'other', { database: true });
    w.dbAdmin.databases.add(other.dbName);
    w.dbAdmin.users.set(other.dbUser, other.dbPassword);
    // manifest.json is not among the checked sums: whoever can write a backup's files can change it.
    const manifestFile = path.join(backup.path, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    fs.writeFileSync(manifestFile, JSON.stringify({ ...manifest, dbName: 'mysql', dbUser: other.dbUser, databases: ['mysql', other.dbName, 'sys'] }));
    w.db.delete(sites).where(eq(sites.id, site.id)).run();
    w.dbAdmin.databases.delete(site.dbName);
    w.dbAdmin.users.delete(site.dbUser);
    w.docker.containers.delete(site.containerName);
    fs.rmSync(sitePaths(w.config, site.slug).root, { recursive: true, force: true });

    const done = await runJob(w, (await queueDeletedSiteRestore(w.core, backup.id, 1)).id);
    expect(done.error).toBeNull();
    expect(w.db.select().from(sites).where(eq(sites.slug, site.slug)).get()).toMatchObject({ dbName: site.dbName, dbUser: site.dbUser });
    expect(w.dbAdmin.users.get(other.dbUser)).toBe(other.dbPassword);
    const named = w.dbAdmin.calls.flatMap((c) => c.args);
    for (const name of ['mysql', 'sys', other.dbUser]) expect(named).not.toContain(name);
    expect(await logOf(w, done.id)).toContain(`The backup names its database mysql and its user ${other.dbUser}; the site gets ${site.dbName}, the name the panel gives it.`);
  });

  it("leaves the DNS records of a deleted site's own domains as they are", async () => {
    const dns = new FakeDnsProvider();
    dns.zones = ['dev.example.test', 'bakery.example'];
    const w = await makeWorld({ exec: hostExec, dnsProvider: dns });
    const made = await makeSite(w);
    w.db.update(sites).set({ domains: JSON.stringify(['bakery.example', made.devHostname]), isLive: 1 }).where(eq(sites.id, made.id)).run();
    const site = w.db.select().from(sites).where(eq(sites.id, made.id)).get()!;
    const backup = await w.core.backup.create(site, 'final', {});
    w.db.delete(sites).where(eq(sites.id, site.id)).run();
    w.dbAdmin.databases.delete(site.dbName);
    w.dbAdmin.users.delete(site.dbUser);
    w.docker.containers.delete(site.containerName);
    fs.rmSync(sitePaths(w.config, site.slug).root, { recursive: true, force: true });
    // Deleted because it moved to another host, which serves its domain now.
    dns.records.set('bakery.example', '192.0.2.80');
    w.db.update(servers).set({ publicIp: '198.51.100.7' }).where(eq(servers.id, 1)).run();

    const heard = domainsHeard(w);
    const done = await runJob(w, (await queueDeletedSiteRestore(w.core, backup.id, 1)).id);
    expect(done.error).toBeNull();
    // On domains of its own again: the modules hear of it, and that it is a deleted site made again.
    await waitFor(() => heard.length > 0);
    expect(heard).toEqual(['bakery live again: bakery.example']);
    // It is live from its cutover on, whatever a step after that does.
    w.db.delete(sites).where(eq(sites.id, w.db.select().from(sites).where(eq(sites.slug, 'bakery')).get()!.id)).run();
    w.dbAdmin.databases.delete(site.dbName);
    w.dbAdmin.users.delete(site.dbUser);
    w.docker.containers.delete(site.containerName);
    fs.rmSync(sitePaths(w.config, site.slug).root, { recursive: true, force: true });
    const { kick } = w.core.security;
    w.core.security.kick = async (id) => {
      if (w.db.select().from(sites).where(eq(sites.slug, 'bakery')).get()?.status === 'running') throw new Error('No space left on device');
      return kick.call(w.core.security, id);
    };
    const failed = await runJob(w, (await queueDeletedSiteRestore(w.core, backup.id, 1)).id);
    w.core.security.kick = kick;
    expect(failed.error).toBe('No space left on device');
    await waitFor(() => heard.length > 1);
    expect(heard).toEqual(['bakery live again: bakery.example', 'bakery live again: bakery.example']);
    expect(dns.records.get('bakery.example')).toBe('192.0.2.80');
    expect(dns.calls.filter((c) => c.fqdn === 'bakery.example' && c.method !== 'findZone')).toEqual([]);
    expect(await logOf(w, done.id)).toContain('DNS records are left as they were. For the site to answer on these here, point them at 198.51.100.7: bakery.example');
  });

  it("gives a deleted site a dev address of its own when another site took all of the backup's", async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const backup = await w.core.backup.create(site, 'final', {});
    w.db.delete(sites).where(eq(sites.id, site.id)).run();
    w.dbAdmin.databases.delete(site.dbName);
    w.dbAdmin.users.delete(site.dbUser);
    w.docker.containers.delete(site.containerName);
    fs.rmSync(sitePaths(w.config, site.slug).root, { recursive: true, force: true });
    // Another site holds the old dev address now.
    w.db
      .insert(sites)
      .values({ ...site, id: undefined, slug: 'thief', containerName: 'wp-thief', dbName: 'wp_thief', dbUser: 'wp_thief', createdAt: Date.now(), updatedAt: Date.now() })
      .run();
    const { siteRowFromManifest } = await import('../../src/services/recovery.js');
    const manifest = JSON.parse(fs.readFileSync(path.join(backup.path, 'manifest.json'), 'utf8'));
    const warnings: string[] = [];
    // Its old address taken, and the same name under the same dev domain with it: nothing to come back on.
    expect(() => siteRowFromManifest(w.core, site.slug, manifest, w.servers.rowById(1)!, () => undefined)).toThrow(/another site's now/);
    // On a server with a dev domain of its own, it gets an address there.
    const s2 = w.addSshServer('s2', { devDomain: 'dev2.example.test' });
    const row = siteRowFromManifest(w.core, site.slug, manifest, w.servers.rowById(s2.id)!, (m) => warnings.push(m));
    expect(JSON.parse(row.domains)).toEqual([`${site.slug}.dev2.example.test`]);
    expect(row.devHostname).toBe(`${site.slug}.dev2.example.test`);
    expect(warnings.join('\n')).toMatch(/another site's now/);
  });

  it("keeps a deleted site's dev address only under a dev domain the panel has now", async () => {
    const w = await makeWorld();
    const { siteRowFromManifest } = await import('../../src/services/recovery.js');
    const dev = w.config.devDomain;
    const rowOf = (devHostname: string, domains: string[]) => {
      const warnings: string[] = [];
      const row = siteRowFromManifest(w.core, 'shop', { slug: 'shop', domains, devHostname }, w.servers.rowById(1)!, (m) => warnings.push(m));
      return { row, said: warnings.join('\n') };
    };
    expect(rowOf(`shop.${dev}`, ['shop.example', `shop.${dev}`]).row).toMatchObject({ devHostname: `shop.${dev}`, domains: JSON.stringify(['shop.example', `shop.${dev}`]) });
    // Under a dev domain given up since, or handed to someone else: not routed, and its record never written.
    const old = rowOf('shop.olddev.example', ['shop.example', 'shop.olddev.example']);
    expect(old.row).toMatchObject({ devHostname: `shop.${dev}`, domains: JSON.stringify(['shop.example', `shop.${dev}`]) });
    expect(old.said).toContain(`The backup's dev address, shop.olddev.example, is under no dev domain the panel has now: the site comes back on shop.${dev} instead.`);
    // Another server's dev domain is one the panel has.
    w.addSshServer('s2', { devDomain: 'dev2.example.test' });
    expect(rowOf('shop.dev2.example.test', ['shop.dev2.example.test']).row.devHostname).toBe('shop.dev2.example.test');
  });

  it("leaves out of a deleted site's row whatever in its manifest is not a valid hostname or web root", async () => {
    const w = await makeWorld();
    const { siteRowFromManifest } = await import('../../src/services/recovery.js');
    const warnings: string[] = [];
    const row = siteRowFromManifest(
      w.core,
      'shop',
      {
        slug: 'shop',
        app: 'php',
        domains: ['shop.example', 'a.example`) || HostRegexp(`.+'],
        webRoot: '../../etc',
        locale: 'en_US; rm -rf',
        site: { cacheRules: 'not json', cpuLimit: 9999, backupBeforeUpdates: 'sometimes' },
      },
      w.servers.rowById(1)!,
      (m) => warnings.push(m),
    );
    expect(JSON.parse(row.domains)).toEqual(['shop.example']);
    expect(row.webRoot).toBe('');
    expect(row.locale).toBe('en_US');
    expect(row.cpuLimit).toBeNull();
    expect(row.backupBeforeUpdates).toBeNull();
    expect(JSON.parse(row.cacheRules!)).toMatchObject({ off: [] });
    expect(warnings.join('\n')).toMatch(/not a valid hostname/);
  });

  it("takes a deleted site's own backup settings from its manifest only as its settings sheet would take them now", async () => {
    const w = await makeWorld();
    const { siteRowFromManifest } = await import('../../src/services/recovery.js');
    const rowOf = (own: Record<string, unknown>) => {
      const warnings: string[] = [];
      const row = siteRowFromManifest(w.core, 'shop', { slug: 'shop', domains: ['shop.example'], site: own }, w.servers.rowById(1)!, (m) => warnings.push(m));
      return { row, said: warnings.join('\n') };
    };
    const kept = rowOf({ backupCron: '15 4 * * 1', backupRetention: 3, remoteBackupRetention: 12, remoteBackupKeepDays: 40, offsiteEnabled: false });
    expect(kept.row).toMatchObject({ backupCron: '15 4 * * 1', backupRetention: 3, remoteBackupRetention: 12, remoteBackupKeepDays: 40, offsiteEnabled: 0 });
    expect(kept.said).not.toMatch(/backup/i);

    const odd = rowOf({ backupCron: 'every day', backupRetention: -1, remoteBackupRetention: 1.5, remoteBackupKeepDays: 1e9 });
    expect(odd.row).toMatchObject({ backupCron: null, backupRetention: null, remoteBackupRetention: null, remoteBackupKeepDays: null });
    expect(odd.said).toContain("The backup's own schedule, every day, is not one the panel takes");

    // None on the server, with no destination that copies scheduled backups to keep them at.
    const none = rowOf({ backupRetention: 0, remoteBackupRetention: 5 });
    expect(none.row).toMatchObject({ backupRetention: null, remoteBackupRetention: null, offsiteEnabled: 1 });
    expect(none.said).toContain("Its own backup counts can't be kept now (keeping none on the server needs a remote destination that copies scheduled backups), so it follows Settings → Backups.");
    // None on the server, and not copied either: kept nowhere.
    const nowhere = rowOf({ backupRetention: 0, offsiteEnabled: false });
    expect(nowhere.row).toMatchObject({ backupRetention: null, offsiteEnabled: 1 });
    expect(nowhere.said).toContain('so it follows Settings → Backups, and its backups are copied.');
  });

  it("removes the copy an earlier move parked on the target, its forwarding file too, before the site comes back there", async () => {
    const w = await makeWorld({ exec: hostExec });
    const s2 = w.addSshServer('s2', { real: true, publicIp: '203.0.113.20' });
    const { site, backup } = await siteOnLostServer(w, s2);
    // The site once moved from s2 to the lost server: s2 still has that copy, and forwards it.
    const forwarder = path.join(s2.root!, 'traefik', 'dynamic', `move-${site.slug}.yml`);
    fs.mkdirSync(path.dirname(forwarder), { recursive: true });
    fs.writeFileSync(forwarder, '# forwards to the lost server');
    s2.dbAdmin.databases.add(site.dbName);
    const parked = w.db
      .insert(moveCleanups)
      .values({
        siteId: site.id,
        siteSlug: site.slug,
        sourceServerId: s2.id,
        targetServerId: site.serverId,
        containerName: site.containerName,
        dbName: site.dbName,
        dbUser: site.dbUser,
        filesPath: sitePaths(w.config, site.slug).root,
        verifyHosts: '[]',
        targetIp: '203.0.113.66',
        proxyConfigPath: path.join(w.config.srvRoot, 'traefik', 'dynamic', `move-${site.slug}.yml`),
        status: 'pending',
        createdAt: Date.now(),
      })
      .returning()
      .get();
    const job = await queueSiteRecovery(w.core, site, { backupId: backup.id, targetServerId: s2.id });
    expect((await runJob(w, job.id)).status).toBe('succeeded');
    expect(fs.existsSync(forwarder)).toBe(false);
    expect(w.db.select().from(moveCleanups).where(eq(moveCleanups.id, parked.id)).get()!.status).toBe('done');
    expect(s2.dbAdmin.databases.has(site.dbName)).toBe(true);
  });

  it("passes over a backup whose folder went with the disk and that has no copy, for an older one that has", async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const older = await w.core.backup.create(site, 'scheduled', {});
    const remote = fs.mkdtempSync(path.join(w.config.srvRoot, 'remote-'));
    fs.cpSync(older.path, remote, { recursive: true });
    offsiteCopy(w, older.id, remote, null);
    // Newer, and of a kind destinations skip: no copy.
    const newest = await w.core.backup.create(site, 'pre_update', {});
    // A reinstalled server: no database, no container, and no backups on its disk.
    w.dbAdmin.databases.delete(site.dbName);
    w.docker.containers.delete(site.containerName);
    fs.rmSync(older.path, { recursive: true, force: true });
    fs.rmSync(newest.path, { recursive: true, force: true });

    const report = await siteRecoveryReport(w.core, site);
    expect(report.backups.map((b) => b.id)).toEqual([older.id]);
    expect(report.backups[0]).toMatchObject({ localServerId: null, copies: [{ destinationId: expect.any(Number) }] });
    // Not flipped: retention would drop a row at 0 that has no copy.
    expect(w.db.select().from(backups).where(eq(backups.id, newest.id)).get()!.filesPresent).toBe(1);
    await expect(queueSiteRecovery(w.core, site, { backupId: newest.id, targetServerId: 1 })).rejects.toThrow(
      `Backup #${newest.id} is not a complete backup of "${site.slug}"`,
    );

    const { jobs: queued, skipped } = await queueServerRecovery(w.core, 1, { targetServerId: 1 });
    expect(skipped).toEqual([]);
    expect(JSON.parse(queued[0]!.payload)).toMatchObject({ backupId: older.id, destinationId: expect.any(Number) });
    const done = await runJob(w, queued[0]!.id);
    expect(done.error).toBeNull();
    expect(w.dbAdmin.databases.has(site.dbName)).toBe(true);
  });

  it("waits for a newer backup whose copy is still being settled, as after an install from a snapshot", async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const older = await w.core.backup.create(site, 'scheduled', {});
    const remote = fs.mkdtempSync(path.join(w.config.srvRoot, 'remote-'));
    fs.cpSync(older.path, remote, { recursive: true });
    const destinationId = offsiteCopy(w, older.id, remote, null);
    // The night's backup, whose upload the snapshot caught half way: the old panel may have finished it.
    const newest = await w.core.backup.create(site, 'scheduled', {});
    w.db.insert(backupCopies).values({ backupId: newest.id, destinationId, status: 'uploading', remotePath: 'b/panel.example.com/y', startedAt: Date.now(), createdAt: Date.now() }).run();
    // A panel installed from that snapshot: nothing of the site, or of its backups, on the disk.
    w.dbAdmin.databases.delete(site.dbName);
    w.docker.containers.delete(site.containerName);
    fs.rmSync(older.path, { recursive: true, force: true });
    fs.rmSync(newest.path, { recursive: true, force: true });

    const report = await siteRecoveryReport(w.core, site);
    expect(report.waiting).toMatchObject({ backupId: newest.id, destination: 'bucket' });
    const { jobs: queued, skipped } = await queueServerRecovery(w.core, 1, { targetServerId: 1 });
    expect(queued).toEqual([]);
    expect(skipped).toEqual([
      {
        slug: site.slug,
        reason: `Its newer backup #${newest.id} still has its copy at "bucket" being made or checked. Recover it once that is done, or pick a backup on its page.`,
      },
    ]);
    // Picked by hand, the older one goes.
    const job = await queueSiteRecovery(w.core, site, { backupId: older.id, targetServerId: 1 });
    expect(JSON.parse(job.payload)).toMatchObject({ backupId: older.id, destinationId });
    w.db.delete(jobs).where(eq(jobs.id, job.id)).run();

    // Settled as whole there (OffsiteService.settleFromDestination): the newest comes back from it.
    w.db.update(backupCopies).set({ status: 'complete', completedAt: Date.now() }).where(eq(backupCopies.backupId, newest.id)).run();
    expect((await siteRecoveryReport(w.core, site)).waiting).toBeNull();
    const after = await queueServerRecovery(w.core, 1, { targetServerId: 1 });
    expect(after.skipped).toEqual([]);
    expect(JSON.parse(after.jobs[0]!.payload)).toMatchObject({ backupId: newest.id, destinationId });
  });

  it('waits for no copy at a destination that is switched off, which the uploader passes over', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const older = await w.core.backup.create(site, 'scheduled', {});
    const remote = fs.mkdtempSync(path.join(w.config.srvRoot, 'remote-'));
    fs.cpSync(older.path, remote, { recursive: true });
    const destinationId = offsiteCopy(w, older.id, remote, null);
    const newest = await w.core.backup.create(site, 'scheduled', {});
    const off = w.offsite.create({
      name: 'off',
      provider: 's3',
      config: { accessKeyId: 'AKIA', region: 'eu-central-1', bucket: 'c', prefix: 'panel.example.com' },
      secrets: { secretAccessKey: 'sekrit' },
    });
    w.db.update(backupDestinations).set({ enabled: 0 }).where(eq(backupDestinations.id, off.id)).run();
    w.db.insert(backupCopies).values({ backupId: newest.id, destinationId: off.id, status: 'pending', remotePath: 'c/panel.example.com/y', createdAt: Date.now() }).run();
    w.dbAdmin.databases.delete(site.dbName);
    w.docker.containers.delete(site.containerName);
    fs.rmSync(older.path, { recursive: true, force: true });
    fs.rmSync(newest.path, { recursive: true, force: true });

    expect((await siteRecoveryReport(w.core, site)).waiting).toBeNull();
    const { jobs: queued, skipped } = await queueServerRecovery(w.core, 1, { targetServerId: 1 });
    expect(skipped).toEqual([]);
    expect(JSON.parse(queued[0]!.payload)).toMatchObject({ backupId: older.id, destinationId });
  });

  it("stops before it changes anything when a backup's files left the target after it was picked", async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const backup = await w.core.backup.create(site, 'manual', {});
    w.dbAdmin.databases.delete(site.dbName);
    w.docker.containers.delete(site.containerName);
    const job = await queueSiteRecovery(w.core, site, { backupId: backup.id, targetServerId: 1 });
    fs.rmSync(backup.path, { recursive: true, force: true });
    const done = await runJob(w, job.id);
    expect(done.status).toBe('failed');
    expect(done.error).toContain(`Backup #${backup.id}'s files are not on "${w.servers.rowById(1)!.name}" any more`);
    expect(fs.existsSync(sitePaths(w.config, site.slug).wordpress)).toBe(true);
  });

  it('reads backups whose folder is gone as remote only, unless their whole backup root is', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const gone = await w.core.backup.create(site, 'manual', {});
    const kept = await w.core.backup.create(site, 'manual', {});
    const uncopied = await w.core.backup.create(site, 'manual', {});
    const remote = fs.mkdtempSync(path.join(w.config.srvRoot, 'remote-'));
    const destinationId = offsiteCopy(w, gone.id, remote, null);
    w.db.insert(backupCopies).values({ backupId: kept.id, destinationId, status: 'complete', remotePath: 'b/x/k', createdAt: Date.now() }).run();
    fs.rmSync(gone.path, { recursive: true, force: true });
    fs.rmSync(uncopied.path, { recursive: true, force: true });
    // Both are missing to a recovery; only the one with a copy reads as remote only.
    expect(await w.core.backup.checkFiles(1)).toEqual({ gone: 1, back: 0, missing: new Set([gone.id, uncopied.id]) });
    expect(w.db.select().from(backups).where(eq(backups.id, gone.id)).get()!.filesPresent).toBe(0);
    expect(w.db.select().from(backups).where(eq(backups.id, kept.id)).get()!.filesPresent).toBe(1);
    // No copy: never flipped, so retention can't drop the record of what may be an unmounted disk's.
    expect(w.db.select().from(backups).where(eq(backups.id, uncopied.id)).get()!.filesPresent).toBe(1);

    // The folder returns (a disk mounted again): present again.
    fs.cpSync(kept.path, gone.path, { recursive: true });
    expect(await w.core.backup.checkFiles(1)).toEqual({ gone: 0, back: 1, missing: new Set([uncopied.id]) });

    // A folder without its sums is not there: Docker leaves an empty one where a missing folder was mounted.
    fs.rmSync(gone.path, { recursive: true, force: true });
    fs.mkdirSync(gone.path);
    expect(await w.core.backup.checkFiles(1)).toEqual({ gone: 1, back: 0, missing: new Set([gone.id, uncopied.id]) });
    fs.cpSync(kept.path, gone.path, { recursive: true });

    // A backup root that is not there at all says nothing about its backups.
    const elsewhere = path.join(w.config.srvRoot, 'not-mounted');
    w.db.update(backups).set({ rootPath: elsewhere, path: path.join(elsewhere, site.slug, 'x') }).where(eq(backups.id, kept.id)).run();
    expect(await w.core.backup.checkFiles(1)).toEqual({ gone: 0, back: 1, missing: new Set([kept.id, uncopied.id]) });

    // Nor does a folder that can't be listed.
    fs.rmSync(gone.path, { recursive: true, force: true });
    const files = w.servers.handleFor(1).files;
    const tree = files.tree.bind(files);
    files.tree = async (dir: string) => {
      if (dir === path.dirname(gone.path)) throw new Error(`find ${dir} failed: Permission denied`);
      return tree(dir);
    };
    expect(await w.core.backup.checkFiles(1)).toEqual({ gone: 0, back: 0, missing: new Set([kept.id]) });
    expect(w.db.select().from(backups).where(eq(backups.id, gone.id)).get()!.filesPresent).toBe(1);
  });
});

describe('around a recovery', () => {
  it('emails once when an added server has not answered for ten minutes, and when it answers again', async () => {
    const w = await makeWorld();
    const sent: { subject: string; body: string }[] = [];
    w.core.settings.set('alertEmail', 'ops@example.com');
    w.core.mail.notifyOperator = async (subject: string, body: string) => {
      sent.push({ subject, body });
      return true;
    };
    const lost = w.addSshServer('lost');
    await w.core.alerts.serverChecked({ id: lost.id, name: 'lost' }, false, 'connect ETIMEDOUT');
    expect(sent).toHaveLength(0);
    w.db.update(alertStates).set({ since: Date.now() - 11 * 60_000 }).run();
    await w.core.alerts.serverChecked({ id: lost.id, name: 'lost' }, false, 'connect ETIMEDOUT');
    await w.core.alerts.serverChecked({ id: lost.id, name: 'lost' }, false, 'connect ETIMEDOUT');
    expect(sent.map((m) => m.subject)).toEqual(['lost does not answer']);
    expect(sent[0]!.body).toContain('Recover sites');

    // A site recovered elsewhere meanwhile: the email that it is back says its old copy goes.
    w.db
      .insert(moveCleanups)
      .values({
        siteId: 99,
        siteSlug: 'bakery',
        sourceServerId: lost.id,
        targetServerId: 1,
        containerName: 'wp-bakery',
        dbName: 'wp_bakery',
        dbUser: 'wp_bakery',
        filesPath: '/srv/sites/bakery',
        verifyHosts: '[]',
        targetIp: '203.0.113.1',
        status: 'pending',
        handover: 'pending',
        createdAt: Date.now(),
      })
      .run();
    await w.core.alerts.serverChecked({ id: lost.id, name: 'lost' }, true, null);
    expect(sent.map((m) => m.subject)).toEqual(['lost does not answer', 'lost answers again']);
    expect(sent[1]!.body).toMatch(/recovered on another server meanwhile: bakery/);
  });

  it("says to add the panel's key, not to recover anything, when a server refuses it", async () => {
    const w = await makeWorld();
    const sent: { subject: string; body: string }[] = [];
    w.core.settings.set('alertEmail', 'ops@example.com');
    w.core.mail.notifyOperator = async (subject: string, body: string) => {
      sent.push({ subject, body });
      return true;
    };
    const lost = w.addSshServer('lost');
    const refused = 'Server "lost" (#2) is unreachable over SSH: All configured authentication methods failed';
    await w.core.alerts.serverChecked({ id: lost.id, name: 'lost' }, false, refused);
    w.db.update(alertStates).set({ since: Date.now() - 11 * 60_000 }).run();
    await w.core.alerts.serverChecked({ id: lost.id, name: 'lost' }, false, refused);
    expect(sent.map((m) => m.subject)).toEqual(["lost refuses the panel's SSH key"]);
    expect(sent[0]!.body).toContain('Its sites most likely still run there');
    expect(sent[0]!.body).toContain("If the panel was installed again, it has a new SSH key: add it on the server, as the server's page shows.");
    expect(sent[0]!.body).not.toMatch(/Recover|backups on another server/);

    await w.core.alerts.serverChecked({ id: lost.id, name: 'lost' }, true, null);
    expect(sent.map((m) => m.subject)).toEqual(["lost refuses the panel's SSH key", "lost accepts the panel's SSH key again"]);
    expect(sent[1]!.body).toMatch(/^lost accepts the panel's SSH key again\. It refused it for /);

    // Another host key than the one pinned.
    const changed = 'Host key for 203.0.113.66 changed (expected SHA256:old, got SHA256:new) - possible MITM or reinstalled server; re-trust it on the Servers page';
    await w.core.alerts.serverChecked({ id: lost.id, name: 'lost' }, false, changed);
    w.db.update(alertStates).set({ since: Date.now() - 11 * 60_000 }).run();
    await w.core.alerts.serverChecked({ id: lost.id, name: 'lost' }, false, changed);
    expect(sent[2]!.subject).toBe("lost's SSH host key changed");
    expect(sent[2]!.body).toContain('it was reinstalled, or another machine has its address. Its sites may still run there.');
    expect(sent[2]!.body).not.toMatch(/Recover|backups on another server/);
  });

  it("takes server 1's address from a changed SERVER_PUBLIC_IP, and keeps an edit while .env stays as it was", async () => {
    const db = createTestDb();
    await seed(db, makeTestConfig({ SERVER_PUBLIC_IP: '198.51.100.1' }));
    const ip = () => db.select().from(servers).where(eq(servers.id, 1)).get()!.publicIp;
    expect(ip()).toBe('198.51.100.1');
    db.update(servers).set({ publicIp: '198.51.100.9' }).where(eq(servers.id, 1)).run();
    await seed(db, makeTestConfig({ SERVER_PUBLIC_IP: '198.51.100.1' }));
    expect(ip()).toBe('198.51.100.9');
    // The panel database restored onto a machine whose setup.sh found another address.
    const result = await seed(db, makeTestConfig({ SERVER_PUBLIC_IP: '203.0.113.5' }));
    expect(ip()).toBe('203.0.113.5');
    expect(result.publicIpChanged).toEqual({ from: '198.51.100.9', to: '203.0.113.5' });
  });

  it('keeps what deploy/.env holds in the panel snapshot, for an install from it', async () => {
    const w = await makeWorld({
      exec: hostExec,
      env: { SMTP_RELAYHOST: '[smtp.example.com]:587', SMTP_USERNAME: 'relay', SMTP_PASSWORD: 'relay-secret', ACME_EMAIL: 'ops@example.com' },
    });
    fs.mkdirSync(path.join(w.config.srvRoot, 'mail'), { recursive: true });
    fs.writeFileSync(path.join(w.config.srvRoot, 'mail', 'relay.env'), 'POSTFIX_myhostname=mail.example.net\n');
    const job = w.worker.enqueue('panel.snapshot', {}, undefined, { serverId: 1 });
    await panelSnapshot(new JobContext(job.id, {}, w.db) as never, w.core);
    const row = w.db.select().from(backups).where(eq(backups.type, 'panel')).get()!;
    const manifest = JSON.parse(fs.readFileSync(path.join(row.path, 'manifest.json'), 'utf8'));
    expect(manifest.format).toBe(2);
    expect(typeof manifest.panelVersion).toBe('string');
    expect(manifest.env).toMatchObject({
      PANEL_DOMAIN: w.config.panelDomain,
      DEV_DOMAIN: w.config.devDomain,
      SMTP_RELAYHOST: '[smtp.example.com]:587',
      SMTP_USERNAME: 'relay',
      SMTP_PASSWORD: 'relay-secret',
      ACME_EMAIL: 'ops@example.com',
      MAIL_HOSTNAME: 'mail.example.net',
    });
  });

  it('refuses Finalize now, Check now and a change of server while the old server has not answered, and says what ends the wait', async () => {
    const w = await makeWorld({ exec: hostExec });
    const s2 = w.addSshServer('s2', { real: true, publicIp: '203.0.113.20' });
    const { site, backup } = await siteOnLostServer(w, s2);
    const job = await queueSiteRecovery(w.core, site, { backupId: backup.id, targetServerId: s2.id });
    expect((await runJob(w, job.id)).status).toBe('succeeded');
    const { app } = await makeApp(w);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'correct-horse-battery' } });
    const c = login.cookies.find((x) => x.name === 'panel.sid')!;
    const headers = { cookie: `${c.name}=${c.value}`, 'x-csrf': '1' };
    try {
      const detail = await app.inject({ method: 'GET', url: `/api/sites/${site.slug}`, headers });
      expect(detail.json().pendingMoveCleanup).toMatchObject({ sourceServerName: 'lost', handoverPending: true });
      const ends = 'It is stopped once "lost" answers again, and removed a day later, or with Finalize now from then on. If "lost" is gone for good, remove it on its page instead.';
      for (const action of ['finalize', 'check']) {
        const res = await app.inject({ method: 'POST', url: `/api/sites/${site.slug}/move/${action}`, headers });
        expect(res.statusCode, action).toBe(409);
        expect(res.json().error.message).toBe(`The site's old copy on "lost" is not stopped yet: "lost" has not answered since the site left it. ${ends}`);
      }
      expect(w.db.select().from(jobs).where(eq(jobs.type, 'site.moveFinalize')).all()).toEqual([]);
      const move = await app.inject({ method: 'POST', url: `/api/sites/${site.slug}/move`, headers, payload: { targetServerId: 1 } });
      expect(move.statusCode).toBe(409);
      expect(move.json().error.message).toBe(`The site can change server once its old copy on "lost" is removed. ${ends}`);
    } finally {
      await app.close();
    }
  });
});
