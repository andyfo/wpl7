/**
 * rclone's error output, made readable for the connection test of a backup destination.
 *
 * rclone reports a failure several times over (the error, each retry, a closing line), each with
 * a timestamp, and puts the cause at the very end of a long line: an S3 error carries the SDK's
 * request ids and the whole request URL before it says "no such host". Cutting such output at a
 * length keeps the noise and loses the cause. `rcloneFailure` keeps the message once and drops
 * the noise around its cause instead. `explainRcloneFailure` adds a plain sentence for the
 * mistakes made most while setting a destination up, and names the field to look at.
 *
 * The patterns are rclone 1.71's words, taken from real runs against S3, SFTP, FTP and WebDAV
 * servers (docs/internal/watchlist.md). A message none of them knows still reaches the operator
 * whole.
 */

// @docs backups/offsite
/** One line of rclone's log: `2026/01/02 03:04:05 ERROR : …`. */
const LOG_LINE = /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2} (DEBUG|INFO|NOTICE|ERROR|CRITICAL)\s*: (.*)$/;

/** Past this, a message loses its middle: the cause is at its end. */
const MAX_MESSAGE = 600;

/** The reason a log line gives for a failure, or null when it gives none. */
function reasonIn(level: string, text: string): string | null {
  const reasons = [
    // The remote could not even be set up: a login refused, a host that does not resolve.
    /^Failed to create file system for (?:destination |source )?"[^"]*": (.+)$/,
    // The command's closing line, which repeats its last error.
    /^Failed to [\w-]+(?: with \d+ errors?: last error was)?: (.+)$/,
    /^Attempt \d+\/\d+ failed with \d+ errors? and: (.+)$/,
  ];
  for (const pattern of reasons) {
    const m = pattern.exec(text);
    if (m) return m[1]!;
  }
  if (/^Attempt \d+\/\d+ /.test(text)) return null;
  return level === 'ERROR' || level === 'CRITICAL' ? text : null;
}

/** Drops what is there for a support ticket rather than for the operator. */
function tidy(message: string): string {
  return (
    message
      .replace(/^error listing: /, '')
      .replace(/^NewFs: /, '')
      .replace(/^couldn't connect SSH: /, '')
      // The AWS SDK's frame around an S3 error: the call, its attempts, request ids.
      .replace(/operation error S3: (\w+), /g, '$1: ')
      .replace(/exceeded maximum number of attempts, \d+, /g, '')
      .replace(/https response error StatusCode: 0, RequestID: [^,]*, HostID: [^,]*, /g, '')
      .replace(/https response error StatusCode: (\d+), RequestID: [^,]*, HostID: [^,]*, /g, 'HTTP $1, ')
      .replace(/api error (\w+): /g, '$1: ')
      // A request URL's query string, and the resolver a failed lookup asked.
      .replace(/("https?:\/\/[^"?\s]*)\?[^"\s]*"/g, '$1"')
      .replace(/ on (?:\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-fA-F:]+\]):53(?=: )/g, '')
      .trim()
  );
}

function shorten(message: string): string {
  if (message.length <= MAX_MESSAGE) return message;
  return `${message.slice(0, 200)} … ${message.slice(-(MAX_MESSAGE - 203))}`;
}

/**
 * Why rclone says a command failed: the last reason it logged, once, without timestamps or
 * request ids. When it logged none, the last line of its output.
 */
export function rcloneFailure(output: string): string {
  let found: string | null = null;
  for (const line of output.split('\n')) {
    const m = LOG_LINE.exec(line.trim());
    if (!m) continue;
    found = reasonIn(m[1]!, m[2]!) ?? found;
  }
  const message = found ?? output.trim().split('\n').filter(Boolean).at(-1) ?? '';
  return shorten(tidy(message));
}

/** rclone found the S3 bucket in another region than the one set, and went there for this run. */
export function switchedRegion(output: string): { from: string; to: string } | null {
  const m = /Switched region to "([^"]+)" from "([^"]*)"/.exec(output);
  return m ? { to: m[1]!, from: m[2]! } : null;
}

export interface FailureContext {
  /** The destination's provider key (panel/shared/backupProviders.ts). */
  provider: string;
  config: Record<string, string>;
}

/** What to check, by provider, when a name does not resolve, a port refuses, or nothing answers. */
const HINTS: Record<string, { lookup: string; refused?: string; silent?: string }> = {
  // An AWS bucket's address is made from its region: a wrong region is a name that does not exist.
  s3: { lookup: 'Check the region.', silent: 'Check any firewall in between.' },
  's3-compatible': {
    lookup: 'Check the endpoint.',
    refused: 'Check the endpoint.',
    silent: 'Check the endpoint and any firewall in between.',
  },
  sftp: {
    lookup: 'Check the host.',
    refused: 'Check the host and port.',
    silent: 'Check the host, the port and any firewall in between.',
  },
  ftp: {
    lookup: 'Check the host.',
    refused: 'Check the host and port.',
    silent: 'Check the host, the port and any firewall in between.',
  },
  webdav: { lookup: 'Check the URL.', refused: 'Check the URL.', silent: 'Check the URL and any firewall in between.' },
};

/** What each S3 call does, and the AWS permission it needs. */
const S3_CALLS: { calls: RegExp; does: string; permission: string }[] = [
  { calls: /^ListObjects(V2)?$/, does: 'list the bucket', permission: 's3:ListBucket' },
  { calls: /^(HeadObject|GetObject)$/, does: 'read from the bucket', permission: 's3:GetObject' },
  {
    calls: /^(PutObject|CreateMultipartUpload|UploadPart|CompleteMultipartUpload|CopyObject)$/,
    does: 'write to the bucket',
    permission: 's3:PutObject',
  },
  { calls: /^DeleteObjects?$/, does: 'delete', permission: 's3:DeleteObject' },
];

const then = (hint: string | undefined) => (hint ? ` ${hint}` : '');

/**
 * A plain sentence for a failure `rcloneFailure` returned, naming what to check; null for one
 * this does not know, which is then shown as it is.
 */
export function explainRcloneFailure(message: string, ctx: FailureContext): string | null {
  const objectStorage = ctx.provider === 's3' || ctx.provider === 's3-compatible';
  let m: RegExpExecArray | null;

  // The address.
  const hints = HINTS[ctx.provider];
  if ((m = /lookup ([^\s:]+)(?: on \S+)?: no such host/.exec(message))) return `${m[1]} does not exist.${then(hints?.lookup)}`;
  if ((m = /dial tcp \S+:(\d+): connect: connection refused/.exec(message))) {
    return `Port ${m[1]} refused the connection.${then(hints?.refused)}`;
  }
  if ((m = /dial tcp (\S+):(\d+): (?:i\/o timeout|connect: connection timed out)/.exec(message))) {
    return `No answer from ${m[1]} on port ${m[2]}.${then(hints?.silent)}`;
  }
  if ((m = /dial tcp (\S+):(\d+): connect: (?:network is unreachable|no route to host)/.exec(message))) {
    return `This server has no route to ${m[1]}.`;
  }

  // TLS.
  if (/server gave HTTP response to HTTPS client/.test(message)) return 'This address speaks plain HTTP, not HTTPS.';
  if (/first record does not look like a TLS handshake/.test(message)) {
    return `The server does not speak TLS on this port.${ctx.provider === 'ftp' ? ' Check Encryption and the port.' : ''}`;
  }
  if (/x509: /.test(message)) return "The server's TLS certificate is not trusted.";

  // Object storage.
  if (/\bInvalidAccessKeyId\b/.test(message)) return 'The provider does not know this access key ID.';
  if (/\bSignatureDoesNotMatch\b/.test(message)) return 'The secret access key does not match the access key ID.';
  if ((m = /^(\w+): HTTP 403, (?:AccessDenied|Forbidden)\b/.exec(message))) {
    const call = m[1]!;
    const known = S3_CALLS.find((c) => c.calls.test(call));
    if (!known) return 'Access denied.';
    return `This key may not ${known.does}.${ctx.provider === 's3' ? ` It needs ${known.permission}.` : ''}`;
  }
  if (/\bNoSuchBucket\b/.test(message) || (objectStorage && message === 'directory not found')) {
    const bucket = (ctx.config.bucket ?? '').trim();
    return `There is no bucket called "${bucket}"${ctx.provider === 's3-compatible' ? ' at this endpoint' : ''}.`;
  }

  // Logins.
  if (/ssh: unable to authenticate/.test(message)) return 'The login was refused. Check the user and the password or key.';
  if (/failed to parse private key/.test(message)) return 'The private key cannot be read.';
  if (/: 530 /.test(message) || /\b401 Unauthorized\b/.test(message)) {
    return 'The login was refused. Check the user and password.';
  }
  return null;
}

/** A delete the destination refused, as an append-only key makes it do. */
export function refusedDelete(message: string): boolean {
  return /HTTP 403|\bAccessDenied\b|\bForbidden\b|permission denied|: 550 |\b403 Forbidden\b/i.test(message);
}
