import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { and, desc, eq, inArray } from 'drizzle-orm';
import {
  backupCopies,
  backupDestinations,
  backups,
  jobLogs,
  jobs,
  sites,
  type BackupDestinationRow,
  type BackupRow,
  type SiteRow,
} from '../../src/db/schema.js';
import { hostExec } from '../../src/lib/exec.js';
import { JobContext } from '../../src/jobs/context.js';
import { backupOffsite, backupOffsitePurge, panelSnapshot } from '../../src/jobs/handlers/offsite.js';
import type { RemoteRetention } from '../../src/services/offsite.js';
import { runHousekeeping } from '../../src/services/housekeeping.js';
import type { EphemeralOpts, RunResult } from '../../src/services/docker.js';
import { sitePaths } from '../../src/services/siteSpec.js';
import { makeWorld, type TestWorld } from '../helpers.js';

function makeSite(w: TestWorld, slug = 'demo', serverId = 1): SiteRow {
  const row = w.db
    .insert(sites)
    .values({
      slug,
      serverId,
      title: 'Demo',
      domains: JSON.stringify([`${slug}.dev.example.test`]),
      devHostname: `${slug}.dev.example.test`,
      phpVersion: '8.3',
      status: 'running',
      dbName: `wp_${slug}`,
      dbUser: `wp_${slug}`,
      dbPassword: 'pw',
      containerName: `wp-${slug}`,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    .returning()
    .get();
  const p = sitePaths(w.config, slug);
  fs.mkdirSync(path.join(p.wordpress, 'wp-includes'), { recursive: true });
  fs.writeFileSync(path.join(p.wordpress, 'index.php'), '<?php // wp');
  fs.writeFileSync(path.join(p.wordpress, 'wp-includes', 'version.php'), "<?php $wp_version = '6.9.1';");
  return row;
}

const addDestination = (w: TestWorld, patch: Partial<Parameters<TestWorld['offsite']['create']>[0]> = {}) =>
  w.offsite.create({
    name: 'bucket',
    provider: 's3',
    config: { accessKeyId: 'AKIA', region: 'eu-central-1', bucket: 'b', prefix: 'panel.example.com' },
    secrets: { secretAccessKey: 'sekrit' },
    ...patch,
  });

/** A remote retention of the newest `count` per site - the server's own, unless `ofCopies` - and none by age. */
const keepCopies = (count: number, ofCopies = false): RemoteRetention => ({ countFor: () => ({ count, isServers: !ofCopies }), daysFor: () => 0, shortestDays: Infinity });
/** One of every backup's days old, and no count. */
const keepDays = (days: number): RemoteRetention => ({ countFor: () => ({ count: 0, isServers: true }), daysFor: () => days, shortestDays: days });

const DAY = 24 * 3600_000;

const copiesOf = (w: TestWorld, backupId: number) =>
  w.db.select().from(backupCopies).where(eq(backupCopies.backupId, backupId)).all();

/** The rclone invocations FakeDocker recorded, as argv arrays. */
const rcloneCalls = (w: TestWorld): { opts: EphemeralOpts; argv: string }[] =>
  w.docker.calls
    .filter((c) => c.method === 'runEphemeral')
    .map((c) => c.args[0] as EphemeralOpts)
    .filter((opts) => opts.image.startsWith('rclone/'))
    .map((opts) => ({ opts, argv: opts.cmd.join(' ') }));

describe('offsite reconciler', () => {
  it('creates one pending copy per eligible backup and enqueues one job per backup', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    addDestination(w);
    const backup = await w.core.backup.create(site, 'scheduled', {});

    const { created, enqueued } = w.offsite.tick();
    expect(created).toBe(1);
    expect(enqueued).toBe(1);
    expect(copiesOf(w, backup.id)[0]).toMatchObject({
      status: 'pending',
      remotePath: `b/panel.example.com/demo/${path.basename(backup.path)}`,
    });

    // Idempotent: a second tick neither duplicates the row nor the job.
    expect(w.offsite.tick()).toEqual({ created: 0, enqueued: 0 });
    expect(w.db.select().from(jobs).where(eq(jobs.type, 'backup.offsite')).all()).toHaveLength(1);
  });

  it('honours the destination copy-type policy', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    addDestination(w, { copyTypes: ['scheduled'] });
    const scheduled = await w.core.backup.create(site, 'scheduled', {});
    const preRestore = await w.core.backup.create(site, 'pre_restore', {});

    w.offsite.tick();
    expect(copiesOf(w, scheduled.id)).toHaveLength(1);
    expect(copiesOf(w, preRestore.id)).toHaveLength(0);
  });

  it('skips sites that opted out, and keeps copying a deleted site\'s final backup', async () => {
    const w = await makeWorld({ exec: hostExec });
    const optedOut = makeSite(w, 'quiet');
    const gone = makeSite(w, 'gone');
    addDestination(w);
    w.db.update(sites).set({ offsiteEnabled: 0 }).where(eq(sites.id, optedOut.id)).run();
    const skipped = await w.core.backup.create(optedOut, 'scheduled', {});
    const final = await w.core.backup.create(gone, 'final', {});
    // The site row goes; the backup row survives it, which is the whole point of a final.
    w.db.update(backups).set({ siteId: null }).where(eq(backups.id, final.id)).run();
    w.db.delete(sites).where(eq(sites.id, gone.id)).run();

    w.offsite.tick();
    expect(copiesOf(w, skipped.id)).toHaveLength(0);
    expect(copiesOf(w, final.id)).toHaveLength(1);
  });

  it('backfill "none" ignores what already exists; "all" reaches back', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const old = await w.core.backup.create(site, 'scheduled', {});
    w.db.update(backups).set({ createdAt: Date.now() - 86_400_000 }).where(eq(backups.id, old.id)).run();

    const none = addDestination(w, { name: 'later' });
    w.offsite.tick();
    expect(copiesOf(w, old.id)).toHaveLength(0);

    addDestination(w, { name: 'everything', backfill: 'all' });
    w.offsite.tick();
    expect(copiesOf(w, old.id).map((c) => c.destinationId)).not.toContain(none.id);
    expect(copiesOf(w, old.id)).toHaveLength(1);
  });

  it('gives no place in the queue to a copy owed to a destination that is switched off', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const off = addDestination(w, { name: 'off', enabled: false });
    addDestination(w, { name: 'on' });
    const newest = await w.core.backup.create(site, 'scheduled', {});
    // Older backups kept offsite only, as many as one tick queues per server, each still owing a copy
    // to the destination that was switched off since.
    const { id: _newest, ...row } = w.db.select().from(backups).where(eq(backups.id, newest.id)).get()!;
    for (let i = 1; i <= 20; i++) {
      const older = w.db.insert(backups).values({ ...row, path: `${row.path}-${i}`, createdAt: row.createdAt - i * DAY, filesPresent: 0 }).returning().get();
      w.db.insert(backupCopies).values({ backupId: older.id, destinationId: off.id, status: 'pending', remotePath: `b/demo/${i}`, createdAt: Date.now() }).run();
    }
    const queued = () => w.db.select().from(jobs).where(eq(jobs.type, 'backup.offsite')).all().map((j) => JSON.parse(j.payload).backupId);

    expect(w.offsite.tick().enqueued).toBe(1);
    expect(queued()).toEqual([newest.id]);
  });

  it('leaves a backup on an unreachable server for the next tick', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    addDestination(w);
    await w.core.backup.create(site, 'scheduled', {});
    w.servers.markUnreachable(1, new Error('down'));

    const { created, enqueued } = w.offsite.tick();
    expect(created).toBe(1); // the intent is recorded…
    expect(enqueued).toBe(0); // …but nothing is queued against a server that is not there
  });
});

describe('uploading', () => {
  const uploadWorld = async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const dest = addDestination(w);
    const backup = await w.core.backup.create(site, 'scheduled', {});
    w.offsite.tick();
    return { w, site, dest, backup };
  };

  it('runs rclone in a throwaway container with the backup read-only and the secret in env', async () => {
    const { w, backup } = await uploadWorld();
    await w.offsite.uploadBackup(backup.id);

    // What is at the copy's path already (nothing, here); the files but manifest.json, then
    // manifest.json where there is none; then the check and the size.
    const calls = rcloneCalls(w);
    expect(calls.map((c) => /exec rclone (\w+)/.exec(c.argv)?.[1])).toEqual(['lsf', 'copy', 'copy', 'check', 'size']);
    expect(calls[0]!.argv).toContain(`lsf DEST:b/panel.example.com/demo/${path.basename(backup.path)}`);
    expect(calls[1]!.argv).toContain('--exclude /manifest.json');
    expect(calls[1]!.argv).not.toContain('--ignore-existing');
    expect(calls[2]!.argv).toContain('--ignore-existing --include /manifest.json');
    // Nothing was there, and the files stay on the server: rclone's own check is enough.
    expect(calls[3]!.argv).not.toContain('--download');
    const copy = calls[1]!;
    expect(copy.opts.image).toBe(w.config.rcloneImage);
    expect(copy.opts.entrypoint).toEqual(['/bin/sh']);
    expect(copy.opts.binds).toEqual([`${backup.path}:/data:ro`]);
    // No panel networks: the container needs the internet and nothing of ours.
    expect(copy.opts.networks).toEqual([]);
    expect(copy.opts.env).toContain('RCLONE_CONFIG_DEST_SECRET_ACCESS_KEY=sekrit');
    // The secret is in the environment and nowhere else - argv is visible in `ps`.
    expect(copy.argv).not.toContain('sekrit');
    expect(copy.argv).toContain('DEST:b/panel.example.com/demo/');
    expect(copy.argv).toContain('--stats-one-line');
    // Verified, not merely uploaded.
    expect(calls[3]!.argv).toContain('check /data DEST:');
    expect(calls[3]!.argv).toContain('--one-way');
  });

  it('completes a verified copy whose size the container runner could not read', async () => {
    const { w, backup } = await uploadWorld();
    const runEphemeral = w.docker.runEphemeral.bind(w.docker);
    w.docker.runEphemeral = async (opts: EphemeralOpts) => {
      if (opts.cmd.join(' ').includes('exec rclone size ')) throw new Error('(HTTP code 500) server error - request timed out');
      return runEphemeral(opts);
    };
    await w.offsite.uploadBackup(backup.id);
    const copy = copiesOf(w, backup.id)[0]!;
    expect(copy.status).toBe('complete');
    expect(copy.sizeBytes).toBeNull();
  });

  it('copies nothing from a backup whose folder is gone, empty or short of a file, and never makes the folder', async () => {
    const { w, dest, backup } = await uploadWorld();
    // Docker makes a folder that is missing where something mounts it, and rclone copies an empty one
    // without a complaint: nothing may mount the backup's folder before its files are vouched for.
    const attempt = async (error: string) => {
      w.offsite.requeue(backup);
      await expect(w.offsite.uploadBackup(backup.id)).rejects.toThrow(/every destination/);
      expect(copiesOf(w, backup.id)[0]).toMatchObject({ status: 'failed', error, nextAttemptAt: null });
    };
    const gone = `Backup #${backup.id}'s files are not on "local" any more, and "${dest.name}" has no whole copy of it: none can be made now.`;
    const mounted = () => rcloneCalls(w).filter((c) => (c.opts.binds ?? []).some((bind) => bind.startsWith(backup.path)));
    const files = fs.readdirSync(backup.path);
    const keep = path.join(w.config.srvRoot, 'kept');
    fs.cpSync(backup.path, keep, { recursive: true });

    // Gone, as after a reinstall of the disk, or with the disk not mounted.
    fs.rmSync(backup.path, { recursive: true, force: true });
    await attempt(gone);
    expect(fs.existsSync(backup.path)).toBe(false);
    // Empty, as Docker leaves a folder that was missing when something mounted it.
    fs.mkdirSync(backup.path);
    await attempt(gone);
    // Its sums, without the archive they list.
    fs.cpSync(keep, backup.path, { recursive: true });
    fs.rmSync(path.join(backup.path, 'files.tar.gz'));
    await attempt(
      `Backup #${backup.id}'s files on its server are incomplete or damaged - manifest.json or sha256sums is missing, or a file ` +
        `it lists is missing or no longer matches -, so a copy of them could not be fetched back: none was made at "${dest.name}". ` +
        'The backup stays on its server for a week, whatever retention says.',
    );
    expect(mounted()).toEqual([]);

    fs.cpSync(keep, backup.path, { recursive: true });
    expect(fs.readdirSync(backup.path).sort()).toEqual(files.sort());
    w.offsite.requeue(backup);
    await w.offsite.uploadBackup(backup.id);
    expect(copiesOf(w, backup.id)[0]!.status).toBe('complete');
  });

  it("settles a copy from its destination when the backup's folder is gone, as after an install from a snapshot", async () => {
    const { w, dest, backup } = await uploadWorld();
    // The old panel finished this upload after its snapshot was taken; this panel's database is that snapshot.
    fs.rmSync(backup.path, { recursive: true, force: true });
    w.docker.rcloneListing = () => ({ stdout: 'db.sql.gz\nfiles.tar.gz\nmanifest.json\nsha256sums\n', stderr: '', exitCode: 0 });
    const manifest = (patch: object) => () => ({ stdout: JSON.stringify({ slug: 'demo', type: 'scheduled', ...patch }), stderr: '', exitCode: 0 });
    let bytes = backup.sizeBytes!;
    w.docker.ephemeral = (opts) =>
      /exec rclone size /.test(opts.cmd.join(' ')) ? { stdout: JSON.stringify({ count: 4, bytes }), stderr: '', exitCode: 0 } : { stdout: '', stderr: '', exitCode: 0 };
    const attempt = async () => {
      w.offsite.requeue(backup);
      await expect(w.offsite.uploadBackup(backup.id)).rejects.toThrow(/every destination/);
      return copiesOf(w, backup.id)[0]!;
    };
    const notTaken = (why: string) =>
      `Backup #${backup.id}'s files are not on "local" any more, and what is at its copy's path at "${dest.name}" is not taken as its copy: ${why}. Look at ${copiesOf(w, backup.id)[0]!.remotePath} there by hand.`;

    // Another backup's files at its path are not this backup's copy.
    w.docker.rcloneCat = manifest({ slug: 'other' });
    expect(await attempt()).toMatchObject({ status: 'failed', startedAt: null, completedAt: null, nextAttemptAt: null, error: notTaken('its manifest.json names another backup') });
    // Nor another backup of the same site and kind: its size is another.
    w.docker.rcloneCat = manifest({});
    bytes = backup.sizeBytes! + 1;
    expect(await attempt()).toMatchObject({ status: 'failed', completedAt: null, error: notTaken(`it holds ${bytes} bytes, and the backup ${backup.sizeBytes}`) });

    // Not whole there: a file does not match.
    bytes = backup.sizeBytes!;
    w.docker.rcloneHashsum = () => ({ stdout: '', stderr: 'NOTICE: S3 bucket b: 1 differences found\nNOTICE: S3 bucket b: 1 matching files', exitCode: 1 });
    expect((await attempt()).error).toBe(
      `Backup #${backup.id}'s files are not on "local" any more, and its copy at "${dest.name}" is not whole - a file is missing there, or does not match its sha256sums -: none can be made now.`,
    );

    // Whole, and this backup's: complete, without a byte sent; the files check then keeps the backup there only.
    w.docker.rcloneHashsum = () => ({ stdout: '= db.sql.gz\n= files.tar.gz\n', stderr: 'NOTICE: S3 bucket b: 2 matching files', exitCode: 0 });
    w.offsite.requeue(backup);
    await w.offsite.uploadBackup(backup.id);
    expect(copiesOf(w, backup.id)[0]).toMatchObject({ status: 'complete', error: null });
    expect(rcloneCalls(w).filter((c) => /exec rclone (copy|check) /.test(c.argv))).toEqual([]);
    expect(fs.existsSync(backup.path)).toBe(false);
    expect(await w.core.backup.checkFiles(1)).toMatchObject({ gone: 1 });
    expect(w.db.select().from(backups).where(eq(backups.id, backup.id)).get()!.filesPresent).toBe(0);
  });

  it("settles a second destination's copy of a backup kept only offsite by then", async () => {
    const { w, backup } = await uploadWorld();
    addDestination(w, { name: 'second', backfill: 'all' });
    w.offsite.tick();
    const [first, second] = copiesOf(w, backup.id).sort((a, b) => a.destinationId - b.destinationId);
    // As a snapshot had them: one copy complete, the other still being made.
    w.db.update(backupCopies).set({ status: 'complete', completedAt: Date.now() }).where(eq(backupCopies.id, first!.id)).run();
    w.db.update(backupCopies).set({ status: 'uploading', startedAt: Date.now() }).where(eq(backupCopies.id, second!.id)).run();
    // On a panel installed from it: the folder is gone, so the files check keeps the backup offsite only.
    fs.rmSync(backup.path, { recursive: true, force: true });
    expect(await w.core.backup.checkFiles(1)).toMatchObject({ gone: 1 });
    w.db.delete(jobs).run();

    // Its other copy is still settled, from what that destination holds.
    expect(w.offsite.tick().enqueued).toBe(1);
    expect(w.db.select().from(jobs).where(eq(jobs.type, 'backup.offsite')).all()).toHaveLength(1);
    w.docker.rcloneListing = () => ({ stdout: 'db.sql.gz\nfiles.tar.gz\nmanifest.json\nsha256sums\n', stderr: '', exitCode: 0 });
    w.docker.rcloneCat = () => ({ stdout: JSON.stringify({ slug: 'demo', type: 'scheduled' }), stderr: '', exitCode: 0 });
    w.docker.ephemeral = (opts) =>
      /exec rclone size /.test(opts.cmd.join(' ')) ? { stdout: JSON.stringify({ count: 4, bytes: backup.sizeBytes }), stderr: '', exitCode: 0 } : { stdout: '', stderr: '', exitCode: 0 };
    await w.offsite.uploadBackup(backup.id);
    expect(copiesOf(w, backup.id).map((c) => c.status)).toEqual(['complete', 'complete']);
    expect(rcloneCalls(w).filter((c) => /exec rclone (copy|check) /.test(c.argv))).toEqual([]);
  });

  it('never sends what a folder holds for a backup kept only offsite: its copy is settled where it is', async () => {
    const { w, backup } = await uploadWorld();
    // Its row says its files left the server; what its folder holds now may be another backup's.
    w.db.update(backups).set({ filesPresent: 0 }).where(eq(backups.id, backup.id)).run();
    w.docker.rcloneListing = () => ({ stdout: 'db.sql.gz\nfiles.tar.gz\nmanifest.json\nsha256sums\n', stderr: '', exitCode: 0 });
    w.docker.rcloneCat = () => ({ stdout: JSON.stringify({ slug: 'demo', type: 'scheduled' }), stderr: '', exitCode: 0 });
    w.docker.ephemeral = (opts) =>
      /exec rclone size /.test(opts.cmd.join(' ')) ? { stdout: JSON.stringify({ count: 4, bytes: backup.sizeBytes }), stderr: '', exitCode: 0 } : { stdout: '', stderr: '', exitCode: 0 };
    await w.offsite.uploadBackup(backup.id);
    expect(copiesOf(w, backup.id)[0]!.status).toBe('complete');
    expect(rcloneCalls(w).filter((c) => /exec rclone (copy|check) /.test(c.argv))).toEqual([]);
  });

  it('marks the copy complete and stamps the destination', async () => {
    const { w, dest, backup } = await uploadWorld();
    await w.offsite.uploadBackup(backup.id);

    const copy = copiesOf(w, backup.id)[0]!;
    expect(copy.status).toBe('complete');
    expect(copy.completedAt).toBeGreaterThan(0);
    expect(w.db.select().from(backupDestinations).where(eq(backupDestinations.id, dest.id)).get()!.lastSuccessAt)
      .toBeGreaterThan(0);
  });

  it('pulls the rclone image when the server has not got it', async () => {
    const { w, backup } = await uploadWorld();
    await w.offsite.uploadBackup(backup.id);
    expect(w.docker.calls.filter((c) => c.method === 'pullImage')).toHaveLength(1);
    w.docker.images.add(w.config.rcloneImage);
    w.offsite.requeue(backup);
    await w.offsite.uploadBackup(backup.id);
    expect(w.docker.calls.filter((c) => c.method === 'pullImage')).toHaveLength(1);
  });

  it('backs a failure off, then gives up and stops retrying', async () => {
    const { w, backup } = await uploadWorld();
    const fail = () => {
      w.docker.execQueue.push({ stdout: '', stderr: 'AccessDenied', exitCode: 1 });
    };
    const attempt = async () => {
      fail();
      await w.offsite.uploadBackup(backup.id).catch(() => undefined);
      const copy = copiesOf(w, backup.id)[0]!;
      // Re-arm: the reconciler would do this once nextAttemptAt came due.
      if (copy.nextAttemptAt !== null) {
        w.db.update(backupCopies).set({ nextAttemptAt: 1 }).where(eq(backupCopies.id, copy.id)).run();
      }
      return copy;
    };

    const first = await attempt();
    expect(first.status).toBe('failed');
    expect(first.attempts).toBe(1);
    expect(first.error).toContain('AccessDenied');
    expect(first.nextAttemptAt).toBeGreaterThan(Date.now());

    await attempt();
    const third = await attempt();
    expect(third.attempts).toBe(3);
    const fourth = await attempt();
    // Out of attempts: the row stays (the failures view shows it) but nothing retries it.
    expect(fourth.attempts).toBe(4);
    expect(fourth.nextAttemptAt).toBeNull();
    expect(w.offsite.tick().enqueued).toBe(0);
  });

  it('succeeds when one destination works and fails only when every one does', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    addDestination(w, { name: 'good' });
    addDestination(w, { name: 'bad' });
    const backup = await w.core.backup.create(site, 'scheduled', {});
    w.offsite.tick();

    // First destination's four commands succeed, the second's copy fails.
    w.docker.execQueue.push(
      { stdout: '', stderr: '', exitCode: 0 },
      { stdout: '', stderr: '', exitCode: 0 },
      { stdout: '', stderr: '', exitCode: 0 },
      { stdout: '{"bytes":10}', stderr: '', exitCode: 0 },
      { stdout: '', stderr: 'no route to host', exitCode: 1 },
    );
    const result = await w.offsite.uploadBackup(backup.id);
    expect(result).toMatchObject({ ok: 1, failed: 1 });
    expect(copiesOf(w, backup.id).map((c) => c.status).sort()).toEqual(['complete', 'failed']);

    // Both failing is a failed job: this backup is nowhere.
    w.offsite.requeue(backup);
    w.docker.execQueue.push({ stdout: '', stderr: 'x', exitCode: 1 }, { stdout: '', stderr: 'x', exitCode: 1 });
    await expect(w.offsite.uploadBackup(backup.id)).rejects.toThrow(/every destination/);
  });

  it('stops gracefully when the backup is deleted mid-flight', async () => {
    const { w, backup } = await uploadWorld();
    w.db.delete(backups).where(eq(backups.id, backup.id)).run();
    await expect(w.offsite.uploadBackup(backup.id)).resolves.toMatchObject({ ok: 0, failed: 0 });
  });
});

describe('crash recovery', () => {
  it('resets a copy left "uploading" by a restart, so the backup is not stuck forever', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    addDestination(w);
    const backup = await w.core.backup.create(site, 'scheduled', {});
    w.offsite.tick();
    const copy = copiesOf(w, backup.id)[0]!;
    // What a panel killed mid-transfer leaves behind: the job row is marked failed on the
    // next boot, the copy row is not - and `uploading` is neither retried nor deletable.
    w.db.update(backupCopies).set({ status: 'uploading' }).where(eq(backupCopies.id, copy.id)).run();
    w.db.update(jobs).set({ status: 'failed' }).where(eq(jobs.type, 'backup.offsite')).run();

    expect(() => w.core.backup.assertDeletable(backup)).toThrow(/being copied to a remote destination/);
    const { enqueued } = w.offsite.tick();
    expect(copiesOf(w, backup.id)[0]!.status).toBe('pending');
    expect(enqueued).toBe(1);
    expect(() => w.core.backup.assertDeletable(backup)).toThrow(/backup\.offsite/); // now it is the new job
  });

  it('leaves an upload that really is running alone', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    addDestination(w);
    const backup = await w.core.backup.create(site, 'scheduled', {});
    w.offsite.tick(); // enqueues a job that is still queued
    const copy = copiesOf(w, backup.id)[0]!;
    w.db.update(backupCopies).set({ status: 'uploading' }).where(eq(backupCopies.id, copy.id)).run();

    w.offsite.tick();
    expect(copiesOf(w, backup.id)[0]!.status).toBe('uploading');
  });
});

describe('retention and deletion', () => {
  const seedCompleteCopy = (w: TestWorld, backup: BackupRow, dest: BackupDestinationRow, at = Date.now()) =>
    w.db
      .insert(backupCopies)
      .values({
        backupId: backup.id,
        destinationId: dest.id,
        status: 'complete',
        remotePath: `b/panel.example.com/${backup.siteSlug}/${path.basename(backup.path)}`,
        completedAt: at,
        createdAt: at,
      })
      .returning()
      .get();

  it('local pruning keeps a backup that exists offsite, as offsite-only', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const dest = addDestination(w);
    const old = await w.core.backup.create(site, 'scheduled', {});
    await new Promise((r) => setTimeout(r, 5));
    await w.core.backup.create(site, 'scheduled', {});
    seedCompleteCopy(w, old, dest);

    expect(await w.core.backup.prune(1)).toEqual({ deleted: 0, offsiteOnly: 1 });
    const row = w.db.select().from(backups).where(eq(backups.id, old.id)).get()!;
    expect(row.filesPresent).toBe(0);
    expect(fs.existsSync(old.path)).toBe(false);
    // Still listed, still restorable after a fetch.
    expect(row.sizeBytes).toBeGreaterThan(0);
  });

  it('local pruning skips a backup whose upload has not happened yet', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    addDestination(w);
    const old = await w.core.backup.create(site, 'scheduled', {});
    await new Promise((r) => setTimeout(r, 5));
    await w.core.backup.create(site, 'scheduled', {});
    w.offsite.tick(); // creates the pending rows

    expect(await w.core.backup.prune(1)).toEqual({ deleted: 0, offsiteOnly: 0 });
    expect(fs.existsSync(old.path)).toBe(true);
  });

  it('local pruning still deletes outright when nothing is offsite', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const old = await w.core.backup.create(site, 'scheduled', {});
    await new Promise((r) => setTimeout(r, 5));
    await w.core.backup.create(site, 'scheduled', {});

    expect(await w.core.backup.prune(1)).toEqual({ deleted: 1, offsiteOnly: 0 });
    expect(w.db.select().from(backups).all()).toHaveLength(1);
  });

  it('offsite retention purges the oldest extras, per site', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const dest = addDestination(w);
    const made: BackupRow[] = [];
    for (let i = 0; i < 4; i++) {
      made.push(await w.core.backup.create(site, 'scheduled', {}));
      await new Promise((r) => setTimeout(r, 5));
    }
    for (const b of made) seedCompleteCopy(w, b, dest, b.createdAt);
    // Past the server's retention: the files went, the copies are what is left.
    for (const b of made.slice(0, 2)) await w.core.backup.removeLocalFiles(b);

    expect(await w.offsite.applyRetention(keepCopies(2))).toBe(2);
    const purges = rcloneCalls(w).filter((c) => c.argv.includes(' purge '));
    expect(purges).toHaveLength(2);
    // The two oldest go; the two newest stay.
    expect(purges.map((p) => p.argv)).toEqual(
      expect.arrayContaining([expect.stringContaining(path.basename(made[0]!.path))]),
    );
    const left = w.db.select().from(backupCopies).all();
    expect(left).toHaveLength(2);
    expect(left.map((c) => c.backupId).sort()).toEqual([made[2]!.id, made[3]!.id].sort());
  });

  it('never deletes anything at a destination whose provider owns retention', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const dest = addDestination(w, { retentionMode: 'external' });
    for (let i = 0; i < 3; i++) {
      seedCompleteCopy(w, await w.core.backup.create(site, 'scheduled', {}), dest);
      await new Promise((r) => setTimeout(r, 5));
    }
    for (const b of w.db.select().from(backups).all()) await w.core.backup.removeLocalFiles(b);
    expect(await w.offsite.applyRetention({ countFor: () => ({ count: 1, isServers: false }), daysFor: () => 1, shortestDays: 1 }, undefined, Date.now() + 10 * DAY)).toBe(0);
    expect(rcloneCalls(w).filter((c) => c.argv.includes(' purge '))).toHaveLength(0);
    expect(w.db.select().from(backupCopies).all()).toHaveLength(3);
  });

  it('refuses to delete a backup that is being uploaded right now', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const dest = addDestination(w);
    const backup = await w.core.backup.create(site, 'scheduled', {});
    const copy = seedCompleteCopy(w, backup, dest);
    w.db.update(backupCopies).set({ status: 'uploading' }).where(eq(backupCopies.id, copy.id)).run();

    expect(() => w.core.backup.assertDeletable(backup)).toThrow(/being copied to a remote destination/);
  });

  it('refuses to delete a backup an offsite job is queued for', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    addDestination(w);
    const backup = await w.core.backup.create(site, 'scheduled', {});
    w.offsite.tick();
    // The job carries no siteId (its lane is its own), so only the payload identifies it.
    expect(() => w.core.backup.assertDeletable(backup)).toThrow(/backup\.offsite/);
  });

  it('purging a destination removes only the paths this panel wrote', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const dest = addDestination(w);
    const backup = await w.core.backup.create(site, 'scheduled', {});
    const copy = seedCompleteCopy(w, backup, dest);

    await w.offsite.purgeCopies([copy]);
    const purge = rcloneCalls(w).find((c) => c.argv.includes(' purge '))!;
    expect(purge.argv).toContain(`DEST:${copy.remotePath}`);
    // Never the prefix itself: another panel may share the bucket.
    expect(purge.argv).not.toMatch(/purge DEST:b\/panel\.example\.com'?$/);
    expect(w.db.select().from(backupCopies).all()).toHaveLength(0);
  });

  it('dropEmptyBackups removes rows with no files and no copies left', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const dest = addDestination(w);
    const backup = await w.core.backup.create(site, 'scheduled', {});
    const copy = seedCompleteCopy(w, backup, dest);
    await w.core.backup.removeLocalFiles(backup);

    expect(w.offsite.dropEmptyBackups()).toBe(0); // still has a copy
    await w.offsite.purgeCopies([copy]);
    expect(w.offsite.dropEmptyBackups()).toBe(1);
    expect(w.db.select().from(backups).all()).toHaveLength(0);
  });
});

describe('remote retention', () => {
  /** A copy of `backup` at `dest`, complete unless `patch` says otherwise. */
  const copyAt = (w: TestWorld, backup: BackupRow, dest: BackupDestinationRow, patch: Partial<typeof backupCopies.$inferInsert> = {}) =>
    w.db
      .insert(backupCopies)
      .values({
        backupId: backup.id,
        destinationId: dest.id,
        status: 'complete',
        remotePath: `b/panel.example.com/${backup.siteSlug}/${path.basename(backup.path)}`,
        completedAt: backup.createdAt,
        createdAt: backup.createdAt,
        ...patch,
      })
      .returning()
      .get();
  /** `n` backups of the site, oldest first, the oldest `n` days old, a day apart. */
  const dailyBackups = async (w: TestWorld, site: SiteRow, n: number, type: 'scheduled' | 'manual' | 'pre_update' = 'scheduled') => {
    const made: BackupRow[] = [];
    for (let i = 0; i < n; i++) {
      const b = await w.core.backup.create(site, type, {});
      const createdAt = Date.now() - (n - i) * DAY;
      w.db.update(backups).set({ createdAt }).where(eq(backups.id, b.id)).run();
      made.push({ ...b, createdAt });
    }
    return made;
  };
  /** As the server's retention leaves a backup it took the files of: listed as remote only. */
  const offServer = async (w: TestWorld, ...made: BackupRow[]) => {
    for (const b of made) await w.core.backup.removeLocalFiles(b);
  };
  const copiedIds = (w: TestWorld) => w.db.select().from(backupCopies).all().map((c) => c.backupId).sort((a, b) => a - b);
  const rowIds = (w: TestWorld) => w.db.select().from(backups).all().map((r) => r.id).sort((a, b) => a - b);

  it("purges the copies of backups past their site's newest N, only once the files have left the server", async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const dest = addDestination(w);
    const [b1, b2, b3, b4] = await dailyBackups(w, site, 4);
    for (const b of [b1!, b2!, b3!, b4!]) copyAt(w, b, dest);
    await offServer(w, b1!, b2!);

    // b3 is past the newest 1 as well, but still on its server: its copy stays, and is not made again.
    expect(await w.offsite.applyRetention(keepCopies(1))).toBe(2);
    expect(copiedIds(w)).toEqual([b3!.id, b4!.id]);
    // The two remote only ones are gone with their last copy.
    expect(rowIds(w)).toEqual([b3!.id, b4!.id]);
    expect(w.offsite.tick().created).toBe(0);
  });

  it("keeps the newest copy each site has at a destination, a deleted site's counted apart from the one that took its name", async () => {
    const w = await makeWorld({ exec: hostExec });
    const old = makeSite(w, 'shop');
    const dest = addDestination(w);
    // Its newest never reached this destination: the newest copy here is the one before it.
    const [o1, o2] = await dailyBackups(w, old, 3);
    copyAt(w, o1!, dest);
    copyAt(w, o2!, dest);
    await offServer(w, o1!, o2!);
    // The site is deleted, and a new one takes its name and two backups of its own.
    w.db.delete(sites).where(eq(sites.id, old.id)).run();
    const site = makeSite(w, 'shop');
    const [n1, n2] = await dailyBackups(w, site, 2);
    copyAt(w, n1!, dest);
    copyAt(w, n2!, dest);

    // Each by its own ranking: the new site's are on its server, and stay; of the deleted site's,
    // past the count of 1, the newest copy here stays.
    expect(await w.offsite.applyRetention(keepCopies(1))).toBe(1);
    expect(copiedIds(w)).toEqual([o2!.id, n1!.id, n2!.id]);
  });

  it('purges copies past their keep period, but for the newest complete one of each site there', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const dest = addDestination(w);
    const [b1, b2, b3] = await dailyBackups(w, site, 3, 'pre_update');
    copyAt(w, b1!, dest);
    copyAt(w, b2!, dest);
    copyAt(w, b3!, dest, { status: 'failed', nextAttemptAt: null });
    await offServer(w, b1!, b2!, b3!);

    expect(await w.offsite.applyRetention(keepDays(0.5))).toBe(1);
    expect(w.db.select().from(backupCopies).where(eq(backupCopies.status, 'complete')).all().map((c) => c.backupId)).toEqual([b2!.id]);
  });

  it("keeps scheduled backups' copies by the count alone, whatever their age", async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const dest = addDestination(w);
    const made = await dailyBackups(w, site, 3);
    for (const b of made) copyAt(w, b, dest);
    await offServer(w, ...made);
    expect(await w.offsite.applyRetention(keepDays(0.5))).toBe(0);
    expect(copiedIds(w)).toEqual(made.map((b) => b.id).sort((a, b) => a - b));
  });

  it("keeps manual and final backups' copies, whatever their age", async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const dest = addDestination(w);
    const [manual] = await dailyBackups(w, site, 1, 'manual');
    const [, newer] = await dailyBackups(w, site, 2);
    copyAt(w, manual!, dest);
    copyAt(w, newer!, dest);
    await offServer(w, manual!);
    expect(await w.offsite.applyRetention({ countFor: () => ({ count: 1, isServers: true }), daysFor: () => 0.5, shortestDays: 0.5 })).toBe(0);
    expect(copiedIds(w)).toEqual([manual!.id, newer!.id].sort((a, b) => a - b));
  });

  it("counts a destination's own copies when the count is the remote copies' own, a paused one's included", async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const paused = addDestination(w);
    const old = await dailyBackups(w, site, 6);
    // The three oldest reached it and left the server; it was paused before the three newest.
    for (const b of old.slice(0, 3)) copyAt(w, b, paused);
    await offServer(w, ...old.slice(0, 3));
    w.offsite.update(paused.id, { enabled: false });

    // Its newest 3 are those three: as a destination's own count of 3 kept them before.
    expect(await w.offsite.applyRetention(keepCopies(3, true))).toBe(0);
    // As on the server, the site's newest 3 backups are the ones it does not have: all but its newest copy go.
    expect(await w.offsite.applyRetention(keepCopies(3))).toBe(2);
    expect(copiedIds(w)).toEqual([old[2]!.id]);
  });

  it('leaves a copy alone once its destination is switched to the provider managing retention', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const dest = addDestination(w);
    const [b1, b2] = await dailyBackups(w, site, 2);
    copyAt(w, b1!, dest);
    copyAt(w, b2!, dest);
    await offServer(w, b1!, b2!);
    // Switched while the run is going, here as the first copy is reached.
    const policy: RemoteRetention = {
      countFor: () => ({ count: 0, isServers: true }),
      shortestDays: 0.5,
      daysFor: () => {
        w.offsite.update(dest.id, { retentionMode: 'external' });
        return 0.5;
      },
    };
    expect(await w.offsite.applyRetention(policy)).toBe(0);
    // The panel still knows where both are: Fetch back works.
    expect(copiedIds(w)).toEqual([b1!.id, b2!.id]);
    expect(rowIds(w)).toEqual([b1!.id, b2!.id]);
  });

  it('leaves a copy alone while it is fetched back, or its backup is being deleted', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const dest = addDestination(w);
    const [b1, b2, b3] = await dailyBackups(w, site, 3);
    for (const b of [b1!, b2!, b3!]) copyAt(w, b, dest);
    await offServer(w, b1!, b2!);
    w.worker.enqueue('backup.fetch', { backupId: b1!.id, destinationId: dest.id }, undefined, { lane: 'offsite:1' });
    w.worker.enqueue('backup.delete', { backupIds: [b2!.id] }, undefined, { lane: 'backup-delete' });

    expect(await w.offsite.applyRetention(keepCopies(1))).toBe(0);
    expect(copiedIds(w)).toEqual([b1!.id, b2!.id, b3!.id]);
  });
});

describe('Settings -> Backups, for the remote copies', () => {
  const log = { info: () => undefined, warn: () => undefined };
  const copyAt = (w: TestWorld, backup: BackupRow, dest: BackupDestinationRow, status = 'complete') =>
    w.db
      .insert(backupCopies)
      .values({
        backupId: backup.id,
        destinationId: dest.id,
        status,
        remotePath: `b/panel.example.com/${backup.siteSlug}/${path.basename(backup.path)}`,
        completedAt: status === 'complete' ? Date.now() : null,
        createdAt: Date.now(),
      })
      .returning()
      .get();
  const fourCopied = async (w: TestWorld) => {
    const site = makeSite(w);
    const dest = addDestination(w);
    const made: BackupRow[] = [];
    for (let i = 0; i < 4; i++) {
      made.push(await w.core.backup.create(site, 'scheduled', {}));
      await new Promise((r) => setTimeout(r, 5));
    }
    for (const b of made) copyAt(w, b, dest);
    return { site, dest, made };
  };
  const rowOf = (w: TestWorld, id: number) => w.db.select().from(backups).where(eq(backups.id, id)).get();
  const removeOnce = (w: TestWorld, id: number) => w.offsite.removeLocalOnceCopied(id);

  it('keeps remote copies as on the server when nothing is set: no backup is left remote only', async () => {
    const w = await makeWorld({ exec: hostExec });
    const { made } = await fourCopied(w);
    w.deps.settings.update({ backupRetention: 2 });

    await runHousekeeping(w.core, log);
    expect(w.db.select().from(backups).all().map((r) => [r.id, r.filesPresent])).toEqual([
      [made[2]!.id, 1],
      [made[3]!.id, 1],
    ]);
    expect(w.db.select().from(backupCopies).all().map((c) => c.backupId).sort((a, b) => a - b)).toEqual([made[2]!.id, made[3]!.id]);
  });

  it('keeps them for longer when the remote copies have a count of their own', async () => {
    const w = await makeWorld({ exec: hostExec });
    const { made } = await fourCopied(w);
    w.deps.settings.update({ backupRetention: 2, remoteBackupRetention: 3 });

    await runHousekeeping(w.core, log);
    expect(rowOf(w, made[0]!.id)).toBeUndefined();
    expect(rowOf(w, made[1]!.id)!.filesPresent).toBe(0); // remote only
    expect(rowOf(w, made[2]!.id)!.filesPresent).toBe(1);
    expect(w.db.select().from(backupCopies).all()).toHaveLength(3);
  });

  it('keeps a copy while its backup is on the server, however short the remote values', async () => {
    const w = await makeWorld({ exec: hostExec });
    const { made } = await fourCopied(w);
    w.deps.settings.update({ backupRetention: 10, remoteBackupRetention: 1 });

    expect((await runHousekeeping(w.core, log)).offsiteCopiesPurged).toBe(0);
    expect(w.db.select().from(backupCopies).all()).toHaveLength(4);
    // And nothing to make again the next minute.
    expect(w.offsite.tick().created).toBe(0);
    expect(made.map((b) => rowOf(w, b.id)!.filesPresent)).toEqual([1, 1, 1, 1]);
  });

  it("follows a site's own keep period, unless the remote copies have one of their own", async () => {
    for (const remoteBackupKeepDays of [null, 30]) {
      const w = await makeWorld({ exec: hostExec });
      const site = makeSite(w);
      const dest = addDestination(w);
      const old = await w.core.backup.create(site, 'pre_update', {});
      w.db.update(backups).set({ createdAt: Date.now() - 10 * DAY }).where(eq(backups.id, old.id)).run();
      const newest = await w.core.backup.create(site, 'pre_update', {});
      copyAt(w, old, dest);
      copyAt(w, newest, dest);
      w.db.update(sites).set({ backupKeepDays: 7 }).where(eq(sites.id, site.id)).run();
      w.deps.settings.update({ backupKeepDays: 60, remoteBackupKeepDays });

      await runHousekeeping(w.core, log);
      // Past the site's 7 days on the server either way; at the destination, gone with it, or kept
      // for the remote copies' own 30 days.
      if (remoteBackupKeepDays === null) expect(rowOf(w, old.id)).toBeUndefined();
      else expect(rowOf(w, old.id)!.filesPresent).toBe(0);
      expect(rowOf(w, newest.id)!.filesPresent).toBe(1);
    }
  });

  it("keeps a site's remote copies for its own days, before Settings'; a deleted site's go by Settings'", async () => {
    for (const own of [null, 90, 'deleted'] as const) {
      const w = await makeWorld({ exec: hostExec });
      const site = makeSite(w);
      const dest = addDestination(w);
      w.deps.settings.update({ backupKeepDays: 7, remoteBackupKeepDays: 30 });
      const aged = async (days: number) => {
        const row = await w.core.backup.create(site, 'pre_update', {});
        w.db.update(backups).set({ createdAt: Date.now() - days * DAY }).where(eq(backups.id, row.id)).run();
        copyAt(w, row, dest);
        return row;
      };
      const forty = await aged(40);
      const hundred = await aged(100);
      copyAt(w, await w.core.backup.create(site, 'pre_update', {}), dest);
      w.deps.sites.setBackupSettings(site.slug, { remoteKeepDays: own === null ? null : 90 });
      // Its site deleted: the backups keep no site id, as BackupService.keepDaysOf reads them.
      if (own === 'deleted') w.db.update(backups).set({ siteId: null }).run();

      await runHousekeeping(w.core, log);
      // Past the 7 days on the server, both leave it. At the destination, the 40-day-old copy stays
      // for the site's own 90 days alone; the 100-day-old one is past either.
      if (own === 90) expect(copiesOf(w, forty.id)).toHaveLength(1);
      else expect(rowOf(w, forty.id), String(own)).toBeUndefined();
      expect(rowOf(w, hundred.id), String(own)).toBeUndefined();
    }
  });

  it('sorts out the copies not due from periods read once, as daysFor would for each', async () => {
    const w = await makeWorld({ exec: hostExec });
    const sitesBy = { own: makeSite(w, 'own'), server: makeSite(w, 'server'), plain: makeSite(w, 'plain') };
    w.deps.sites.setBackupSettings('own', { remoteKeepDays: 90, keepDays: 3 });
    w.deps.sites.setBackupSettings('server', { keepDays: 14 });
    const rows = await Promise.all(Object.values(sitesBy).map((site) => w.core.backup.create(site, 'pre_update', {})));
    const gone = await w.core.backup.create(sitesBy.plain, 'pre_update', {});
    w.db.update(backups).set({ siteId: null }).where(eq(backups.id, gone.id)).run();
    for (const remoteBackupKeepDays of [null, 30]) {
      for (const backupKeepDays of [0, 7]) {
        w.deps.settings.update({ backupKeepDays, remoteBackupKeepDays });
        const policy = w.offsite.retention();
        const all = policy.daysForAll!();
        for (const row of [...rows, gone]) {
          const fresh = rowOf(w, row.id)!;
          expect(all(fresh), `${fresh.siteSlug} ${remoteBackupKeepDays} ${backupKeepDays}`).toBe(policy.daysFor(fresh));
        }
      }
    }
  });

  it('keeps the files after the upload by default, and removes them once copied when the server keeps none', async () => {
    for (const keepLocal of [true, false]) {
      const w = await makeWorld({ exec: hostExec });
      const site = makeSite(w);
      addDestination(w);
      const backup = await w.core.backup.create(site, 'scheduled', {});
      if (!keepLocal) w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 10 });
      w.offsite.tick();
      const job = w.db.select().from(jobs).where(eq(jobs.type, 'backup.offsite')).get()!;

      await backupOffsite(new JobContext(job.id, { backupId: backup.id }, w.db) as never, w.core);
      expect(copiesOf(w, backup.id)[0]!.status).toBe('complete');
      expect(rowOf(w, backup.id)!.filesPresent).toBe(keepLocal ? 1 : 0);
      expect(fs.existsSync(backup.path)).toBe(keepLocal);
    }
  });

  it('removes them only once every copy is done, and not during a download or after a fetch back', async () => {
    const w = await makeWorld({ exec: hostExec });
    w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 10 });
    const site = makeSite(w);
    const one = addDestination(w);
    const two = addDestination(w, { name: 'second' });
    const backup = await w.core.backup.create(site, 'scheduled', {});
    await w.core.backup.create(site, 'scheduled', {}); // a newer one: this is not the site's newest
    copyAt(w, backup, one);
    const second = copyAt(w, backup, two, 'pending');

    for (const patch of [{ status: 'pending' }, { status: 'failed', nextAttemptAt: Date.now() + 60_000 }, { status: 'failed', nextAttemptAt: null }]) {
      w.db.update(backupCopies).set(patch).where(eq(backupCopies.id, second.id)).run();
      expect(await removeOnce(w, backup.id)).toBe(false);
    }
    w.db.update(backupCopies).set({ status: 'complete', nextAttemptAt: null }).where(eq(backupCopies.id, second.id)).run();
    const reading = w.core.backup.startReading(backup.id);
    expect(await removeOnce(w, backup.id)).toBe(false);
    reading();
    w.db
      .insert(jobs)
      .values({ type: 'backup.fetch', payload: JSON.stringify({ backupId: backup.id, destinationId: one.id }), status: 'succeeded', createdAt: Date.now(), finishedAt: Date.now() })
      .run();
    expect(await removeOnce(w, backup.id)).toBe(false);
    expect(fs.existsSync(backup.path)).toBe(true);

    w.db.delete(jobs).where(eq(jobs.type, 'backup.fetch')).run();
    expect(await removeOnce(w, backup.id)).toBe(true);
    expect(fs.existsSync(backup.path)).toBe(false);
  });

  it('waits for a destination that takes the backup and has no copy of it yet', async () => {
    const w = await makeWorld({ exec: hostExec });
    w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 10 });
    const site = makeSite(w);
    const one = addDestination(w);
    const backup = await w.core.backup.create(site, 'scheduled', {});
    await w.core.backup.create(site, 'scheduled', {});
    copyAt(w, backup, one);
    // Added since, to copy every backup there is: its turn comes first.
    const added = addDestination(w, { name: 'added', backfill: 'all' });
    expect(await removeOnce(w, backup.id)).toBe(false);
    // Paused, it takes nothing.
    w.offsite.update(added.id, { enabled: false });
    expect(await removeOnce(w, backup.id)).toBe(true);
  });

  it("keeps the panel's newest snapshot, and a site's newest when its only copies are where the provider decides", async () => {
    const w = await makeWorld({ exec: hostExec });
    w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 10 });
    const dest = addDestination(w, { retentionMode: 'external' });
    const snapshotNow = async () => {
      const job = w.worker.enqueue('panel.snapshot', {}, undefined, { serverId: 1 });
      await panelSnapshot(new JobContext(job.id, {}, w.db) as never, w.core);
      const snapshot = w.db.select().from(backups).where(eq(backups.type, 'panel')).orderBy(desc(backups.id)).get()!;
      // The snapshot's own kick made a pending copy and queued its upload: it is uploaded here.
      w.db.delete(backupCopies).where(eq(backupCopies.backupId, snapshot.id)).run();
      w.db.update(jobs).set({ status: 'succeeded' }).run();
      copyAt(w, snapshot, dest);
      return snapshot;
    };
    const snapshot = await snapshotNow();
    expect(await removeOnce(w, snapshot.id)).toBe(false);
    // Once a newer one is there it leaves as a site's backup does, after a copy compared.
    await new Promise((r) => setTimeout(r, 5));
    const newer = await snapshotNow();
    expect(await removeOnce(w, snapshot.id)).toBe(true);
    expect(rowOf(w, snapshot.id)!.filesPresent).toBe(0);
    expect(rcloneCalls(w).some((c) => / check /.test(c.argv))).toBe(true);
    expect(await removeOnce(w, newer.id)).toBe(false);

    const site = makeSite(w);
    const first = await w.core.backup.create(site, 'scheduled', {});
    copyAt(w, first, dest);
    expect(await removeOnce(w, first.id)).toBe(false);
    await w.core.backup.create(site, 'scheduled', {});
    expect(await removeOnce(w, first.id)).toBe(true);
  });

  it("leaves a copied backup's files to the compare when the server keeps none, past the remote count too", async () => {
    // The remote count keeps 1, and the newer backups have no copy yet: the server's ranking is past
    // the older ones, but their copies are the newest the destination has, and stay. Their files
    // are the way back if those copies are not what they should be.
    const w = await makeWorld({ exec: hostExec });
    w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 1, backupKeepDays: 30 });
    const dest = addDestination(w);
    const snapshotNow = async () => {
      const job = w.worker.enqueue('panel.snapshot', {}, undefined, { serverId: 1 });
      await panelSnapshot(new JobContext(job.id, {}, w.db) as never, w.core);
      const snapshot = w.db.select().from(backups).where(eq(backups.type, 'panel')).orderBy(desc(backups.id)).get()!;
      w.db.delete(backupCopies).where(eq(backupCopies.backupId, snapshot.id)).run(); // its kick's pending copy
      w.db.update(jobs).set({ status: 'succeeded' }).run();
      await new Promise((r) => setTimeout(r, 5));
      return snapshot;
    };
    const olderSnapshot = await snapshotNow();
    await snapshotNow();
    const site = makeSite(w);
    // Past the 30 days, and copied: the days leave it to the compare as well.
    const beforeUpdate = await w.core.backup.create(site, 'pre_update', {});
    w.db.update(backups).set({ createdAt: Date.now() - 40 * DAY }).where(eq(backups.id, beforeUpdate.id)).run();
    const olderBackup = await w.core.backup.create(site, 'scheduled', {});
    await new Promise((r) => setTimeout(r, 5));
    await w.core.backup.create(site, 'scheduled', {});
    // Only the older ones have reached the destination.
    w.db.delete(backupCopies).run();
    w.db.update(jobs).set({ status: 'succeeded' }).run();
    for (const row of [olderSnapshot, beforeUpdate, olderBackup]) copyAt(w, row, dest);

    await runHousekeeping(w.core, log);
    for (const row of [olderSnapshot, beforeUpdate, olderBackup]) {
      expect(rowOf(w, row.id)!.filesPresent, row.type).toBe(1);
      expect(copiesOf(w, row.id)[0]!.status, row.type).toBe('complete');
    }
    // The compare: a copy that is not whole keeps the files, and one that is lets them go.
    w.docker.ephemeral = (opts) => (opts.cmd.join(' ').includes(' check ') ? missingFile : ok);
    expect(await removeOnce(w, olderSnapshot.id).catch(() => false)).toBe(false);
    expect(rowOf(w, olderSnapshot.id)!.filesPresent).toBe(1);
    w.docker.ephemeral = null;
    expect(await removeOnce(w, olderBackup.id)).toBe(true);
    expect(rowOf(w, olderBackup.id)!.filesPresent).toBe(0);
  });

  it("keeps each site's own remote count, and lets the backups of a site that keeps none on the server leave", async () => {
    const w = await makeWorld({ exec: hostExec });
    w.deps.settings.update({ backupRetention: 10, remoteBackupRetention: 3 });
    const dest = addDestination(w);
    const made = new Map<string, BackupRow[]>();
    for (const slug of ['mine', 'theirs']) {
      const site = makeSite(w, slug);
      const rows: BackupRow[] = [];
      for (let i = 0; i < 4; i++) {
        rows.push(await w.core.backup.create(site, 'scheduled', {}));
        await new Promise((r) => setTimeout(r, 5));
      }
      made.set(slug, rows);
    }
    w.db.delete(backupCopies).run();
    w.db.update(jobs).set({ status: 'succeeded' }).run();
    for (const rows of made.values()) for (const row of rows) copyAt(w, row, dest);

    // Its own: none on the server, and 1 remotely. The other site goes by Settings: 10 and 3.
    w.deps.sites.setBackupSettings('mine', { onServer: 0, remoteCopies: 1 });
    expect(await removeOnce(w, made.get('theirs')![0]!.id)).toBe(false);
    for (const row of made.get('mine')!.slice(0, 3)) expect(await removeOnce(w, row.id)).toBe(true);
    // Its newest leaves as well: its only copy is at a destination the panel prunes.
    expect(await removeOnce(w, made.get('mine')![3]!.id)).toBe(true);
    for (const row of made.get('theirs')!) await w.core.backup.removeLocalFiles(rowOf(w, row.id)!);

    expect(await w.offsite.applyRetention()).toBe(3 + 1);
    expect(copiesOf(w, made.get('mine')![3]!.id)).toHaveLength(1);
    expect(made.get('theirs')!.map((row) => copiesOf(w, row.id).length)).toEqual([0, 1, 1, 1]);
  });

  it('queues, reads back and spares by age only the backups of a site that keeps none on the server', async () => {
    const w = await makeWorld({ exec: hostExec });
    // Remote copies past the server's days stay: what retention takes on the server shows.
    w.deps.settings.update({ backupRetention: 10, remoteBackupRetention: 3, backupKeepDays: 30, remoteBackupKeepDays: 365 });
    addDestination(w, {
      provider: 'ftp',
      config: { host: 'ftp.example.com', port: '21', user: 'backup', tls: 'explicit', path: 'backups' },
      secrets: { pass: 'sekrit' },
    });
    const dest = w.offsite.list()[0]!;
    const mine = makeSite(w, 'mine');
    const theirs = makeSite(w, 'theirs');
    w.deps.sites.setBackupSettings('mine', { onServer: 0 });

    // The upload is read back where the site's files are to leave the server, and only there.
    const readBack = async (site: SiteRow) => {
      const backup = await w.core.backup.create(site, 'scheduled', {});
      w.offsite.tick();
      const before = rcloneCalls(w).length;
      await w.offsite.uploadBackup(backup.id);
      return rcloneCalls(w).slice(before).some((c) => / check /.test(c.argv) && c.argv.includes('--download'));
    };
    expect(await readBack(mine)).toBe(true);
    expect(await readBack(theirs)).toBe(false);

    // A backup copied earlier leaves through a queued compare: the site's that keeps none, alone.
    const older = { mine: await w.core.backup.create(mine, 'scheduled', {}), theirs: await w.core.backup.create(theirs, 'scheduled', {}) };
    w.db.delete(backupCopies).where(inArray(backupCopies.backupId, [older.mine.id, older.theirs.id])).run();
    w.db.update(jobs).set({ status: 'succeeded' }).run();
    copyAt(w, older.mine, dest);
    copyAt(w, older.theirs, dest);
    w.offsite.tick();
    const leaving = w.db.select().from(jobs).where(eq(jobs.type, 'backup.offsite')).all().filter((j) => (JSON.parse(j.payload) as { leaveServer?: boolean }).leaveServer);
    expect(leaving.map((j) => j.siteSlug)).toEqual(['mine']);
    w.db.update(jobs).set({ status: 'succeeded' }).run();

    // Past their days, a copied backup of each: the one of the site that keeps none waits for the
    // compare; the other's files go, as its copy stays.
    const aged = (site: SiteRow) => w.core.backup.create(site, 'pre_update', {});
    const old = { mine: await aged(mine), theirs: await aged(theirs) };
    for (const row of [old.mine, old.theirs]) {
      w.db.update(backups).set({ createdAt: Date.now() - 40 * DAY }).where(eq(backups.id, row.id)).run();
      copyAt(w, row, dest);
    }
    await runHousekeeping(w.core, log);
    expect(rowOf(w, old.mine.id)!.filesPresent).toBe(1);
    expect(rowOf(w, old.theirs.id)!.filesPresent).toBe(0);
  });

  it('queues the ones copied before the server kept none, one at a time per server, in a lane of their own', async () => {
    const w = await makeWorld({ exec: hostExec });
    const { made } = await fourCopied(w);
    const waiting = await w.core.backup.create(w.db.select().from(sites).get()!, 'scheduled', {});
    w.offsite.tick(); // a pending copy for the newest, and its upload
    w.db.delete(jobs).run();
    w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 10 });

    const leavingJobs = () => w.db.select().from(jobs).where(and(eq(jobs.type, 'backup.offsite'), eq(jobs.status, 'queued'))).all().filter((j) => JSON.parse(j.payload).leaveServer);
    for (let round = 0; round < 4; round++) {
      w.offsite.tick();
      w.offsite.tick(); // nothing more while one is queued
      const queued = leavingJobs();
      expect(queued).toHaveLength(1);
      expect(queued[0]!.lane).toBe('offsite-leave:1');
      await backupOffsite(new JobContext(queued[0]!.id, JSON.parse(queued[0]!.payload), w.db) as never, w.core);
      w.db.update(jobs).set({ status: 'succeeded' }).where(eq(jobs.id, queued[0]!.id)).run();
    }
    expect(made.map((b) => rowOf(w, b.id)!.filesPresent)).toEqual([0, 0, 0, 0]);
    expect(rowOf(w, waiting.id)!.filesPresent).toBe(1);
    // One compare each, before its files went.
    expect(rcloneCalls(w).filter((c) => / check /.test(c.argv))).toHaveLength(4);
    w.offsite.tick();
    expect(leavingJobs()).toHaveLength(0);
  });

  it('keeps the files when the destination whose copy compared is being removed meanwhile', async () => {
    const w = await makeWorld({ exec: hostExec });
    w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 10 });
    const { dest, made } = await fourCopied(w);
    const other = addDestination(w, { name: 'other' });
    copyAt(w, made[0]!, other);
    // The compare is of the first destination's copy; its removal is asked for while it runs.
    w.docker.ephemeral = (opts) => {
      if (opts.cmd.join(' ').includes(' check ')) w.worker.enqueue('backup.offsitePurge', { destinationId: dest.id }, undefined, { lane: 'offsite:1' });
      return { stdout: '', stderr: '', exitCode: 0 };
    };
    expect(await removeOnce(w, made[0]!.id)).toBe(false);
    expect(rowOf(w, made[0]!.id)!.filesPresent).toBe(1);
  });

  it('removes nothing once the job is canceled, or past its deadline, during the compare', async () => {
    const w = await makeWorld({ exec: hostExec });
    w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 10 });
    const { made } = await fourCopied(w);
    const job = w.worker.enqueue('backup.offsite', { backupId: made[0]!.id, leaveServer: true }, undefined, { lane: 'offsite-leave:1' });
    const ctx = new JobContext(job.id, { backupId: made[0]!.id, leaveServer: true }, w.db);
    w.docker.ephemeral = (opts) => {
      if (opts.cmd.join(' ').includes(' check ')) ctx.cancelRequested = true;
      return { stdout: '', stderr: '', exitCode: 0 };
    };
    await expect(backupOffsite(ctx as never, w.core)).rejects.toThrow();
    expect(rowOf(w, made[0]!.id)!.filesPresent).toBe(1);
  });

  it("reads an encrypted copy back when cryptcheck could not compare an object's hash", async () => {
    const w = await makeWorld({ exec: hostExec });
    w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 10 });
    const site = makeSite(w);
    addDestination(w, { encryption: 'crypt' });
    const backup = await w.core.backup.create(site, 'scheduled', {});
    w.docker.ephemeral = (opts) =>
      opts.cmd.join(' ').includes(' cryptcheck ')
        ? { stdout: '', stderr: 'NOTICE: Encrypted drive: 0 differences found\nNOTICE: Encrypted drive: 1 hashes could not be checked', exitCode: 0 }
        : { stdout: '', stderr: '', exitCode: 0 };
    w.offsite.tick();
    await w.offsite.uploadBackup(backup.id);
    expect(rcloneCalls(w).some((c) => / check .*--download/.test(c.argv))).toBe(true);
  });

  /** What rclone check says of a copy with one file missing at the destination. */
  const missingFile = { stdout: '', stderr: 'ERROR : db.sql.gz: file not in S3 bucket b\nNOTICE: S3 bucket b: 1 files missing\nNOTICE: S3 bucket b: 1 differences found', exitCode: 1 };
  const ok = { stdout: '', stderr: '', exitCode: 0 };
  /** What is at the path of a whole copy: what Fetch back needs, all of it there. */
  const listsWhole = () => ({ stdout: 'db.sql.gz\nfiles.tar.gz\nmanifest.json\nsha256sums\n', stderr: '', exitCode: 0 });
  /** rclone as it answers a copy whose data differs from the files and whose manifest.json does not. */
  const dataDiffers = (opts: EphemeralOpts) => {
    const argv = opts.cmd.join(' ');
    return argv.includes(' check ') && !argv.includes('/manifest.json') ? missingFile : ok;
  };

  it('keeps the files of a backup copied earlier whose copy differs, and copies it again in full', async () => {
    const w = await makeWorld({ exec: hostExec });
    w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 10 });
    const { made } = await fourCopied(w);
    w.docker.ephemeral = dataDiffers;

    expect(await removeOnce(w, made[0]!.id)).toBe(false);
    expect(rowOf(w, made[0]!.id)!.filesPresent).toBe(1);
    const copy = copiesOf(w, made[0]!.id)[0]!;
    expect(copy.status).toBe('failed');
    expect(copy.nextAttemptAt).toBeGreaterThan(Date.now());
    expect(copy.error).toMatch(/^Differs from the backup/);

    // Its files still match their checksums: the retry sends every one of them again.
    w.docker.ephemeral = null;
    w.db.update(backupCopies).set({ nextAttemptAt: 1 }).where(eq(backupCopies.id, copy.id)).run();
    await w.offsite.uploadBackup(made[0]!.id);
    const sends = rcloneCalls(w).filter((c) => /exec rclone copy /.test(c.argv) && !c.argv.includes('--ignore-existing'));
    expect(sends.at(-1)!.argv).toContain('--ignore-times');
    expect(copiesOf(w, made[0]!.id)[0]!.status).toBe('complete');
  });

  it('keeps the files through retention while a copy found different waits for its next comparison', async () => {
    // The server keeps 1. The copy's archive is damaged; sha256sums cannot be read for a moment.
    const w = await makeWorld({ exec: hostExec });
    w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 1 });
    const { made } = await fourCopied(w);
    w.docker.ephemeral = dataDiffers;
    const files = w.servers.handleFor(1).files;
    const readFile = files.readFile.bind(files);
    let resets = 1;
    files.readFile = async (p: string, ...rest: unknown[]) => {
      if (p.endsWith('sha256sums') && resets-- > 0) throw new Error('read ECONNRESET');
      return (readFile as (p: string, ...r: unknown[]) => Promise<string>)(p, ...rest);
    };
    expect(await removeOnce(w, made[0]!.id)).toBe(false);
    // No longer a copy retention can lean on: failed, with a retry, its retries afresh.
    const copy = copiesOf(w, made[0]!.id)[0]!;
    expect(copy.status).toBe('failed');
    expect(copy.error).toMatch(/^Differs from the backup/);
    expect(copy.attempts).toBe(1);
    expect(copy.nextAttemptAt).toBeGreaterThan(Date.now());
    expect(w.core.backup.isHeld(rowOf(w, made[0]!.id)!)).toBe(false);

    // Retention runs before the retry: the files stay.
    w.docker.ephemeral = null;
    await runHousekeeping(w.core, log);
    expect(rowOf(w, made[0]!.id)!.filesPresent).toBe(1);
    expect(fs.existsSync(path.join(made[0]!.path, 'files.tar.gz'))).toBe(true);

    // The retry vouches for the files - readable now -, resends every one of them, and the copy is whole.
    w.db.update(backupCopies).set({ nextAttemptAt: 1 }).where(eq(backupCopies.id, copy.id)).run();
    await w.offsite.uploadBackup(made[0]!.id);
    const sends = rcloneCalls(w).filter((c) => /exec rclone copy /.test(c.argv) && !c.argv.includes('--include /manifest.json'));
    expect(sends.at(-1)!.argv).toContain('--ignore-times');
    expect(copiesOf(w, made[0]!.id)[0]!.status).toBe('complete');
  });

  it("keeps the files through retention when a copy found different has a manifest.json that cannot be checked", async () => {
    const w = await makeWorld({ exec: hostExec });
    w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 1 });
    const { made } = await fourCopied(w);
    w.docker.ephemeral = (opts) => {
      const argv = opts.cmd.join(' ');
      if (!argv.includes(' check ')) return ok;
      return argv.includes('--include /manifest.json') ? { stdout: '', stderr: 'dial tcp: i/o timeout', exitCode: 1 } : missingFile;
    };
    expect(await removeOnce(w, made[0]!.id)).toBe(false);
    const copy = copiesOf(w, made[0]!.id)[0]!;
    expect(copy.status).toBe('failed');
    // Not a confirmed difference in the data: its retry sends only what is not there whole.
    expect(copy.error).not.toMatch(/^Differs from the backup/);
    expect(copy.nextAttemptAt).toBeGreaterThan(Date.now());
    w.docker.ephemeral = null;
    await runHousekeeping(w.core, log);
    expect(rowOf(w, made[0]!.id)!.filesPresent).toBe(1);
  });

  it("takes this copy's own differing sha256sums for damage it repairs, not for another backup", async () => {
    const w = await makeWorld({ exec: hostExec });
    const { made } = await fourCopied(w);
    // Found different, and marked for a repair: the copy had compared before.
    w.db
      .update(backupCopies)
      .set({ status: 'failed', nextAttemptAt: 1, error: 'Differs from the backup at "bucket": 1 file(s) differ or are missing' })
      .where(eq(backupCopies.backupId, made[0]!.id))
      .run();
    w.docker.rcloneListing = () => ({ stdout: 'files.tar.gz\nmanifest.json\nsha256sums\n', stderr: '', exitCode: 0 });
    // Its sha256sums there differs from the server's; its manifest.json does not.
    w.docker.ephemeral = (opts) =>
      opts.cmd.join(' ').includes(' check ') && opts.cmd.join(' ').includes('--include /sha256sums')
        ? { stdout: '', stderr: 'NOTICE: S3 bucket b: 1 differences found', exitCode: 1 }
        : ok;
    await w.offsite.uploadBackup(made[0]!.id);
    const copy = copiesOf(w, made[0]!.id)[0]!;
    expect(copy.status).toBe('complete');
    expect(copy.error).toBeNull();
    // Never asked: this copy's sha256sums is put right with the files, which the checksums vouch for.
    expect(rcloneCalls(w).filter((c) => c.argv.includes('--include /sha256sums'))).toHaveLength(0);
    expect(rcloneCalls(w).filter((c) => /exec rclone copy /.test(c.argv) && c.argv.includes('--ignore-times'))).toHaveLength(1);
  });

  it('keeps a copy that had compared complete, and fetchable, when its retry finds the files cannot be vouched for or the manifests differ', async () => {
    for (const problem of ['damaged files', 'manifests differ'] as const) {
      const w = await makeWorld({ exec: hostExec });
      const { made } = await fourCopied(w);
      w.db
        .update(backupCopies)
        .set({ status: 'failed', nextAttemptAt: 1, error: 'Differs from the backup at "bucket": 1 file(s) differ or are missing' })
        .where(eq(backupCopies.backupId, made[0]!.id))
        .run();
      const before = copiesOf(w, made[0]!.id)[0]!;
      w.docker.rcloneListing = () => ({ stdout: 'files.tar.gz\nmanifest.json\nsha256sums\n', stderr: '', exitCode: 0 });
      if (problem === 'damaged files') fs.writeFileSync(path.join(made[0]!.path, 'sha256sums'), '');
      else {
        w.docker.ephemeral = (opts) =>
          opts.cmd.join(' ').includes(' check ') && opts.cmd.join(' ').includes('--include /manifest.json')
            ? { stdout: '', stderr: 'NOTICE: S3 bucket b: 1 differences found', exitCode: 1 }
            : ok;
      }
      const result = await w.offsite.uploadBackup(made[0]!.id).catch((err: unknown) => err);
      expect(result, problem).toBeInstanceOf(Error);
      // Nothing written; the copy is as it was when it compared, complete; the files wait for a look.
      expect(rcloneCalls(w).some((c) => /exec rclone copy /.test(c.argv)), problem).toBe(false);
      const copy = copiesOf(w, made[0]!.id)[0]!;
      expect(copy.status, problem).toBe('complete');
      expect(copy.completedAt, problem).toBe(before.completedAt);
      expect(w.core.backup.isHeld(rowOf(w, made[0]!.id)!), problem).toBe(true);
    }
  });

  it('holds the files of a backup whose copy had compared once its repair runs out of retries', async () => {
    const w = await makeWorld({ exec: hostExec });
    const { made } = await fourCopied(w);
    w.db
      .update(backupCopies)
      .set({ status: 'failed', attempts: 3, nextAttemptAt: 1, error: 'Differs from the backup at "bucket": 1 file(s) differ or are missing' })
      .where(eq(backupCopies.backupId, made[0]!.id))
      .run();
    w.docker.execQueue.push({ stdout: '', stderr: 'AccessDenied', exitCode: 1 });
    await w.offsite.uploadBackup(made[0]!.id).catch(() => undefined);
    expect(copiesOf(w, made[0]!.id)[0]!.nextAttemptAt).toBeNull();
    expect(w.core.backup.isHeld(rowOf(w, made[0]!.id)!)).toBe(true);
  });

  it('makes no copy of files Fetch back could not use: a backup without its manifest, its sha256sums or a file it lists', async () => {
    for (const gone of ['manifest.json', 'sha256sums', 'files.tar.gz'] as const) {
      const w = await makeWorld({ exec: hostExec });
      w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 10 });
      const site = makeSite(w);
      addDestination(w);
      const backup = await w.core.backup.create(site, 'scheduled', {});
      fs.rmSync(path.join(backup.path, gone));
      w.offsite.tick();
      const job = w.db.select().from(jobs).where(eq(jobs.type, 'backup.offsite')).get()!;
      await expect(backupOffsite(new JobContext(job.id, { backupId: backup.id }, w.db) as never, w.core), gone).rejects.toThrow(/every destination/);
      // Nothing written to an empty destination, no copy to lean on, and what is left stays for a look.
      expect(rcloneCalls(w).some((c) => /exec rclone copy /.test(c.argv)), gone).toBe(false);
      const copy = copiesOf(w, backup.id)[0]!;
      expect(copy.status, gone).toBe('failed');
      expect(copy.nextAttemptAt, gone).toBeNull();
      expect(copy.error, gone).toMatch(/incomplete or damaged .* none was made/);
      expect(rowOf(w, backup.id)!.filesPresent, gone).toBe(1);
      expect(w.core.backup.isHeld(rowOf(w, backup.id)!), gone).toBe(true);
    }
  });

  it('checks a repaired copy again later when whether Fetch back could use it cannot be told', async () => {
    const w = await makeWorld({ exec: hostExec });
    const { made } = await fourCopied(w);
    w.db
      .update(backupCopies)
      .set({ status: 'failed', nextAttemptAt: 1, error: 'Differs from the backup at "bucket": 1 file(s) differ or are missing' })
      .where(eq(backupCopies.backupId, made[0]!.id))
      .run();
    // The files here cannot be vouched for; the copy's own check times out.
    fs.writeFileSync(path.join(made[0]!.path, 'sha256sums'), '');
    w.docker.rcloneListing = listsWhole;
    w.docker.rcloneHashsum = () => ({ stdout: '', stderr: 'dial tcp: i/o timeout', exitCode: 1 });
    await w.offsite.uploadBackup(made[0]!.id).catch(() => undefined);
    const copy = copiesOf(w, made[0]!.id)[0]!;
    expect(copy.status).toBe('failed');
    expect(copy.nextAttemptAt).toBeGreaterThan(Date.now());
    expect(copy.error).toMatch(/whether Fetch back could use it could not be checked/);
    // The check answers next time: the copy passes, and is complete again.
    w.docker.rcloneHashsum = () => ({ stdout: '= db.sql.gz\n= files.tar.gz\n', stderr: 'NOTICE: x: 2 matching files', exitCode: 0 });
    w.db.update(backupCopies).set({ nextAttemptAt: 1 }).where(eq(backupCopies.backupId, made[0]!.id)).run();
    await w.offsite.uploadBackup(made[0]!.id).catch(() => undefined);
    expect(copiesOf(w, made[0]!.id)[0]!.status).toBe('complete');
  });

  it('keeps failed a copy whose manifest.json is confirmed missing, when its repair cannot run', async () => {
    const w = await makeWorld({ exec: hostExec });
    w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 10 });
    const { made } = await fourCopied(w);
    // The comparison finds the copy's manifest.json missing: marked for repair.
    const noManifest = {
      stdout: '',
      stderr: 'ERROR : manifest.json: file not in S3 bucket b\nNOTICE: S3 bucket b: 1 files missing\nNOTICE: S3 bucket b: 1 differences found',
      exitCode: 1,
    };
    w.docker.ephemeral = (opts) => (opts.cmd.join(' ').includes(' check ') ? noManifest : ok);
    expect(await removeOnce(w, made[0]!.id)).toBe(false);
    // The repair finds the files here cannot be vouched for: it writes nothing - and the copy, still
    // without its manifest.json, is no copy Fetch back could use.
    fs.writeFileSync(path.join(made[0]!.path, 'sha256sums'), '');
    w.docker.ephemeral = null;
    w.docker.rcloneListing = () => ({ stdout: 'db.sql.gz\nfiles.tar.gz\nsha256sums\n', stderr: '', exitCode: 0 });
    w.db.update(backupCopies).set({ nextAttemptAt: 1 }).where(eq(backupCopies.backupId, made[0]!.id)).run();
    await w.offsite.uploadBackup(made[0]!.id).catch(() => undefined);
    const copy = copiesOf(w, made[0]!.id)[0]!;
    expect(copy.status).toBe('failed');
    expect(rcloneCalls(w).some((c) => /exec rclone copy /.test(c.argv))).toBe(false);
    expect(rowOf(w, made[0]!.id)!.filesPresent).toBe(1);
  });

  it('gives up on a copy that differs from the files and fails its own sha256sums too', async () => {
    const w = await makeWorld({ exec: hostExec });
    w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 10 });
    const { made } = await fourCopied(w);
    fs.writeFileSync(path.join(made[0]!.path, 'manifest.json'), '{"damaged": true}');
    w.docker.ephemeral = (opts) => (opts.cmd.join(' ').includes(' check ') ? missingFile : ok);
    w.docker.rcloneListing = listsWhole;
    w.docker.rcloneHashsum = () => ({ stdout: '* files.tar.gz\n', stderr: 'ERROR : files.tar.gz: files differ\nNOTICE: S3 bucket b: 1 differences found', exitCode: 1 });
    await expect(removeOnce(w, made[0]!.id)).rejects.toThrow(/manifest\.json differs/);
    const copy = copiesOf(w, made[0]!.id)[0]!;
    expect(copy.status).toBe('failed');
    expect(copy.nextAttemptAt).toBeNull();
    expect(copy.error).toMatch(/could not be fetched back as it is/);
    expect(w.core.backup.isHeld(rowOf(w, made[0]!.id)!)).toBe(true);
  });

  it('leaves a copy whose check cannot settle failed, so retention keeps the files until it does', async () => {
    // The finding: sha256sums missing here (and at the copy); the copy's listing times out.
    const w = await makeWorld({ exec: hostExec });
    w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 1 });
    const { made } = await fourCopied(w);
    fs.rmSync(path.join(made[0]!.path, 'sha256sums'));
    w.docker.rcloneListing = () => ({ stdout: '', stderr: 'dial tcp: i/o timeout', exitCode: 1 });
    expect(await removeOnce(w, made[0]!.id)).toBe(false);
    const copy = copiesOf(w, made[0]!.id)[0]!;
    expect(copy.status).toBe('failed');
    expect(copy.nextAttemptAt).toBeGreaterThan(Date.now());
    expect(copy.error).toMatch(/whether Fetch back could use it could not be checked/);
    await runHousekeeping(w.core, log);
    expect(rowOf(w, made[0]!.id)!.filesPresent).toBe(1);
  });

  it("keeps a historical copy's check in retention's sight when the container runner gives up on it", async () => {
    // The finding: the runner throws - its own deadline, a lost connection - instead of answering.
    for (const fails of ['listing', 'checksums'] as const) {
      const w = await makeWorld({ exec: hostExec });
      w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 1 });
      const { made } = await fourCopied(w);
      fs.rmSync(path.join(made[0]!.path, 'sha256sums'));
      const runnerGaveUp = () => {
        throw new Error('(HTTP code 500) server error - request timed out');
      };
      if (fails === 'listing') w.docker.rcloneListing = runnerGaveUp;
      else {
        w.docker.rcloneListing = listsWhole;
        w.docker.rcloneHashsum = runnerGaveUp;
      }
      expect(await removeOnce(w, made[0]!.id), fails).toBe(false);
      const copy = copiesOf(w, made[0]!.id)[0]!;
      expect(copy.status, fails).toBe('failed');
      expect(copy.nextAttemptAt, fails).toBeGreaterThan(Date.now());
      await runHousekeeping(w.core, log);
      expect(rowOf(w, made[0]!.id)!.filesPresent, fails).toBe(1);
    }
  });

  it("schedules a repair's check again when the container runner gives up on it", async () => {
    const w = await makeWorld({ exec: hostExec });
    const { made } = await fourCopied(w);
    w.db
      .update(backupCopies)
      .set({ status: 'failed', nextAttemptAt: 1, error: 'Differs from the backup at "bucket": 1 file(s) differ or are missing' })
      .where(eq(backupCopies.backupId, made[0]!.id))
      .run();
    fs.writeFileSync(path.join(made[0]!.path, 'sha256sums'), '');
    w.docker.rcloneListing = listsWhole;
    w.docker.rcloneHashsum = () => {
      throw new Error('(HTTP code 500) server error - request timed out');
    };
    await w.offsite.uploadBackup(made[0]!.id).catch(() => undefined);
    const copy = copiesOf(w, made[0]!.id)[0]!;
    expect(copy.status).toBe('failed');
    expect(copy.nextAttemptAt).toBeGreaterThan(Date.now());
    // The runner answers next time, the copy passes, and it is complete again.
    w.docker.rcloneHashsum = () => ({ stdout: '= db.sql.gz\n= files.tar.gz\n', stderr: 'NOTICE: x: 2 matching files', exitCode: 0 });
    w.db.update(backupCopies).set({ nextAttemptAt: 1 }).where(eq(backupCopies.backupId, made[0]!.id)).run();
    await w.offsite.uploadBackup(made[0]!.id).catch(() => undefined);
    expect(copiesOf(w, made[0]!.id)[0]!.status).toBe('complete');
  });

  it('lets incomplete files leave only on a copy that passes Fetch back\'s checks on its own', async () => {
    for (const copyPasses of [true, false]) {
      const w = await makeWorld({ exec: hostExec });
      w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 10 });
      const { made } = await fourCopied(w);
      // The comparison is one-way, from the files here: one missing here compares as nothing.
      fs.rmSync(path.join(made[0]!.path, 'manifest.json'));
      w.docker.rcloneListing = copyPasses ? listsWhole : () => ({ stdout: 'db.sql.gz\nfiles.tar.gz\nsha256sums\n', stderr: '', exitCode: 0 });
      if (copyPasses) {
        expect(await removeOnce(w, made[0]!.id)).toBe(true);
        expect(rowOf(w, made[0]!.id)!.filesPresent).toBe(0);
      } else {
        await expect(removeOnce(w, made[0]!.id)).rejects.toThrow(/could not be fetched back as it is/);
        expect(rowOf(w, made[0]!.id)!.filesPresent).toBe(1);
        expect(copiesOf(w, made[0]!.id)[0]!.status).toBe('failed');
        expect(w.core.backup.isHeld(rowOf(w, made[0]!.id)!)).toBe(true);
      }
    }
  });

  it('changes nothing when the files on the server no longer match their own checksums', async () => {
    const w = await makeWorld({ exec: hostExec });
    w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 10 });
    const { made } = await fourCopied(w);
    w.docker.rcloneListing = listsWhole; // the copy passes Fetch back's checks on its own
    // One byte changed on the server since it was copied; the copy is whole, so they differ.
    const archive = path.join(made[0]!.path, 'files.tar.gz');
    const bytes = fs.readFileSync(archive);
    bytes[0] = bytes[0]! ^ 0xff;
    fs.writeFileSync(archive, bytes);
    w.docker.ephemeral = dataDiffers;

    await expect(removeOnce(w, made[0]!.id)).rejects.toThrow(/cannot be vouched for .* its copy differs from them/);
    expect(w.core.backup.isHeld(rowOf(w, made[0]!.id)!)).toBe(true);
    expect(rowOf(w, made[0]!.id)!.filesPresent).toBe(1);
    // The copy is left as it was: nothing is sent over it from the damaged files.
    expect(copiesOf(w, made[0]!.id)[0]!.status).toBe('complete');
    expect(rcloneCalls(w).some((c) => /exec rclone copy /.test(c.argv))).toBe(false);
    // And it waits: the next backup on the server gets its turn.
    w.docker.ephemeral = null;
    w.offsite.tick();
    const queued = w.db.select().from(jobs).where(eq(jobs.type, 'backup.offsite')).all().filter((j) => JSON.parse(j.payload).leaveServer);
    expect(queued.map((j) => JSON.parse(j.payload).backupId)).toEqual([made[1]!.id]);
  });

  it('repairs nothing from files that cannot be vouched for, such as an empty sha256sums', async () => {
    const w = await makeWorld({ exec: hostExec });
    w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 10 });
    const { made } = await fourCopied(w);
    w.docker.rcloneListing = listsWhole; // the copy passes Fetch back's checks on its own
    fs.writeFileSync(path.join(made[0]!.path, 'sha256sums'), '');
    w.docker.ephemeral = dataDiffers;

    await expect(removeOnce(w, made[0]!.id)).rejects.toThrow(/cannot be vouched for/);
    expect(copiesOf(w, made[0]!.id)[0]!.status).toBe('complete');
    expect(rowOf(w, made[0]!.id)!.filesPresent).toBe(1);
    expect(rcloneCalls(w).some((c) => /exec rclone copy /.test(c.argv))).toBe(false);
  });

  it('vouches for nothing with a sha256sums that sha256sum --strict would refuse', async () => {
    const w = await makeWorld({ exec: hostExec });
    w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 10 });
    const { made } = await fourCopied(w);
    w.docker.rcloneListing = listsWhole; // the copy passes Fetch back's checks on its own
    // Every file listed and matching, and one line that is not a checksum: Fetch back would refuse it.
    fs.appendFileSync(path.join(made[0]!.path, 'sha256sums'), 'not a checksum line\n');
    expect(await w.core.backup.filesVouchedFor(rowOf(w, made[0]!.id)!)).toBe(false);
    w.docker.ephemeral = dataDiffers;
    await expect(removeOnce(w, made[0]!.id)).rejects.toThrow(/cannot be vouched for/);
    expect(copiesOf(w, made[0]!.id)[0]!.status).toBe('complete');
    expect(rcloneCalls(w).some((c) => /exec rclone copy /.test(c.argv))).toBe(false);
    // Whole, the same files are vouched for.
    expect(await w.core.backup.filesVouchedFor(rowOf(w, made[1]!.id)!)).toBe(true);
  });

  it('keeps both manifests for the comparison it asks for: local retention honours the hold', async () => {
    const w = await makeWorld({ exec: hostExec });
    w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 4 });
    const { made } = await fourCopied(w);
    w.docker.rcloneListing = listsWhole; // the copy passes Fetch back's checks on its own
    fs.writeFileSync(path.join(made[0]!.path, 'manifest.json'), '{"damaged": true}');
    w.docker.ephemeral = (opts) => (opts.cmd.join(' ').includes(' check ') ? missingFile : ok);
    await expect(removeOnce(w, made[0]!.id)).rejects.toThrow(/stays on its server for a week/);

    // The server keeps 1 from here on, the remote copies 4: past the server's count, its files would go.
    w.deps.settings.update({ backupRetention: 1 });
    w.docker.ephemeral = null;
    await runHousekeeping(w.core, log);
    expect(rowOf(w, made[0]!.id)!.filesPresent).toBe(1);
    expect(fs.existsSync(path.join(made[0]!.path, 'manifest.json'))).toBe(true);
    expect(copiesOf(w, made[0]!.id)[0]!.status).toBe('complete');
    // A week later the hold is over, and retention goes on as before.
    w.db.update(backups).set({ heldUntil: Date.now() - 1 }).where(eq(backups.id, made[0]!.id)).run();
    await runHousekeeping(w.core, log);
    expect(rowOf(w, made[0]!.id)!.filesPresent).toBe(0);
  });

  it('says a copy given up on is not retried, beside one that is', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const good = addDestination(w, { name: 'good' });
    addDestination(w, { name: 'other', config: { accessKeyId: 'AKIA', region: 'eu-central-1', bucket: 'other', prefix: 'panel.example.com' } });
    const backup = await w.core.backup.create(site, 'scheduled', {});
    w.offsite.tick();
    // At "other", the copy's manifest.json differs from the server's: given up on, for a look.
    w.docker.ephemeral = (opts) => (opts.cmd.join(' ').includes(' check ') && opts.cmd.join(' ').includes('DEST:other/') ? missingFile : ok);
    const job = w.db.select().from(jobs).where(eq(jobs.type, 'backup.offsite')).get()!;
    await backupOffsite(new JobContext(job.id, { backupId: backup.id }, w.db) as never, w.core);
    const lines = w.db.select().from(jobLogs).where(eq(jobLogs.jobId, job.id)).all().map((l) => l.message);
    expect(lines).toContain('1 destination(s) failed and are not retried: see Backups → Storage, Recent failures.');
    expect(lines.some((l) => /will be retried/.test(l))).toBe(false);
    expect(copiesOf(w, backup.id).find((c) => c.destinationId === good.id)!.status).toBe('complete');
  });

  it('holds a backup whose copy was given up on for a differing manifest, so retention does not take it', async () => {
    const w = await makeWorld({ exec: hostExec });
    w.deps.settings.update({ backupRetention: 1 });
    const site = makeSite(w);
    addDestination(w);
    const backup = await w.core.backup.create(site, 'scheduled', {});
    w.offsite.tick();
    w.docker.ephemeral = (opts) => (opts.cmd.join(' ').includes(' check ') ? missingFile : ok);
    await w.offsite.uploadBackup(backup.id).catch(() => undefined);
    expect(copiesOf(w, backup.id)[0]!.nextAttemptAt).toBeNull();
    w.docker.ephemeral = null;
    await w.core.backup.create(site, 'scheduled', {});
    // Its copy gave up, so it is no copy: past the count, retention would delete the backup outright.
    await w.core.backup.prune(1);
    expect(rowOf(w, backup.id)!.filesPresent).toBe(1);
  });

  it('leaves a copy whose manifest.json differs as it is, fetchable, and holds the backup for a look', async () => {
    const w = await makeWorld({ exec: hostExec });
    w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 10 });
    const { made } = await fourCopied(w);
    w.docker.rcloneListing = listsWhole; // the copy passes Fetch back's checks on its own
    fs.writeFileSync(path.join(made[0]!.path, 'manifest.json'), '{"damaged": true}');
    w.docker.ephemeral = (opts) => (opts.cmd.join(' ').includes(' check ') ? missingFile : ok);

    await expect(removeOnce(w, made[0]!.id)).rejects.toThrow(/manifest\.json differs/);
    // Still complete, so Fetch back offers it; nothing was sent, and the files stay.
    expect(copiesOf(w, made[0]!.id)[0]!.status).toBe('complete');
    expect(rcloneCalls(w).some((c) => /exec rclone copy /.test(c.argv))).toBe(false);
    expect(rowOf(w, made[0]!.id)!.filesPresent).toBe(1);
    w.docker.ephemeral = null;
    w.offsite.tick();
    const queued = w.db.select().from(jobs).where(eq(jobs.type, 'backup.offsite')).all().filter((j) => JSON.parse(j.payload).leaveServer);
    expect(queued.map((j) => JSON.parse(j.payload).backupId)).not.toContain(made[0]!.id);
  });

  it('puts a missing manifest.json back, and no retention leans on the copy meanwhile', async () => {
    const w = await makeWorld({ exec: hostExec });
    w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 1 });
    const { made } = await fourCopied(w);
    const noManifest = {
      stdout: '',
      stderr: 'ERROR : manifest.json: file not in S3 bucket b\nNOTICE: S3 bucket b: 1 files missing\nNOTICE: S3 bucket b: 1 differences found',
      exitCode: 1,
    };
    w.docker.ephemeral = (opts) => (opts.cmd.join(' ').includes(' check ') ? noManifest : ok);

    expect(await removeOnce(w, made[0]!.id)).toBe(false);
    const copy = copiesOf(w, made[0]!.id)[0]!;
    expect(copy.status).toBe('failed');
    expect(copy.error).toMatch(/manifest\.json is missing/);
    // Not a difference in the data: the retry resends nothing whole.
    expect(copy.error).not.toMatch(/^Differs from the backup/);
    // The server's retention takes no files of a backup whose copy is still to be put right.
    await w.core.backup.prune(1);
    expect(rowOf(w, made[0]!.id)!.filesPresent).toBe(1);

    w.docker.ephemeral = null;
    w.db.update(backupCopies).set({ nextAttemptAt: 1 }).where(eq(backupCopies.id, copy.id)).run();
    await w.offsite.uploadBackup(made[0]!.id);
    const [main, manifest] = rcloneCalls(w).filter((c) => /exec rclone copy /.test(c.argv)).slice(-2);
    expect(main!.argv).not.toContain('--ignore-times');
    expect(manifest!.argv).toContain('--ignore-existing --include /manifest.json');
    expect(copiesOf(w, made[0]!.id)[0]!.status).toBe('complete');
  });

  it('gives up on a copy whose manifest.json differs right after its upload, without resending the archives', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    addDestination(w);
    const backup = await w.core.backup.create(site, 'scheduled', {});
    w.offsite.tick();
    // The destination held this path from before, with another manifest.json, which is not written over.
    w.docker.ephemeral = (opts) => (opts.cmd.join(' ').includes(' check ') ? missingFile : ok);
    await w.offsite.uploadBackup(backup.id).catch(() => undefined);
    const copy = copiesOf(w, backup.id)[0]!;
    expect(copy.status).toBe('failed');
    expect(copy.nextAttemptAt).toBeNull();
    expect(copy.error).toMatch(/manifest\.json differs .* by hand, as Manual recovery/);
    expect(rcloneCalls(w).filter((c) => /exec rclone copy /.test(c.argv) && c.argv.includes('--ignore-times'))).toHaveLength(0);
  });

  it("lets a site's newest leave only once a copy the panel keeps has compared", async () => {
    const w = await makeWorld({ exec: hostExec });
    w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 10 });
    const site = makeSite(w);
    const kept = addDestination(w);
    const lifecycle = addDestination(w, { name: 'lifecycle', retentionMode: 'external' });
    const newest = await w.core.backup.create(site, 'scheduled', {});
    copyAt(w, newest, kept);
    copyAt(w, newest, lifecycle);
    // The panel's destination cannot be reached; the provider-managed one would compare.
    w.docker.ephemeral = (opts) =>
      opts.cmd.join(' ').includes(' check ') && rcloneCalls(w).filter((c) => / check /.test(c.argv)).length === 1
        ? { stdout: '', stderr: 'dial tcp: i/o timeout', exitCode: 1 }
        : ok;
    expect(await removeOnce(w, newest.id)).toBe(false);
    expect(rcloneCalls(w).filter((c) => / check /.test(c.argv))).toHaveLength(1);
    expect(rowOf(w, newest.id)!.filesPresent).toBe(1);
  });

  it("compares by content what was at a copy's path already, and repairs it from the files - a re-added WebDAV destination", async () => {
    // The server keeps its backups, as by default: 1 of them.
    const w = await makeWorld({ exec: hostExec });
    w.deps.settings.update({ backupRetention: 1 });
    const site = makeSite(w);
    addDestination(w, {
      name: 'dav',
      provider: 'webdav',
      config: { url: 'https://dav.example.com', vendor: 'other', user: 'backup', path: 'backups' },
      secrets: { pass: 'sekrit' },
    });
    const backup = await w.core.backup.create(site, 'scheduled', {});
    w.offsite.tick();
    // The destination held this path from before it was added again: an archive of the right size
    // with one wrong byte. rclone skips it, and its own check compares sizes only - as rclone 1.71
    // does against a generic WebDAV server.
    let attempt = 0;
    w.docker.rcloneListing = () => ({ stdout: 'files.tar.gz\nmanifest.json\nsha256sums\n', stderr: '', exitCode: 0 });
    w.docker.ephemeral = (opts) => {
      const argv = opts.cmd.join(' ');
      // The archive differs; its manifest.json and sha256sums there are this backup's.
      if (argv.includes(' check ') && argv.includes('--download') && !argv.includes('--include') && attempt === 0) {
        return { stdout: '', stderr: "NOTICE: webdav root 'x': 1 differences found\nNOTICE: webdav root 'x': 2 matching files", exitCode: 1 };
      }
      return ok;
    };
    await w.offsite.uploadBackup(backup.id).catch(() => undefined);
    const copy = copiesOf(w, backup.id)[0]!;
    // Read back although the files stay on the server: what was there could be anything.
    expect(rcloneCalls(w).some((c) => c.argv.includes(' check ') && c.argv.includes('--download'))).toBe(true);
    expect(copy.status).toBe('failed');
    expect(copy.error).toMatch(/^Differs from the backup/);
    // Not a copy to lean on: the server's retention keeps the files meanwhile.
    await w.core.backup.create(site, 'scheduled', {});
    await w.core.backup.prune(1);
    expect(w.db.select().from(backups).where(eq(backups.id, backup.id)).get()!.filesPresent).toBe(1);

    // The retry sends every file again, from files the checksums vouch for, and reads the copy back.
    attempt = 1;
    w.db.update(backupCopies).set({ nextAttemptAt: 1 }).where(eq(backupCopies.id, copy.id)).run();
    await w.offsite.uploadBackup(backup.id);
    const sends = rcloneCalls(w).filter((c) => /exec rclone copy /.test(c.argv) && !c.argv.includes('--include /manifest.json'));
    expect(sends.at(-1)!.argv).toContain('--ignore-times');
    expect(copiesOf(w, backup.id)[0]!.status).toBe('complete');
  });

  it("writes nothing over another backup at a copy's path, and holds this one for a look", async () => {
    for (const file of ['manifest.json', 'sha256sums'] as const) {
      const w = await makeWorld({ exec: hostExec });
      const site = makeSite(w);
      addDestination(w);
      const backup = await w.core.backup.create(site, 'scheduled', {});
      w.offsite.tick();
      // A destination added again holds a different backup at this path: its manifest.json differs,
      // or - with none there - its sha256sums does.
      const there = file === 'manifest.json' ? 'files.tar.gz\nmanifest.json\nsha256sums\n' : 'files.tar.gz\nsha256sums\n';
      w.docker.rcloneListing = () => ({ stdout: there, stderr: '', exitCode: 0 });
      w.docker.ephemeral = (opts) => {
        const argv = opts.cmd.join(' ');
        return argv.includes(' check ') && argv.includes(`--include /${file}`)
          ? { stdout: '', stderr: "NOTICE: S3 bucket b: 1 differences found", exitCode: 1 }
          : ok;
      };
      const job = w.db.select().from(jobs).where(eq(jobs.type, 'backup.offsite')).get()!;
      await expect(backupOffsite(new JobContext(job.id, { backupId: backup.id }, w.db) as never, w.core)).rejects.toThrow(/every destination/);
      // Not a byte written there.
      expect(rcloneCalls(w).some((c) => /exec rclone copy /.test(c.argv))).toBe(false);
      const copy = copiesOf(w, backup.id)[0]!;
      expect(copy.status).toBe('failed');
      expect(copy.nextAttemptAt).toBeNull();
      expect(copy.error).toMatch(new RegExp(`Something else is at the path .*: its ${file.replace('.', '\\.')} is not this backup's\\. Nothing was written there`));
      expect(w.core.backup.isHeld(w.db.select().from(backups).where(eq(backups.id, backup.id)).get()!)).toBe(true);
    }
  });

  it("never purges the path of another backup it found there, nor of a copy that never wrote", async () => {
    // The two ways a path is purged: deleting the backup, and removing the destination with its copies.
    for (const how of ['delete the backup', 'remove the destination'] as const) {
      const w = await makeWorld({ exec: hostExec });
      const site = makeSite(w);
      const dest = addDestination(w);
      const other = addDestination(w, { name: 'other', config: { accessKeyId: 'AKIA', region: 'eu-central-1', bucket: 'o', prefix: 'panel.example.com' } });
      const backup = await w.core.backup.create(site, 'scheduled', {});
      w.offsite.tick();
      // At the first destination, another backup is at this one's path; at "other", nothing was tried yet.
      w.offsite.update(other.id, { enabled: false });
      w.docker.rcloneListing = (opts) =>
        opts.cmd.join(' ').includes('DEST:b/') ? { stdout: 'files.tar.gz\nmanifest.json\n', stderr: '', exitCode: 0 } : { stdout: '', stderr: '', exitCode: 0 };
      w.docker.ephemeral = (opts) =>
        opts.cmd.join(' ').includes(' check ') && opts.cmd.join(' ').includes('--include /manifest.json')
          ? { stdout: '', stderr: 'NOTICE: S3 bucket b: 1 differences found', exitCode: 1 }
          : ok;
      await w.offsite.uploadBackup(backup.id).catch(() => undefined);
      const copies = copiesOf(w, backup.id);
      expect(copies.find((c) => c.destinationId === dest.id)!.error).toMatch(/Something else is at the path/);
      expect(copies.find((c) => c.destinationId === other.id)!.status).toBe('pending');

      w.docker.ephemeral = null;
      if (how === 'delete the backup') {
        // Held for a look, and still deleted by hand.
        await w.offsite.deleteEverywhere(w.db.select().from(backups).where(eq(backups.id, backup.id)).get()!);
        expect(w.db.select().from(backups).where(eq(backups.id, backup.id)).get()).toBeUndefined();
      } else {
        const job = w.worker.enqueue('backup.offsitePurge', { destinationId: dest.id }, undefined, { lane: 'offsite:1' });
        await backupOffsitePurge(new JobContext(job.id, { destinationId: dest.id }, w.db) as never, w.core);
      }
      // Not a single purge: the other backup's folder stays, and so does the path no copy wrote.
      expect(rcloneCalls(w).filter((c) => / purge /.test(c.argv)), how).toHaveLength(0);
    }
  });

  it("writes nothing and tries again later when the files' checksums cannot be read for a moment", async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    addDestination(w);
    const backup = await w.core.backup.create(site, 'scheduled', {});
    w.offsite.tick();
    w.docker.rcloneListing = () => ({ stdout: 'files.tar.gz\n', stderr: '', exitCode: 0 });
    // One connection reset while sha256sums is read, as over SSH.
    const files = w.servers.handleFor(1).files;
    const readFile = files.readFile.bind(files);
    let resets = 1;
    files.readFile = async (p: string, ...rest: unknown[]) => {
      if (p.endsWith('sha256sums') && resets-- > 0) throw new Error('read ECONNRESET');
      return (readFile as (p: string, ...r: unknown[]) => Promise<string>)(p, ...rest);
    };
    await w.offsite.uploadBackup(backup.id).catch(() => undefined);
    const copy = copiesOf(w, backup.id)[0]!;
    expect(rcloneCalls(w).some((c) => /exec rclone copy /.test(c.argv))).toBe(false);
    expect(copy.error).toMatch(/could not be checked against their checksums/);
    expect(copy.nextAttemptAt).toBeGreaterThan(Date.now());
    expect(w.core.backup.isHeld(w.db.select().from(backups).where(eq(backups.id, backup.id)).get()!)).toBe(false);
    // The read works the next time: the retry goes ahead.
    w.db.update(backupCopies).set({ nextAttemptAt: 1 }).where(eq(backupCopies.id, copy.id)).run();
    await w.offsite.uploadBackup(backup.id);
    expect(copiesOf(w, backup.id)[0]!.status).toBe('complete');
  });

  it("writes over leftover archives at a copy's path, which no one could fetch back", async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    addDestination(w);
    const backup = await w.core.backup.create(site, 'scheduled', {});
    w.offsite.tick();
    w.docker.rcloneListing = () => ({ stdout: 'files.tar.gz\n', stderr: '', exitCode: 0 });
    await w.offsite.uploadBackup(backup.id);
    // No manifest.json or sha256sums there to compare; the files are vouched for, sent, and read back.
    expect(rcloneCalls(w).filter((c) => / check /.test(c.argv) && c.argv.includes('--include '))).toHaveLength(0);
    expect(rcloneCalls(w).some((c) => /exec rclone copy /.test(c.argv))).toBe(true);
    expect(copiesOf(w, backup.id)[0]!.status).toBe('complete');
  });

  it("writes nothing while what is at a copy's path cannot be checked, and tries again later", async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    addDestination(w);
    const backup = await w.core.backup.create(site, 'scheduled', {});
    w.offsite.tick();
    w.docker.rcloneListing = () => ({ stdout: 'files.tar.gz\nmanifest.json\n', stderr: '', exitCode: 0 });
    w.docker.ephemeral = (opts) =>
      opts.cmd.join(' ').includes(' check ') ? { stdout: '', stderr: 'dial tcp: i/o timeout', exitCode: 1 } : ok;
    await w.offsite.uploadBackup(backup.id).catch(() => undefined);
    expect(rcloneCalls(w).some((c) => /exec rclone copy /.test(c.argv))).toBe(false);
    const copy = copiesOf(w, backup.id)[0]!;
    expect(copy.error).toMatch(/could not be checked, so nothing was written there/);
    expect(copy.nextAttemptAt).toBeGreaterThan(Date.now());
  });

  it("sends nothing over what is at a copy's path from files that cannot be vouched for, and holds the backup", async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    addDestination(w);
    const backup = await w.core.backup.create(site, 'scheduled', {});
    fs.writeFileSync(path.join(backup.path, 'sha256sums'), '');
    w.offsite.tick();
    w.docker.rcloneListing = () => ({ stdout: 'files.tar.gz\n', stderr: '', exitCode: 0 });
    await w.offsite.uploadBackup(backup.id).catch(() => undefined);
    expect(rcloneCalls(w).some((c) => /exec rclone copy /.test(c.argv))).toBe(false);
    expect(copiesOf(w, backup.id)[0]!.error).toMatch(/something is already at its copy's path/);
    // Damaged files do not heal: no retry is scheduled, the copy waits in Recent failures.
    expect(copiesOf(w, backup.id)[0]!.nextAttemptAt).toBeNull();
    expect(w.core.backup.isHeld(w.db.select().from(backups).where(eq(backups.id, backup.id)).get()!)).toBe(true);
  });

  it("asks the listing what is at a copy's path, and an unreadable listing counts as something there", async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    addDestination(w);
    const backup = await w.core.backup.create(site, 'scheduled', {});
    w.offsite.tick();
    // rclone's exit code 3: the path does not exist - nothing there, so no read-back is asked for.
    w.docker.rcloneListing = () => ({ stdout: '', stderr: 'ERROR : error listing: directory not found', exitCode: 3 });
    await w.offsite.uploadBackup(backup.id);
    expect(rcloneCalls(w).filter((c) => / check /.test(c.argv)).at(-1)!.argv).not.toContain('--download');

    // Any other failure: it cannot be told, so it is treated as something there - its manifest.json and
    // sha256sums checked (and found this backup's), the files vouched for, the copy read back.
    const second = await w.core.backup.create(site, 'scheduled', {});
    w.offsite.tick();
    w.docker.rcloneListing = () => ({ stdout: '', stderr: 'dial tcp: i/o timeout', exitCode: 1 });
    w.docker.ephemeral = (opts) =>
      opts.cmd.join(' ').includes(' check ') && !opts.cmd.join(' ').includes('--download')
        ? { stdout: '', stderr: 'NOTICE: 1 hashes could not be checked', exitCode: 0 }
        : ok;
    const before = rcloneCalls(w).length;
    await w.offsite.uploadBackup(second.id);
    const checks = rcloneCalls(w).slice(before).filter((c) => / check /.test(c.argv));
    expect(checks.filter((c) => c.argv.includes('--include /manifest.json'))).toHaveLength(1);
    expect(checks.filter((c) => c.argv.includes('--include /sha256sums'))).toHaveLength(1);
    expect(checks.at(-1)!.argv).toContain('--download');
  });

  it('never sends manifest.json over a copy that is there, nor anything from files that cannot be vouched for', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    addDestination(w);
    const backup = await w.core.backup.create(site, 'scheduled', {});
    w.offsite.tick();
    // A first attempt that failed: objects may be there now.
    w.docker.execQueue.push({ stdout: '', stderr: 'connection reset', exitCode: 1 });
    await w.offsite.uploadBackup(backup.id).catch(() => undefined);
    w.db.update(backupCopies).set({ nextAttemptAt: 1 }).where(eq(backupCopies.backupId, backup.id)).run();
    await w.offsite.uploadBackup(backup.id);
    const [, main, manifest] = rcloneCalls(w).filter((c) => /exec rclone copy /.test(c.argv));
    expect(main!.argv).toContain('--exclude /manifest.json');
    expect(manifest!.argv).toContain('--ignore-existing --include /manifest.json');

    // The same retry from a damaged archive sends nothing at all.
    const archive = path.join(backup.path, 'files.tar.gz');
    fs.appendFileSync(archive, 'x');
    w.offsite.requeue(w.db.select().from(backups).where(eq(backups.id, backup.id)).get()!, undefined);
    w.db.update(backupCopies).set({ status: 'pending', startedAt: Date.now() }).where(eq(backupCopies.backupId, backup.id)).run();
    const before = rcloneCalls(w).length;
    await w.offsite.uploadBackup(backup.id).catch(() => undefined);
    expect(rcloneCalls(w).slice(before).filter((c) => /exec rclone copy /.test(c.argv))).toHaveLength(0);
    expect(copiesOf(w, backup.id)[0]!.error).toMatch(/cannot be vouched for/);
  });

  it('compares another copy when the first cannot be reached, and holds back only when none can', async () => {
    const w = await makeWorld({ exec: hostExec });
    w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 10 });
    const { made } = await fourCopied(w);
    const other = addDestination(w, { name: 'other' });
    copyAt(w, made[0]!, other);
    // The first comparison cannot reach its destination; the other copy is compared next.
    const timeout = { stdout: '', stderr: 'dial tcp: i/o timeout', exitCode: 1 };
    w.docker.ephemeral = (opts) =>
      opts.cmd.join(' ').includes(' check ') && rcloneCalls(w).filter((c) => / check /.test(c.argv)).length === 1
        ? timeout
        : { stdout: '', stderr: '', exitCode: 0 };
    expect(await removeOnce(w, made[0]!.id)).toBe(true);
    // One comparison per copy: the first destination's, which timed out, then the other's.
    expect(rcloneCalls(w).filter((c) => / check /.test(c.argv))).toHaveLength(2);

    // Neither answering: kept, and held back so the next backup gets its turn.
    w.docker.ephemeral = (opts) => (opts.cmd.join(' ').includes(' check ') ? timeout : { stdout: '', stderr: '', exitCode: 0 });
    copyAt(w, made[1]!, other);
    expect(await removeOnce(w, made[1]!.id)).toBe(false);
    w.offsite.tick();
    const queued = w.db.select().from(jobs).where(eq(jobs.type, 'backup.offsite')).all().filter((j) => JSON.parse(j.payload).leaveServer);
    expect(queued.map((j) => JSON.parse(j.payload).backupId)).not.toContain(made[1]!.id);
  });

  it('keeps the mark of a copy that differed through Retry, so the retry still resends in full', async () => {
    const w = await makeWorld({ exec: hostExec });
    const { dest, made } = await fourCopied(w);
    const copy = copiesOf(w, made[0]!.id)[0]!;
    w.db
      .update(backupCopies)
      .set({ status: 'failed', nextAttemptAt: null, startedAt: Date.now(), error: `Differs from the backup at "${dest.name}": 1 file(s) differ or are missing` })
      .where(eq(backupCopies.id, copy.id))
      .run();
    expect(w.offsite.requeue(rowOf(w, made[0]!.id)!)).toBe(1);
    expect(copiesOf(w, made[0]!.id)[0]!.error).toMatch(/^Differs from the backup/);
    await w.offsite.uploadBackup(made[0]!.id);
    expect(rcloneCalls(w).filter((c) => /exec rclone copy /.test(c.argv))[0]!.argv).toContain('--ignore-times');
  });

  it('keeps the files when the destination is edited while its copy is compared', async () => {
    const w = await makeWorld({ exec: hostExec });
    w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 10 });
    const { dest, made } = await fourCopied(w);
    w.docker.ephemeral = (opts) => {
      if (opts.cmd.join(' ').includes(' check ')) w.offsite.update(dest.id, { config: { bucket: 'elsewhere' } });
      return { stdout: '', stderr: '', exitCode: 0 };
    };
    expect(await removeOnce(w, made[0]!.id)).toBe(false);
    expect(rowOf(w, made[0]!.id)!.filesPresent).toBe(1);
  });

  it('holds back a backup whose files could not be removed, so the next one gets its turn', async () => {
    const w = await makeWorld({ exec: hostExec });
    w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 10 });
    const { made } = await fourCopied(w);
    const files = w.servers.handleFor(1).files;
    const rm = files.rm.bind(files);
    files.rm = async (p: string) => {
      if (p === made[0]!.path) throw new Error('Permission denied');
      return rm(p);
    };
    expect(await removeOnce(w, made[0]!.id)).toBe(false);
    w.offsite.tick();
    const queued = w.db.select().from(jobs).where(eq(jobs.type, 'backup.offsite')).all().filter((j) => JSON.parse(j.payload).leaveServer);
    expect(queued.map((j) => JSON.parse(j.payload).backupId)).toEqual([made[1]!.id]);
  });

  it('uploads nothing from a job queued to leave the server: a copy asked for meanwhile keeps the files', async () => {
    const w = await makeWorld({ exec: hostExec });
    w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 10 });
    const { made } = await fourCopied(w);
    const job = w.worker.enqueue('backup.offsite', { backupId: made[0]!.id, leaveServer: true }, undefined, { lane: 'offsite-leave:1' });
    // Copy now, to a destination added since: a pending copy, and its own upload job in the offsite lane.
    addDestination(w, { name: 'added' });
    w.offsite.requeue(rowOf(w, made[0]!.id)!);

    await backupOffsite(new JobContext(job.id, { backupId: made[0]!.id, leaveServer: true }, w.db) as never, w.core);
    expect(rcloneCalls(w).some((c) => /exec rclone copy /.test(c.argv))).toBe(false);
    expect(rowOf(w, made[0]!.id)!.filesPresent).toBe(1);
  });

  it('keeps the files while the only destination holding them is being removed with its copies', async () => {
    const w = await makeWorld({ exec: hostExec });
    w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 10 });
    const { dest, made } = await fourCopied(w);
    w.worker.enqueue('backup.offsitePurge', { destinationId: dest.id }, undefined, { lane: 'offsite:1' });
    expect(await removeOnce(w, made[0]!.id)).toBe(false);
    // Another destination holding it is enough.
    const other = addDestination(w, { name: 'other' });
    copyAt(w, made[0]!, other);
    expect(await removeOnce(w, made[0]!.id)).toBe(true);
  });

  it('reads a copy back when rclone compared it by size alone, at the bandwidth limit and with an upload\'s time', async () => {
    const w = await makeWorld({ exec: hostExec });
    w.deps.settings.update({ backupRetention: 0, remoteBackupRetention: 10 });
    const site = makeSite(w);
    addDestination(w, { bwlimit: '4M' });
    const backup = await w.core.backup.create(site, 'scheduled', {});
    // An SFTP account that may run no command, say: rclone finds no checksum and says so.
    w.docker.ephemeral = (opts) =>
      opts.cmd.join(' ').includes(' check ') && !opts.cmd.join(' ').includes('--download')
        ? { stdout: '', stderr: 'NOTICE: S3 bucket b: 0 differences found\nNOTICE: S3 bucket b: 4 hashes could not be checked\nNOTICE: S3 bucket b: 4 matching files', exitCode: 0 }
        : { stdout: '', stderr: '', exitCode: 0 };
    w.offsite.tick();
    await w.offsite.uploadBackup(backup.id);

    const readBack = rcloneCalls(w).find((c) => c.argv.includes('--download'))!;
    expect(readBack.argv).toContain('--bwlimit 4M');
    expect(readBack.opts.timeoutMs).toBe(12 * 3600_000);
    expect(copiesOf(w, backup.id)[0]!.status).toBe('complete');
  });

  it('reads an upload back where the destination keeps no checksums, once its files are to leave the server', async () => {
    for (const keepLocal of [true, false]) {
      const w = await makeWorld({ exec: hostExec });
      w.deps.settings.update(keepLocal ? { backupRetention: 10 } : { backupRetention: 0, remoteBackupRetention: 10 });
      const site = makeSite(w);
      addDestination(w, {
        provider: 'ftp',
        config: { host: 'ftp.example.com', port: '21', user: 'backup', tls: 'explicit', path: 'backups' },
        secrets: { pass: 'sekrit' },
      });
      const backup = await w.core.backup.create(site, 'scheduled', {});
      w.offsite.tick();
      await w.offsite.uploadBackup(backup.id);
      const check = rcloneCalls(w).find((c) => / check /.test(c.argv))!;
      expect(check.argv.includes('--download')).toBe(!keepLocal);

      // The panel's snapshots too: all but its newest leave the server once copied.
      const job = w.worker.enqueue('panel.snapshot', {}, undefined, { serverId: 1 });
      await panelSnapshot(new JobContext(job.id, {}, w.db) as never, w.core);
      const snapshot = w.db.select().from(backups).where(eq(backups.type, 'panel')).get()!;
      w.offsite.tick();
      const before = rcloneCalls(w).length;
      await w.offsite.uploadBackup(snapshot.id);
      const snapshotCheck = rcloneCalls(w).slice(before).find((c) => / check /.test(c.argv))!;
      expect(snapshotCheck.argv.includes('--download')).toBe(!keepLocal);
    }
  });

  it("moves a destination's copies with it while nothing is written, and refuses to move it after", async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const dest = addDestination(w);
    const backup = await w.core.backup.create(site, 'scheduled', {});
    w.offsite.tick();
    // Nothing written yet: the copy follows the destination to its new place.
    expect(w.offsite.toDto(w.offsite.byId(dest.id)).locationFixed).toBe(false);
    w.offsite.update(dest.id, { config: { prefix: 'moved.example.com' } });
    const moved = copiesOf(w, backup.id)[0]!.remotePath;
    expect(moved).toBe(`b/moved.example.com/demo/${path.basename(backup.path)}`);
    // An attempt that writes and then fails; then its retry.
    w.docker.execQueue.push({ stdout: '', stderr: 'AccessDenied', exitCode: 1 });
    await w.offsite.uploadBackup(backup.id).catch(() => undefined);
    w.db.update(backupCopies).set({ nextAttemptAt: 1 }).where(eq(backupCopies.backupId, backup.id)).run();
    await w.offsite.uploadBackup(backup.id);
    // Every write and the check went to the one path the copy row records.
    const copies = rcloneCalls(w).filter((c) => /exec rclone copy /.test(c.argv));
    expect(copies).toHaveLength(3);
    for (const c of copies) expect(c.argv).toContain(`DEST:${moved}`);
    // A retry after a failure that found no difference sends only what is not there whole.
    for (const c of copies) expect(c.argv).not.toContain('--ignore-times');
    expect(rcloneCalls(w).filter((c) => / check /.test(c.argv)).at(-1)!.argv).toContain(`DEST:${moved}`);

    // Written there now: where it keeps backups is fixed; its credentials and the rest are not.
    expect(w.offsite.toDto(w.offsite.byId(dest.id)).locationFixed).toBe(true);
    for (const config of [{ prefix: 'elsewhere.example.com' }, { bucket: 'other-bucket' }]) {
      expect(() => w.offsite.update(dest.id, { config }), JSON.stringify(config)).toThrow(/holds backups there, or is copying one, so where it keeps them cannot change/);
    }
    expect(copiesOf(w, backup.id)[0]!.remotePath).toBe(moved);
    w.offsite.update(dest.id, { config: { accessKeyId: 'AKIA2', region: 'eu-west-1' }, secrets: { secretAccessKey: 'rotated' }, bwlimit: '2M' });
    expect(w.offsite.configOf(w.offsite.byId(dest.id)).accessKeyId).toBe('AKIA2');
  });

  it("holds a destination where it is while an upload checks the files, and writes only where its copy says", async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const dest = addDestination(w);
    const backup = await w.core.backup.create(site, 'scheduled', {});
    w.offsite.tick();
    const recorded = copiesOf(w, backup.id)[0]!.remotePath;
    // The finding: the prefix edited while the first upload checks the files here, before it writes.
    const check = w.core.backup.fetchableHere.bind(w.core.backup);
    let refused: unknown = null;
    w.core.backup.fetchableHere = async (b) => {
      try {
        w.offsite.update(dest.id, { config: { prefix: 'moved.example.com' } });
      } catch (err) {
        refused = err;
      }
      return check(b);
    };
    await w.offsite.uploadBackup(backup.id);
    expect(String(refused)).toMatch(/or is copying one, so where it keeps them cannot change \(Path prefix\)/);
    // Written, checked and recorded at the one path.
    const copy = copiesOf(w, backup.id)[0]!;
    expect(copy.status).toBe('complete');
    expect(copy.remotePath).toBe(recorded);
    for (const c of rcloneCalls(w).filter((c) => / (copy|check) /.test(c.argv))) expect(c.argv).toContain(`DEST:${recorded}`);
  });

  it("writes nothing when the copy's path changed while the upload checked the files, and tries again", async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    addDestination(w);
    const backup = await w.core.backup.create(site, 'scheduled', {});
    w.offsite.tick();
    // A move the lock did not see - here by hand: the row's path changes during the checks.
    const check = w.core.backup.fetchableHere.bind(w.core.backup);
    w.core.backup.fetchableHere = async (b) => {
      w.db.update(backupCopies).set({ remotePath: 'b/elsewhere/demo/x' }).where(eq(backupCopies.backupId, backup.id)).run();
      return check(b);
    };
    await w.offsite.uploadBackup(backup.id).catch(() => undefined);
    expect(rcloneCalls(w).some((c) => /exec rclone copy /.test(c.argv))).toBe(false);
    const copy = copiesOf(w, backup.id)[0]!;
    expect(copy.error).toMatch(/moved while this copy was checked: nothing was written/);
    expect(copy.nextAttemptAt).toBeGreaterThan(Date.now());
    expect(copy.startedAt).toBeNull();
  });

  it("fixes a custom rclone remote's options once it holds backups there, the ones in its secrets too", async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const dest = addDestination(w, {
      name: 'custom',
      provider: 'rclone',
      config: { type: 'webdav', path: 'backups', vendor: 'other' },
      secrets: { url: 'https://dav-one.example.com', pass: 'sekrit' },
    });
    // Nothing written yet: it moves.
    w.offsite.update(dest.id, { secrets: { url: 'https://dav-two.example.com' } });
    const backup = await w.core.backup.create(site, 'scheduled', {});
    w.offsite.tick();
    await w.offsite.uploadBackup(backup.id);
    expect(copiesOf(w, backup.id)[0]!.status).toBe('complete');
    expect(w.offsite.toDto(w.offsite.byId(dest.id)).locationFixed).toBe(true);
    // The finding: its URL, kept with its secrets, changed after a copy was written.
    expect(() => w.offsite.update(dest.id, { secrets: { url: 'https://dav-three.example.com' } })).toThrow(/cannot change \(url\)/);
    expect(() => w.offsite.update(dest.id, { config: { vendor: 'nextcloud' } })).toThrow(/cannot change \(vendor\)/);
    expect(w.offsite.secretsOf(w.offsite.byId(dest.id)).url).toBe('https://dav-two.example.com');
  });

  it('fixes the endpoint of an S3-compatible destination once a failed attempt wrote there', async () => {
    // The finding: an attempt wrote at one endpoint and failed; correcting the endpoint afterwards
    // would let Delete purge the same path at the new one.
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const dest = addDestination(w, {
      name: 'compat',
      provider: 's3-compatible',
      config: { vendor: 'minio', endpoint: 's3.one.example.com', accessKeyId: 'AKIA', bucket: 'b', prefix: 'panel.example.com' },
      secrets: { secretAccessKey: 'sekrit' },
    });
    const backup = await w.core.backup.create(site, 'scheduled', {});
    w.offsite.tick();
    w.docker.execQueue.push({ stdout: '', stderr: 'connection reset', exitCode: 1 });
    await w.offsite.uploadBackup(backup.id).catch(() => undefined);
    expect(copiesOf(w, backup.id)[0]!.startedAt).not.toBeNull();
    expect(() => w.offsite.update(dest.id, { config: { endpoint: 's3.two.example.com' } })).toThrow(/\(Endpoint\)/);
    // Its vendor stays a choice; a fixed endpoint is not what a vendor pick fills in.
    w.offsite.update(dest.id, { config: { vendor: 'minio' } });
    expect(w.offsite.configOf(w.offsite.byId(dest.id)).endpoint).toBe('s3.one.example.com');
  });

  it('counts the backups a destination is the only place of', async () => {
    const w = await makeWorld({ exec: hostExec });
    const { dest, made } = await fourCopied(w);
    const other = addDestination(w, { name: 'other' });
    copyAt(w, made[1]!, other);
    for (const b of made.slice(0, 2)) await w.core.backup.removeLocalFiles(b);
    expect(w.offsite.toDto(w.offsite.byId(dest.id)).stats.onlyHere).toBe(1);
  });
});

describe('downloads and retention', () => {
  it('leaves a backup alone while a download reads it', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const dest = addDestination(w);
    const old = await w.core.backup.create(site, 'scheduled', {});
    await new Promise((r) => setTimeout(r, 5));
    await w.core.backup.create(site, 'scheduled', {});
    w.db
      .insert(backupCopies)
      .values({ backupId: old.id, destinationId: dest.id, status: 'complete', remotePath: 'b/x', completedAt: Date.now(), createdAt: Date.now() })
      .run();

    const done = w.core.backup.startReading(old.id);
    expect(await w.core.backup.prune(1)).toEqual({ deleted: 0, offsiteOnly: 0 });
    done();
    expect(await w.core.backup.prune(1)).toEqual({ deleted: 0, offsiteOnly: 1 });
  });
});

describe('fetching back', () => {
  /** Make rclone's `copy` put the saved remote contents into whatever it binds at /data. */
  const fakeRemote = (w: TestWorld, remoteDir: string) => {
    const real = w.docker.runEphemeral.bind(w.docker);
    w.docker.runEphemeral = async (opts: EphemeralOpts): Promise<RunResult> => {
      const res = await real(opts);
      if (opts.cmd.join(' ').includes('rclone copy DEST:')) {
        const target = opts.binds![0]!.split(':')[0]!;
        fs.cpSync(remoteDir, target, { recursive: true });
      }
      return res;
    };
  };

  it('restores the files, verifies the checksums and flips the row back', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const dest = addDestination(w);
    const backup = await w.core.backup.create(site, 'scheduled', {});

    // Stand in for the bucket, then let local retention turn this into an offsite-only row.
    const remote = fs.mkdtempSync(path.join(w.config.srvRoot, 'remote-'));
    fs.cpSync(backup.path, remote, { recursive: true });
    w.db
      .insert(backupCopies)
      .values({
        backupId: backup.id,
        destinationId: dest.id,
        status: 'complete',
        remotePath: `b/panel.example.com/demo/${path.basename(backup.path)}`,
        createdAt: Date.now(),
      })
      .run();
    await w.core.backup.removeLocalFiles(backup);
    expect(fs.existsSync(backup.path)).toBe(false);

    fakeRemote(w, remote);
    const row = await w.offsite.fetchBackup(backup.id, dest.id);
    expect(row.filesPresent).toBe(1);
    expect(fs.existsSync(path.join(row.path, 'files.tar.gz'))).toBe(true);
    expect(fs.existsSync(path.join(row.path, 'manifest.json'))).toBe(true);
  });

  it('refuses a fetch whose checksums do not match, and leaves nothing behind', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const dest = addDestination(w);
    const backup = await w.core.backup.create(site, 'scheduled', {});
    const remote = fs.mkdtempSync(path.join(w.config.srvRoot, 'remote-'));
    fs.cpSync(backup.path, remote, { recursive: true });
    fs.appendFileSync(path.join(remote, 'files.tar.gz'), 'corruption');
    w.db
      .insert(backupCopies)
      .values({
        backupId: backup.id,
        destinationId: dest.id,
        status: 'complete',
        remotePath: 'b/panel.example.com/demo/x',
        createdAt: Date.now(),
      })
      .run();
    await w.core.backup.removeLocalFiles(backup);

    fakeRemote(w, remote);
    await expect(w.offsite.fetchBackup(backup.id, dest.id)).rejects.toThrow(/Checksum verification failed/);
    expect(w.db.select().from(backups).where(eq(backups.id, backup.id)).get()!.filesPresent).toBe(0);
    expect(fs.existsSync(backup.path)).toBe(false);
  });

  it('a failed fetch leaves whatever was already there untouched', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const dest = addDestination(w);
    const backup = await w.core.backup.create(site, 'scheduled', {});
    const before = fs.readFileSync(path.join(backup.path, 'sha256sums'), 'utf8');
    w.db
      .insert(backupCopies)
      .values({
        backupId: backup.id,
        destinationId: dest.id,
        status: 'complete',
        remotePath: 'b/panel.example.com/demo/x',
        createdAt: Date.now(),
      })
      .run();

    // The download itself fails: nothing is swapped in, and the staging directory goes.
    w.docker.execQueue.push({ stdout: '', stderr: 'connection reset', exitCode: 1 });
    await expect(w.offsite.fetchBackup(backup.id, dest.id)).rejects.toThrow(/connection reset/);
    expect(fs.readFileSync(path.join(backup.path, 'sha256sums'), 'utf8')).toBe(before);
    expect(fs.existsSync(`${backup.path}.fetching`)).toBe(false);
  });

  it('fetches onto the server the site runs on today, lifting the cross-server limit', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const dest = addDestination(w);
    const backup = await w.core.backup.create(site, 'scheduled', {});
    const remote = fs.mkdtempSync(path.join(w.config.srvRoot, 'remote-'));
    fs.cpSync(backup.path, remote, { recursive: true });
    w.db
      .insert(backupCopies)
      .values({
        backupId: backup.id,
        destinationId: dest.id,
        status: 'complete',
        remotePath: 'b/panel.example.com/demo/x',
        createdAt: Date.now(),
      })
      .run();
    await w.core.backup.removeLocalFiles(backup);

    // The site moved to a second server after the backup was taken.
    const s2 = w.addSshServer('s2');
    w.db.update(sites).set({ serverId: s2.id }).where(eq(sites.id, site.id)).run();
    const real = s2.docker.runEphemeral.bind(s2.docker);
    s2.docker.runEphemeral = async (opts: EphemeralOpts): Promise<RunResult> => {
      const res = await real(opts);
      if (opts.cmd.join(' ').includes('rclone copy DEST:')) {
        fs.cpSync(remote, opts.binds![0]!.split(':')[0]!, { recursive: true });
      }
      return res;
    };

    const row = await w.offsite.fetchBackup(backup.id, dest.id);
    expect(row.serverId).toBe(s2.id);
    expect(row.filesPresent).toBe(1);
  });
});

describe('alerts', () => {
  it('emails the operator once a day when copies have given up', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const dest = addDestination(w);
    const backup = await w.core.backup.create(site, 'scheduled', {});
    w.db
      .insert(backupCopies)
      .values({
        backupId: backup.id,
        destinationId: dest.id,
        status: 'failed',
        remotePath: 'b/x',
        attempts: 4,
        nextAttemptAt: null,
        error: 'AccessDenied',
        createdAt: Date.now(),
      })
      .run();
    const notify = vi.spyOn(w.core.mail, 'notifyOperator').mockResolvedValue(true);

    await w.offsite.alertOnFailures();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]![0]).toContain('bucket');
    expect(notify.mock.calls[0]![1]).toContain('demo');

    // Same failure tomorrow morning: still one mail today.
    await w.offsite.alertOnFailures();
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('says nothing while retries are still pending', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const dest = addDestination(w);
    const backup = await w.core.backup.create(site, 'scheduled', {});
    w.db
      .insert(backupCopies)
      .values({
        backupId: backup.id,
        destinationId: dest.id,
        status: 'failed',
        remotePath: 'b/x',
        attempts: 1,
        nextAttemptAt: Date.now() + 600_000,
        createdAt: Date.now(),
      })
      .run();
    const notify = vi.spyOn(w.core.mail, 'notifyOperator').mockResolvedValue(true);
    await w.offsite.alertOnFailures();
    expect(notify).not.toHaveBeenCalled();
  });
});

describe('connection test', () => {
  /** One step's line, as the probe prints it: its name, rclone's exit code, lines printed, stderr in base64. */
  const step = (name: string, exitCode: number, stderr = '', lines = 0) =>
    `CEOCHECK ${name} ${exitCode} ${lines} ${stderr ? Buffer.from(stderr).toString('base64') : '-'}`;
  const answer = (...steps: string[]): RunResult => ({ stdout: `${steps.join('\n')}\n`, stderr: '', exitCode: 0 });
  const rcloneLog = (...lines: string[]) => lines.map((line) => `2026/01/02 03:04:05 ${line}`).join('\n');
  const S3 = {
    name: 's3-dest',
    provider: 's3',
    config: { accessKeyId: 'A', region: 'eu-central', bucket: 'example-bucket', prefix: 'p' },
    secrets: { secretAccessKey: 'the-secret-key-123' },
  };
  const SFTP = {
    name: 'box',
    provider: 'sftp',
    config: { host: 'sftp.example.test', user: 'u', path: 'backups/panel' },
    secrets: { pass: 'sftp-password-123' },
  };
  const byName = (checks: { name: string }[], name: string) => checks.find((c) => c.name === name)!;

  it('reports each step, and a refused delete as a warning that suits an append-only key', async () => {
    const w = await makeWorld({ exec: hostExec });
    w.docker.execQueue.push(
      answer(
        step('list', 0, '', 2),
        step('write', 0),
        step(
          'delete',
          1,
          rcloneLog(
            'ERROR : Attempt 1/1 failed with 1 errors and: operation error S3: DeleteObject, https response error StatusCode: 403, RequestID: 0123, HostID: aGk=, api error AccessDenied: Access Denied',
          ),
        ),
      ),
    );
    const res = await w.offsite.test(S3);
    expect(res.ok).toBe(true);
    expect(byName(res.checks, 'list')).toEqual({ name: 'list', ok: true, detail: '2 folders' });
    expect(byName(res.checks, 'write').detail).toMatch(/^Wrote \.ceo-probe-/);
    expect(byName(res.checks, 'delete')).toMatchObject({
      ok: true,
      warn: true,
      detail: expect.stringMatching(/append-only: switch on "Retention is managed by the provider"/),
      raw: 'DeleteObject: HTTP 403, AccessDenied: Access Denied',
    });
  });

  it('stops at a list that fails, says why in plain words, and keeps rclone\'s own reason under it', async () => {
    const w = await makeWorld({ exec: hostExec });
    w.docker.execQueue.push(
      answer(
        step(
          'list',
          1,
          rcloneLog(
            'ERROR : error listing: operation error S3: ListObjectsV2, https response error StatusCode: 0, RequestID: , HostID: , request send failed, Get "https://example-bucket.s3.eu-central.amazonaws.com/?delimiter=%2F&list-type=2&prefix=p%2F": dial tcp: lookup example-bucket.s3.eu-central.amazonaws.com on 192.0.2.53:53: no such host',
          ),
        ),
      ),
    );
    const res = await w.offsite.test(S3);
    expect(res.ok).toBe(false);
    expect(byName(res.checks, 'list')).toEqual({
      name: 'list',
      ok: false,
      detail: 'example-bucket.s3.eu-central.amazonaws.com does not exist. Check the region.',
      raw: 'ListObjectsV2: request send failed, Get "https://example-bucket.s3.eu-central.amazonaws.com/": dial tcp: lookup example-bucket.s3.eu-central.amazonaws.com: no such host',
    });
    // Not a passing delete of a file that was never written, as it once was.
    expect(byName(res.checks, 'write')).toEqual({ name: 'write', ok: false, skipped: true, detail: 'Not tried' });
    expect(byName(res.checks, 'delete')).toEqual({ name: 'delete', ok: false, skipped: true, detail: 'Not tried' });
  });

  it('runs rclone once per step with short timeouts and no config file, and writes only after a list', async () => {
    const w = await makeWorld({ exec: hostExec });
    w.docker.execQueue.push(answer(step('list', 0), step('write', 0), step('delete', 0)));
    await w.offsite.test(S3);
    const [probe] = rcloneCalls(w);
    expect(probe!.opts.env).toContain('RCLONE_CONFIG=/dev/null');
    expect(probe!.opts.env).toContain('WPL7_FOLDER_MADE_ON_WRITE=0');
    const script = probe!.opts.cmd.at(-1)!;
    expect(script).toContain('--retries 1 --low-level-retries 1 --contimeout 10s --timeout 30s');
    expect(script).toMatch(/step list lsd "\$WPL7_ROOT"; listed=\$\?\nif \[ \$listed -eq 0 \] \|\|/);
  });

  it('passes a server directory that is not there yet: the first write makes it', async () => {
    const w = await makeWorld({ exec: hostExec });
    w.docker.execQueue.push(
      answer(step('list', 3, rcloneLog('ERROR : error listing: directory not found')), step('write', 0), step('delete', 0)),
    );
    const res = await w.offsite.test(SFTP);
    expect(res.ok).toBe(true);
    expect(byName(res.checks, 'list')).toEqual({ name: 'list', ok: true, detail: 'Not there yet. The first write makes it.' });
    expect(rcloneCalls(w)[0]!.opts.env).toContain('WPL7_FOLDER_MADE_ON_WRITE=1');
  });

  it('fails a bucket that is not there, which nothing makes', async () => {
    const w = await makeWorld({ exec: hostExec });
    w.docker.execQueue.push(answer(step('list', 3, rcloneLog('ERROR : error listing: directory not found'))));
    const res = await w.offsite.test({
      ...S3,
      provider: 's3-compatible',
      config: { vendor: 'minio', endpoint: 's3.example.test', accessKeyId: 'A', bucket: 'nobucket' },
    });
    expect(res.ok).toBe(false);
    expect(byName(res.checks, 'list').detail).toBe('There is no bucket called "nobucket" at this endpoint.');
    expect(byName(res.checks, 'write').skipped).toBe(true);
  });

  it('warns when rclone found the bucket in another region', async () => {
    const w = await makeWorld({ exec: hostExec });
    w.docker.execQueue.push(
      answer(
        step('list', 0, rcloneLog('NOTICE: S3 bucket example-bucket: Switched region to "eu-central-1" from "us-east-1"')),
        step('write', 0),
        step('delete', 0),
      ),
    );
    const res = await w.offsite.test(S3);
    expect(res.ok).toBe(true);
    expect(byName(res.checks, 'list')).toEqual({
      name: 'list',
      ok: true,
      warn: true,
      detail: 'The bucket is in eu-central-1, not us-east-1. Set the region to eu-central-1.',
    });
  });

  it('fails a delete that went wrong for another reason than a refusal', async () => {
    const w = await makeWorld({ exec: hostExec });
    w.docker.execQueue.push(
      answer(
        step('list', 0),
        step('write', 0),
        step('delete', 1, rcloneLog('CRITICAL: Failed to create file system for "DEST:backups": NewFs: couldn\'t connect SSH: dial tcp 192.0.2.10:22: i/o timeout')),
      ),
    );
    const res = await w.offsite.test(SFTP);
    expect(res.ok).toBe(false);
    expect(byName(res.checks, 'delete')).toMatchObject({
      ok: false,
      detail: 'No answer from 192.0.2.10 on port 22. Check the host, the port and any firewall in between.',
    });
  });

  it('keeps the credentials out of what it reports', async () => {
    const w = await makeWorld({ exec: hostExec });
    w.docker.execQueue.push(
      answer(step('list', 1, rcloneLog('CRITICAL: Failed to create file system for "DEST:backups": login as sftp-password-123 failed'))),
    );
    const res = await w.offsite.test(SFTP);
    expect(JSON.stringify(res)).not.toContain('sftp-password-123');
    expect(byName(res.checks, 'list').detail).toBe('login as •••••• failed');
  });

  it('reports a container that stopped before rclone ran, and one that never finished', async () => {
    const w = await makeWorld({ exec: hostExec });
    w.docker.execQueue.push({ stdout: '', stderr: 'sh: rclone: not found\n', exitCode: 127 });
    const stopped = await w.offsite.test(S3);
    expect(stopped.ok).toBe(false);
    expect(stopped.checks.map((c) => c.name)).toEqual(['rclone', 'probe']);
    expect(byName(stopped.checks, 'probe').detail).toBe('sh: rclone: not found');

    w.docker.ephemeral = () => {
      throw new Error('Container timed out after 300000ms');
    };
    const hung = await w.offsite.test(S3);
    expect(byName(hung.checks, 'probe')).toEqual({ name: 'probe', ok: false, detail: 'Container timed out after 300000ms' });
  });

  it('fails a configuration that is not complete, without touching the network', async () => {
    const w = await makeWorld({ exec: hostExec });
    const res = await w.offsite.test({ name: 'x', provider: 's3', config: { bucket: 'b' }, secrets: {} });
    expect(res.ok).toBe(false);
    expect(res.checks[0]!.name).toBe('configuration');
    expect(rcloneCalls(w)).toHaveLength(0);
  });
});

describe('the panel\'s own state', () => {
  it('snapshots panel.db, checksums it, and makes it eligible for the same offsite copies', async () => {
    const w = await makeWorld({ exec: hostExec });
    addDestination(w);
    const job = w.worker.enqueue('panel.snapshot', {}, undefined, { serverId: 1 });
    const ctx = new JobContext(job.id, {}, w.db);
    await panelSnapshot(ctx as never, w.core);

    const row = w.db.select().from(backups).where(eq(backups.type, 'panel')).get()!;
    expect(row).toMatchObject({ status: 'complete', siteSlug: 'panel', siteId: null });
    expect(fs.existsSync(path.join(row.path, 'panel.db.gz'))).toBe(true);
    expect(fs.existsSync(path.join(row.path, 'manifest.json'))).toBe(true);
    // The file holds every credential the panel has; it is not world-readable.
    expect(fs.statSync(path.join(row.path, 'panel.db.gz')).mode & 0o077).toBe(0);
    // Checksummed like any other backup, so a fetched copy can be verified.
    const sums = fs.readFileSync(path.join(row.path, 'sha256sums'), 'utf8');
    expect(sums.trim().endsWith('panel.db.gz')).toBe(true);

    // The default policy copies it, which is what makes a fleet recoverable from a bucket.
    w.offsite.tick();
    expect(copiesOf(w, row.id)).toHaveLength(1);
  });

  it('is pruned by the same retention as scheduled backups', async () => {
    const w = await makeWorld({ exec: hostExec });
    for (let i = 0; i < 3; i++) {
      const job = w.worker.enqueue('panel.snapshot', {}, undefined, { serverId: 1 });
      await panelSnapshot(new JobContext(job.id, {}, w.db) as never, w.core);
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(await w.core.backup.prune(2)).toEqual({ deleted: 1, offsiteOnly: 0 });
    expect(w.db.select().from(backups).where(eq(backups.type, 'panel')).all()).toHaveLength(2);
  });
});

describe('encryption', () => {
  const encrypted = (w: TestWorld, patch = {}) =>
    addDestination(w, { name: 'vault', encryption: 'crypt', ...patch });

  it('is off unless asked for', async () => {
    const w = await makeWorld({ exec: hostExec });
    const dest = addDestination(w);
    expect(dest.encryption).toBe('none');
    expect(dest.cryptPassword).toBeNull();
  });

  it('mints a passphrase and salt, and both are needed', async () => {
    const w = await makeWorld({ exec: hostExec });
    const dest = encrypted(w);
    expect(dest.encryption).toBe('crypt');
    expect(dest.cryptPassword!.length).toBeGreaterThan(20);
    expect(dest.cryptSalt!.length).toBeGreaterThan(20);
    expect(dest.cryptSalt).not.toBe(dest.cryptPassword);
    // rclone treats the salt as a second password, so it is revealed with equal weight.
    expect(w.offsite.revealCrypt(dest.id)).toEqual({
      password: dest.cryptPassword,
      salt: dest.cryptSalt,
    });
  });

  it('adopts an existing passphrase, which is how a bucket is read after losing panel.db', async () => {
    const w = await makeWorld({ exec: hostExec });
    const dest = encrypted(w, { cryptPassword: 'old-passphrase-from-the-password-manager', cryptSalt: 'old-salt-value' });
    expect(dest.cryptPassword).toBe('old-passphrase-from-the-password-manager');
    expect(dest.cryptSalt).toBe('old-salt-value');
  });

  it('refuses half a passphrase', async () => {
    const w = await makeWorld({ exec: hostExec });
    expect(() => encrypted(w, { cryptPassword: 'only-the-password' })).toThrow(/both halves/);
  });

  it('wraps the remote in rclone crypt and verifies with cryptcheck', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const dest = encrypted(w);
    const backup = await w.core.backup.create(site, 'scheduled', {});
    w.offsite.tick();
    await w.offsite.uploadBackup(backup.id);

    const calls = rcloneCalls(w);
    const env = Object.fromEntries(
      calls[0]!.opts.env!.map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
    );
    // The crypt remote is anchored AT bucket/prefix: an S3 bucket name has to stay literal,
    // and the prefix is how two panels share one bucket.
    expect(env.RCLONE_CONFIG_CRYPT_TYPE).toBe('crypt');
    expect(env.RCLONE_CONFIG_CRYPT_REMOTE).toBe('DEST:b/panel.example.com');
    expect(env.RCLONE_CONFIG_CRYPT_FILENAME_ENCRYPTION).toBe('standard');
    // Site names and timestamps are below the crypt root, so they are ciphertext too.
    expect(calls[0]!.argv).toContain(`CRYPT:demo/${path.basename(backup.path)}`);
    expect(calls[0]!.argv).not.toContain('DEST:b/panel.example.com/demo');

    // `check` cannot compare hashes against a crypt remote - rclone stores none - so it
    // would quietly degrade to a size comparison. `cryptcheck` hashes the encrypted form.
    expect(/exec rclone (\w+)/.exec(calls[3]!.argv)?.[1]).toBe('cryptcheck');
  });

  it('never puts the passphrase on the command line', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const dest = encrypted(w, { cryptPassword: 'sentinel-passphrase-abcdef', cryptSalt: 'sentinel-salt-123456' });
    const backup = await w.core.backup.create(site, 'scheduled', {});
    w.offsite.tick();
    await w.offsite.uploadBackup(backup.id);

    for (const call of rcloneCalls(w)) {
      expect(call.argv).not.toContain('sentinel-passphrase-abcdef');
      expect(call.argv).not.toContain('sentinel-salt-123456');
      // It rides in as its own variable and rclone obscures it in the prelude.
      expect(call.opts.env).toContain('WPL7_CRYPT_PASSWORD=sentinel-passphrase-abcdef');
      expect(call.argv).toContain('rclone obscure "$WPL7_CRYPT_PASSWORD"');
    }
    void dest;
  });

  it('keeps the passphrase out of job logs and stored errors, even when rclone echoes it', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const dest = encrypted(w, { cryptPassword: 'sentinel-passphrase-abcdef', cryptSalt: 'sentinel-salt-123456' });
    const backup = await w.core.backup.create(site, 'scheduled', {});
    w.offsite.tick();

    // rclone's "obscured" form is reversible - its own docs call it eyedropping protection,
    // not encryption - so a credential quoted back in a diagnostic is a credential leaked.
    w.docker.execQueue.push({
      stdout: '',
      stderr: 'Failed to create file system for "CRYPT:": password sentinel-passphrase-abcdef rejected',
      exitCode: 1,
    });
    const lines: string[] = [];
    await w.offsite
      .uploadBackup(backup.id, { info: (m) => lines.push(m), warn: (m) => lines.push(m), error: (m) => lines.push(m) })
      .catch(() => undefined);

    expect(lines.join('\n')).not.toContain('sentinel-passphrase-abcdef');
    expect(lines.join('\n')).toContain('••••••');
    const stored = copiesOf(w, backup.id)[0]!;
    expect(stored.error).not.toContain('sentinel-passphrase-abcdef');
    const destRow = w.db.select().from(backupDestinations).where(eq(backupDestinations.id, dest.id)).get()!;
    expect(destRow.lastError).not.toContain('sentinel-passphrase-abcdef');
  });

  it('cannot be switched once the destination holds a backup — rclone has no rekey', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const dest = addDestination(w);
    // Free to change while nothing has been written.
    expect(w.offsite.update(dest.id, { encryption: 'crypt' }).encryption).toBe('crypt');

    const backup = await w.core.backup.create(site, 'scheduled', {});
    w.offsite.tick();
    await w.offsite.uploadBackup(backup.id);
    // With content in place there is no way back: rclone cannot re-key encrypted content,
    // and the names themselves are derived from the passphrase.
    expect(() => w.offsite.update(dest.id, { encryption: 'none' })).toThrow(/already holds backups/);
    expect(w.offsite.byId(dest.id).encryption).toBe('crypt');
  });

  it('leaves the passphrase alone on an ordinary edit', async () => {
    const w = await makeWorld({ exec: hostExec });
    const dest = encrypted(w);
    const before = w.offsite.revealCrypt(dest.id);
    w.offsite.update(dest.id, { bwlimit: '2M', cryptPassword: 'try-to-change-me', cryptSalt: 'and-this' });
    expect(w.offsite.revealCrypt(dest.id)).toEqual(before);
  });

  it('fetches an encrypted backup back through the crypt remote', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const dest = encrypted(w);
    const backup = await w.core.backup.create(site, 'scheduled', {});
    const remote = fs.mkdtempSync(path.join(w.config.srvRoot, 'remote-'));
    fs.cpSync(backup.path, remote, { recursive: true });
    w.db
      .insert(backupCopies)
      .values({
        backupId: backup.id,
        destinationId: dest.id,
        status: 'complete',
        remotePath: `b/panel.example.com/demo/${path.basename(backup.path)}`,
        createdAt: Date.now(),
      })
      .run();
    await w.core.backup.removeLocalFiles(backup);

    const real = w.docker.runEphemeral.bind(w.docker);
    w.docker.runEphemeral = async (opts: EphemeralOpts): Promise<RunResult> => {
      const res = await real(opts);
      if (opts.cmd.join(' ').includes('rclone copy CRYPT:')) {
        fs.cpSync(remote, opts.binds![0]!.split(':')[0]!, { recursive: true });
      }
      return res;
    };
    const row = await w.offsite.fetchBackup(backup.id, dest.id);
    expect(row.filesPresent).toBe(1);
    // Decryption is transparent: the same restore path works afterwards.
    expect(fs.existsSync(path.join(row.path, 'files.tar.gz'))).toBe(true);
  });

  it('purges an encrypted copy through the crypt remote, not the plaintext path', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = makeSite(w);
    const dest = encrypted(w);
    const backup = await w.core.backup.create(site, 'scheduled', {});
    const copy = w.db
      .insert(backupCopies)
      .values({
        backupId: backup.id,
        destinationId: dest.id,
        status: 'complete',
        remotePath: 'b/panel.example.com/demo/20260920-030000',
        createdAt: Date.now(),
      })
      .returning()
      .get();

    await w.offsite.purgeCopies([copy]);
    const purge = rcloneCalls(w).find((c) => c.argv.includes(' purge '))!;
    expect(purge.argv).toContain('CRYPT:demo/20260920-030000');
  });
});
