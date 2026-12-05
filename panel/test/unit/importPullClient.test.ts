import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ImportPullClient,
  ImportSourceError,
  actionUrl,
  canonicalRequest,
  createPinnedTransport,
  signRequest,
  type PullResponse,
  type PullTransport,
} from '../../src/services/importPull.js';
import { FakeSourceSite, fakeTable, gzipOfZeros } from '../importFake.js';

const TOKEN = 'n3Q8m1X0pR6tYv2Lk9Hs4Wd7Fg5Jc0Bz1Ae8Uq3Ti6O';
const lookup = async () => [{ address: '203.0.113.80', family: 4 }];

function clientOf(transport: PullTransport, extra: Partial<ConstructorParameters<typeof ImportPullClient>[0]> = {}) {
  const sleeps: number[] = [];
  const client = new ImportPullClient({
    importId: 7,
    token: TOKEN,
    home: 'https://willow-pediatrics.example',
    endpoint: 'https://willow-pediatrics.example/wp-json/wpl7-migrate/v1/',
    allowHttp: false,
    transport,
    lookup,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...extra,
  });
  return { client, sleeps };
}

const plugin = (status: number, body: unknown, headers: Record<string, string> = {}): PullResponse => ({
  status,
  headers: { 'content-type': 'application/json', 'x-wpl7-protocol': '1', ...headers },
  body: Buffer.from(JSON.stringify(body)),
});

const PING = { protocol: 1, plugin: '0.3.0', time: Math.floor(Date.now() / 1000), limits: { max_ms: 10000, max_bytes: 65536, max_row_bytes: 1e6 }, encodings: ['raw', 'base64', 'gzip'], actions: ['ping', 'bundle'] };

describe('signing a request', () => {
  it('covers the import, the action, the time, the nonce and the exact body', () => {
    const body = Buffer.from('{"op":"start"}');
    const canonical = canonicalRequest(7, 'snapshot', 1759843200, 'ab'.repeat(16), body);
    expect(canonical).toBe(
      `WPL7-MIGRATE-V1\n7\nsnapshot\n1759843200\n${'ab'.repeat(16)}\n${crypto.createHash('sha256').update(body).digest('hex')}`,
    );
    expect(signRequest(TOKEN, canonical)).toBe(crypto.createHmac('sha256', TOKEN).update(canonical).digest('hex'));
  });

  it('finds an action through each transport, plain permalinks included', () => {
    expect(actionUrl('rest', 'https://a.example/wp-json/wpl7-migrate/v1/', 'https://a.example', 'files').toString()).toBe(
      'https://a.example/wp-json/wpl7-migrate/v1/files',
    );
    expect(actionUrl('rest', 'https://a.example/?rest_route=/wpl7-migrate/v1/', 'https://a.example', 'files').searchParams.get('rest_route')).toBe(
      '/wpl7-migrate/v1/files',
    );
    expect(actionUrl('query', 'https://a.example/wp-json/wpl7-migrate/v1/', 'https://a.example', 'files').toString()).toBe(
      'https://a.example/?wpl7-migrate=files',
    );
  });
});

describe('the pull client', () => {
  it('signs every request in headers and in the query string, and the plugin accepts it', async () => {
    const fake = new FakeSourceSite({ token: TOKEN, importId: 7, files: { 'a.txt': 'hello' }, tables: [fakeTable('wpx_options', [[1, 'x']])] });
    const { client } = clientOf(fake.transport);
    expect((await client.ping()).plugin).toBe('0.3.0');
    expect(client.answers('bundle')).toBe(true);
    const seen: URL[] = [];
    const { client: spy } = clientOf(async (req) => {
      seen.push(req.url);
      return fake.transport(req);
    });
    await spy.ping();
    expect([...seen[0]!.searchParams.keys()].sort()).toEqual(['_id', '_nonce', '_sig', '_ts']);
  });

  it('waits and tries again on a bad moment, as long as Retry-After says', async () => {
    const answers = [plugin(503, { error: { code: 'internal' } }, { 'retry-after': '7' }), plugin(429, {}), plugin(200, PING)];
    const { client, sleeps } = clientOf(async () => answers.shift()!);
    await client.ping();
    // Slept in one-second slices: 7 s for the first, the back-off's 4 s for the second.
    expect(sleeps.reduce((a, b) => a + b, 0)).toBe(11_000);
  });

  it('gives up after its attempts on something that does not come back', async () => {
    let calls = 0;
    const { client } = clientOf(async () => {
      calls++;
      throw new Error('socket hang up');
    }, { attempts: 3 });
    await expect(client.ping()).rejects.toThrow(/did not answer ping after 3 attempts \(socket hang up\)/);
    expect(calls).toBe(3);
  });

  it('gives up at once on a refusal', async () => {
    let calls = 0;
    const { client } = clientOf(async () => {
      calls++;
      return plugin(401, { error: { code: 'unauthorized' } });
    });
    const err = await client.ping().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ImportSourceError);
    expect((err as ImportSourceError).fatal).toBe(true);
    expect(calls).toBe(1);
  });

  it('says what answered instead of the plugin, and how to get past it', async () => {
    const { client } = clientOf(async (req) =>
      req.url.searchParams.has('wpl7-migrate')
        ? { status: 302, headers: { location: 'https://willow-pediatrics.example/login' }, body: Buffer.alloc(0) }
        : { status: 403, headers: { 'content-type': 'text/html' }, body: Buffer.from('<h1>Blocked</h1>') },
    );
    await expect(client.ping()).rejects.toThrow(/answered with something else \(HTTP 403, text\/html\).*skips \/wp-json\/wpl7-migrate\//);
  });

  it('takes the query string way in when /wp-json/ is blocked, and keeps to it', async () => {
    const fake = new FakeSourceSite({ token: TOKEN, importId: 7, files: { 'a.txt': 'hello' }, tables: [] });
    fake.blockRest = true;
    const { client } = clientOf(fake.transport);
    await client.ping();
    expect(client.state.transport).toBe('query');
    await client.snapshot('start');
    expect(fake.count('snapshot')).toBe(1);
  });

  it('switches to base64 when the host alters binary bodies', async () => {
    const fake = new FakeSourceSite({ token: TOKEN, importId: 7, files: { 'a.bin': Buffer.from([1, 2, 3, 0, 255]) }, tables: [] });
    fake.mangleRaw = true;
    const { client } = clientOf(fake.transport);
    const snap = await client.snapshot('start');
    const page = await client.files(snap.snapshot_id, 0, 10);
    const file = page.entries.find((e) => e.p === 'a.bin')!;
    const answer = await client.range(file.id, 0, 100, 'refresh');
    expect(answer).toMatchObject({ kind: 'data', size: 5 });
    expect(answer.kind === 'data' && answer.data.equals(Buffer.from([1, 2, 3, 0, 255]))).toBe(true);
    expect(client.state.encoding).toBe('base64');
  });

  it('signs with the old site’s clock once it says the panel’s is off', async () => {
    const fake = new FakeSourceSite({ token: TOKEN, importId: 7, files: {}, tables: [] });
    fake.clockSkewS = -3600;
    const { client } = clientOf(fake.transport);
    await client.snapshot('start');
    expect(client.state.skewS).toBeLessThanOrEqual(-3599);
    expect(fake.count('snapshot')).toBe(2);
  });

  it('refuses an address in the panel’s own network before sending anything', async () => {
    let sent = false;
    const { client } = clientOf(
      async () => {
        sent = true;
        return plugin(200, PING);
      },
      { lookup: async () => [{ address: '10.0.0.5', family: 4 }] },
    );
    await expect(client.ping()).rejects.toThrow(/will not connect to the old site/);
    expect(sent).toBe(false);
  });
});

describe('gzip from the old site', () => {
  const MIB = 1024 * 1024;

  /** A client that has pinged the fake, so bundles and SQL travel gzipped, and ranges too; the snapshot listed. */
  async function gzipping(fake: FakeSourceSite) {
    const encodings: string[] = [];
    fake.onRequest = (action, params) => {
      if (params.encoding !== undefined) encodings.push(`${action}:${String(params.encoding)}`);
    };
    const { client, sleeps } = clientOf(fake.transport, { state: { encoding: 'gzip' } });
    await client.ping();
    const snap = await client.snapshot('start');
    const ids = new Map((await client.files(snap.snapshot_id, 0, 100)).entries.map((e) => [e.p, e.id]));
    return { client, sleeps, snapshotId: snap.snapshot_id, id: (path: string) => ids.get(path)!, encodings };
  }

  /** The error a call ends with, and how long it took to come. */
  async function failure(call: () => Promise<unknown>): Promise<{ err: ImportSourceError; ms: number }> {
    const started = performance.now();
    const err = await call().then(
      () => {
        throw new Error('the call went through');
      },
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ImportSourceError);
    return { err: err as ImportSourceError, ms: performance.now() - started };
  }

  it('unpacks a range, a bundle and a page of SQL', async () => {
    const bin = crypto.randomBytes(1000);
    const fake = new FakeSourceSite({ token: TOKEN, importId: 7, files: { 'a.bin': bin, 'b.txt': 'hello' }, tables: [fakeTable('wpx_options', [[1, 'x']])] });
    const { client, snapshotId, id, encodings } = await gzipping(fake);
    // Exactly the length asked for: the cap is that many bytes.
    expect(await client.range(id('a.bin'), 0, 1000, 'refresh')).toMatchObject({ kind: 'data', data: bin, size: 1000 });
    expect((await client.bundle(snapshotId, [id('a.bin'), id('b.txt')], 65536)).files).toMatchObject([
      { id: id('a.bin'), data: bin },
      { id: id('b.txt'), data: Buffer.from('hello') },
    ]);
    expect((await client.sql('wpx_options', '', 65536)).sql).toContain("INSERT INTO `wpx_options` (`id`,`value`) VALUES (1,'x');");
    expect(encodings).toEqual(['range:gzip', 'bundle:gzip', 'sql:gzip']);
  });

  it('refuses gzip that unpacks a byte past what the answer may hold: at once, and for good', async () => {
    const fake = new FakeSourceSite({ token: TOKEN, importId: 7, files: { 'a.bin': crypto.randomBytes(1000) }, tables: [fakeTable('wpx_options', [[1, 'x']])] });
    const { client, sleeps, snapshotId, id } = await gzipping(fake);
    const cases = [
      { action: 'range', bomb: 1000 + 1, call: () => client.range(id('a.bin'), 0, 1000, 'refresh'), message: `Part of file #${id('a.bin')} arrived as gzip that unpacks to more than 1000 B.` },
      { action: 'bundle', bomb: MIB + 1, call: () => client.bundle(snapshotId, [id('a.bin')], 65536), message: `A file of the bundle (#${id('a.bin')}) arrived as gzip that unpacks to more than 1.0 MiB.` },
      { action: 'sql', bomb: 64 * MIB + 1, call: () => client.sql('wpx_options', '', 65536), message: 'A page of wpx_options arrived as gzip that unpacks to more than 64.0 MiB.' },
    ] as const;
    for (const c of cases) {
      fake.gzipBombs[c.action] = c.bomb;
      const asked = fake.count(c.action);
      const { err } = await failure(c.call);
      expect(err).toMatchObject({ code: 'mangled', fatal: true, message: c.message });
      // At once: asked once, with no wait for another try, as a site sends the same again.
      expect(fake.count(c.action) - asked).toBe(1);
    }
    expect(sleeps).toEqual([]);
  });

  it('stops unpacking at the cap: a gigabyte of zeros in a megabyte of gzip is refused in moments', async () => {
    const bomb = gzipOfZeros(1024 * MIB).toString('base64');
    const answers: Record<string, unknown> = {
      ping: PING,
      range: { data: bomb, size: 1024 * MIB, mtime: 1_700_000_000, sha256: '0'.repeat(64) },
      bundle: { files: [{ id: 3, size: 1024 * MIB, mtime: 1_700_000_000, sha256: '0'.repeat(64), data: bomb }], next: null },
    };
    const { client } = clientOf(async (req) => plugin(200, answers[req.url.pathname.split('/').pop()!]), { state: { encoding: 'gzip' } });
    await client.ping();
    const cases = [
      { call: () => client.range(3, 0, MIB, 'refresh'), message: 'Part of file #3 arrived as gzip that unpacks to more than 1.0 MiB.' },
      { call: () => client.bundle('a1b2c3', [3], 65536), message: 'A file of the bundle (#3) arrived as gzip that unpacks to more than 1.0 MiB.' },
    ];
    for (const c of cases) {
      const { err, ms } = await failure(c.call);
      expect(err).toMatchObject({ code: 'mangled', fatal: true, message: c.message });
      // Unpacked whole, a gigabyte takes seconds; stopped at the cap, a few milliseconds.
      expect(ms).toBeLessThan(1000);
    }
  });

  it('never unpacks past 64 MiB, whatever length the site’s own limits had the panel ask for', async () => {
    const bomb = gzipOfZeros(64 * MIB + 1).toString('base64');
    const { client } = clientOf(async () => plugin(200, { data: bomb, size: 128 * MIB, mtime: 1_700_000_000, sha256: '0'.repeat(64) }), { state: { encoding: 'gzip' } });
    // NaN: what an import asks for when the site's ping has no number for max_bytes, and what zlib takes for no limit.
    for (const length of [128 * MIB, Number.NaN]) {
      const { err } = await failure(() => client.range(3, 0, length, 'refresh'));
      expect(err).toMatchObject({ code: 'mangled', fatal: true, message: 'Part of file #3 arrived as gzip that unpacks to more than 64.0 MiB.' });
    }
  });

  it('refuses a bundle that answers for more files than were asked for, before unpacking any', async () => {
    // Not gzip at all: unpacked first, the first entry would fail on that instead.
    const files = Array.from({ length: 4 }, (_, i) => ({ id: i + 1, size: 1, mtime: 1_700_000_000, sha256: '0'.repeat(64), data: Buffer.from('not gzip').toString('base64') }));
    const { client } = clientOf(async (req) => (req.url.pathname.endsWith('/ping') ? plugin(200, PING) : plugin(200, { files, next: null })));
    await client.ping();
    const { err } = await failure(() => client.bundle('a1b2c3', [1, 2, 3], 65536));
    expect(err).toMatchObject({ code: 'mangled', fatal: true, message: 'The bundle answered for 4 files when 3 were asked for.' });
  });

  it('refuses a bundle whose files unpack past 64 MiB in all, each within its own 1 MiB', async () => {
    const mib = gzipOfZeros(MIB).toString('base64');
    const sum = crypto.createHash('sha256').update(Buffer.alloc(MIB)).digest('hex');
    const ids = Array.from({ length: 65 }, (_, i) => i + 1);
    const files = ids.map((id) => ({ id, size: MIB, mtime: 1_700_000_000, sha256: sum, data: mib }));
    const { client } = clientOf(async (req) => (req.url.pathname.endsWith('/ping') ? plugin(200, PING) : plugin(200, { files, next: null })));
    await client.ping();
    const { err } = await failure(() => client.bundle('a1b2c3', ids, 65536));
    expect(err).toMatchObject({ code: 'mangled', fatal: true, message: 'The files of the bundle unpack to more than 64.0 MiB in all.' });
  });

  it('refuses gzip that does not unpack, for good', async () => {
    const { client } = clientOf(async (req) =>
      req.url.pathname.endsWith('/ping') ? plugin(200, PING) : plugin(200, { gz: Buffer.from('not gzip at all').toString('base64'), next: null, rows: 1, skipped: [] }),
    );
    await client.ping();
    const { err } = await failure(() => client.sql('wpx_options', '', 65536));
    expect(err).toMatchObject({ code: 'mangled', fatal: true, message: 'A page of wpx_options arrived as gzip that does not unpack (incorrect header check).' });
  });
});

describe('the pinned transport', () => {
  let server: http.Server | null = null;
  afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

  async function listen(handler: http.RequestListener): Promise<number> {
    server = http.createServer(handler);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    return (server.address() as AddressInfo).port;
  }

  it('connects to the vetted address, whatever the name resolves to', async () => {
    const port = await listen((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ host: req.headers.host, path: req.url, body: req.headers['content-length'] }));
    });
    const transport = createPinnedTransport();
    // .invalid never resolves: the request can only have gone to the pinned address.
    const res = await transport({
      url: new URL(`http://old-site.invalid:${port}/wp-json/x?y=1`),
      address: '127.0.0.1',
      family: 4,
      headers: {},
      body: Buffer.from('{}'),
      maxBytes: 1024,
      timeoutMs: 5000,
    });
    transport.close();
    expect(JSON.parse(res.body.toString())).toEqual({ host: `old-site.invalid:${port}`, path: '/wp-json/x?y=1', body: '2' });
  });

  it('never follows a redirect, and cuts off an answer that is too large', async () => {
    const port = await listen((req, res) => {
      if (req.url === '/redirect') {
        res.statusCode = 302;
        res.setHeader('location', 'http://169.254.169.254/latest/meta-data/');
        res.end();
        return;
      }
      res.end(Buffer.alloc(10_000));
    });
    const transport = createPinnedTransport();
    const base = { address: '127.0.0.1', family: 4 as const, headers: {}, body: Buffer.alloc(0), timeoutMs: 5000 };
    const redirect = await transport({ ...base, url: new URL(`http://old-site.invalid:${port}/redirect`), maxBytes: 1024 });
    expect(redirect.status).toBe(302);
    await expect(transport({ ...base, url: new URL(`http://old-site.invalid:${port}/big`), maxBytes: 1024 })).rejects.toThrow(/larger than 1024/);
    transport.close();
  });
});
