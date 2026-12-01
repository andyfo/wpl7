import { describe, expect, it } from 'vitest';
import { explainRcloneFailure, rcloneFailure, refusedDelete, switchedRegion } from '../../src/lib/rcloneMessages.js';

/**
 * rclone 1.71's stderr, as real runs printed it against AWS S3, rclone's own S3, SFTP, FTP and
 * WebDAV servers, and addresses that do not resolve, refuse or never answer. Names, addresses,
 * request ids and times are swapped for example ones; the words are rclone's.
 */
const log = (...lines: string[]) => lines.map((line) => `2026/01/02 03:04:05 ${line}`).join('\n');
const twice = (level: string, first: string, closing: string, reason: string) =>
  log(`${level}: ${first}${reason}`, `NOTICE: ${closing}${reason}`);

const S3 = {
  /** An AWS region that does not exist: the bucket's address does not either. */
  noSuchRegion: [
    log('NOTICE: Config file "/config/rclone/rclone.conf" not found - using defaults'),
    twice(
      'ERROR ',
      'error listing: ',
      'Failed to lsd with 2 errors: last error was: ',
      'operation error S3: ListObjectsV2, https response error StatusCode: 0, RequestID: , HostID: , request send failed, Get "https://example-bucket.s3.eu-central.amazonaws.com/?delimiter=%2F&encoding-type=url&list-type=2&max-keys=1000&prefix=panel.example.com%2F": dial tcp: lookup example-bucket.s3.eu-central.amazonaws.com on 192.0.2.53:53: no such host',
    ),
  ].join('\n'),
  listDenied: [
    log('NOTICE: S3 bucket example-bucket: Switched region to "us-west-2" from "us-east-1"'),
    twice(
      'ERROR ',
      'error listing: ',
      'Failed to lsd with 2 errors: last error was: ',
      'operation error S3: ListObjectsV2, https response error StatusCode: 403, RequestID: 0123456789ABCDEF, HostID: aGVsbG8gd29ybGQ+Zm9vL2Jhcj0=, api error AccessDenied: Access Denied',
    ),
  ].join('\n'),
  headForbidden: twice(
    'ERROR ',
    'Attempt 1/1 failed with 1 errors and: ',
    'Failed to copyto: ',
    'operation error S3: HeadObject, https response error StatusCode: 403, RequestID: 0123456789ABCDEF, HostID: aGVsbG8=, api error Forbidden: Forbidden',
  ),
  unknownKey: twice(
    'ERROR ',
    'error listing: ',
    'Failed to lsd with 2 errors: last error was: ',
    'operation error S3: ListObjects, https response error StatusCode: 403, RequestID: , HostID: , api error InvalidAccessKeyId: The Access Key Id you provided does not exist in our records.',
  ),
  wrongSecret: twice(
    'ERROR ',
    'error listing: ',
    'Failed to lsd with 2 errors: last error was: ',
    'operation error S3: ListObjects, https response error StatusCode: 403, RequestID: , HostID: , api error SignatureDoesNotMatch: The request signature we calculated does not match the signature you provided. Check your key and signing method.',
  ),
  missingBucketList: twice('ERROR ', 'error listing: ', 'Failed to lsd with 2 errors: last error was: ', 'directory not found'),
  missingBucketWrite: log(
    'ERROR : probe: Failed to copy: operation error S3: PutObject, https response error StatusCode: 404, RequestID: 0123456789ABCDEF, HostID: aGVsbG8=, api error NoSuchBucket: The specified bucket does not exist',
    'ERROR : Attempt 1/1 failed with 1 errors and: operation error S3: PutObject, https response error StatusCode: 404, RequestID: 0123456789ABCDEF, HostID: aGVsbG8=, api error NoSuchBucket: The specified bucket does not exist',
    'NOTICE: Failed to copyto: operation error S3: PutObject, https response error StatusCode: 404, RequestID: 0123456789ABCDEF, HostID: aGVsbG8=, api error NoSuchBucket: The specified bucket does not exist',
  ),
  refused: twice(
    'ERROR ',
    'error listing: ',
    'Failed to lsd with 2 errors: last error was: ',
    'operation error S3: ListObjects, exceeded maximum number of attempts, 2, https response error StatusCode: 0, RequestID: , HostID: , request send failed, Get "http://s3.example.test:9999/bucket1?delimiter=%2F&max-keys=1000&prefix=p%2F": dial tcp 198.51.100.7:9999: connect: connection refused',
  ),
  plainHttp: twice(
    'ERROR ',
    'error listing: ',
    'Failed to lsd with 2 errors: last error was: ',
    'operation error S3: ListObjects, exceeded maximum number of attempts, 2, https response error StatusCode: 0, RequestID: , HostID: , request send failed, Get "https://s3.example.test:8080/bucket1?delimiter=%2F&max-keys=1000&prefix=p%2F": http: server gave HTTP response to HTTPS client',
  ),
  badCertificate: twice(
    'ERROR ',
    'error listing: ',
    'Failed to lsd with 2 errors: last error was: ',
    'operation error S3: ListObjects, exceeded maximum number of attempts, 2, https response error StatusCode: 0, RequestID: , HostID: , request send failed, Get "https://s3.example.test:8443/bucket1?delimiter=%2F&max-keys=1000&prefix=p%2F": tls: failed to verify certificate: x509: certificate is not valid for any names, but wanted to match s3.example.test',
  ),
  silent: log(
    'ERROR : error listing: operation error S3: ListObjects, exceeded maximum number of attempts, 1, https response error StatusCode: 0, RequestID: , HostID: , request send failed, Get "https://192.0.2.10/bucket1?delimiter=%2F&max-keys=1000&prefix=p%2F": dial tcp 192.0.2.10:443: i/o timeout',
  ),
  deleteDenied: twice(
    'ERROR ',
    'Attempt 1/1 failed with 1 errors and: ',
    'Failed to deletefile: ',
    'operation error S3: DeleteObject, https response error StatusCode: 403, RequestID: 0123456789ABCDEF, HostID: aGVsbG8=, api error AccessDenied: Access Denied',
  ),
};

const fsFailed = (reason: string) => log(`CRITICAL: Failed to create file system for "DEST:backups": ${reason}`);

const SFTP = {
  wrongPassword: fsFailed(
    "NewFs: couldn't connect SSH: ssh: handshake failed: ssh: unable to authenticate, attempted methods [none password], no supported methods remain",
  ),
  badKey: fsFailed('failed to parse private key file: ssh: no key found'),
  noSuchHost: fsFailed("NewFs: couldn't connect SSH: dial tcp: lookup sftp.example.invalid on 127.0.0.11:53: no such host"),
  refused: fsFailed("NewFs: couldn't connect SSH: dial tcp 198.51.100.7:2999: connect: connection refused"),
  silent: fsFailed("NewFs: couldn't connect SSH: dial tcp 192.0.2.10:22: i/o timeout"),
  hostKeyMismatch: fsFailed("NewFs: couldn't connect SSH: ssh: handshake failed: knownhosts: key mismatch"),
};

const FTP = {
  wrongPassword: fsFailed('NewFs: failed to make FTP connection to "ftp.example.test:2121": 530 Incorrect password, not logged in'),
  tlsOnPlain: fsFailed('NewFs: failed to make FTP connection to "ftp.example.test:2121": tls: first record does not look like a TLS handshake'),
};

const WEBDAV = {
  wrongPassword: fsFailed('read metadata failed: 401 Unauthorized: 401 Unauthorized'),
  wrongPasswordOnWrite: twice(
    'ERROR ',
    'Attempt 1/1 failed with 1 errors and: ',
    'Failed to copyto: ',
    'read metadata failed: 401 Unauthorized: 401 Unauthorized',
  ),
};

const s3 = { provider: 's3', config: { bucket: 'example-bucket', region: 'eu-central' } };
const s3c = { provider: 's3-compatible', config: { bucket: 'nobucket', endpoint: 's3.example.test' } };
const sftp = { provider: 'sftp', config: { host: 'sftp.example.invalid' } };
const ftp = { provider: 'ftp', config: { host: 'ftp.example.test' } };
const webdav = { provider: 'webdav', config: { url: 'https://dav.example.test' } };

describe('rclone failure messages', () => {
  it('keeps the cause of a long S3 error and drops its log noise, request ids and query string', () => {
    const message = rcloneFailure(S3.noSuchRegion);
    expect(message).toBe(
      'ListObjectsV2: request send failed, Get "https://example-bucket.s3.eu-central.amazonaws.com/": dial tcp: lookup example-bucket.s3.eu-central.amazonaws.com: no such host',
    );
    expect(message).not.toMatch(/Config file|RequestID|2026\/01\/02/);
    expect(explainRcloneFailure(message, s3)).toBe('example-bucket.s3.eu-central.amazonaws.com does not exist. Check the region.');
  });

  it('says once what rclone repeats in its retries and closing line', () => {
    expect(rcloneFailure(S3.headForbidden)).toBe('HeadObject: HTTP 403, Forbidden: Forbidden');
    expect(rcloneFailure(WEBDAV.wrongPasswordOnWrite)).toBe('read metadata failed: 401 Unauthorized: 401 Unauthorized');
    expect(rcloneFailure(S3.missingBucketWrite)).toBe('PutObject: HTTP 404, NoSuchBucket: The specified bucket does not exist');
  });

  it('names the AWS permission an S3 call was refused, and only for AWS', () => {
    expect(explainRcloneFailure(rcloneFailure(S3.listDenied), s3)).toBe('This key may not list the bucket. It needs s3:ListBucket.');
    expect(explainRcloneFailure(rcloneFailure(S3.listDenied), s3c)).toBe('This key may not list the bucket.');
    expect(explainRcloneFailure(rcloneFailure(S3.headForbidden), s3)).toBe(
      'This key may not read from the bucket. It needs s3:GetObject.',
    );
    expect(explainRcloneFailure(rcloneFailure(S3.deleteDenied), s3)).toBe('This key may not delete. It needs s3:DeleteObject.');
  });

  it('tells a wrong key from a wrong secret and a missing bucket', () => {
    expect(explainRcloneFailure(rcloneFailure(S3.unknownKey), s3c)).toBe('The provider does not know this access key ID.');
    expect(explainRcloneFailure(rcloneFailure(S3.wrongSecret), s3c)).toBe('The secret access key does not match the access key ID.');
    expect(explainRcloneFailure(rcloneFailure(S3.missingBucketList), s3c)).toBe('There is no bucket called "nobucket" at this endpoint.');
    expect(explainRcloneFailure(rcloneFailure(S3.missingBucketWrite), s3c)).toBe(
      'There is no bucket called "nobucket" at this endpoint.',
    );
    expect(explainRcloneFailure(rcloneFailure(S3.missingBucketList), { ...s3, config: { bucket: 'b' } })).toBe(
      'There is no bucket called "b".',
    );
  });

  it('points an address that refuses, never answers or is not TLS at the field to check', () => {
    expect(explainRcloneFailure(rcloneFailure(S3.refused), s3c)).toBe('Port 9999 refused the connection. Check the endpoint.');
    expect(explainRcloneFailure(rcloneFailure(S3.silent), s3c)).toBe(
      'No answer from 192.0.2.10 on port 443. Check the endpoint and any firewall in between.',
    );
    expect(explainRcloneFailure(rcloneFailure(S3.plainHttp), s3c)).toBe('This address speaks plain HTTP, not HTTPS.');
    expect(explainRcloneFailure(rcloneFailure(S3.badCertificate), webdav)).toBe("The server's TLS certificate is not trusted.");
    expect(explainRcloneFailure(rcloneFailure(SFTP.noSuchHost), sftp)).toBe('sftp.example.invalid does not exist. Check the host.');
    expect(explainRcloneFailure(rcloneFailure(SFTP.refused), sftp)).toBe('Port 2999 refused the connection. Check the host and port.');
    expect(explainRcloneFailure(rcloneFailure(SFTP.silent), sftp)).toBe(
      'No answer from 192.0.2.10 on port 22. Check the host, the port and any firewall in between.',
    );
    expect(explainRcloneFailure(rcloneFailure(FTP.tlsOnPlain), ftp)).toBe(
      'The server does not speak TLS on this port. Check Encryption and the port.',
    );
  });

  it('calls a refused login a refused login, whatever the protocol', () => {
    expect(rcloneFailure(SFTP.wrongPassword)).toBe(
      'ssh: handshake failed: ssh: unable to authenticate, attempted methods [none password], no supported methods remain',
    );
    expect(explainRcloneFailure(rcloneFailure(SFTP.wrongPassword), sftp)).toBe(
      'The login was refused. Check the user and the password or key.',
    );
    expect(explainRcloneFailure(rcloneFailure(SFTP.badKey), sftp)).toBe('The private key cannot be read.');
    expect(explainRcloneFailure(rcloneFailure(FTP.wrongPassword), ftp)).toBe('The login was refused. Check the user and password.');
    expect(explainRcloneFailure(rcloneFailure(WEBDAV.wrongPassword), webdav)).toBe(
      'The login was refused. Check the user and password.',
    );
  });

  it('leaves a message it has no words for as rclone wrote it', () => {
    const message = rcloneFailure(SFTP.hostKeyMismatch);
    expect(message).toBe('ssh: handshake failed: knownhosts: key mismatch');
    expect(explainRcloneFailure(message, sftp)).toBeNull();
    // A server's directory that is not there is the step's business, not a failure to explain.
    expect(explainRcloneFailure('directory not found', sftp)).toBeNull();
  });

  it('falls back to the last line of output that is not a log line, and shortens from the middle', () => {
    expect(rcloneFailure('sh: rclone: not found\n')).toBe('sh: rclone: not found');
    const long = log(`ERROR : ${'x'.repeat(2000)} the cause`);
    const message = rcloneFailure(long);
    expect(message.length).toBeLessThanOrEqual(600);
    expect(message.endsWith('the cause')).toBe(true);
  });

  it('reads the region rclone moved to', () => {
    expect(switchedRegion(S3.listDenied)).toEqual({ from: 'us-east-1', to: 'us-west-2' });
    expect(switchedRegion(S3.unknownKey)).toBeNull();
  });

  it('tells a refused delete from a delete that failed for another reason', () => {
    expect(refusedDelete(rcloneFailure(S3.deleteDenied))).toBe(true);
    expect(refusedDelete('sftp: "Permission denied" (SSH_FX_PERMISSION_DENIED)')).toBe(true);
    expect(refusedDelete('failed to make FTP connection to "ftp.example.test:21": 550 Permission denied')).toBe(true);
    expect(refusedDelete(rcloneFailure(S3.silent))).toBe(false);
  });
});
