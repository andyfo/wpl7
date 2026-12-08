import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { makeApp } from '../helpers.js';
import { externalWorld, runJob } from '../connectWorld.js';

/**
 * The Files tab and the database browser on a site hosted elsewhere: the same routes as on a hosted
 * site, answered by WPL7 Connect 1.1.0 (docs/internal/connect-protocol.md, Files and Database),
 * here a fake that keeps the site's files and answers its database in memory. What the real plugin
 * does on a real WordPress is test/e2e/connect's.
 */

async function app(opts: Parameters<typeof externalWorld>[0] = {}) {
  const ext = await externalWorld({ pluginVersion: '1.1.0', ...opts });
  const { app } = await makeApp(ext.w);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'correct-horse-battery' } });
  const c = login.cookies.find((x) => x.name === 'panel.sid')!;
  const headers = { cookie: `${c.name}=${c.value}`, 'x-csrf': '1' };
  const raw = (url: string, body: Buffer, extra: Record<string, string> = {}) =>
    app.inject({ method: 'PUT', url, headers: { ...headers, 'content-type': 'application/octet-stream', ...extra }, payload: body });
  return { ...ext, app, headers, raw };
}

const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

describe('the Files tab on a site hosted elsewhere', () => {
  it('needs WPL7 Connect 1.1.0: an older one is told to update', async () => {
    const { app: a, headers } = await app({ pluginVersion: '1.0.3' });
    const res = await a.inject({ method: 'GET', url: '/api/sites/shop/files?path=', headers });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toMatch(/WPL7 Connect 1\.0\.3 on the site has no file or database access: update it to 1\.1\.0/);
  });

  it("lists a folder as the site's PHP sees it, and leaves out names the panel could not name again", async () => {
    const { app: a, headers, fake } = await app();
    fake.modes.set('wp-config.php', '640');
    const res = await a.inject({ method: 'GET', url: '/api/sites/shop/files?path=', headers });
    expect(res.statusCode, res.body).toBe(200);
    const entries = res.json().entries as { name: string; type: string; mode: string; size: number }[];
    expect(entries.map((e) => e.name)).toEqual(['index.php', 'wp-config.php', 'wp-content', 'wp-includes']);
    expect(entries.find((e) => e.name === 'wp-config.php')).toMatchObject({ type: 'file', mode: '640' });
    expect(entries.find((e) => e.name === 'wp-content')).toMatchObject({ type: 'dir' });
  });

  it('opens a file with its ETag, saves on it in pieces, and refuses a stale save', async () => {
    const { app: a, headers, raw, fake } = await app();
    const open = await a.inject({ method: 'GET', url: '/api/sites/shop/files/content?path=wp-config.php', headers });
    expect(open.statusCode, open.body).toBe(200);
    expect(open.headers.etag).toBe(`"${sha(open.rawPayload)}"`);
    expect(open.headers['content-type']).toBe('application/octet-stream');
    const text = Buffer.from(`<?php\n// ${'x'.repeat(1_200_000)}\n$table_prefix = 'wp_';\n`);
    const before = fake.count('fs_upload');
    const saved = await raw('/api/sites/shop/files/content?path=wp-config.php&lint=php', text, { 'if-match': open.headers.etag as string });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().etag).toBe(sha(text));
    // 1.2 MB in pieces of 512 KiB: three requests, each small enough for any host.
    expect(fake.count('fs_upload') - before).toBe(3);
    expect(Buffer.compare(fake.opts.files['wp-config.php'] as Buffer, text)).toBe(0);
    const stale = await raw('/api/sites/shop/files/content?path=wp-config.php', Buffer.from('<?php'), { 'if-match': open.headers.etag as string });
    expect(stale.statusCode).toBe(412);
    const missing = await raw('/api/sites/shop/files/content?path=wp-content/nope.txt', Buffer.from('x'), { 'if-match': '*' });
    expect(missing.statusCode).toBe(412);
    expect(missing.json().error.message).toMatch(/If-Match: \* only replaces a file that does/);
    const broken = await raw('/api/sites/shop/files/content?path=wp-content/broken.php&lint=php', Buffer.from('<?php echo 1'), { 'if-none-match': '*' });
    expect(broken.statusCode).toBe(422);
    expect(broken.json().error.message).toMatch(/does not parse as PHP \(line 1\)/);
  });

  it('uploads in pieces, smaller ones where the host refuses large bodies, and answers a repeated last chunk again', async () => {
    const { app: a, raw, fake } = await app();
    fake.maxBody = 400 * 1024;
    const file = crypto.randomBytes(700 * 1024);
    const url = (offset: number) => `/api/sites/shop/files/uploads/upload0123456789abc?path=wp-content/uploads/a.bin&offset=${offset}&size=${file.length}&overwrite=false`;
    const first = await raw(url(0), file.subarray(0, 300 * 1024));
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toEqual({ received: 300 * 1024, written: null });
    const last = await raw(url(300 * 1024), file.subarray(300 * 1024));
    expect(last.statusCode, last.body).toBe(200);
    expect(last.json().written).toMatchObject({ path: 'wp-content/uploads/a.bin', etag: sha(file), entry: { name: 'a.bin', size: file.length } });
    expect(sha(fake.opts.files['wp-content/uploads/a.bin'] as Buffer)).toBe(sha(file));
    const again = await raw(url(300 * 1024), file.subarray(300 * 1024));
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(last.json());
    void a;
  });

  it("goes on from what the site has when a piece's answer was lost, also at the end of a chunk", async () => {
    const { raw, fake } = await app();
    const file = crypto.randomBytes(1_200_000);
    const lose = new Set([512 * 1024, 1024 * 1024]);
    fake.onRequest = (action, params) => {
      if (action === 'fs_upload' && lose.delete(Number(params.offset))) fake.loseAnswer.set('fs_upload', 1);
    };
    const url = (offset: number) => `/api/sites/shop/files/uploads/lost0123456789abcd?path=wp-content/uploads/b.bin&offset=${offset}&size=${file.length}&overwrite=false`;
    // The first chunk ends where a piece does: its last piece's answer lost, the site has it all.
    const first = await raw(url(0), file.subarray(0, 1024 * 1024 + 1000).subarray(0, 1024 * 1024));
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toEqual({ received: 1024 * 1024, written: null });
    const last = await raw(url(1024 * 1024), file.subarray(1024 * 1024));
    expect(last.statusCode, last.body).toBe(200);
    expect(sha(fake.opts.files['wp-content/uploads/b.bin'] as Buffer)).toBe(sha(file));
  });

  it('makes a change once, though its answer was lost and the request went again', async () => {
    const { app: a, headers, fake } = await app();
    fake.loseAnswer.set('fs_mkdir', 1);
    const res = await a.inject({ method: 'POST', url: '/api/sites/shop/files/mkdir', headers, payload: { path: 'wp-content/new' } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().entry).toMatchObject({ name: 'new', type: 'dir' });
    // The second request carried the same op, and got the first one's answer: no "already exists".
    expect(fake.count('fs_mkdir')).toBe(2);
  });

  it("words the site's refusals: outside the folder, WPL7 Connect's own files, DISALLOW_FILE_MODS, and Fix ownership", async () => {
    const { app: a, headers, fake } = await app();
    fake.opts.files['wp-content/escape'] = { link: '/etc' };
    const outside = await a.inject({ method: 'GET', url: '/api/sites/shop/files?path=wp-content/escape', headers });
    expect(outside.statusCode).toBe(403);
    expect(outside.json().error.message).toMatch(/leads outside the site's WordPress folder/);
    const own = await a.inject({ method: 'POST', url: '/api/sites/shop/files/delete', headers, payload: { paths: ['wp-content/plugins'] } });
    expect(own.statusCode).toBe(409);
    expect(own.json().error.message).toMatch(/part of WPL7 Connect/);
    expect(fake.opts.files['wp-content/plugins/akismet/akismet.php']).toBeDefined();
    const fix = await a.inject({ method: 'POST', url: '/api/sites/shop/files/fix-ownership', headers, payload: { path: '' } });
    expect(fix.statusCode).toBe(409);
    expect(fix.json().error.message).toMatch(/for sites the panel hosts/);

    const locked = await app({ fake: { file_mods: false } });
    const res = await locked.raw('/api/sites/shop/files/content?path=wp-content/x.txt', Buffer.from('x'), { 'if-none-match': '*' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toBe("The site's wp-config.php sets DISALLOW_FILE_MODS, so its files are read-only here");
  });

  it('deletes request after request until the site says it is done', async () => {
    const { app: a, headers, fake } = await app();
    fake.deleteRounds = 3;
    const res = await a.inject({ method: 'POST', url: '/api/sites/shop/files/delete', headers, payload: { paths: ['wp-content/uploads'] } });
    expect(res.statusCode, res.body).toBe(200);
    expect(fake.count('fs_delete')).toBe(3);
    expect(Object.keys(fake.opts.files).some((k) => k.startsWith('wp-content/uploads'))).toBe(false);
  });

  it('downloads a file range by range, and a folder as .tar.gz without a name the site should not have sent', async () => {
    const { app: a, headers, fake } = await app({ fake: { maxBytes: 64 * 1024 } });
    const file = await a.inject({ method: 'GET', url: '/api/sites/shop/files/download?path=wp-content/uploads/2026/10/photo.jpg', headers });
    expect(file.statusCode).toBe(200);
    expect(file.rawPayload.length).toBe(150 * 1024);
    expect(fake.count('fs_read')).toBeGreaterThanOrEqual(3);
    fake.walkExtra = [
      { p: '../../evil.php', t: 'f', s: 4, m: 1, md: '644', u: 1, g: 1, r: true, w: true },
      { p: '/etc/passwd', t: 'f', s: 4, m: 1, md: '644', u: 1, g: 1, r: true, w: true },
    ];
    const tgz = await a.inject({ method: 'GET', url: '/api/sites/shop/files/download?path=wp-content', headers });
    expect(tgz.statusCode).toBe(200);
    expect(tgz.headers['content-disposition']).toMatch(/wp-content\.tar\.gz/);
    const names = spawnSync('tar', ['-tzf', '-'], { input: tgz.rawPayload }).stdout.toString().split('\n').filter(Boolean).sort();
    expect(names).toContain('wp-content/plugins/akismet/akismet.php');
    expect(names).toContain('wp-content/uploads/2026/10/photo.jpg');
    expect(names.some((n) => n.includes('evil') || n.includes('passwd'))).toBe(false);
  });

  it("refuses what a misbehaving site sends: a gzip bomb, a bundle that loses its place, entries that are not entries", async () => {
    const { app: a, headers, fake } = await app();
    // Learned once: this site's bundles travel gzipped.
    expect((await a.inject({ method: 'GET', url: '/api/sites/shop/files/download?path=index.php', headers })).statusCode).toBe(200);
    const huge = Buffer.alloc(50 * 1024 * 1024);
    fake.bundleAnswer = (paths) => ({
      files: [{ path: paths[0], size: 10, mtime: 1, mode: '644', sha256: sha(huge), data: zlib.gzipSync(huge).toString('base64') }],
      next: null,
    });
    const bomb = await a.inject({ method: 'GET', url: '/api/sites/shop/files/download?path=wp-includes', headers });
    // The headers went out with the stream; the archive is broken off instead of the panel inflating 50 MiB.
    expect(spawnSync('tar', ['-tzf', '-'], { input: bomb.rawPayload }).status).not.toBe(0);
    fake.bundleAnswer = () => ({ files: [], next: 'x' });
    const lost = await a.inject({ method: 'GET', url: '/api/sites/shop/files/download?path=wp-includes', headers });
    expect(spawnSync('tar', ['-tzf', '-'], { input: lost.rawPayload }).status).not.toBe(0);
    fake.listAnswer = { path: '', writable: true, entries: [null, 7, { name: '../x', t: 'f' }, { name: 'ok.txt', t: 'f', s: 1, m: 1, md: '644', u: 1, g: 1, r: true, w: true }], truncated: false };
    const listed = await a.inject({ method: 'GET', url: '/api/sites/shop/files?path=', headers });
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json().entries.map((e: { name: string }) => e.name)).toEqual(['ok.txt']);
  });

  it('shows a folder read-only, with the reason, where the site sets DISALLOW_FILE_MODS', async () => {
    const { app: a, headers } = await app({ fake: { file_mods: false } });
    const res = await a.inject({ method: 'GET', url: '/api/sites/shop/files?path=wp-content', headers });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ writable: false, lockedReason: "The site's wp-config.php sets DISALLOW_FILE_MODS, so its files are read-only here" });
    expect(res.json().entries.every((e: { writable: boolean }) => !e.writable)).toBe(true);
  });

  it('says so when the site stopped while it made a change, rather than make it again', async () => {
    const { app: a, headers, fake } = await app();
    fake.opAnswers.set('fs_mkdir', (fake as unknown as { error: (s: number, c: string, e?: Record<string, unknown>) => import('../../src/services/pluginClient.js').PullResponse }).error(409, 'op_unknown', { detail: 'x' }));
    const res = await a.inject({ method: 'POST', url: '/api/sites/shop/files/mkdir', headers, payload: { path: 'wp-content/new' } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toMatch(/stopped while it made this change/);
  });

  it('breaks a download whose file is replaced between two ranges, and leaves an unreadable large file out of a folder', async () => {
    const { app: a, headers, fake } = await app({ fake: { maxBytes: 64 * 1024 } });
    const photo = 'wp-content/uploads/2026/10/photo.jpg';
    let reads = 0;
    fake.onRequest = (action, params) => {
      if (action === 'fs_read' && params.path === photo && ++reads === 2) fake.stamps.set(photo, { mtime: 1_700_000_000, ino: 9999 });
    };
    // The headers went out first: the response is broken off rather than mixing two versions.
    await expect(a.inject({ method: 'GET', url: `/api/sites/shop/files/download?path=${photo}`, headers })).rejects.toThrow(/destroyed/);
    fake.onRequest = null;
    fake.stamps.clear();
    fake.unreadable.add(photo);
    const folder = await a.inject({ method: 'GET', url: '/api/sites/shop/files/download?path=wp-content', headers });
    const listed = spawnSync('tar', ['-tzf', '-'], { input: folder.rawPayload });
    expect(listed.status).toBe(0);
    const names = listed.stdout.toString().split('\n');
    expect(names).toContain('wp-content/plugins/akismet/akismet.php');
    expect(names).not.toContain('wp-content/uploads/2026/10/photo.jpg');
    // Its bundles asked for no more than this site takes in one answer (64 KiB): the fake refuses more.
  });

  it('refuses to download a folder or a file the site cannot read, before the response starts', async () => {
    const { app: a, headers, fake } = await app();
    fake.unreadable.add('wp-content/plugins');
    const folder = await a.inject({ method: 'GET', url: '/api/sites/shop/files/download?path=wp-content/plugins', headers });
    expect(folder.statusCode, folder.body).toBe(403);
    expect(folder.json().error.message).toMatch(/Permission denied/);
    fake.unreadable.add('wp-config.php');
    const file = await a.inject({ method: 'GET', url: '/api/sites/shop/files/download?path=wp-config.php', headers });
    expect(file.statusCode, file.body).toBe(403);
  });

  it("puts paths up to the plugin's 4,096 bytes in a folder's archive, past the API's 2,048", async () => {
    const { app: a, headers, fake } = await app();
    const deep = `wp-content/${Array.from({ length: 9 }, (_, i) => `${String(i)}${'d'.repeat(249)}`).join('/')}/long.txt`;
    expect(Buffer.byteLength(deep)).toBeGreaterThan(2048);
    (fake as unknown as { opts: { files: Record<string, Buffer> } }).opts.files[deep] = Buffer.from('deep');
    const res = await a.inject({ method: 'GET', url: '/api/sites/shop/files/download?path=wp-content', headers });
    expect(res.statusCode).toBe(200);
    const listed = spawnSync('tar', ['-tzf', '-'], { input: res.rawPayload });
    expect(listed.status).toBe(0);
    expect(listed.stdout.toString().split('\n')).toContain(deep);
  });

  it('says why a file was not replaced where the site cannot chmod', async () => {
    const { refusalError } = await import('../../src/services/connectFiles.js');
    const { ConnectRefusal } = await import('../../src/services/connectClient.js');
    const one = refusalError(new ConnectRefusal('file', 'mode', { path: 'wp-config.php' }), { op: 'save', path: 'wp-config.php' });
    expect([one.statusCode, one.message]).toEqual([409, '"wp-config.php" was not replaced: chmod is disabled on the site, so the new file would be more open than the old one']);
    const many = refusalError(new ConnectRefusal('file', 'mode', { path: 'wp-content', conflicts: ['a.php', 'b.php'], count: 2 }), { op: 'extract', path: 'x.zip' });
    expect([many.statusCode, many.message, many.details]).toEqual([
      409,
      'Nothing was extracted: chmod is disabled on the site, so 2 files it would replace would become more open',
      { conflicts: ['a.php', 'b.php'], count: 2 },
    ]);
  });

  it('searches names and contents on the site', async () => {
    const { app: a, headers } = await app();
    const byName = await a.inject({ method: 'GET', url: '/api/sites/shop/files/search?path=wp-content&q=AKISMET&mode=name', headers });
    expect(byName.statusCode, byName.body).toBe(200);
    expect(byName.json().matches).toEqual([
      { path: 'wp-content/plugins/akismet', type: 'dir' },
      { path: 'wp-content/plugins/akismet/akismet.php', type: 'file' },
    ]);
    const byContent = await a.inject({ method: 'GET', url: '/api/sites/shop/files/search?path=&q=stays-on-the-site&mode=content', headers });
    expect(byContent.json().matches).toEqual([{ path: 'wp-config.php', line: 1, text: "<?php define('DB_PASSWORD', 'stays-on-the-site'); $table_prefix = 'wp_';" }]);
  });

  it('extracts on the site batch after batch, and compresses there, as jobs', async () => {
    const { app: a, headers, w, fake } = await app();
    const ex = await a.inject({ method: 'POST', url: '/api/sites/shop/files/extract', headers, payload: { path: 'wp-content/theme.zip', to: 'wp-content/themes' } });
    expect(ex.statusCode, ex.body).toBe(202);
    const done = await runJob(w, ex.json().job.id);
    expect(done.job.status, done.log.join('\n')).toBe('succeeded');
    expect(done.result).toMatchObject({ files: 3, skipped: 1 });
    // The second and third batch go on from where the one before stopped, on the same archive.
    expect(fake.archives.map((x) => x.params.next ?? null)).toEqual([null, 1, 2]);
    expect(fake.archives[1]!.params.archive).toEqual({ size: 99, mtime: 1_700_000_000 });
    const zip = await a.inject({ method: 'POST', url: '/api/sites/shop/files/compress', headers, payload: { paths: ['wp-content/uploads'], to: 'wp-content/uploads.zip' } });
    expect(zip.statusCode, zip.body).toBe(202);
    const zipped = await runJob(w, zip.json().job.id);
    expect(zipped.job.status, zipped.log.join('\n')).toBe('succeeded');
    expect(fake.opts.files['wp-content/uploads.zip']).toBeDefined();
  });
});

describe('the database browser on a site hosted elsewhere: stopping and cutting', () => {
  it('stops a structure change on the site when its job is canceled', async () => {
    const { w, fake } = await app();
    fake.holdDb = true;
    const site = w.db.select().from((await import('../../src/db/schema.js')).sites).all().find((x) => x.slug === 'shop')!;
    const job = w.worker.enqueue('database.alter', { siteId: site.id, database: 'shop_db', summary: 'Add column n to t', statements: ['ALTER TABLE `t` ADD COLUMN `n` INT NULL'] }, site);
    // Cancel once the statement is running on the site.
    const ran = runJob(w, job.id, 30_000);
    for (let i = 0; i < 100 && !fake.dbBatches.length && !(fake as unknown as { held: Map<string, unknown> }).held.size; i++) await new Promise((r) => setTimeout(r, 50));
    await w.worker.cancel(job.id);
    const done = await ran;
    expect(done.job.status, done.log.join('\n')).toBe('canceled');
    expect(fake.killed).toHaveLength(1);
  });

  it("bounds a row's change by the browser's limit, its wait for a locked row too, and stops it on the site", async () => {
    const { app: a, headers, fake, w } = await app();
    // As the e2e's table: an id key and a title.
    const meta = () => [
      { kind: 'rows', columns: [], rows: [['t', 'BASE TABLE', '1']], truncated: false, ms: 1 },
      { kind: 'rows', columns: [], rows: [['id', 'int(11)', 'int', 'NO', null, 'PRI', '', '', null, null, null], ['title', 'varchar(50)', 'varchar', 'YES', null, '', '', '', '50', 'utf8mb4', 'utf8mb4_unicode_ci']], truncated: false, ms: 1 },
      { kind: 'rows', columns: [], rows: [['PRIMARY', '0', 'id', 'BTREE', null]], truncated: false, ms: 1 },
      { kind: 'rows', columns: [], rows: [], truncated: false, ms: 1 },
      { kind: 'rows', columns: [], rows: [], truncated: false, ms: 1 },
    ];
    const ok = { kind: 'ok', affected: 1, insert_id: '0', info: '', warnings: 0, ms: 1 };
    fake.dbAnswer = (statements) => (statements.length === 5 ? meta() : statements.map(() => ok));
    const update = () =>
      a.inject({ method: 'PATCH', url: '/api/sites/shop/databases/shop_db/tables/t/rows', headers, payload: { key: { id: '1' }, values: { title: 'x' } } });
    const done = await update();
    expect(done.statusCode, done.body).toBe(200);
    // Under an op, its lock wait 5 s short of the 20 s it may take.
    expect(fake.dbBatches.at(-1)).toMatchObject({ op: expect.stringMatching(/^[0-9a-f]{32}$/), lockWaitS: 15, transaction: false });
    fake.dbAnswer = (statements) =>
      statements.length === 5 ? meta() : [{ kind: 'error', errno: 1205, sqlstate: 'HY000', message: 'Lock wait timeout exceeded; try restarting transaction' }];
    const locked = await update();
    expect(locked.statusCode, locked.body).toBe(409);
    expect(locked.json().error.message).toMatch(/row is in use/);
    // Several rows go together: in one transaction, which the plugin rolls back when one fails.
    fake.dbAnswer = (statements) => (statements.length === 5 ? meta() : statements.map(() => ok));
    const removed = await a.inject({ method: 'POST', url: '/api/sites/shop/databases/shop_db/tables/t/rows/delete', headers, payload: { keys: [{ id: '1' }, { id: '2' }] } });
    expect(removed.statusCode, removed.body).toBe(200);
    expect(fake.dbBatches.at(-1)).toMatchObject({ transaction: true, lockWaitS: 15 });
    // Past its limit (1 s here) the statement is stopped on the site: MySQL's own limit bounds SELECT only.
    const { ConnectDbBrowser } = await import('../../src/services/connectDb.js');
    const { sites } = await import('../../src/db/schema.js');
    const site = w.db.select().from(sites).all().find((x) => x.slug === 'shop')!;
    const browser = new ConnectDbBrowser(w.core.connections, site, 1);
    fake.holdDb = true;
    const started = Date.now();
    await expect(browser.update({ database: 'shop_db', user: '', password: '' }, 't', { id: '1' }, { title: 'y' })).rejects.toMatchObject({
      statusCode: 504,
      message: 'The query ran longer than 1 seconds and was stopped',
    });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(fake.killed).toHaveLength(1);
  });

  it('says how many rows a table without transactions kept when a delete of several fails, and logs them', async () => {
    const { app: a, headers, fake } = await app();
    let engine: string | undefined = 'InnoDB';
    const meta = () => [
      { kind: 'rows', columns: [], rows: [['t', 'BASE TABLE', '3', ...(engine ? [engine] : [])]], truncated: false, ms: 1 },
      { kind: 'rows', columns: [], rows: [['id', 'int(11)', 'int', 'NO', null, 'PRI', '', '', null, null, null]], truncated: false, ms: 1 },
      { kind: 'rows', columns: [], rows: [['PRIMARY', '0', 'id', 'BTREE', null]], truncated: false, ms: 1 },
      { kind: 'rows', columns: [], rows: [], truncated: false, ms: 1 },
      { kind: 'rows', columns: [], rows: [], truncated: false, ms: 1 },
    ];
    const ok = { kind: 'ok', affected: 1, insert_id: '0', info: '', warnings: 0, ms: 1 };
    const locked = { kind: 'error', errno: 1205, sqlstate: 'HY000', message: 'Lock wait timeout exceeded; try restarting transaction' };
    fake.dbAnswer = (statements) => (statements.length === 5 ? meta() : [ok, ok, locked]);
    const log = vi.spyOn(a.log, 'info');
    const remove = () =>
      a.inject({ method: 'POST', url: '/api/sites/shop/databases/shop_db/tables/t/rows/delete', headers, payload: { keys: [{ id: '1' }, { id: '2' }, { id: '3' }] } });
    const audits = () => log.mock.calls.map(([line]) => JSON.stringify(line)).filter((line) => line.includes('"delete-rows"'));
    // InnoDB: the transaction is undone, and nothing was deleted.
    const undone = await remove();
    expect(undone.statusCode, undone.body).toBe(409);
    expect(undone.json().error.message).toBe('The row is in use (the site is working on it); nothing was changed. Try again in a moment.');
    // InnoDB, a trigger of which wrote to a MyISAM table: its rows are back all the same.
    fake.dbRollsBack = false;
    const trigger = await remove();
    expect(trigger.json().error.message).toBe(
      'No row was deleted, but a trigger changed another table, which cannot undo it: The row is in use (the site is working on it). Try again in a moment.',
    );
    expect(audits()).toEqual([]);
    // MyISAM: the two rows before stay deleted; the error says so, and the log says who deleted them.
    engine = 'MyISAM';
    const kept = await remove();
    expect(kept.statusCode, kept.body).toBe(409);
    expect(kept.json().error).toMatchObject({
      message: '2 of 3 rows were deleted before this error, and this table cannot undo that: The row is in use (the site is working on it). Try again in a moment.',
      details: { deleted: 2 },
    });
    expect(audits()).toHaveLength(1);
    expect(audits()[0]).toContain('"rows":2,"of":3');
    // An engine the panel did not read: the ROLLBACK's word decides.
    engine = undefined;
    expect((await remove()).json().error.details).toEqual({ deleted: 2 });
    log.mockRestore();
  });

  it('shows a value the site cut as cut, never as the whole value', async () => {
    const { app: a, headers, fake } = await app();
    fake.dbAnswer = () => [{ kind: 'rows', columns: [{ name: 'v', type: 252, charset: 45, flags: 0, length: 0 }], rows: [[{ c: 'x'.repeat(10), n: 300000 }]], truncated: false, ms: 1 }];
    const res = await a.inject({ method: 'POST', url: '/api/sites/shop/databases/shop_db/query', headers, payload: { sql: "SELECT REPEAT('x', 300000) AS v" } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().results[0].rows[0][0]).toEqual({ cut: 'x'.repeat(10), length: 300000 });
  });

  it('never makes a functional index (MySQL 8) a row key', async () => {
    const { app: a, headers, fake } = await app();
    fake.dbAnswer = (statements) =>
      statements.length === 5
        ? [
            { kind: 'rows', columns: [], rows: [['notes', 'BASE TABLE', '2']], truncated: false, ms: 1 },
            { kind: 'rows', columns: [], rows: [['title', 'varchar(50)', 'varchar', 'NO', null, '', '', '', '50', 'utf8mb4', 'x']], truncated: false, ms: 1 },
            { kind: 'rows', columns: [], rows: [['u', '0', null, 'BTREE', null]], truncated: false, ms: 1 },
            { kind: 'rows', columns: [], rows: [], truncated: false, ms: 1 },
            { kind: 'rows', columns: [], rows: [], truncated: false, ms: 1 },
          ]
        : [{ kind: 'rows', columns: [], rows: [['a']], truncated: false, ms: 1 }];
    const res = await a.inject({ method: 'GET', url: '/api/sites/shop/databases/shop_db/tables/notes/rows?offset=0&limit=10', headers });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ key: null, rows: [['a']] });
    const structure = await a.inject({ method: 'GET', url: '/api/sites/shop/databases/shop_db/tables/notes', headers });
    expect(structure.json().indexes).toEqual([{ name: 'u', unique: true, columns: ['(expression)'], lengths: [null], type: 'BTREE' }]);
  });
});

describe('the database browser on a site hosted elsewhere', () => {
  it("describes the site's one database, and refuses any other name", async () => {
    const { app: a, headers } = await app();
    const info = await a.inject({ method: 'GET', url: '/api/sites/shop/databases', headers });
    expect(info.statusCode, info.body).toBe(200);
    expect(info.json()).toMatchObject({ name: 'shop_db', tablePrefix: 'wp_', external: { server: 'MariaDB 10.11.6', problem: null } });
    const other = await a.inject({ method: 'GET', url: '/api/sites/shop/databases/mysql/tables', headers });
    expect(other.statusCode).toBe(404);
    // What only a database the panel hosts has: refused.
    for (const [method, url] of [
      ['POST', '/api/sites/shop/database-password/reveal'],
      ['GET', '/api/sites/shop/databases/shop_db/export'],
      ['POST', '/api/sites/shop/databases'],
    ] as const) {
      const res = await a.inject({ method, url, headers, ...(method === 'POST' ? { payload: { name: 'x_db' } } : {}) });
      expect(res.statusCode, `${method} ${url}`).toBe(409);
    }
  });

  it('reads a page of rows with values escaped, never pasted, and without an op', async () => {
    const { app: a, headers, fake } = await app();
    fake.dbAnswer = (statements) =>
      statements.length === 5
        ? [
            { kind: 'rows', columns: [], rows: [['wp_posts', 'BASE TABLE', '2']], truncated: false, ms: 1 },
            {
              kind: 'rows',
              columns: [],
              rows: [
                ['ID', 'bigint(20) unsigned', 'bigint', 'NO', null, 'PRI', 'auto_increment', '', null, null, null],
                ['post_title', 'text', 'text', 'NO', null, '', '', '', '65535', 'utf8mb4', 'utf8mb4_unicode_520_ci'],
              ],
              truncated: false,
              ms: 1,
            },
            { kind: 'rows', columns: [], rows: [['PRIMARY', '0', 'ID', 'BTREE', null]], truncated: false, ms: 1 },
            { kind: 'rows', columns: [], rows: [], truncated: false, ms: 1 },
            { kind: 'rows', columns: [], rows: [], truncated: false, ms: 1 },
          ]
        : [{ kind: 'rows', columns: [], rows: [['1', "it's", '4']], truncated: false, ms: 1 }];
    const filters = encodeURIComponent(JSON.stringify([{ column: 'post_title', op: 'eq', value: "x' OR 1=1 -- " }]));
    const res = await a.inject({ method: 'GET', url: `/api/sites/shop/databases/shop_db/tables/wp_posts/rows?offset=0&limit=10&filters=${filters}`, headers });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().rows).toEqual([['1', "it's"]]);
    const page = fake.dbBatches.at(-1)!;
    expect(page.op).toBeNull();
    expect(page.statements[0]).toContain("`post_title` = 'x\\' OR 1=1 -- '");
    expect(page.statements[0]).toMatch(/LIMIT 11 OFFSET 0$/);
  });

  it('changes rows in one batch with an op, all or none, and a key no row has is a 404', async () => {
    const { app: a, headers, fake } = await app();
    const meta = [
      { kind: 'rows', columns: [], rows: [['wp_options', 'BASE TABLE', '3']], truncated: false, ms: 1 },
      { kind: 'rows', columns: [], rows: [['option_id', 'bigint', 'bigint', 'NO', null, 'PRI', 'auto_increment', '', null, null, null], ['option_value', 'longtext', 'longtext', 'NO', null, '', '', '', '4294967295', 'utf8mb4', 'x']], truncated: false, ms: 1 },
      { kind: 'rows', columns: [], rows: [['PRIMARY', '0', 'option_id', 'BTREE', null]], truncated: false, ms: 1 },
      { kind: 'rows', columns: [], rows: [], truncated: false, ms: 1 },
      { kind: 'rows', columns: [], rows: [], truncated: false, ms: 1 },
    ];
    let affected = 1;
    fake.dbAnswer = (statements) =>
      statements.length === 5 ? meta : statements.map(() => ({ kind: 'ok', affected, insert_id: '0', info: '', warnings: 0, ms: 1 }));
    const del = await a.inject({ method: 'POST', url: '/api/sites/shop/databases/shop_db/tables/wp_options/rows/delete', headers, payload: { keys: [{ option_id: '1' }, { option_id: '2' }] } });
    expect(del.statusCode, del.body).toBe(200);
    expect(del.json()).toMatchObject({ affected: 2 });
    const batch = fake.dbBatches.at(-1)!;
    expect(batch).toMatchObject({ transaction: true });
    expect(batch.op).toMatch(/^[0-9a-f]{32}$/);
    expect(batch.statements).toEqual(["DELETE FROM `wp_options` WHERE `option_id` <=> '1' LIMIT 1", "DELETE FROM `wp_options` WHERE `option_id` <=> '2' LIMIT 1"]);
    affected = 0;
    const gone = await a.inject({ method: 'PATCH', url: '/api/sites/shop/databases/shop_db/tables/wp_options/rows', headers, payload: { key: { option_id: '9' }, values: { option_value: 'x' } } });
    expect(gone.statusCode).toBe(404);
  });

  it("reads a table on MariaDB before 10.5.10, and keeps MySQL's defaults as MariaDB words them", async () => {
    const { app: a, headers, fake } = await app();
    const meta = (checks: Record<string, unknown>, defaults: [string | null, string][]) => [
      { kind: 'rows', columns: [], rows: [['wp_posts', 'BASE TABLE', '3']], truncated: false, ms: 1 },
      {
        kind: 'rows',
        columns: [],
        rows: [
          ['ID', 'bigint(20) unsigned', 'bigint', 'NO', null, 'PRI', 'auto_increment', '', null, null, null],
          ['post_status', 'varchar(20)', 'varchar', 'NO', defaults[0]![0], '', defaults[0]![1], '', '20', 'utf8mb4', 'x'],
          ['post_date', 'datetime', 'datetime', 'NO', defaults[1]![0], '', defaults[1]![1], '', null, null, null],
        ],
        truncated: false,
        ms: 1,
      },
      { kind: 'rows', columns: [], rows: [['PRIMARY', '0', 'ID', 'BTREE', null]], truncated: false, ms: 1 },
      { kind: 'rows', columns: [], rows: [], truncated: false, ms: 1 },
      checks,
    ];
    // MariaDB 10.4: CHECK_CONSTRAINTS has no LEVEL.
    fake.dbAnswer = () => meta({ kind: 'error', errno: 1054, sqlstate: '42S22', message: "Unknown column 'LEVEL' in 'where clause'" }, [["'publish'", ''], ["'0000-00-00 00:00:00'", '']]);
    const maria = await a.inject({ method: 'GET', url: '/api/sites/shop/databases/shop_db/tables/wp_posts', headers });
    expect(maria.statusCode, maria.body).toBe(200);
    expect(maria.json().columns.map((c: { default: string | null }) => c.default)).toEqual([null, "'publish'", "'0000-00-00 00:00:00'"]);
    // MySQL: literals bare, an expression marked in EXTRA; the fifth query is left out.
    const info = await a.inject({ method: 'GET', url: '/api/sites/shop/databases', headers });
    expect(info.statusCode).toBe(200);
    fake.dbAnswer = (statements) =>
      statements[0]!.startsWith('SELECT TABLE_NAME, TABLE_TYPE, TABLE_ROWS')
        ? meta({ kind: 'rows', columns: [], rows: [], truncated: false, ms: 1 }, [['publish', ''], ['CURRENT_TIMESTAMP', 'DEFAULT_GENERATED on update CURRENT_TIMESTAMP']])
        : [];
    const mysqlInfo = { name: 'shop_db', server: 'MySQL 8.0.40', prefix: 'wp_', charset: 'utf8mb4', collation: 'x', problem: null };
    const answer = fake.dbAnswer;
    fake.dbAnswer = answer;
    // The site says it is MySQL now (as a ping would after a move).
    const original = (fake as unknown as { fileAction: (a: string, p: Record<string, unknown>) => unknown }).fileAction.bind(fake);
    (fake as unknown as { fileAction: (a: string, p: Record<string, unknown>) => unknown }).fileAction = (action, p) =>
      action === 'db_info' ? (fake as unknown as { json: (s: number, b: unknown) => unknown }).json(200, mysqlInfo) : original(action, p);
    await a.inject({ method: 'GET', url: '/api/sites/shop/databases', headers });
    const mysql = await a.inject({ method: 'GET', url: '/api/sites/shop/databases/shop_db/tables/wp_posts', headers });
    expect(mysql.statusCode, mysql.body).toBe(200);
    expect(mysql.json().columns.slice(1).map((c: { default: string | null; extra: string }) => [c.default, c.extra])).toEqual([
      ["'publish'", ''],
      ['CURRENT_TIMESTAMP', 'on update CURRENT_TIMESTAMP'],
    ]);
    expect(fake.dbBatches.at(-1)!.statements[4]).toBe('SELECT NULL, NULL FROM DUAL WHERE FALSE');
  });

  it('refuses what one request to the site cannot carry, and a page the site cut short', async () => {
    const { app: a, headers, fake } = await app();
    const big = await a.inject({ method: 'POST', url: '/api/sites/shop/databases/shop_db/query', headers, payload: { sql: `SELECT '${'é'.repeat(600_000)}'` } });
    expect(big.statusCode).toBe(400);
    expect(big.json().error.message).toMatch(/At most 1 MiB of SQL at once/);
    fake.dbAnswer = () => [{ kind: 'rows', columns: [], rows: [['wp_posts', 'BASE TABLE', null, '1', '1', 'x', '']], truncated: true, ms: 1 }];
    const cut = await a.inject({ method: 'GET', url: '/api/sites/shop/databases/shop_db/tables', headers });
    expect(cut.statusCode).toBe(409);
    expect(cut.json().error.message).toMatch(/choose fewer rows per page/);
    fake.dbAnswer = () => [{ kind: 'rows', rows: 'nope' }];
    const odd = await a.inject({ method: 'GET', url: '/api/sites/shop/databases/shop_db/tables', headers });
    expect(odd.statusCode).toBe(502);
  });

  it('runs nothing on a database the site no longer uses, and asks the site again', async () => {
    const { app: a, headers, fake } = await app();
    fake.dbAnswer = () => [{ kind: 'rows', columns: [], rows: [], truncated: false, ms: 1 }];
    expect((await a.inject({ method: 'GET', url: '/api/sites/shop/databases/shop_db/tables', headers })).statusCode).toBe(200);
    // wp-config.php names another database now; the panel still has the old name from a moment ago.
    fake.dbName = 'shop_new';
    const stale = await a.inject({ method: 'GET', url: '/api/sites/shop/databases/shop_db/tables', headers });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(stale.json().error.message).toMatch(/uses another database now \(shop_new\)/);
    expect(fake.dbBatches.at(-1)!.statements).toHaveLength(1);
    expect((await a.inject({ method: 'GET', url: '/api/sites/shop/databases/shop_db/tables', headers })).statusCode).toBe(404);
    expect((await a.inject({ method: 'GET', url: '/api/sites/shop/databases/shop_new/tables', headers })).statusCode).toBe(200);
    // Back as it was, and the list asks the site afresh: what the panel keeps of it outlives this test.
    fake.dbName = 'shop_db';
    expect((await a.inject({ method: 'GET', url: '/api/sites/shop/databases', headers })).json()).toMatchObject({ name: 'shop_db' });
  });

  it("says a run of the SQL editor stopped at the limit its statements share", async () => {
    const { app: a, headers, fake } = await app();
    fake.dbAnswer = (statements) => [
      { kind: 'ok', affected: 1, insert_id: '0', info: '', warnings: 0, ms: 30_000 },
      { kind: 'error', errno: 1969, sqlstate: '70100', message: 'Query execution was interrupted (max_statement_time exceeded)' },
    ].slice(0, statements.length);
    const res = await a.inject({ method: 'POST', url: '/api/sites/shop/databases/shop_db/query', headers, payload: { sql: 'UPDATE t SET a = 1; UPDATE t SET b = 2' } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().results[1]).toEqual({
      kind: 'error',
      message: 'Stopped after 50 seconds (the longest one run may take on a site hosted elsewhere)',
      code: 'ER_STATEMENT_TIMEOUT',
    });
    expect(fake.dbBatches.at(-1)).toMatchObject({ statements: ['UPDATE t SET a = 1', 'UPDATE t SET b = 2'] });
  });

  it('runs the SQL editor as one session, every batch under an op', async () => {
    const { app: a, headers, fake } = await app();
    fake.dbAnswer = (statements) =>
      statements.map((sql) =>
        /^select/i.test(sql)
          ? { kind: 'rows', columns: [{ name: 'v', type: 252, charset: 63, flags: 0, length: 0 }, { name: 'n', type: 8, charset: 63, flags: 0, length: 20 }], rows: [[{ x: Buffer.from([0, 255]).toString('base64') }, '42']], truncated: false, ms: 2 }
          : { kind: 'error', errno: 1146, sqlstate: '42S02', message: "Table 'shop_db.x' doesn't exist" },
      );
    const read = await a.inject({ method: 'POST', url: '/api/sites/shop/databases/shop_db/query', headers, payload: { sql: 'SELECT v, n FROM t; SELECT 1' } });
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json().results[0]).toMatchObject({
      kind: 'rows',
      columns: [{ name: 'v', type: 'blob', kind: 'binary' }, { name: 'n', type: 'bigint', kind: 'number' }],
      rows: [[{ binary: 2, hex: '00ff' }, '42']],
    });
    // A SELECT too: it can call a function that changes things, and must not run twice.
    expect(fake.dbBatches.at(-1)!.op).toMatch(/^[0-9a-f]{32}$/);
    const write = await a.inject({ method: 'POST', url: '/api/sites/shop/databases/shop_db/query', headers, payload: { sql: 'UPDATE x SET y = 1' } });
    expect(write.json().results[0]).toEqual({ kind: 'error', message: "Table 'shop_db.x' doesn't exist", code: 'ER_NO_SUCH_TABLE' });
    expect(fake.dbBatches.at(-1)!.op).toMatch(/^[0-9a-f]{32}$/);
  });
});
