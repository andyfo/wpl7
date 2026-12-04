/**
 * A backup destination's connection test against real rclone: the probe container the panel
 * runs, rclone's own S3, SFTP, FTP and WebDAV servers as the destinations, and addresses that do
 * not resolve or refuse. What the test tells the operator is built from rclone's words
 * (src/lib/rcloneMessages.ts), so this is what shows whether a new rclone still says them.
 * Opt-in: needs Docker, and pulls the rclone image the first time. Run it when the rclone image
 * moves (docs/internal/watchlist.md):
 *
 *   WPL7_ENGINE_TESTS=1 npx vitest run test/engine/offsiteProbe.test.ts
 *
 * The servers run on Docker's default bridge, as the probe does, and are reached by address.
 */
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ServerCheck } from '../../shared/types.js';
import { DockerService } from '../../src/services/docker.js';
import type { DestinationInput } from '../../src/services/offsite.js';
import { makeWorld, type TestWorld } from '../helpers.js';

const ENABLED = process.env.WPL7_ENGINE_TESTS === '1';
const docker = (...args: string[]) => spawnSync('docker', args, { encoding: 'utf8', timeout: 300_000 });

const SERVERS = {
  s3: 'serve s3 --auth-key AKIDENGINE,SECRETENGINE --addr :8080 /data',
  sftp: 'serve sftp --user u --pass engine-pass --addr :2022 /data',
  ftp: 'serve ftp --user u --pass engine-pass --addr :2121 --passive-port 30000-30009 /data',
  webdav: 'serve webdav --user u --pass engine-pass --addr :8081 /data',
} as const;
const containerOf = (kind: keyof typeof SERVERS) => `wpl7-engine-rclone-${kind}`;

describe.skipIf(!ENABLED)('the connection test, against real rclone', () => {
  let w: TestWorld;
  const ip = {} as Record<keyof typeof SERVERS, string>;
  const byName = (checks: ServerCheck[], name: string) => checks.find((c) => c.name === name)!;
  const run = (input: Omit<DestinationInput, 'name'>) => w.offsite.test({ name: 'engine', ...input });

  const s3 = (config: Record<string, string> = {}, secrets: Record<string, string> = {}) => ({
    provider: 's3-compatible',
    config: { vendor: 'minio', endpoint: `http://${ip.s3}:8080`, accessKeyId: 'AKIDENGINE', bucket: 'bucket1', prefix: 'panel.example.com', ...config },
    secrets: { secretAccessKey: 'SECRETENGINE', ...secrets },
  });

  beforeAll(async () => {
    w = await makeWorld();
    const image = w.config.rcloneImage;
    if (docker('image', 'inspect', image).status !== 0 && docker('pull', image).status !== 0) {
      throw new Error(`cannot pull ${image}`);
    }
    for (const kind of Object.keys(SERVERS) as (keyof typeof SERVERS)[]) {
      const name = containerOf(kind);
      docker('rm', '-f', name);
      const started = docker(
        'run', '-d', '--name', name, '--entrypoint', '/bin/sh', image,
        '-c', `mkdir -p /data/bucket1 /data/backups && exec rclone ${SERVERS[kind]}`,
      );
      if (started.status !== 0) throw new Error(started.stderr);
      ip[kind] = docker('inspect', '-f', '{{.NetworkSettings.IPAddress}}', name).stdout.trim();
    }
    // Each server says so in its log once it listens.
    for (const kind of Object.keys(SERVERS) as (keyof typeof SERVERS)[]) {
      const until = Date.now() + 30_000;
      while (!/Starting|started|Serving|Listening/i.test(docker('logs', containerOf(kind)).stderr)) {
        if (Date.now() > until) throw new Error(`${kind} server did not start`);
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    // The world is fake but for the probe container, which really runs.
    const real = new DockerService('none', 'none');
    w.docker.images.add(image);
    w.docker.ephemeral = (opts) => real.runEphemeral(opts);
  }, 600_000);

  afterAll(() => {
    for (const kind of Object.keys(SERVERS) as (keyof typeof SERVERS)[]) docker('rm', '-f', containerOf(kind));
  });

  it('passes a bucket that works, through no config file and with nothing left behind', async () => {
    const res = await run(s3());
    expect(res.checks.map((c) => [c.name, c.ok])).toEqual([
      ['rclone', true],
      ['list', true],
      ['write', true],
      ['delete', true],
    ]);
    expect(byName(res.checks, 'list').detail).toBe('Empty');
    expect(JSON.stringify(res)).not.toMatch(/Config file/);
    expect(docker('exec', containerOf('s3'), 'sh', '-c', 'find /data/bucket1 -type f | wc -l').stdout.trim()).toBe('0');
  });

  it('passes an encrypted bucket the same way', async () => {
    const res = await run({ ...s3(), encryption: 'crypt' });
    expect(res.ok).toBe(true);
  });

  it('says which half of an S3 key is wrong, and stops there', async () => {
    const secret = await run(s3({}, { secretAccessKey: 'WRONGSECRET' }));
    expect(byName(secret.checks, 'list')).toMatchObject({
      ok: false,
      detail: 'The secret access key does not match the access key ID.',
      raw: expect.stringContaining('SignatureDoesNotMatch'),
    });
    expect(byName(secret.checks, 'write')).toMatchObject({ skipped: true });
    expect(byName(secret.checks, 'delete')).toMatchObject({ skipped: true });

    const key = await run(s3({ accessKeyId: 'NOSUCHKEY' }));
    expect(byName(key.checks, 'list').detail).toBe('The provider does not know this access key ID.');
  });

  it('fails a bucket that is not there', async () => {
    const res = await run(s3({ bucket: 'nobucket' }));
    expect(byName(res.checks, 'list').detail).toBe('There is no bucket called "nobucket" at this endpoint.');
    expect(byName(res.checks, 'write').skipped).toBe(true);
  });

  it('names an endpoint that does not resolve, refuses, or speaks plain HTTP', async () => {
    const lookup = await run(s3({ endpoint: 'http://nowhere.invalid' }));
    expect(byName(lookup.checks, 'list').detail).toBe('nowhere.invalid does not exist. Check the endpoint.');
    const refused = await run(s3({ endpoint: `http://${ip.s3}:9` }));
    expect(byName(refused.checks, 'list').detail).toBe('Port 9 refused the connection. Check the endpoint.');
    const plain = await run(s3({ endpoint: `https://${ip.s3}:8080` }));
    expect(byName(plain.checks, 'list').detail).toBe('This address speaks plain HTTP, not HTTPS.');
  });

  it('passes an SFTP directory that is not there yet, and the write makes it', async () => {
    const sftp = (pass: string) => ({
      provider: 'sftp',
      config: { host: ip.sftp, port: '2022', user: 'u', path: 'backups/panel.example.com' },
      secrets: { pass },
    });
    const res = await run(sftp('engine-pass'));
    expect(res.ok).toBe(true);
    expect(byName(res.checks, 'list').detail).toBe('Not there yet. The first write makes it.');
    expect(docker('exec', containerOf('sftp'), 'test', '-d', '/data/backups/panel.example.com').status).toBe(0);

    const refused = await run(sftp('wrong-password'));
    expect(byName(refused.checks, 'list').detail).toBe('The login was refused. Check the user and the password or key.');
  });

  it('tells an FTP login refused from a server that does not speak TLS', async () => {
    const ftp = (pass: string, tls: string) => ({
      provider: 'ftp',
      config: { host: ip.ftp, port: '2121', user: 'u', tls, path: 'backups' },
      secrets: { pass },
    });
    expect((await run(ftp('engine-pass', 'none'))).ok).toBe(true);
    const refused = await run(ftp('wrong-password', 'none'));
    expect(byName(refused.checks, 'list').detail).toBe('The login was refused. Check the user and password.');
    const tls = await run(ftp('engine-pass', 'implicit'));
    expect(byName(tls.checks, 'list').detail).toBe('The server does not speak TLS on this port. Check Encryption and the port.');
  });

  it('passes a WebDAV server, and calls a wrong password a refused login', async () => {
    const webdav = (pass: string) => ({
      provider: 'webdav',
      config: { url: `http://${ip.webdav}:8081`, vendor: 'other', user: 'u', path: 'backups' },
      secrets: { pass },
    });
    expect((await run(webdav('engine-pass'))).ok).toBe(true);
    const refused = await run(webdav('wrong-password'));
    expect(byName(refused.checks, 'list').detail).toBe('The login was refused. Check the user and password.');
  });
});
