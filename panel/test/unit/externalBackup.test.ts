import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { backups } from '../../src/db/schema.js';
import { makeApp } from '../helpers.js';
import { connectionRow, externalWorld, runJob, shopFiles, siteRow } from '../connectWorld.js';
import { failNextRead } from '../failReads.js';

/** Backups of a site hosted elsewhere: a copy kept up to date, and an ordinary backup packed from it. */

const tarList = (file: string) => execFileSync('tar', ['-tzf', file], { encoding: 'utf8' }).split('\n').filter(Boolean).sort();

/** True when a gzip file is one member: the last member's size field is the whole content's. */
const oneGzipMember = (buf: Buffer) => buf.readUInt32LE(buf.length - 4) === zlib.gunzipSync(buf).length % 2 ** 32;

async function backupOnce(w: Awaited<ReturnType<typeof externalWorld>>['w']) {
  const site = siteRow(w);
  const job = w.worker.enqueue('backup.create', { siteId: site.id, type: 'manual' }, { id: site.id, slug: site.slug });
  return runJob(w, job.id);
}

describe('backups of a site hosted elsewhere', () => {
  it('pulls the whole site the first time, and packs a backup a person can restore by hand', async () => {
    const { w, fake } = await externalWorld({ real: true });
    const { job, log, result } = await backupOnce(w);
    expect(job.status, log.join('\n')).toBe('succeeded');
    const row = w.db.select().from(backups).where(eq(backups.id, result!.backupId as number)).get()!;
    expect(row).toMatchObject({ siteSlug: 'shop', type: 'manual', status: 'complete', serverId: 1 });

    expect(tarList(path.join(row.path, 'files.tar.gz'))).toEqual([
      'wordpress/',
      'wordpress/index.php',
      'wordpress/wp-config.php',
      'wordpress/wp-content/',
      'wordpress/wp-content/plugins/',
      'wordpress/wp-content/plugins/akismet/',
      'wordpress/wp-content/plugins/akismet/akismet.php',
      'wordpress/wp-content/plugins/wpl7-connect/',
      'wordpress/wp-content/plugins/wpl7-connect/wpl7-connect.php',
      'wordpress/wp-content/uploads/',
      'wordpress/wp-content/uploads/2026/',
      'wordpress/wp-content/uploads/2026/10/',
      'wordpress/wp-content/uploads/2026/10/photo.jpg',
      'wordpress/wp-content/uploads/empty/',
      'wordpress/wp-includes/',
      'wordpress/wp-includes/version.php',
    ]);
    const gz = fs.readFileSync(path.join(row.path, 'db.sql.gz'));
    expect(oneGzipMember(gz)).toBe(true);
    const sql = zlib.gunzipSync(gz).toString('utf8');
    expect(sql.startsWith('SET NAMES utf8mb4;')).toBe(true);
    expect(sql).toContain('DROP TABLE IF EXISTS `wp_options`;');
    expect(sql).toContain("(2,'Shop\\'s; options')");
    expect(sql).toContain('INSERT INTO `wp_posts`');
    expect(sql).not.toContain('other_app_table');
    expect(sql.trimEnd().endsWith('-- wpl7-import: end')).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(path.join(row.path, 'manifest.json'), 'utf8'));
    expect(manifest).toMatchObject({ format: 1, kind: 'external', home: 'https://shop.example.org', tablePrefix: 'wp_', consistency: 'paged', skipped: { rows: [], tables: ['other_app_table'] } });
    expect(fs.readFileSync(path.join(row.path, 'sha256sums'), 'utf8')).toMatch(/^[0-9a-f]{64} {2}db\.sql\.gz\n[0-9a-f]{64} {2}files\.tar\.gz\n$/);

    const site = siteRow(w);
    expect(site.diskBytes).toBeGreaterThan(150 * 1024);
    expect(connectionRow(w, site.id).lastBackupAt).toBeGreaterThan(0);
    expect(fake.count('snapshot')).toBeGreaterThan(0);
  });

  it('pulls only what changed the next time, and removes what the site deleted', async () => {
    const { w, fake } = await externalWorld({ real: true });
    await backupOnce(w);
    const mirror = w.core.externalBackups.mirrorOf({ slug: 'shop' }).wordpress;
    const before = { bundle: fake.count('bundle'), range: fake.count('range') };
    fake.writeFile('wp-content/uploads/new.txt', 'brand new');
    fake.writeFile('index.php', '<?php // changed');
    fake.deleteFile('wp-content/plugins/akismet/akismet.php');
    // Listed from when the last listing began (minus 5 minutes for clocks): the fake's files are
    // from 2023, so only the three changed ones count as changed.
    const { job, log, result } = await backupOnce(w);
    expect(job.status, log.join('\n')).toBe('succeeded');
    expect(fs.readFileSync(path.join(mirror, 'index.php'), 'utf8')).toBe('<?php // changed');
    expect(fs.readFileSync(path.join(mirror, 'wp-content/uploads/new.txt'), 'utf8')).toBe('brand new');
    expect(fs.existsSync(path.join(mirror, 'wp-content/plugins/akismet/akismet.php'))).toBe(false);
    // Its folder went with it; a folder the site still has, empty or not, stays.
    expect(fs.existsSync(path.join(mirror, 'wp-content/plugins/akismet'))).toBe(false);
    expect(fs.existsSync(path.join(mirror, 'wp-content/uploads/empty'))).toBe(true);
    // The photo was not read again.
    expect(fake.count('bundle') + fake.count('range') - before.bundle - before.range).toBeLessThanOrEqual(2);
    expect(log.join('\n')).toContain('Removed 1 file the site deleted since the last backup.');
    const row = w.db.select().from(backups).where(eq(backups.id, result!.backupId as number)).get()!;
    expect(tarList(path.join(row.path, 'files.tar.gz'))).toContain('wordpress/wp-content/uploads/new.txt');
    expect(tarList(path.join(row.path, 'files.tar.gz'))).not.toContain('wordpress/wp-content/plugins/akismet/akismet.php');
  });

  it('leaves no backup when a run fails after copying the files, and the next one builds on them', async () => {
    const { w, fake } = await externalWorld({ real: true });
    await backupOnce(w);
    const before = (await w.core.externalBackups.records.read(siteRow(w).id))!;
    fake.failNext('sql', 403, 403);
    const { job } = await backupOnce(w);
    expect(job.status).toBe('failed');
    const rows = w.db.select().from(backups).all();
    expect(rows.map((r) => r.status)).toEqual(['complete', 'failed']);
    expect(fs.existsSync(rows[1]!.path)).toBe(false);
    // It saw every file: each is vouched for from when its listing began.
    const after = (await w.core.externalBackups.records.read(siteRow(w).id))!;
    expect(after.copy).toBe(before.copy);
    expect([...after.files.keys()].sort()).toEqual([...before.files.keys()].sort());
    for (const [p, f] of after.files) expect(f.t, p).toBeGreaterThanOrEqual(before.files.get(p)!.t);
  });

  it('goes on from the files a first backup copied before it failed, and copies again only what changed since', async () => {
    const { w, fake } = await externalWorld({ real: true });
    const { wordpress: mirror } = w.core.externalBackups.mirrorOf({ slug: 'shop' });
    // Ten entries a page: the eight folders, index.php and wp-config.php. The second page fails.
    fake.pageSize = 10;
    fake.failNext('files', 'ok', 403);
    const first = await backupOnce(w);
    expect(first.job.status).toBe('failed');
    expect(first.log).toContain('info: First backup: every file is copied.');
    expect(w.db.select().from(backups).all()).toEqual([]);
    expect(fs.readdirSync(mirror).sort()).toEqual(['index.php', 'wp-config.php', 'wp-content', 'wp-includes']);
    const record = (await w.core.externalBackups.records.read(siteRow(w).id))!;
    expect([...record.files.keys()].sort()).toEqual(['index.php', 'wp-config.php']);

    fake.writeFile('index.php', '<?php // changed after the first try');
    const { job, log, result } = await backupOnce(w);
    expect(job.status, log.join('\n')).toBe('succeeded');
    expect(log).toContain('info: First backup, continued: files an earlier try copied are copied again only if they changed.');
    expect(log).toContain('info: Kept 1 file an earlier try copied.');
    expect(log.join('\n')).toMatch(/Files: 5 new or changed/);
    // wp-config.php was read once, by the first try; index.php changed since, and was read again.
    expect(fake.readsOf('wp-config.php')).toBe(1);
    expect(fake.readsOf('index.php')).toBe(2);
    expect(fs.readFileSync(path.join(mirror, 'index.php'), 'utf8')).toBe('<?php // changed after the first try');
    const row = w.db.select().from(backups).where(eq(backups.id, result!.backupId as number)).get()!;
    expect(tarList(path.join(row.path, 'files.tar.gz'))).toEqual(
      expect.arrayContaining(['wordpress/wp-config.php', 'wordpress/wp-includes/version.php', 'wordpress/wp-content/uploads/2026/10/photo.jpg']),
    );
  });

  it("empties a copy that does not name the site's record before anything is copied: none of its files reach a backup", async () => {
    const { w, fake } = await externalWorld({ real: true });
    const { root, wordpress: mirror } = w.core.externalBackups.mirrorOf({ slug: 'shop' });
    // Left by a deleted site of the same name: its own wp-config.php, and its own name for the copy.
    fs.mkdirSync(mirror, { recursive: true });
    fs.writeFileSync(path.join(mirror, 'wp-config.php'), "<?php define('DB_PASSWORD', 'the-other-site');");
    fs.writeFileSync(path.join(root, 'copy.json'), JSON.stringify({ siteId: siteRow(w).id + 1, copy: 'theirs' }));
    // The site's own wp-config.php cannot be read: nothing is written over the other one.
    fake.unreadable.add('wp-config.php');
    const { job, log, result } = await backupOnce(w);
    expect(job.status, log.join('\n')).toBe('succeeded');
    expect(log).toContain('warn: 1 file could not be read on the site and is not in the backup.');
    const row = w.db.select().from(backups).where(eq(backups.id, result!.backupId as number)).get()!;
    expect(tarList(path.join(row.path, 'files.tar.gz'))).not.toContain('wordpress/wp-config.php');
    expect(JSON.parse(fs.readFileSync(path.join(root, 'copy.json'), 'utf8'))).toEqual({ siteId: siteRow(w).id, copy: expect.any(String) });
  });

  it('fails, and keeps the copy, when the record of the copy cannot be read for a moment', async () => {
    const { w, fake } = await externalWorld({ real: true });
    expect((await backupOnce(w)).job.status).toBe('succeeded');
    const { wordpress: mirror } = w.core.externalBackups.mirrorOf({ slug: 'shop' });
    const config = shopFiles()['wp-config.php'] as string;
    // From now on the site's wp-config.php cannot be read: the copy has the only one.
    fake.unreadable.add('wp-config.php');
    const failing = failNextRead(`${siteRow(w).id}.record.gz`);
    let failed: Awaited<ReturnType<typeof backupOnce>>;
    try {
      failed = await backupOnce(w);
    } finally {
      failing.mockRestore();
    }
    expect(failed.job.status).toBe('failed');
    expect(failed.job.error).toMatch(/could not read its record.*EIO/);
    expect(fs.readFileSync(path.join(mirror, 'wp-config.php'), 'utf8')).toBe(config);

    const { job, log, result } = await backupOnce(w);
    expect(job.status, log.join('\n')).toBe('succeeded');
    const row = w.db.select().from(backups).where(eq(backups.id, result!.backupId as number)).get()!;
    expect(tarList(path.join(row.path, 'files.tar.gz'))).toContain('wordpress/wp-config.php');
    expect(fs.readFileSync(path.join(mirror, 'wp-config.php'), 'utf8')).toBe(config);
  });

  it("fails, and keeps the copy, when the copy's own name cannot be read for a moment", async () => {
    const { w, fake } = await externalWorld({ real: true });
    expect((await backupOnce(w)).job.status).toBe('succeeded');
    const { wordpress: mirror } = w.core.externalBackups.mirrorOf({ slug: 'shop' });
    const reads = () => ['index.php', 'wp-config.php', 'wp-includes/version.php'].map((p) => fake.readsOf(p));
    const before = reads();
    const failing = failNextRead('copy.json');
    let failed: Awaited<ReturnType<typeof backupOnce>>;
    try {
      failed = await backupOnce(w);
    } finally {
      failing.mockRestore();
    }
    expect(failed.job.status).toBe('failed');
    expect(failed.job.error).toMatch(/EIO/);
    expect(fs.existsSync(path.join(mirror, 'wp-config.php'))).toBe(true);
    // The copy was not started over: the next backup reads none of its files again.
    const { job, log } = await backupOnce(w);
    expect(job.status, log.join('\n')).toBe('succeeded');
    expect(reads()).toEqual(before);
  });

  it('copies again a big file that came back short every time, after a try that then failed', async () => {
    // A big file is read in parts. A part that does not come back leaves zeros in its place, and the
    // file is read again at the end. After the third try the zeros stay, with the size and the time
    // the site lists, and the run goes on to fail on the database.
    const big = Buffer.alloc(65 * 1024 * 1024, Buffer.from(Array.from({ length: 251 }, (_, i) => i)));
    const { w, fake } = await externalWorld({ real: true, fake: { files: { ...shopFiles(), 'a-big.bin': big }, maxBytes: 8 * 1024 * 1024 } });
    const { wordpress: mirror } = w.core.externalBackups.mirrorOf({ slug: 'shop' });
    fake.failNext('range', 'ok', 404, 'ok', 404, 'ok', 404);
    fake.failNext('sql', 403);
    const first = await backupOnce(w);
    expect(first.job.status).toBe('failed');
    expect(first.log).toContain('warn: 1 file kept changing while being copied: a-big.bin.');
    expect(fs.statSync(path.join(mirror, 'a-big.bin')).size).toBe(big.length);
    expect(fs.readFileSync(path.join(mirror, 'a-big.bin')).equals(big)).toBe(false);
    expect((await w.core.externalBackups.records.read(siteRow(w).id))!.files.has('a-big.bin')).toBe(false);

    const { job, log } = await backupOnce(w);
    expect(job.status, log.join('\n')).toBe('succeeded');
    expect(fs.readFileSync(path.join(mirror, 'a-big.bin')).equals(big)).toBe(true);
  });

  it('copies a file once that changed after the files the record vouched for, however many tries stop after it', async () => {
    const { w, fake } = await externalWorld({ real: true });
    // A whole backup three hours ago by the site's clock, then index.php changed two hours ago.
    fake.clockSkewS = -3 * 3600;
    expect((await backupOnce(w)).job.status).toBe('succeeded');
    fake.clockSkewS = -2 * 3600;
    fake.writeFile('index.php', '<?php // changed two hours ago');
    // Now, and an hour later: tries that copy index.php and stop on the next page of the listing.
    fake.pageSize = 10;
    for (const hours of [0, 1]) {
      fake.clockSkewS = hours * 3600;
      fake.failNext('files', 'ok', 403);
      expect((await backupOnce(w)).job.status).toBe('failed');
    }
    fake.clockSkewS = 2 * 3600;
    const { job, log } = await backupOnce(w);
    expect(job.status, log.join('\n')).toBe('succeeded');
    // Read by the whole backup, and once after it changed.
    expect(fake.readsOf('index.php')).toBe(2);
    expect(fake.readsOf('wp-config.php')).toBe(1);
  });

  it('copies again a file changed with its size and time kept, as an unpacked archive leaves one', async () => {
    const { w, fake } = await externalWorld({ real: true });
    const { wordpress: mirror } = w.core.externalBackups.mirrorOf({ slug: 'shop' });
    fake.clockSkewS = -3600;
    expect((await backupOnce(w)).job.status).toBe('succeeded');
    fake.clockSkewS = 0;
    const version = shopFiles()['wp-includes/version.php'] as string;
    fake.setFile('wp-includes/version.php', version.replace('7.1.2', '7.1.3'), 1_700_000_000);
    const { job, log } = await backupOnce(w);
    expect(job.status, log.join('\n')).toBe('succeeded');
    expect(fs.readFileSync(path.join(mirror, 'wp-includes/version.php'), 'utf8')).toBe(version.replace('7.1.2', '7.1.3'));
  });

  it('keeps by the listing a file a try copied, for a plugin that does not say when files changed', async () => {
    const { w, fake } = await externalWorld({ real: true });
    // WPL7 Connect before 1.2.0.
    fake.changeTimes = false;
    fake.pageSize = 10;
    fake.failNext('files', 'ok', 403);
    expect((await backupOnce(w)).job.status).toBe('failed');
    const record = (await w.core.externalBackups.records.read(siteRow(w).id))!;
    fake.writeFile('index.php', '<?php // changed after the first try');
    const { job, log } = await backupOnce(w);
    expect(job.status, log.join('\n')).toBe('succeeded');
    // Listed from the time the record gives its files, five minutes early for clocks.
    expect(fake.listedSince).toBe(Math.min(...[...record.files.values()].map((f) => f.t)) - 300);
    expect(fake.readsOf('wp-config.php')).toBe(1);
    expect(fake.readsOf('index.php')).toBe(2);
  });

  it('keeps what the record vouched for when a try stops before it saw most of the files', async () => {
    const { w, fake } = await externalWorld({ real: true });
    fake.failNext('sql', 403);
    expect((await backupOnce(w)).job.status).toBe('failed');
    const before = (await w.core.externalBackups.records.read(siteRow(w).id))!;
    const reads = () => ['index.php', 'wp-config.php', 'wp-includes/version.php'].map((p) => fake.readsOf(p));
    const afterFirst = reads();
    // An hour later, a try that stops at its first page of files: it saw none of them.
    fake.clockSkewS = 3600;
    fake.failNext('files', 403);
    expect((await backupOnce(w)).job.status).toBe('failed');
    const after = (await w.core.externalBackups.records.read(siteRow(w).id))!;
    expect(after.files).toEqual(before.files);
    // So the next one builds on the first, and copies nothing again.
    const { job, log } = await backupOnce(w);
    expect(job.status, log.join('\n')).toBe('succeeded');
    expect(reads()).toEqual(afterFirst);
  });

  it('drops what a failed run pulled, once the site no longer has it', async () => {
    const { w, fake } = await externalWorld({ real: true });
    await backupOnce(w);
    const mirror = w.core.externalBackups.mirrorOf({ slug: 'shop' }).wordpress;
    // A run that pulls a new file and a changed one, then fails on the database.
    fake.writeFile('wp-content/uploads/added.txt', 'added');
    fake.writeFile('index.php', '<?php // changed in the run that failed');
    fake.failNext('sql', 403);
    expect((await backupOnce(w)).job.status).toBe('failed');
    expect(fs.readFileSync(path.join(mirror, 'wp-content/uploads/added.txt'), 'utf8')).toBe('added');
    // The site deletes both before the next backup, which no listing of a good backup ever named.
    fake.deleteFile('wp-content/uploads/added.txt');
    fake.deleteFile('index.php');
    const { job, log, result } = await backupOnce(w);
    expect(job.status, log.join('\n')).toBe('succeeded');
    expect(fs.existsSync(path.join(mirror, 'wp-content/uploads/added.txt'))).toBe(false);
    expect(fs.existsSync(path.join(mirror, 'index.php'))).toBe(false);
    expect(log).toContain('info: Removed 2 files the site deleted since the last backup.');
    const row = w.db.select().from(backups).where(eq(backups.id, result!.backupId as number)).get()!;
    const packed = tarList(path.join(row.path, 'files.tar.gz'));
    expect(packed).not.toContain('wordpress/wp-content/uploads/added.txt');
    expect(packed).not.toContain('wordpress/index.php');
    expect(packed).toContain('wordpress/wp-content/uploads/2026/10/photo.jpg');
  });

  it('copies again what a failed run changed in the copy, once the site has it back as it was', async () => {
    // A plugin's folder set aside for a new version, and put back after a backup failed: its
    // files come back with the times the last good backup listed, but the copy no longer has them.
    const plugin = 'wp-content/plugins/akismet';
    const { w, fake } = await externalWorld({ real: true, fake: { files: { ...shopFiles(), [`${plugin}/readme.txt`]: 'Akismet 5' } } });
    await backupOnce(w);
    const mirror = w.core.externalBackups.mirrorOf({ slug: 'shop' }).wordpress;
    for (const f of ['akismet.php', 'readme.txt']) fake.moveFile(`${plugin}/${f}`, `${plugin}.old/${f}`);
    fake.writeFile(`${plugin}/akismet.php`, '<?php /* Plugin Name: Akismet Anti-spam, version 6 */');
    fake.failNext('sql', 403);
    expect((await backupOnce(w)).job.status).toBe('failed');
    expect(fs.readFileSync(path.join(mirror, plugin, 'akismet.php'), 'utf8')).toContain('version 6');
    expect(fs.existsSync(path.join(mirror, plugin, 'readme.txt'))).toBe(false);

    fake.deleteFile(`${plugin}/akismet.php`);
    for (const f of ['akismet.php', 'readme.txt']) fake.moveFile(`${plugin}.old/${f}`, `${plugin}/${f}`);
    const { job, log, result } = await backupOnce(w);
    expect(job.status, log.join('\n')).toBe('succeeded');
    expect(fs.readFileSync(path.join(mirror, plugin, 'akismet.php'), 'utf8')).toBe(shopFiles()[`${plugin}/akismet.php`]);
    expect(fs.readFileSync(path.join(mirror, plugin, 'readme.txt'), 'utf8')).toBe('Akismet 5');
    expect(fs.existsSync(path.join(mirror, `${plugin}.old`))).toBe(false);
    const row = w.db.select().from(backups).where(eq(backups.id, result!.backupId as number)).get()!;
    const packed = tarList(path.join(row.path, 'files.tar.gz'));
    expect(packed).toContain(`wordpress/${plugin}/readme.txt`);
    expect(packed).not.toContain(`wordpress/${plugin}.old/akismet.php`);
  });

  it('puts the file the site has in place of a folder into the copy, instead of failing on it', async () => {
    // One folder holds a file, the other only an empty folder: tar puts a file over neither.
    const page = 'wp-content/cache/page';
    const feed = 'wp-content/cache/feed';
    const { w, fake } = await externalWorld({
      real: true,
      fake: { files: { ...shopFiles(), [`${page}/index.html`]: 'cached', [`${feed}/empty`]: 'dir' } },
    });
    await backupOnce(w);
    const mirror = w.core.externalBackups.mirrorOf({ slug: 'shop' }).wordpress;
    expect(fs.existsSync(path.join(mirror, feed, 'empty'))).toBe(true);
    fake.deleteFile(`${page}/index.html`);
    fake.deleteFile(`${feed}/empty`);
    fake.writeFile(page, 'a file now');
    fake.writeFile(feed, 'a feed now');
    const { job, log, result } = await backupOnce(w);
    expect(job.status, log.join('\n')).toBe('succeeded');
    expect(log.join('\n')).not.toContain('Kept');
    expect(fs.readFileSync(path.join(mirror, page), 'utf8')).toBe('a file now');
    expect(fs.readFileSync(path.join(mirror, feed), 'utf8')).toBe('a feed now');
    const row = w.db.select().from(backups).where(eq(backups.id, result!.backupId as number)).get()!;
    const packed = tarList(path.join(row.path, 'files.tar.gz'));
    expect(packed).toEqual(expect.arrayContaining([`wordpress/${page}`, `wordpress/${feed}`]));
    expect(packed).not.toContain(`wordpress/${page}/index.html`);
    expect(packed).not.toContain(`wordpress/${feed}/empty/`);
  });

  it('hands out the files and the database of a backup on their own', async () => {
    const { w } = await externalWorld({ real: true });
    const { result } = await backupOnce(w);
    const { app } = await makeApp(w);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'correct-horse-battery' } });
    const c = login.cookies.find((x) => x.name === 'panel.sid')!;
    const headers = { cookie: `${c.name}=${c.value}` };
    const db = await app.inject({ method: 'GET', url: `/api/backups/${result!.backupId}/download?part=database`, headers });
    expect(db.statusCode).toBe(200);
    expect(db.headers['content-type']).toBe('application/gzip');
    expect(db.headers['content-disposition']).toMatch(/filename="shop-\d{8}-\d{6}-database\.sql\.gz"/);
    expect(zlib.gunzipSync(db.rawPayload).toString('utf8')).toContain('CREATE TABLE `wp_posts`');
    const files = await app.inject({ method: 'GET', url: `/api/backups/${result!.backupId}/download?part=files`, headers });
    expect(files.headers['content-disposition']).toMatch(/-files\.tar\.gz"/);
    expect(zlib.gunzipSync(files.rawPayload).length).toBeGreaterThan(150 * 1024);
    const restore = await app.inject({ method: 'POST', url: `/api/backups/${result!.backupId}/restore`, headers: { ...headers, 'x-csrf': '1' }, payload: {} });
    expect(restore.statusCode).toBe(409);
    expect(restore.json()).toMatchObject({ error: { message: 'Restore a site hosted elsewhere by hand: download its files and its database.' } });
  });
});
