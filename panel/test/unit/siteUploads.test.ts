/**
 * A site's max upload size: the panel's two lines in its uploads.ini (services/uploadsIni.ts), set in
 * Settings and on the site, and how a change reaches its container. What PHP and nginx make of the
 * file is in test/engine/siteStack.test.ts, on the real thing.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JobDto, SiteDetail } from '../../shared/types.js';
import { jobLogs, jobs, sites, type SiteRow } from '../../src/db/schema.js';
import { applySiteCaches, RuntimeRefusedError, syncUploadsIni, writeSiteRuntimeFiles } from '../../src/services/siteCaches.js';
import { sitePaths } from '../../src/services/siteSpec.js';
import { hostExec, type ExecPort } from '../../src/lib/exec.js';
import { ExecFiles } from '../../src/lib/files.js';
import { handSetUploadMb, hasPanelUploadLines, iniQuantityMb, newUploadsIni, strayUploadLines, uploadsDiffer, withUploadMax } from '../../src/services/uploadsIni.js';
import { addContainerApp, makeApp, makeWorld, waitFor, type TestWorld } from '../helpers.js';

const COMMENT = "; Set in the WPL7 panel, under Limits on the site's Settings tab. Change them there: a value set here is overwritten.";

describe('uploads.ini', () => {
  it('starts with the panel’s lines, then what every site’s file said', () => {
    // A request holds the rest of the form too: a file of exactly the max upload size still fits.
    expect(newUploadsIni(64)).toBe(
      `${COMMENT}\nupload_max_filesize = 64M\npost_max_size = 65M\nmemory_limit = 256M\nmax_execution_time = 120\nmax_input_vars = 3000\n`,
    );
  });

  it('gets the panel’s lines on top, and keeps every other line as it was', () => {
    const mine = '; Mine.\nmemory_limit = 512M\nupload_max_filesize = 300M\n\nmax_input_vars = 9000\npost_max_size = 1G\n\n\n';
    const ini = withUploadMax(mine, 128);
    expect(ini).toBe(`${COMMENT}\nupload_max_filesize = 128M\npost_max_size = 129M\n; Mine.\nmemory_limit = 512M\n\nmax_input_vars = 9000\n`);
    expect(withUploadMax(ini, 128)).toBe(ini);
    expect(withUploadMax(ini, 256)).toBe(ini.replace('128M', '256M').replace('129M', '257M'));
    expect(withUploadMax('', 64)).toBe(`${COMMENT}\nupload_max_filesize = 64M\npost_max_size = 65M\n`);
    expect([hasPanelUploadLines(ini), hasPanelUploadLines(mine)]).toEqual([true, false]);
    // PHP skips a byte-order mark only at the very start, where it no longer is.
    expect(withUploadMax('\uFEFFmemory_limit = 1G\n', 64)).toBe(`${COMMENT}\nupload_max_filesize = 64M\npost_max_size = 65M\nmemory_limit = 1G\n`);
  });

  it('leaves what a path or host section says to that path or host', () => {
    const sections = 'memory_limit = 1G\n[PATH=/var/www/html/contact]\nupload_max_filesize = 2M\npost_max_size = 2M\n[HOST=shop.example.com]\npost_max_size = 1G\n';
    expect(withUploadMax(`upload_max_filesize = 64M\npost_max_size = 64M\n${sections}`, 128)).toBe(
      `${COMMENT}\nupload_max_filesize = 128M\npost_max_size = 129M\n${sections}`,
    );
    expect(iniQuantityMb(sections, 'post_max_size')).toBeNull();
    expect(handSetUploadMb(`upload_max_filesize = 64M\npost_max_size = 64M\n${sections}`)).toBeNull();
  });

  it('names the lines someone added under the panel’s, which the next write removes', () => {
    const ini = `${newUploadsIni(64)}upload_max_filesize = 256M\n post_max_size=256M\n[PATH=/var/www/html/a]\npost_max_size = 1G\n`;
    expect(strayUploadLines(ini)).toEqual(['upload_max_filesize = 256M', 'post_max_size=256M']);
    expect(strayUploadLines(newUploadsIni(64))).toEqual([]);
    expect(strayUploadLines('upload_max_filesize = 256M\n')).toEqual([]);
  });

  it('is read as PHP reads a size: the last line that sets it, in MB rounded up', () => {
    const post = (ini: string) => iniQuantityMb(ini, 'post_max_size');
    expect(post('post_max_size = 2G')).toBe(2048);
    expect(post('post_max_size=512k')).toBe(1);
    expect(post('post_max_size = "100M"')).toBe(100);
    expect(post("post_max_size = '100M'")).toBe(100);
    expect(post('post_max_size = 64M ; was 32M')).toBe(64);
    expect(post('post_max_size = 64 M')).toBe(64);
    expect(post('post_max_size = 1048577')).toBe(2);
    expect(post('post_max_size = 8M\npost_max_size = 16M\n')).toBe(16);
    expect(post('\uFEFFpost_max_size = 16M\n')).toBe(16);
    expect(post('; post_max_size = 8M\nupload_max_filesize = 8M\n')).toBeNull();
    // PHP takes the number it begins with and the unit it ends with: 1G, and 100 bytes.
    expect(post('post_max_size = 1.5G')).toBe(1024);
    expect(post('post_max_size = 100MB')).toBe(1);
    // No limit: 0, below it, empty, or no number.
    for (const none of ['0', '-1', '', 'none']) expect(post(`post_max_size = ${none}`), none).toBe(0);
  });

  it('tells what PHP would take differently to the byte, not to the MB', () => {
    const ini = (upload: string, post: string) => `upload_max_filesize = ${upload}\npost_max_size = ${post}\n`;
    expect(uploadsDiffer(ini('512K', '2M'), ini('1M', '2M'))).toBe(true);
    expect(uploadsDiffer(ini('1M', '2M'), ini('1M', '2049K'))).toBe(true);
    expect(uploadsDiffer(ini('64M', '65M'), ini('65536K', '65M'))).toBe(false);
    expect(uploadsDiffer(newUploadsIni(64), newUploadsIni(64).replace(COMMENT, '; Set in the WPL7 panel. Older words.'))).toBe(false);
    expect(uploadsDiffer(null, newUploadsIni(64))).toBe(true);
  });

  it('says what someone set by hand: the most one request carried, so that every upload still goes through', () => {
    expect(handSetUploadMb('upload_max_filesize = 512M\npost_max_size = 512M\n')).toBe(512);
    // Room for the rest of a form, or for several files: kept.
    expect(handSetUploadMb('upload_max_filesize = 64M\npost_max_size = 128M\n')).toBe(128);
    expect(handSetUploadMb('post_max_size = 2G\n')).toBe(2048);
    expect(handSetUploadMb('upload_max_filesize = 0\npost_max_size = 300M\n')).toBe(300);
    expect(handSetUploadMb('upload_max_filesize = 1.5G\npost_max_size = 1.5G\n')).toBe(1024);
    expect(handSetUploadMb('\uFEFFupload_max_filesize = 512M\npost_max_size = 512M\n')).toBe(512);
    // No limit at all, and a size past the setting's range, are as much as it takes.
    expect(handSetUploadMb('upload_max_filesize = 0\npost_max_size = 0\n')).toBe(10240);
    expect(handSetUploadMb('upload_max_filesize = -1\npost_max_size = -1\n')).toBe(10240);
    expect(handSetUploadMb('upload_max_filesize = 20G\npost_max_size = 20G\n')).toBe(10240);
    expect(handSetUploadMb('upload_max_filesize = 100K\npost_max_size = 100K\n')).toBe(1);
    // What every file said, a request PHP never took past 64M anyway, and no post_max_size at all.
    expect(handSetUploadMb('upload_max_filesize = 64M\npost_max_size = 64M\n')).toBeNull();
    expect(handSetUploadMb('upload_max_filesize = 512M\npost_max_size = 64M\n')).toBeNull();
    expect(handSetUploadMb('upload_max_filesize = 512M\n')).toBeNull();
    expect(handSetUploadMb(newUploadsIni(512))).toBeNull();
  });
});

async function runAll(w: TestWorld): Promise<void> {
  w.worker.start();
  await waitFor(() => w.db.select().from(jobs).all().every((j) => j.status !== 'queued' && j.status !== 'running'), 15_000);
  await w.worker.stop();
}

async function createSite(w: TestWorld, title = 'Demo Site'): Promise<SiteRow> {
  w.docker.onStart = (name) => {
    if (!name.startsWith('wp-')) return;
    const p = sitePaths(w.config, name.slice(3));
    fs.mkdirSync(path.join(p.wordpress, 'wp-includes'), { recursive: true });
    fs.writeFileSync(path.join(p.wordpress, 'wp-config.php'), '<?php // config');
    fs.writeFileSync(path.join(p.wordpress, 'wp-includes', 'version.php'), "<?php $wp_version = '6.9';");
  };
  const { site } = w.deps.sites.create({
    title,
    domainMode: 'dev' as const,
    adminUser: 'boss',
    adminEmail: 'boss@example.com',
    plugins: { catalogIds: [], extraWporgSlugs: [] },
  });
  await runAll(w);
  return w.deps.sites.bySlug(site.slug);
}

/** The API as a signed-in admin. */
async function adminApi(w: TestWorld) {
  const { app } = await makeApp(w);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'correct-horse-battery' } });
  const c = login.cookies.find((x) => x.name === 'panel.sid')!;
  const headers = { cookie: `${c.name}=${c.value}`, 'x-csrf': '1' };
  return (method: 'GET' | 'PUT', url: string, payload?: unknown) =>
    app.inject({ method, url, headers, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
}

const iniOf = (w: TestWorld, site: SiteRow) => fs.readFileSync(sitePaths(w.config, site.slug).uploadsIni, 'utf8');
const nginxOf = (w: TestWorld, site: SiteRow) => fs.readFileSync(path.join(sitePaths(w.config, site.slug).runtimeDir, 'nginx-site.conf'), 'utf8');
const rowOf = (w: TestWorld, site: SiteRow) => w.db.select().from(sites).where(eq(sites.id, site.id)).get()!;
const change = (w: TestWorld, site: SiteRow, patch: Partial<typeof sites.$inferInsert>) =>
  w.db.update(sites).set(patch).where(eq(sites.id, site.id)).returning().get();
const logOf = (w: TestWorld, jobId: number) =>
  w.db.select().from(jobLogs).where(eq(jobLogs.jobId, jobId)).all().map((l) => l.message);

const LIFECYCLE = ['createSiteContainer', 'removeContainer', 'startContainer', 'stopContainer', 'restartContainer'];

afterEach(() => vi.restoreAllMocks());

describe('a site’s max upload size', () => {
  it('is what Settings says for a new site, in a file rewritten in place', async () => {
    const w = await makeWorld();
    w.core.settings.set('siteUploadMaxMb', 128);
    const site = await createSite(w);
    const file = sitePaths(w.config, site.slug).uploadsIni;
    expect(iniOf(w, site)).toBe(newUploadsIni(128));

    const inode = fs.statSync(file).ino;
    await writeSiteRuntimeFiles(w.servers.handleFor(1), w.core, change(w, site, { uploadMaxMb: 256 }));
    expect(iniOf(w, site)).toBe(newUploadsIni(256));
    // The container mounts this one file: a new one in its place is not what it reads.
    expect(fs.statSync(file).ino).toBe(inode);
  });

  it('of its own reaches its running container, PHP-FPM and nginx reloaded, and goes back to Settings', async () => {
    const w = await makeWorld();
    const site = await createSite(w);
    const api = await adminApi(w);
    w.docker.reloads.length = 0;
    w.docker.calls.length = 0;

    const res = await api('PUT', `/api/sites/${site.slug}/limits`, { uploadMaxMb: 2048 });
    expect(res.statusCode).toBe(202);
    const { site: detail, job } = res.json() as { site: SiteDetail; job: JobDto };
    expect(detail.limits).toEqual({
      own: { cpuLimit: null, memoryLimitMb: null, pidsLimit: null, uploadMaxMb: 2048 },
      defaults: { cpuLimit: 2, memoryLimitMb: 512, pidsLimit: 512, uploadMaxMb: 64 },
    });
    expect(job.type).toBe('server.applySiteLimits');
    await runAll(w);
    expect(iniOf(w, site)).toContain('upload_max_filesize = 2048M\npost_max_size = 2049M\n');
    expect(nginxOf(w, site)).toContain('client_max_body_size 2065m;');
    expect(w.docker.reloads.map((r) => r.service).sort()).toEqual(['nginx', 'php']);
    expect(logOf(w, job.id)).toContain(`${site.slug}: uploads up to 2048 MB, nginx reloaded, PHP-FPM reloaded, page cache cleared.`);
    expect(w.docker.calls.filter((c) => LIFECYCLE.includes(c.method))).toEqual([]);

    expect((await api('PUT', `/api/sites/${site.slug}/limits`, { uploadMaxMb: null })).statusCode).toBe(202);
    await runAll(w);
    expect(rowOf(w, site).uploadMaxMb).toBeNull();
    expect(iniOf(w, site)).toBe(newUploadsIni(64));
    expect(nginxOf(w, site)).not.toContain('client_max_body_size');
  });

  it('in Settings reaches every site without one of its own', async () => {
    const w = await makeWorld();
    const a = await createSite(w);
    const b = await createSite(w, 'Second Site');
    const api = await adminApi(w);
    expect((await api('PUT', `/api/sites/${b.slug}/limits`, { uploadMaxMb: 512 })).statusCode).toBe(202);
    await runAll(w);
    w.docker.reloads.length = 0;

    const res = await api('PUT', '/api/settings', { siteUploadMaxMb: 256 });
    expect(res.statusCode).toBe(200);
    const queued = (res.json() as { jobs: JobDto[] }).jobs;
    expect(queued.map((j) => j.type)).toEqual(['server.applySiteLimits']);
    await runAll(w);
    expect(iniOf(w, a)).toContain('upload_max_filesize = 256M\npost_max_size = 257M\n');
    expect(iniOf(w, b)).toContain('upload_max_filesize = 512M\npost_max_size = 513M\n');
    expect(w.docker.reloads).toEqual([{ name: a.containerName, service: 'php' }]);
    expect(logOf(w, queued[0]!.id)[0]).toContain('uploads up to 256 MB');
    const listed = (await api('GET', '/api/settings')).json() as { ownSiteLimits: { slug: string; uploadMaxMb: number | null }[] };
    expect(listed.ownSiteLimits).toEqual([expect.objectContaining({ slug: b.slug, uploadMaxMb: 512 })]);

    // Saved again as it is, it queues nothing.
    expect((await api('PUT', '/api/settings', { siteUploadMaxMb: 256 })).json().jobs).toEqual([]);
    expect((await api('PUT', `/api/sites/${b.slug}/limits`, { uploadMaxMb: 512 })).json().job).toBeNull();
  });

  it('is refused out of range, and for a container app', async () => {
    const w = await makeWorld();
    const site = await createSite(w);
    addContainerApp(w, 'some-app');
    const api = await adminApi(w);
    for (const uploadMaxMb of [0, 10241, 1.5, '64']) {
      expect((await api('PUT', `/api/sites/${site.slug}/limits`, { uploadMaxMb })).statusCode, String(uploadMaxMb)).toBe(400);
      expect((await api('PUT', '/api/settings', { siteUploadMaxMb: uploadMaxMb })).statusCode, String(uploadMaxMb)).toBe(400);
    }
    const app = await api('PUT', '/api/sites/some-app/limits', { uploadMaxMb: 128 });
    expect(app.statusCode).toBe(400);
    expect(app.body).toContain('container app');
    expect(rowOf(w, site).uploadMaxMb).toBeNull();
  });

  it('is kept from an uploads.ini someone set by hand, once, and said', async () => {
    const w = await makeWorld();
    const site = await createSite(w);
    const handle = w.servers.handleFor(1);
    const file = sitePaths(w.config, site.slug).uploadsIni;
    fs.writeFileSync(file, 'upload_max_filesize = 512M\npost_max_size = 512M\nmemory_limit = 1G\n');
    const said: string[] = [];
    const ctx = { warn: (m: string) => said.push(`warn: ${m}`), info: (m: string) => said.push(m) };
    await writeSiteRuntimeFiles(handle, w.core, rowOf(w, site), ctx);
    expect(rowOf(w, site).uploadMaxMb).toBe(512);
    expect(said).toEqual([`${site.slug}: kept 512 MB, set by hand in uploads.ini, as the site's own max upload size.`]);
    expect(iniOf(w, site)).toBe(`${COMMENT}\nupload_max_filesize = 512M\npost_max_size = 513M\nmemory_limit = 1G\n`);
    await writeSiteRuntimeFiles(handle, w.core, rowOf(w, site), ctx);
    expect(said).toHaveLength(1);
  });

  it('is not taken from a file that says what Settings or every file said, has no post_max_size, or from a site with its own', async () => {
    const w = await makeWorld();
    const site = await createSite(w);
    const handle = w.servers.handleFor(1);
    const file = sitePaths(w.config, site.slug).uploadsIni;
    w.core.settings.set('siteUploadMaxMb', 128);
    for (const hand of ['upload_max_filesize = 128M\npost_max_size = 128M\n', 'upload_max_filesize = 64M\npost_max_size = 64M\n', 'upload_max_filesize = 2G\n']) {
      fs.writeFileSync(file, hand);
      await syncUploadsIni(handle, w.core, rowOf(w, site));
      expect(rowOf(w, site).uploadMaxMb, hand).toBeNull();
      expect(iniOf(w, site), hand).toBe(withUploadMax('', 128));
    }
    fs.writeFileSync(file, 'upload_max_filesize = 1G\npost_max_size = 1G\n');
    await syncUploadsIni(handle, w.core, change(w, site, { uploadMaxMb: 300 }));
    expect(rowOf(w, site).uploadMaxMb).toBe(300);
    expect(iniOf(w, site)).toBe(withUploadMax('', 300));

    // One saved while the file was being looked at is the one that counts.
    const stale = change(w, site, { uploadMaxMb: null });
    change(w, site, { uploadMaxMb: 700 });
    fs.writeFileSync(file, 'upload_max_filesize = 512M\npost_max_size = 512M\n');
    await syncUploadsIni(handle, w.core, stale);
    expect(rowOf(w, site).uploadMaxMb).toBe(700);
    expect(iniOf(w, site)).toBe(withUploadMax('', 700));
  });

  it('tells of lines added under the panel’s, and writes a file that is empty or has no folder', async () => {
    const w = await makeWorld();
    const site = await createSite(w);
    const handle = w.servers.handleFor(1);
    const p = sitePaths(w.config, site.slug);
    const said: string[] = [];
    const ctx = { warn: (m: string) => said.push(m), info: (m: string) => said.push(m) };
    fs.appendFileSync(p.uploadsIni, 'upload_max_filesize = 256M\n');
    await syncUploadsIni(handle, w.core, rowOf(w, site), ctx);
    expect(said).toEqual([
      `${site.slug}: upload_max_filesize = 256M in uploads.ini replaced by the site's max upload size, which is set under Limits on its Settings tab.`,
    ]);
    expect(iniOf(w, site)).toBe(newUploadsIni(64));

    fs.writeFileSync(p.uploadsIni, '');
    await syncUploadsIni(handle, w.core, rowOf(w, site));
    expect(iniOf(w, site)).toBe(newUploadsIni(64));

    fs.rmSync(p.configDir, { recursive: true });
    await syncUploadsIni(handle, w.core, rowOf(w, site));
    expect(iniOf(w, site)).toBe(newUploadsIni(64));
  });

  it('reloads PHP-FPM only when what it takes changed, and the file goes back when it refuses', async () => {
    const w = await makeWorld();
    const site = await createSite(w);
    const handle = w.servers.handleFor(1);
    const file = sitePaths(w.config, site.slug).uploadsIni;
    w.docker.reloads.length = 0;

    // The panel's comment in other words, from an older version: no reason to reload.
    fs.writeFileSync(file, iniOf(w, site).replace(COMMENT, '; Set in the WPL7 panel. Older words.'));
    expect(await applySiteCaches(handle, w.core, rowOf(w, site))).toEqual({ reloaded: [], cleared: false, uploadMaxMb: null, live: true });
    expect(iniOf(w, site)).toBe(newUploadsIni(64));

    w.docker.reloadRefusals.set('php', 'PHP-FPM refused it');
    await expect(applySiteCaches(handle, w.core, change(w, site, { uploadMaxMb: 256 }))).rejects.toBeInstanceOf(RuntimeRefusedError);
    expect(iniOf(w, site)).toBe(newUploadsIni(64));

    w.docker.reloadRefusals.clear();
    expect(await applySiteCaches(handle, w.core, rowOf(w, site))).toEqual({ reloaded: ['PHP-FPM'], cleared: false, uploadMaxMb: 256, live: true });
    expect(iniOf(w, site)).toBe(newUploadsIni(256));
  });

  it('goes back on any failure before PHP-FPM took it, so that the next pass reloads it', async () => {
    const w = await makeWorld();
    const site = await createSite(w);
    const handle = w.servers.handleFor(1);
    w.docker.reloads.length = 0;
    const pool = path.join(sitePaths(w.config, site.slug).runtimeDir, 'php-fpm-pool.conf');
    const read = handle.files.readOptional.bind(handle.files);
    const once = vi.spyOn(handle.files, 'readOptional').mockImplementation(async (file) => {
      if (file === pool) {
        once.mockRestore();
        throw new Error('the connection dropped');
      }
      return read(file);
    });
    await expect(applySiteCaches(handle, w.core, change(w, site, { uploadMaxMb: 256 }))).rejects.toThrow('the connection dropped');
    expect(iniOf(w, site)).toBe(newUploadsIni(64));
    expect(await applySiteCaches(handle, w.core, rowOf(w, site))).toMatchObject({ reloaded: ['PHP-FPM'], uploadMaxMb: 256 });
    expect(w.docker.reloads.map((r) => r.service)).toEqual(['php']);
  });

  it('puts nginx’s file back too when its reload fails to run, so that the next pass reloads it', async () => {
    const w = await makeWorld();
    const site = await createSite(w);
    const handle = w.servers.handleFor(1);
    const nginxBefore = nginxOf(w, site);
    w.docker.reloads.length = 0;
    const exec = w.docker.exec.bind(w.docker);
    const once = vi.spyOn(w.docker, 'exec').mockImplementation(async (name, cmd, opts) => {
      if (cmd[0] === 'wpl7-reload' && cmd[1] === 'nginx') {
        once.mockRestore();
        throw new Error('Docker did not answer');
      }
      return exec(name, cmd, opts);
    });
    await expect(applySiteCaches(handle, w.core, change(w, site, { uploadMaxMb: 2048 }))).rejects.toThrow('Docker did not answer');
    expect(nginxOf(w, site)).toBe(nginxBefore);
    expect(iniOf(w, site)).toBe(newUploadsIni(64));
    expect(await applySiteCaches(handle, w.core, rowOf(w, site))).toMatchObject({ reloaded: ['nginx', 'PHP-FPM'], uploadMaxMb: 2048 });
    expect(nginxOf(w, site)).toContain('client_max_body_size 2065m;');
  });

  it('reaches a container on the old PHP setup when it next starts, and the job says so', async () => {
    const w = await makeWorld();
    const site = await createSite(w);
    const api = await adminApi(w);
    vi.spyOn(w.docker, 'containerStack').mockResolvedValue({ imageId: 'sha256:old', stack: 1 });
    w.docker.reloads.length = 0;
    const { job } = (await api('PUT', `/api/sites/${site.slug}/limits`, { uploadMaxMb: 512 })).json() as { job: JobDto };
    await runAll(w);
    expect(iniOf(w, site)).toContain('upload_max_filesize = 512M\npost_max_size = 513M\n');
    expect(w.docker.reloads).toEqual([]);
    expect(logOf(w, job.id)).toEqual(
      expect.arrayContaining([`${site.slug}: uploads up to 512 MB when it next starts.`, '1 updated in place, 0 already current.']),
    );
  });
});

describe('a staged write on a server', () => {
  it('keeps the file’s inode, and leaves the file as it was when the content arrives in part', async () => {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'wpl7-staged-'));
    const file = path.join(dir, 'uploads.ini');
    fs.writeFileSync(file, 'memory_limit = 512M\n');
    const inode = fs.statSync(file).ino;
    await new ExecFiles(hostExec).writeFile(file, newUploadsIni(128), { staged: true });
    expect(fs.readFileSync(file, 'utf8')).toBe(newUploadsIni(128));
    expect(fs.statSync(file).ino).toBe(inode);

    // A connection that drops halfway: the shell on the server gets only part of the input.
    const halfway: ExecPort = {
      ...hostExec,
      runWithInput: (cmd, args, input, opts) =>
        hostExec.runWithInput(
          cmd,
          args,
          Readable.from(
            (async function* () {
              const all: Buffer[] = [];
              for await (const chunk of input) all.push(Buffer.from(chunk as Buffer));
              yield Buffer.concat(all).subarray(0, 40);
            })(),
          ),
          opts,
        ),
    };
    await expect(new ExecFiles(halfway).writeFile(file, newUploadsIni(256), { staged: true })).rejects.toThrow(/got 40 of \d+ bytes/);
    expect(fs.readFileSync(file, 'utf8')).toBe(newUploadsIni(128));
    expect(fs.readdirSync(dir)).toEqual(['uploads.ini']);
    fs.rmSync(dir, { recursive: true });
  });
});
