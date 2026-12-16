import fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { backupCopies, backups, jobs, sites, type BackupRow, type SiteRow } from '../../src/db/schema.js';
import { hostExec, type ExecPort } from '../../src/lib/exec.js';
import { STOP_SCRIPT } from '../../src/lib/stopCommands.js';
import { JobCanceledError } from '../../src/lib/errors.js';
import { JobContext } from '../../src/jobs/context.js';
import { backupCreate } from '../../src/jobs/handlers/backups.js';
import { changedWhileArchived } from '../../src/services/backup.js';
import { makeWorld, type TestWorld } from '../helpers.js';
import { runJob } from '../connectWorld.js';
import { sitePaths } from '../../src/services/siteSpec.js';
import { runHousekeeping } from '../../src/services/housekeeping.js';

async function makeSite(w: TestWorld, slug = 'demo'): Promise<SiteRow> {
  const row = w.db
    .insert(sites)
    .values({
      slug,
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
  fs.mkdirSync(p.configDir, { recursive: true });
  fs.writeFileSync(path.join(p.wordpress, 'index.php'), '<?php // wp');
  fs.writeFileSync(path.join(p.wordpress, 'wp-includes', 'version.php'), "<?php $wp_version = '6.9.1';");
  fs.writeFileSync(p.uploadsIni, 'upload_max_filesize = 64M');
  return row;
}

describe('BackupService', () => {
  it('creates a backup with dump, tar, manifest and checksums (real tar)', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const row = await w.core.backup.create(site, 'manual', { note: 'test' });

    expect(row.status).toBe('complete');
    expect(row.wpVersion).toBe('6.9.1');
    expect(row.sizeBytes!).toBeGreaterThan(0);
    for (const f of ['db.sql.gz', 'files.tar.gz', 'manifest.json', 'sha256sums']) {
      expect(fs.existsSync(path.join(row.path, f)), f).toBe(true);
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(row.path, 'manifest.json'), 'utf8'));
    expect(manifest.slug).toBe('demo');
    expect(manifest.domains).toEqual(['demo.dev.example.test']);

    await expect(w.core.backup.verifyChecksums(row)).resolves.toBeUndefined();
    fs.appendFileSync(path.join(row.path, 'files.tar.gz'), 'corruption');
    await expect(w.core.backup.verifyChecksums(row)).rejects.toThrow(/Checksum mismatch/);
  });

  it('restoreFiles swaps in archive contents and keeps a safety copy', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const backup = await w.core.backup.create(site, 'manual', {});

    const p = sitePaths(w.config, site.slug);
    fs.writeFileSync(path.join(p.wordpress, 'index.php'), '<?php // MODIFIED after backup');
    const safety = await w.core.backup.restoreFiles(backup, site, () => undefined);

    expect(fs.readFileSync(path.join(p.wordpress, 'index.php'), 'utf8')).toBe('<?php // wp');
    expect(safety && fs.existsSync(safety)).toBe(true);
    expect(fs.readFileSync(path.join(safety!, 'index.php'), 'utf8')).toContain('MODIFIED');
  });

  it('prunes only scheduled backups beyond retention, never manual/final', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const mk = async (type: 'scheduled' | 'manual' | 'final') => {
      const row = await w.core.backup.create(site, type, {});
      // distinct timestamps for deterministic ordering
      await new Promise((r) => setTimeout(r, 5));
      return row;
    };
    const s1 = await mk('scheduled');
    const s2 = await mk('scheduled');
    const s3 = await mk('scheduled');
    const m1 = await mk('manual');
    const f1 = await mk('final');

    const removed = await w.core.backup.prune(2);
    expect(removed).toEqual({ deleted: 1, offsiteOnly: 0 });
    const remaining = w.db.select().from(backups).all().map((b) => b.id);
    expect(remaining).not.toContain(s1.id);
    expect(remaining).toEqual(expect.arrayContaining([s2.id, s3.id, m1.id, f1.id]));
    expect(fs.existsSync(s1.path)).toBe(false);
  });

  // What the Backups page tells an operator about a deleted site's backups: retention is per
  // slug and does not know the site is gone, so its scheduled ones are still thinned to the
  // newest N - but its final backup, like every other kind, stays.
  it("keeps applying retention to a deleted site's scheduled backups, never to its final one", async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const mk = async (type: 'scheduled' | 'final') => {
      const row = await w.core.backup.create(site, type, {});
      await new Promise((r) => setTimeout(r, 5));
      return row;
    };
    const s1 = await mk('scheduled');
    const s2 = await mk('scheduled');
    const s3 = await mk('scheduled');
    const f1 = await mk('final');
    w.db.delete(sites).where(eq(sites.id, site.id)).run();
    expect(w.db.select().from(backups).where(eq(backups.id, f1.id)).get()!.siteId).toBeNull();

    expect(await w.core.backup.prune(2)).toEqual({ deleted: 1, offsiteOnly: 0 });
    const remaining = w.db.select().from(backups).all().map((b) => b.id);
    expect(remaining).toEqual(expect.arrayContaining([s2.id, s3.id, f1.id]));
    expect(remaining).not.toContain(s1.id);
    // Down to the newest one, it still never touches the final backup.
    expect(await w.core.backup.prune(1)).toEqual({ deleted: 1, offsiteOnly: 0 });
    expect(w.db.select().from(backups).all().map((b) => b.id).sort()).toEqual([s3.id, f1.id].sort());
  });

  /** The host's tar, answering as GNU tar does when the site's files change under it (`stderr`, exit `code`). */
  const tarSays = (code: number, stderr: string): ExecPort => ({
    ...hostExec,
    run: async (cmd, args, o) => {
      const res = await hostExec.run(cmd, args, o);
      return cmd === 'tar' && args.includes('-czf') ? { ...res, exitCode: code, stderr } : res;
    },
  });

  it('keeps a backup whose files changed while tar read them, and names those files', async () => {
    const w = await makeWorld({ exec: tarSays(1, 'tar: wordpress/wp-content: file changed as we read it\ntar: wordpress/wp-content/debug.log: File shrank by 812 bytes; padding with zeros\n') });
    const site = await makeSite(w);
    const lines: string[] = [];
    const row = await w.core.backup.create(site, 'manual', { log: (level, message) => lines.push(`${level}: ${message}`) });
    expect(row.status).toBe('complete');
    expect(fs.existsSync(path.join(row.path, 'files.tar.gz'))).toBe(true);
    expect(lines).toContain(
      'warn: The site changed 2 files while they were archived, so the backup has them as read then: wordpress/wp-content, wordpress/wp-content/debug.log. ' +
        'One got shorter while read and is filled out with zeros: wordpress/wp-content/debug.log.',
    );
  });

  it('fails a backup tar could not read a file for, or that it says anything else about', async () => {
    for (const [code, stderr] of [
      [2, 'tar: wordpress/secret.php: Cannot open: Permission denied\ntar: Exiting with failure status due to previous errors\n'],
      [1, 'tar: wordpress/wp-content: file changed as we read it\ntar: something tar has not said before\n'],
      [1, ''],
    ] as const) {
      const w = await makeWorld({ exec: tarSays(code, stderr) });
      const site = await makeSite(w);
      await expect(w.core.backup.create(site, 'manual', {})).rejects.toThrow(`tar failed (exit ${code})`);
      expect(w.db.select().from(backups).where(eq(backups.siteSlug, 'demo')).get()!.status).toBe('failed');
    }
  });

  it("reads tar's own words for a file that changed, went or got shorter while it was read", () => {
    expect(
      changedWhileArchived(
        1,
        'tar: wordpress/a: file changed as we read it\ntar: wordpress/b: File removed before we read it\ntar: wordpress/c d: File shrank by 9 bytes; padding with zeros\n',
      ),
    ).toEqual([
      { path: 'wordpress/a', shrank: false },
      { path: 'wordpress/b', shrank: false },
      { path: 'wordpress/c d', shrank: true },
    ]);
    expect(changedWhileArchived(2, 'tar: wordpress/a: file changed as we read it\n')).toBeNull();
  });

  it('marks the row failed and removes the dir when the dump fails', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    w.dbAdmin.failOn.set('dumpTo', 'mariadb-dump failed (exit 1): access denied');
    await expect(w.core.backup.create(site, 'manual', {})).rejects.toThrow(/mariadb-dump failed/);
    const row = w.db.select().from(backups).where(eq(backups.siteSlug, 'demo')).get()!;
    expect(row.status).toBe('failed');
    expect(fs.existsSync(row.path)).toBe(false);
  });
});

describe('stopping a backup', () => {
  const textOf = async (input: Readable): Promise<string> => {
    let text = '';
    for await (const chunk of input) text += String(chunk);
    return text;
  };

  it('ends the archive at work when a person stops the job, and keeps nothing of it', async () => {
    let w!: TestWorld;
    let jobId = 0;
    let marker: string | null = null;
    let endArchive: (() => void) | null = null;
    const exec: ExecPort = {
      ...hostExec,
      run: async (cmd, args, o) => {
        if (cmd !== 'tar' || !args.includes('-czf')) return hostExec.run(cmd, args, o);
        // An archive that runs until something ends it: the stop the job is asked for meanwhile.
        const ended = new Promise<void>((resolve) => {
          endArchive = resolve;
        });
        expect(w.worker.cancel(jobId)).toBe('requested');
        await ended;
        return { stdout: '', stderr: '', exitCode: 143 };
      },
      runWithInput: async (cmd, args, input, o) => {
        if (cmd !== 'sh' || args[1] !== STOP_SCRIPT) return hostExec.runWithInput(cmd, args, input, o);
        marker = (await textOf(input)).trim();
        endArchive?.();
        return { stdout: '3\n', stderr: '', exitCode: 0 };
      },
    };
    w = await makeWorld({ exec });
    const site = await makeSite(w);
    const failed = vi.spyOn(w.core.alerts, 'backupFailed');
    jobId = w.worker.enqueue('backup.create', { siteId: site.id, type: 'manual' }, { id: site.id, slug: site.slug }).id;
    const { job, log } = await runJob(w, jobId);
    expect(job, log.join('\n')).toMatchObject({ status: 'canceled', error: null });
    // The commands it ended are the ones that name its own folder.
    const root = w.core.backup.rootForServerId(site.serverId);
    expect(marker).toMatch(new RegExp(`^${path.join(root, 'demo').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/[^/]+/$`));
    expect(fs.existsSync(marker!)).toBe(false);
    expect(w.db.select().from(backups).all()).toEqual([]);
    expect(failed).not.toHaveBeenCalled();
  });

  it("stops a database dump on the panel's own server, which has no process of its own to end", async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    let jobId = 0;
    let abandoned = false;
    // As DbAdminService reads a dump through Docker's API: only its signal ends the wait.
    w.dbAdmin.dumpTo = async (_db: string, _file: string, opts?: { signal?: AbortSignal }) => {
      expect(w.worker.cancel(jobId)).toBe('requested');
      await new Promise<void>((resolve) => opts?.signal?.addEventListener('abort', () => resolve(), { once: true }));
      abandoned = true;
      throw new Error('reading the command output was abandoned');
    };
    jobId = w.worker.enqueue('backup.create', { siteId: site.id, type: 'manual' }, { id: site.id, slug: site.slug }).id;
    const { job, log } = await runJob(w, jobId);
    expect(job.status, log.join('\n')).toBe('canceled');
    expect(abandoned).toBe(true);
    expect(w.db.select().from(backups).all()).toEqual([]);
  });

  it('stays stopped when the deadline passes before the stop is looked at, and keeps a row whose folder stayed', async () => {
    let ctx!: JobContext<{ siteId: number; type: 'manual' }>;
    let endArchive: (() => void) | null = null;
    const exec: ExecPort = {
      ...hostExec,
      run: async (cmd, args, o) => {
        if (cmd !== 'tar' || !args.includes('-czf')) return hostExec.run(cmd, args, o);
        let ended = false;
        const stopped = new Promise<void>((resolve) => {
          endArchive = () => {
            ended = true;
            resolve();
          };
        });
        // A cancel taken, then the deadline, before anything looked at either: JobWorker.cancel, then its timer.
        ctx.askCancel();
        ctx.timedOut = 'Job timed out after 60 minutes';
        ctx.cancelRequested = true;
        // Unless it is ended, the archive finishes.
        await Promise.race([stopped, new Promise((r) => setTimeout(r, 5000))]);
        return ended ? { stdout: '', stderr: '', exitCode: 143 } : hostExec.run(cmd, args, o);
      },
      runWithInput: async (cmd, args, input, o) => {
        if (cmd !== 'sh' || args[1] !== STOP_SCRIPT) return hostExec.runWithInput(cmd, args, input, o);
        endArchive?.();
        return { stdout: '1\n', stderr: '', exitCode: 0 };
      },
    };
    const w = await makeWorld({ exec });
    const site = await makeSite(w);
    const failed = vi.spyOn(w.core.alerts, 'backupFailed');
    // Its folder cannot be removed: the row stays, failed, for the folder to be deleted from it.
    const files = w.core.servers.handleFor(site.serverId).files;
    const rm = files.rm.bind(files);
    files.rm = async (p: string) => {
      if (p.startsWith(path.join(w.core.backup.rootForServerId(site.serverId), 'demo'))) throw new Error('Device or resource busy');
      return rm(p);
    };
    const job = w.worker.enqueue('backup.create', { siteId: site.id, type: 'manual' }, { id: site.id, slug: site.slug });
    w.db.update(jobs).set({ status: 'running' }).where(eq(jobs.id, job.id)).run();
    ctx = new JobContext(job.id, { siteId: site.id, type: 'manual' as const }, w.db);
    await expect(backupCreate(ctx, w.core)).rejects.toBeInstanceOf(JobCanceledError);
    expect(failed).not.toHaveBeenCalled();
    expect(w.db.select().from(backups).all().map((b) => b.status)).toEqual(['failed']);
  });

  it('stops while it reads its checksums: that read ends, and no other starts', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const failed = vi.spyOn(w.core.alerts, 'backupFailed');
    const root = path.join(w.core.backup.rootForServerId(site.serverId), 'demo');
    const files = w.core.servers.handleFor(site.serverId).files;
    const sha256 = files.sha256.bind(files);
    const read: string[] = [];
    let aborted = false;
    let jobId = 0;
    files.sha256 = async (p: string, opts?: { signal?: AbortSignal }) => {
      if (!p.startsWith(root)) return sha256(p, opts);
      read.push(path.basename(p));
      if (read.length === 1) {
        expect(w.worker.cancel(jobId)).toBe('requested');
        // A long read: it ends when the stop is seen, as the panel's own read does.
        await new Promise<void>((resolve) => {
          const late = setTimeout(resolve, 5000);
          opts?.signal?.addEventListener(
            'abort',
            () => {
              aborted = true;
              clearTimeout(late);
              resolve();
            },
            { once: true },
          );
        });
      }
      return sha256(p, opts);
    };
    jobId = w.worker.enqueue('backup.create', { siteId: site.id, type: 'manual' }, { id: site.id, slug: site.slug }).id;
    const { job, log } = await runJob(w, jobId);
    expect(job.status, log.join('\n')).toBe('canceled');
    expect(aborted).toBe(true);
    expect(read).toEqual(['db.sql.gz']);
    expect(w.db.select().from(backups).all()).toEqual([]);
    expect(failed).not.toHaveBeenCalled();
  });

  it("ends the panel's own checksum read when its signal fires", async () => {
    const { LocalFiles } = await import('../../src/lib/files.js');
    const file = path.join(fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'wpl7-sum-')), 'files.tar.gz');
    fs.writeFileSync(file, Buffer.alloc(1024, 1));
    const abort = new AbortController();
    abort.abort();
    await expect(new LocalFiles().sha256(file, { signal: abort.signal })).rejects.toMatchObject({ name: 'AbortError' });
    await expect(new LocalFiles().sha256(file)).resolves.toMatch(/^[0-9a-f]{64}$/);
  });

  it('goes on to the end past its deadline, as it always has: only a person stops it', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    let asked = false;
    const row = await w.core.backup.create(site, 'manual', {
      stopped: () => {
        asked = true;
        return false;
      },
    });
    expect(asked).toBe(true);
    expect(row.status).toBe('complete');
  });

  // The script reads /proc, which only Linux has: the servers, and CI.
  it.skipIf(process.platform !== 'linux')('ends the processes that name the folder, and what they started, and nothing else', async () => {
    const { spawn } = await import('node:child_process');
    const { stopCommandsNaming } = await import('../../src/lib/stopCommands.js');
    const folder = `${fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'wpl7-stop-'))}/`;
    const alive = (pid: number) => {
      try {
        return !/^\d+ \(.*\) Z/.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
      } catch {
        return false;
      }
    };
    // A shell naming the folder, and a sleep it started that does not.
    const named = spawn('sh', ['-c', 'sleep 60 & echo $!; wait', 'sh', `${folder}files.tar.gz`], { stdio: ['ignore', 'pipe', 'ignore'] });
    const child = Number(await new Promise<string>((resolve) => named.stdout!.once('data', (d: Buffer) => resolve(d.toString().trim()))));
    const bystander = spawn('sleep', ['60'], { stdio: 'ignore' });
    try {
      expect(await stopCommandsNaming(hostExec, 'not/absolute/')).toBe(0);
      expect(alive(named.pid!)).toBe(true);
      expect(await stopCommandsNaming(hostExec, folder)).toBe(2);
      await new Promise((resolve) => (named.exitCode !== null || named.signalCode !== null ? resolve(null) : named.once('exit', resolve)));
      for (let i = 0; i < 50 && alive(child); i++) await new Promise((r) => setTimeout(r, 100));
      expect(alive(child)).toBe(false);
      expect(alive(bystander.pid!)).toBe(true);
    } finally {
      bystander.kill('SIGKILL');
      named.kill('SIGKILL');
    }
  });
});

describe('backup directory allocation', () => {
  // Regression: the timestamp has one-second resolution, so same-second backups used to
  // share a directory - deleting one then rm -rf'd the files the other row pointed at.
  it('gives same-second backups their own directory, and deleting one keeps the other intact', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);

    const a = await w.core.backup.create(site, 'manual', { note: 'first' });
    const b = await w.core.backup.create(site, 'manual', { note: 'second' });

    expect(b.path).not.toBe(a.path);
    expect(fs.existsSync(path.join(a.path, 'files.tar.gz'))).toBe(true);
    expect(fs.existsSync(path.join(b.path, 'files.tar.gz'))).toBe(true);

    await w.core.backup.deleteBackup(a);
    expect(fs.existsSync(a.path)).toBe(false);
    expect(fs.existsSync(path.join(b.path, 'files.tar.gz'))).toBe(true);
    expect(w.db.select().from(backups).all().map((r) => r.id)).toEqual([b.id]);
  });
});

describe('deleting backups by age', () => {
  const DAY = 24 * 3600_000;

  /** The backup, made `days` old. */
  function aged(w: TestWorld, row: BackupRow, days: number): BackupRow {
    return w.db.update(backups).set({ createdAt: Date.now() - days * DAY }).where(eq(backups.id, row.id)).returning().get();
  }

  async function backup(w: TestWorld, site: SiteRow, type: BackupRow['type'], days: number): Promise<BackupRow> {
    return aged(w, await w.core.backup.create(site, type, {}), days);
  }

  const remaining = (w: TestWorld) => w.db.select().from(backups).all().map((b) => b.id).sort((a, b) => a - b);
  const sorted = (rows: BackupRow[]) => rows.map((b) => b.id).sort((a, b) => a - b);

  it('deletes what is past its keep period, and never a scheduled, manual or final backup', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const expiring = [
      await backup(w, site, 'pre_update', 40),
      await backup(w, site, 'pre_restore', 40),
      await backup(w, site, 'move', 40),
      await backup(w, site, 'import', 40),
    ];
    // Scheduled ones go by the count alone (prune), whatever their age.
    const kept = [
      await backup(w, site, 'manual', 400),
      await backup(w, site, 'final', 400),
      await backup(w, site, 'scheduled', 400),
      await backup(w, site, 'pre_update', 29),
      await backup(w, site, 'scheduled', 1),
    ];

    expect(await w.core.backup.expire({ sites: 30 })).toEqual({ deleted: 4, offsiteOnly: 0 });
    expect(remaining(w)).toEqual(sorted(kept));
    for (const row of expiring) expect(fs.existsSync(row.path), row.type).toBe(false);
  });

  it("keeps the newest backup of each site however old, and leaves the panel's to the count", async () => {
    const w = await makeWorld({ exec: hostExec });
    // Stopped long ago: it takes no new backups, and must not lose its last one.
    const site = await makeSite(w);
    const older = await backup(w, site, 'pre_update', 90);
    const last = await backup(w, site, 'pre_update', 60);
    const panel = (days: number) =>
      w.db
        .insert(backups)
        .values({ siteSlug: 'panel', serverId: 1, type: 'panel', status: 'complete', path: path.join(w.config.paths.backups, 'panel', `p${days}`), rootPath: w.config.paths.backups, createdAt: Date.now() - days * DAY })
        .returning()
        .get();
    const panelOlder = panel(50);
    const panelLast = panel(40);
    // A failed one holds nothing, and is no backup to keep.
    w.db.update(backups).set({ status: 'failed' }).where(eq(backups.id, older.id)).run();

    expect(await w.core.backup.expire({ sites: 0 })).toEqual({ deleted: 0, offsiteOnly: 0 });
    expect(await w.core.backup.expire({ sites: 30 })).toEqual({ deleted: 1, offsiteOnly: 0 });
    expect(remaining(w)).toEqual(sorted([last, panelOlder, panelLast]));
  });

  it('keeps the newest backup that is staying, when a deletion already has the newest', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const older = await backup(w, site, 'pre_update', 50);
    const kept = await backup(w, site, 'pre_update', 40);
    const doomed = await backup(w, site, 'pre_update', 35);
    w.worker.enqueue('backup.delete', { backupIds: [doomed.id] }, undefined, { lane: 'backup-delete' });

    expect(await w.core.backup.expire({ sites: 30 })).toEqual({ deleted: 1, offsiteOnly: 0 });
    // The deletion takes the one it names; this run took the oldest, and left the one after it.
    expect(remaining(w)).toEqual(sorted([kept, doomed]));
    expect(remaining(w)).not.toContain(older.id);
  });

  // The documented way back for a deleted site: create one with its name, then restore. The new
  // site's first backups must not make the old one's last backup fair game.
  it('keeps a deleted site’s newest backup when another site takes its name', async () => {
    const w = await makeWorld({ exec: hostExec });
    const old = await makeSite(w, 'shop');
    const last = await backup(w, old, 'pre_update', 46);
    w.db.delete(sites).where(eq(sites.id, old.id)).run();
    const reborn = await makeSite(w, 'shop');
    const older = await backup(w, reborn, 'pre_update', 40);
    await backup(w, reborn, 'pre_update', 1);
    // Its own keep period is its own backups': not the deleted site's.
    w.deps.sites.setBackupKeepDays('shop', 0);
    w.deps.sites.setBackupKeepDays('shop', 35);

    expect(await w.core.backup.expire({ sites: 30 })).toEqual({ deleted: 1, offsiteOnly: 0 });
    expect(remaining(w)).toContain(last.id);
    expect(remaining(w)).not.toContain(older.id);
  });

  /** Calls `during` when the files of `backup` are being removed, then removes them. */
  function whileRemovingFilesOf(w: TestWorld, backup: BackupRow, during: () => Promise<unknown> | void) {
    const files = w.servers.handleFor(backup.serverId).files;
    const rm = files.rm.bind(files);
    files.rm = async (target: string) => {
      if (target === backup.path) await during();
      return rm(target);
    };
  }

  // Each backup is checked as it is reached: the newest can go while the run takes the older ones.
  it('keeps the backup a site is left with when its newest is deleted during the run', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const a = await backup(w, site, 'pre_update', 60);
    const b = await backup(w, site, 'pre_update', 50);
    const c = await backup(w, site, 'pre_update', 40);
    whileRemovingFilesOf(w, a, () => w.core.backup.deleteBackup(c));

    expect(await w.core.backup.expire({ sites: 30 })).toEqual({ deleted: 1, offsiteOnly: 0 });
    expect(remaining(w)).toEqual([b.id]);
  });

  it('counts a backup being deleted elsewhere right now as gone already', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const a = await backup(w, site, 'pre_update', 60);
    const b = await backup(w, site, 'pre_update', 50);
    const c = await backup(w, site, 'pre_update', 40);
    // A Delete of the newest, still purging its remote copies: its row is there until it is done.
    let finish = () => undefined as void;
    const elsewhere = new Promise<void>((resolve) => (finish = resolve));
    whileRemovingFilesOf(w, a, () => {
      void w.core.backup.whileRemoving(c.id, () => elsewhere);
    });

    expect(await w.core.backup.expire({ sites: 30 })).toEqual({ deleted: 1, offsiteOnly: 0 });
    expect(remaining(w)).toEqual([b.id, c.id]);
    finish();
  });

  it('removes a failed backup without touching a later one that took the same folder', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const good = await backup(w, site, 'pre_update', 1);
    // Failed in the same second as `good` was taken: its folder was removed, and `good` took the name.
    const failed = w.db
      .insert(backups)
      .values({ siteId: site.id, siteSlug: site.slug, serverId: 1, type: 'pre_update', status: 'failed', path: good.path, rootPath: good.rootPath, createdAt: Date.now() - 40 * DAY })
      .returning()
      .get();

    expect(await w.core.backup.expire({ sites: 30 })).toEqual({ deleted: 1, offsiteOnly: 0 });
    expect(remaining(w)).toEqual([good.id]);
    expect(remaining(w)).not.toContain(failed.id);
    expect(fs.existsSync(path.join(good.path, 'files.tar.gz'))).toBe(true);
  });

  it('leaves no folder behind that only a failed backup or one without its files names', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const good = await backup(w, site, 'pre_update', 40);
    await backup(w, site, 'pre_update', 1);
    const failed = w.db
      .insert(backups)
      .values({ siteId: site.id, siteSlug: site.slug, serverId: 1, type: 'pre_update', status: 'failed', path: good.path, rootPath: good.rootPath, createdAt: Date.now() - 35 * DAY })
      .returning()
      .get();
    const dest = w.offsite.create({
      name: 'bucket',
      provider: 's3',
      config: { accessKeyId: 'AKIA', region: 'eu-central-1', bucket: 'b', prefix: 'panel.example.com' },
      secrets: { secretAccessKey: 'sekrit' },
    });
    w.db.insert(backupCopies).values({ backupId: good.id, destinationId: dest.id, status: 'complete', remotePath: 'b/1', createdAt: Date.now() }).run();

    // The complete one goes remote-only: the failed one beside it holds none of the files.
    expect(await w.core.backup.expire({ sites: 30 })).toEqual({ deleted: 1, offsiteOnly: 1 });
    expect(fs.existsSync(good.path)).toBe(false);
    expect(remaining(w)).not.toContain(failed.id);
    expect(w.db.select().from(backups).where(eq(backups.id, good.id)).get()!.filesPresent).toBe(0);
  });

  it('leaves a backup fetched back lately on its server, for a week', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const fetched = await backup(w, site, 'pre_update', 40);
    await backup(w, site, 'pre_update', 1);
    const fetch = (finishedAt: number) =>
      w.db
        .insert(jobs)
        .values({ type: 'backup.fetch', payload: JSON.stringify({ backupId: fetched.id, destinationId: 1 }), status: 'succeeded', createdAt: finishedAt, finishedAt })
        .run();
    fetch(Date.now() - 2 * DAY);

    expect(await w.core.backup.expire({ sites: 30 })).toEqual({ deleted: 0, offsiteOnly: 0 });
    w.db.delete(jobs).run();
    fetch(Date.now() - 8 * DAY);
    expect(await w.core.backup.expire({ sites: 30 })).toEqual({ deleted: 1, offsiteOnly: 0 });
  });

  // The reviewer's reproduction: Fetch back finishes while retention is busy with an earlier backup.
  it('leaves a backup fetched back during the run on its server', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const dest = w.offsite.create({
      name: 'bucket',
      provider: 's3',
      config: { accessKeyId: 'AKIA', region: 'eu-central-1', bucket: 'b', prefix: 'panel.example.com' },
      secrets: { secretAccessKey: 'sekrit' },
    });
    const fetching = await backup(w, site, 'scheduled', 30);
    const pruned = await backup(w, site, 'scheduled', 20);
    await backup(w, site, 'scheduled', 10);
    // Remote only for now, with its copy in the bucket.
    w.db.update(backups).set({ filesPresent: 0 }).where(eq(backups.id, fetching.id)).run();
    w.db.insert(backupCopies).values({ backupId: fetching.id, destinationId: dest.id, status: 'complete', remotePath: 'b/1', createdAt: Date.now() }).run();
    whileRemovingFilesOf(w, pruned, () => {
      w.db.update(backups).set({ filesPresent: 1 }).where(eq(backups.id, fetching.id)).run();
      w.db
        .insert(jobs)
        .values({ type: 'backup.fetch', payload: JSON.stringify({ backupId: fetching.id, destinationId: dest.id }), status: 'succeeded', createdAt: Date.now(), finishedAt: Date.now() })
        .run();
    });

    expect(await w.core.backup.prune(1)).toEqual({ deleted: 1, offsiteOnly: 0 });
    expect(w.db.select().from(backups).where(eq(backups.id, fetching.id)).get()!.filesPresent).toBe(1);
    expect(fs.existsSync(fetching.path)).toBe(true);
  });

  it('follows a keep period changed while the run is going', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const a = await backup(w, site, 'pre_update', 50);
    const b = await backup(w, site, 'pre_update', 40);
    await backup(w, site, 'pre_update', 1);
    // The site set to Never while its oldest is being removed.
    whileRemovingFilesOf(w, a, () => {
      w.deps.sites.setBackupKeepDays(site.slug, 0);
    });
    expect(await w.core.backup.expire({ sites: 30 })).toEqual({ deleted: 1, offsiteOnly: 0 });
    expect(remaining(w)).toContain(b.id);

    // The same for Settings' keep period, read as a getter.
    const other = await makeSite(w, 'other');
    const c = await backup(w, other, 'pre_update', 50);
    const d = await backup(w, other, 'pre_update', 40);
    await backup(w, other, 'pre_update', 1);
    let days = 30;
    whileRemovingFilesOf(w, c, () => {
      days = 0;
    });
    const keep = {
      get sites() {
        return days;
      },
    };
    expect(await w.core.backup.expire(keep)).toEqual({ deleted: 1, offsiteOnly: 0 });
    expect(remaining(w)).toContain(d.id);
  });

  it('counts the newest N of each site among the ones staying when it gets to that site', async () => {
    const w = await makeWorld({ exec: hostExec });
    const alpha = await makeSite(w, 'alpha');
    const beta = await makeSite(w, 'beta');
    const first = await backup(w, alpha, 'scheduled', 12);
    for (const days of [11, 10, 9]) await backup(w, alpha, 'scheduled', days);
    const betas = [];
    for (const days of [7, 6, 5, 4, 3]) betas.push(await backup(w, beta, 'scheduled', days));
    // While alpha's oldest is pruned, a deletion of beta's newest two is queued.
    whileRemovingFilesOf(w, first, () => {
      w.worker.enqueue('backup.delete', { backupIds: [betas[3]!.id, betas[4]!.id] }, undefined, { lane: 'backup-delete' });
    });

    // Beta's newest three that stay are the three before them: none of its backups goes now.
    expect(await w.core.backup.prune(3)).toEqual({ deleted: 1, offsiteOnly: 0 });
    expect(remaining(w)).not.toContain(first.id);
    expect(remaining(w)).toEqual(expect.arrayContaining(betas.map((b) => b.id)));
  });

  it('waits for a copy still to be retried, and drops one that gave up when only its remote copy stays', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const dest = (name: string) =>
      w.offsite.create({
        name,
        provider: 's3',
        config: { accessKeyId: 'AKIA', region: 'eu-central-1', bucket: name, prefix: 'panel.example.com' },
        secrets: { secretAccessKey: 'sekrit' },
      }).id;
    const [a, b] = [dest('a'), dest('b')];
    const row = await backup(w, site, 'pre_update', 40);
    await backup(w, site, 'pre_update', 1);
    w.db.insert(backupCopies).values([
      { backupId: row.id, destinationId: a, status: 'complete', remotePath: 'a/1', createdAt: Date.now() },
      { backupId: row.id, destinationId: b, status: 'failed', remotePath: 'b/1', nextAttemptAt: Date.now() + 3600_000, createdAt: Date.now() },
    ]).run();

    expect(await w.core.backup.expire({ sites: 30 })).toEqual({ deleted: 0, offsiteOnly: 0 });
    // Out of retries: nothing more will be tried, and nothing could be without the files.
    w.db.update(backupCopies).set({ nextAttemptAt: null }).where(eq(backupCopies.destinationId, b)).run();
    expect(await w.core.backup.expire({ sites: 30 })).toEqual({ deleted: 0, offsiteOnly: 1 });
    expect(w.db.select().from(backupCopies).all().map((c) => c.destinationId)).toEqual([a]);
  });

  it('counts the newest N among the backups that are staying', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const kept = await backup(w, site, 'scheduled', 3);
    const doomed = [await backup(w, site, 'scheduled', 2), await backup(w, site, 'scheduled', 1)];
    w.worker.enqueue('backup.delete', { backupIds: doomed.map((b) => b.id) }, undefined, { lane: 'backup-delete' });
    // The two a deletion has are not the newest two: the one left is.
    expect(await w.core.backup.prune(2)).toEqual({ deleted: 0, offsiteOnly: 0 });
    expect(remaining(w)).toContain(kept.id);
  });

  it('follows a site’s own keep period, and the panel’s setting once the site is deleted', async () => {
    const w = await makeWorld({ exec: hostExec });
    const longer = await makeSite(w, 'longer');
    const never = await makeSite(w, 'never');
    const gone = await makeSite(w, 'gone');
    w.deps.sites.setBackupKeepDays('longer', 60);
    w.deps.sites.setBackupKeepDays('never', 0);

    const longerOld = await backup(w, longer, 'pre_update', 70);
    const longerKept = [await backup(w, longer, 'pre_update', 45), await backup(w, longer, 'pre_update', 1)];
    const neverKept = [await backup(w, never, 'pre_update', 400), await backup(w, never, 'pre_update', 1)];
    const goneOld = await backup(w, gone, 'pre_update', 45);
    const goneFinal = await backup(w, gone, 'final', 40);
    // Its own setting goes with the site: what is left follows the panel's.
    w.deps.sites.setBackupKeepDays('gone', 0);
    w.db.delete(sites).where(eq(sites.id, gone.id)).run();

    expect(await w.core.backup.expire({ sites: 30 })).toEqual({ deleted: 2, offsiteOnly: 0 });
    expect(remaining(w)).toEqual(sorted([...longerKept, ...neverKept, goneFinal]));
    expect(remaining(w)).not.toContain(longerOld.id);
    expect(remaining(w)).not.toContain(goneOld.id);
  });

  it('takes only the local files of one copied offsite, and waits for an upload still to come', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const dest = w.offsite.create({
      name: 'bucket',
      provider: 's3',
      config: { accessKeyId: 'AKIA', region: 'eu-central-1', bucket: 'b', prefix: 'panel.example.com' },
      secrets: { secretAccessKey: 'sekrit' },
    });
    const copied = await backup(w, site, 'pre_update', 40);
    const uploading = await backup(w, site, 'pre_update', 40);
    await backup(w, site, 'pre_update', 1);
    const copy = (row: BackupRow, status: 'complete' | 'pending') =>
      w.db.insert(backupCopies).values({ backupId: row.id, destinationId: dest.id, status, remotePath: `b/${row.id}`, createdAt: Date.now() }).run();
    copy(copied, 'complete');
    copy(uploading, 'pending');

    expect(await w.core.backup.expire({ sites: 30 })).toEqual({ deleted: 0, offsiteOnly: 1 });
    const row = (id: number) => w.db.select().from(backups).where(eq(backups.id, id)).get()!;
    expect(row(copied.id).filesPresent).toBe(0);
    expect(fs.existsSync(copied.path)).toBe(false);
    expect(row(uploading.id).filesPresent).toBe(1);
    // Offsite-only already: nothing more for it to do here.
    expect(await w.core.backup.expire({ sites: 30 })).toEqual({ deleted: 0, offsiteOnly: 0 });
  });

  it('runs in the nightly housekeeping, on the settings', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const old = await backup(w, site, 'pre_update', 20);
    await backup(w, site, 'scheduled', 1);
    const lines: string[] = [];
    const log = { info: (m: string) => lines.push(m), warn: (m: string) => lines.push(m) };

    expect((await runHousekeeping(w.core, log)).oldBackupsDeleted).toBe(0);
    w.deps.settings.update({ backupKeepDays: 14 });
    expect((await runHousekeeping(w.core, log)).oldBackupsDeleted).toBe(1);
    expect(remaining(w)).not.toContain(old.id);
    expect(lines).toContain('Backup age: deleted 1 backup(s) older than their keep period');
  });
});
describe('keeping scheduled backups by the count', () => {
  const DAY = 24 * 3600_000;

  async function backup(w: TestWorld, site: SiteRow, days: number): Promise<BackupRow> {
    const row = await w.core.backup.create(site, 'scheduled', {});
    return w.db.update(backups).set({ createdAt: Date.now() - days * DAY }).where(eq(backups.id, row.id)).returning().get();
  }

  function panelSnapshot(w: TestWorld, days: number): BackupRow {
    const dir = path.join(w.config.paths.backups, 'panel', `p${days}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'panel.db.gz'), 'db');
    return w.db
      .insert(backups)
      .values({ siteSlug: 'panel', serverId: 1, type: 'panel', status: 'complete', path: dir, rootPath: w.config.paths.backups, createdAt: Date.now() - days * DAY })
      .returning()
      .get();
  }

  function copied(w: TestWorld, ...rows: BackupRow[]): void {
    const dest =
      w.offsite.list()[0] ??
      w.offsite.create({
        name: 'bucket',
        provider: 's3',
        config: { accessKeyId: 'AKIA', region: 'eu-central-1', bucket: 'b', prefix: 'panel.example.com' },
        secrets: { secretAccessKey: 'sekrit' },
      });
    for (const row of rows) {
      w.db.insert(backupCopies).values({ backupId: row.id, destinationId: dest.id, status: 'complete', remotePath: `b/${row.id}`, createdAt: Date.now() }).run();
    }
  }

  const filesOf = (w: TestWorld, row: BackupRow) => w.db.select().from(backups).where(eq(backups.id, row.id)).get()?.filesPresent;

  it("keeps each site's own count on the server, and Settings' for the rest, a deleted site's too", async () => {
    const w = await makeWorld({ exec: hostExec });
    w.deps.settings.set('backupRetention', 3);
    const own = await makeSite(w, 'own');
    const plain = await makeSite(w, 'plain');
    const made = new Map<string, BackupRow[]>();
    for (const site of [own, plain]) made.set(site.slug, [await backup(w, site, 5), await backup(w, site, 4), await backup(w, site, 3), await backup(w, site, 2), await backup(w, site, 1)]);
    w.deps.sites.setBackupSettings('own', { onServer: 4 });
    const log = { info: () => undefined, warn: () => undefined };

    await runHousekeeping(w.core, log);
    expect(made.get('own')!.map((row) => filesOf(w, row) !== undefined)).toEqual([false, true, true, true, true]);
    expect(made.get('plain')!.map((row) => filesOf(w, row) !== undefined)).toEqual([false, false, true, true, true]);
    // Deleted, its backups follow Settings' 3, also once a new site takes its name with counts of its own.
    w.db.delete(sites).where(eq(sites.id, own.id)).run();
    const reborn = await makeSite(w, 'own');
    w.deps.sites.setBackupSettings('own', { onServer: 1 });
    await backup(w, reborn, 0.5);
    await runHousekeeping(w.core, log);
    expect(made.get('own')!.map((row) => filesOf(w, row) !== undefined)).toEqual([false, false, true, true, true]);
  });

  it('keeps none on the server with 0: what is copied is left to leave once compared, the rest kept up to the remote count', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const lost = await backup(w, site, 5); // never copied, past the remote count: nowhere is it kept
    const pastCount = await backup(w, site, 4);
    const leaves = await backup(w, site, 3);
    const stay = [await backup(w, site, 2), await backup(w, site, 1)];
    copied(w, pastCount, leaves);

    // The remote count keeps every one: nothing goes by the count. The copied ones leave through
    // OffsiteService.removeLocalOnceCopied, which compares a copy first, past the count too: the
    // remote count can keep a copy the server's ranking is past, and the files are its way back.
    expect(await w.core.backup.prune(0, 0)).toEqual({ deleted: 0, offsiteOnly: 0 });
    expect(await w.core.backup.prune(0, 3)).toEqual({ deleted: 1, offsiteOnly: 0 });
    expect(filesOf(w, lost)).toBeUndefined();
    for (const row of [pastCount, leaves, ...stay]) expect(filesOf(w, row)).toBe(1);
  });

  it("counts the panel's snapshots as a site's: with 0, the remote count's, and the leave path takes the rest", async () => {
    const w = await makeWorld({ exec: hostExec });
    const lost = panelSnapshot(w, 5); // not copied, past the remote count
    const leaving = [panelSnapshot(w, 4), panelSnapshot(w, 3), panelSnapshot(w, 2), panelSnapshot(w, 1)];
    copied(w, ...leaving);

    // A copied one is the leave path's (OffsiteService.removeLocalOnceCopied), which compares a copy
    // first and keeps the newest, also past the count.
    expect(await w.core.backup.prune(0, 3)).toEqual({ deleted: 1, offsiteOnly: 0 });
    expect(filesOf(w, lost)).toBeUndefined();
    for (const row of leaving) expect(filesOf(w, row)).toBe(1);
    // With a count on the server, the panel keeps that many there, as a site does.
    const w2 = await makeWorld({ exec: hostExec });
    const three = [panelSnapshot(w2, 3), panelSnapshot(w2, 2), panelSnapshot(w2, 1)];
    copied(w2, ...three);
    expect(await w2.core.backup.prune(2)).toEqual({ deleted: 0, offsiteOnly: 1 });
    expect(three.map((row) => filesOf(w2, row))).toEqual([0, 1, 1]);
  });

  it('deletes a failed scheduled backup once the count of newer ones is there, failed or not', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const failed = async (days: number) => {
      const row = await backup(w, site, days);
      w.db.update(backups).set({ status: 'failed' }).where(eq(backups.id, row.id)).run();
      return row;
    };
    const oldFailure = await failed(5);
    await backup(w, site, 4);
    await backup(w, site, 3);
    const recentFailure = await failed(2);
    await backup(w, site, 1);

    expect(await w.core.backup.prune(5)).toEqual({ deleted: 0, offsiteOnly: 0 });
    // The newest two are a backup and a failure: the older failure goes, and the third backup.
    expect(await w.core.backup.prune(2)).toEqual({ deleted: 2, offsiteOnly: 0 });
    expect(filesOf(w, oldFailure)).toBeUndefined();
    expect(filesOf(w, recentFailure)).not.toBeUndefined();
  });

  it('keeps no more failures than the count when a site keeps failing, and its backups', async () => {
    const w = await makeWorld({ exec: hostExec });
    const site = await makeSite(w);
    const good = [await backup(w, site, 9), await backup(w, site, 8)];
    const failures: BackupRow[] = [];
    for (const days of [5, 4, 3, 2, 1]) {
      const row = await backup(w, site, days);
      w.db.update(backups).set({ status: 'failed' }).where(eq(backups.id, row.id)).run();
      failures.push(row);
    }

    expect(await w.core.backup.prune(3)).toEqual({ deleted: 2, offsiteOnly: 0 });
    expect(failures.map((row) => filesOf(w, row) !== undefined)).toEqual([false, false, true, true, true]);
    for (const row of good) expect(filesOf(w, row)).toBe(1);
  });
});

