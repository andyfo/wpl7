// @docs integrations/mcp
import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import type { AccessLevel } from '../../shared/access.js';
import { mcpGroupReachable, type McpToolGroup } from '../../shared/apiDocs.js';
import { SLUG_RE } from '../../shared/schemas.js';
import { FILE_LIMITS, parseSiteFilePath } from '../../shared/siteFilePath.js';
import { jobs } from '../db/schema.js';
import type { AppDeps } from '../routes/deps.js';
import { injectAs, type McpCall, type McpPrincipal } from './call.js';
import { docsOverview, endpointDocs, searchDocs, type RouteSchemas } from './docs.js';
import { ANSWER_BUDGET, fitAnswer, project } from './shape.js';

/**
 * The MCP server's tools: the whole REST API through a handful of generic ones, one per kind of
 * call - reading, changing, destroying - so that an AI client can let the reading tool run on
 * its own and still ask before every change, and before every destructive one. Which of them a
 * connection sees follows from its level: a tool is listed when the level reaches anything
 * through it. Every tool is a client of the API (src/mcp/call.ts), never a second way to do
 * what it does - the auth gate decides what each call may do, in the one place it always has.
 */

export interface ToolContext {
  app: FastifyInstance;
  deps: AppDeps;
  schemas: RouteSchemas;
  principal: McpPrincipal;
  /** The MCP client's address and user agent, which every call it makes carries into the log. */
  ip: string;
  userAgent: string | undefined;
}

// ------------------------------------------------------------------ inputs

/**
 * An API path, as the router will see it. No `%`: find-my-way decodes escapes before matching,
 * and the gate has to judge the path the router matches. No `?` or `#` either (the query has
 * its own field), and no `.` or `..` segments.
 */
const apiPath = z
  .string()
  .max(400)
  .regex(/^\/api(\/[A-Za-z0-9._~!$&'()*+,;=:@-]+)+$/, 'an API path such as /api/sites/my-shop: no query string, no %-escapes')
  .refine((p) => !p.split('/').some((s) => s === '.' || s === '..'), 'no "." or ".." in the path')
  .describe('The endpoint path, e.g. /api/sites or /api/sites/my-shop/backups');

const queryField = z
  .record(z.string().regex(/^[A-Za-z0-9_.-]{1,60}$/), z.union([z.string().max(2000), z.number(), z.boolean()]))
  .describe('Query string parameters, e.g. {"limit": 20, "status": "failed"}');

const selectField = z
  .array(z.string().regex(/^[A-Za-z0-9_.]{1,60}$/))
  .max(20)
  .describe('Keep only these fields (dotted paths allowed) of each item in the lists the answer holds, e.g. ["slug", "status"]');

const bodyField = z.record(z.string(), z.unknown()).describe('The JSON body; wpl7_api_docs gives its schema');

const siteField = z.string().regex(SLUG_RE, 'a site slug, e.g. my-shop').describe("The site's slug");
const filePath = z
  .string()
  .min(1)
  .max(4096)
  .describe("Relative to the site's WordPress folder, e.g. wp-config.php or wp-content/themes/mytheme/style.css");

// ------------------------------------------------------------------ calling the API

interface ApiAnswer {
  status: number;
  /** `METHOD /api/pattern` as the router matched it, or the path as sent when nothing matched. */
  endpoint: string;
  matched: boolean;
  body: unknown;
  raw: Buffer;
  headers: Record<string, string | string[] | number | undefined>;
}

async function callApi(
  c: ToolContext,
  tool: string,
  group: McpToolGroup,
  req: {
    method: string;
    path: string;
    query?: Record<string, string | number | boolean>;
    body?: unknown;
    raw?: Buffer;
    headers?: Record<string, string>;
  },
): Promise<ApiAnswer> {
  const qs = req.query ? new URLSearchParams(Object.entries(req.query).map(([k, v]) => [k, String(v)])).toString() : '';
  const call: McpCall = { principal: c.principal, group, tool, matched: null };
  const headers: Record<string, string> = { ...(c.userAgent ? { 'user-agent': c.userAgent } : {}), ...req.headers };
  let payload: string | Buffer | undefined;
  if (req.raw) {
    payload = req.raw;
    headers['content-type'] = 'application/octet-stream';
  } else if (req.body !== undefined) {
    payload = JSON.stringify(req.body);
    headers['content-type'] = 'application/json';
  }
  const res = await injectAs(c.app, call, {
    method: req.method as 'GET',
    url: qs ? `${req.path}?${qs}` : req.path,
    headers,
    ...(payload !== undefined ? { payload } : {}),
    remoteAddress: c.ip,
  });
  const json = String(res.headers['content-type'] ?? '').includes('application/json');
  let body: unknown = null;
  if (json) {
    try {
      body = JSON.parse(res.body);
    } catch {
      body = res.body;
    }
  }
  return {
    status: res.statusCode,
    endpoint: `${req.method} ${call.matched ?? req.path}`,
    matched: call.matched !== null,
    body,
    raw: res.rawPayload,
    headers: res.headers,
  };
}

const text = (value: Record<string, unknown>, isError = false): CallToolResult => ({
  ...(isError ? { isError: true } : {}),
  content: [{ type: 'text', text: fitAnswer(value) }],
});

/** A 2xx as `{status, endpoint, body}`, and where a job was queued, what to call next. */
function answer(a: ApiAnswer, select?: string[]): CallToolResult {
  if (a.status >= 400) return failure(a);
  const location = typeof a.headers.location === 'string' ? a.headers.location : '';
  const job = /^\/api\/jobs\/(\d+)$/.exec(location);
  return text({
    status: a.status,
    endpoint: a.endpoint,
    body: project(a.body, select),
    ...(a.status === 202 && job ? { next: `Follow it with wpl7_wait_for_job {"jobId": ${job[1]}} until done is true` } : {}),
  });
}

/**
 * The panel's own error envelope, as it came, with a line on what to do about it - `hints`
 * where a tool knows better than the general line what an error means for it.
 */
function failure(a: ApiAnswer, hints: Record<string, string> = {}): CallToolResult {
  const envelope = (a.body as { error?: { code?: string; message?: string; details?: unknown } } | null)?.error;
  const error = envelope ?? { code: 'internal', message: `HTTP ${a.status}` };
  const hint = hints[error.code ?? ''] ?? hintFor(error.code ?? '', error.message ?? '', a);
  return text({ status: a.status, endpoint: a.endpoint, error, ...(hint ? { hint } : {}) }, true);
}

/** A refusal the tool makes itself, before anything reaches the panel. */
const refusal = (message: string, hint?: string): CallToolResult =>
  text({ error: { code: 'validation_error', message }, ...(hint ? { hint } : {}) }, true);

function hintFor(code: string, message: string, a: ApiAnswer): string | null {
  switch (code) {
    case 'job_conflict': {
      const id = /#(\d+)/.exec(message)?.[1];
      return `Another job has this site right now. Wait for it with wpl7_wait_for_job${id ? ` {"jobId": ${id}}` : ''}, then retry.`;
    }
    case 'rate_limited': {
      const after = a.headers['retry-after'];
      return `Over a rate limit (the panel's 300 requests a minute, or an endpoint's own). Wait${after ? ` ${after} seconds` : ' a minute'} before the next call; do not retry in a loop.`;
    }
    case 'maintenance':
      return 'The panel is updating itself. Reading still works; try changes again in a few minutes.';
    case 'validation_error':
      return `The input is not what the endpoint takes; details says where. wpl7_api_docs {"endpoint": "${a.endpoint}"} gives its exact schema.`;
    case 'forbidden':
      return 'Refused, and retrying will not change that. Where the message names a level, an admin can raise it on the MCP page of the panel.';
    case 'not_found':
      return a.matched
        ? 'Nothing by that id or slug. List what exists first (e.g. GET /api/sites).'
        : 'No such endpoint. Find the right path with wpl7_api_docs.';
    case 'precondition_failed':
      return 'The file changed since it was read. Read it again with wpl7_read_site_file, redo the change on the new text, and save with the new etag.';
    case 'syntax_error':
      return 'The PHP does not parse, so nothing was saved; details has the line. Fix it and save again.';
    case 'bad_gateway':
      return 'A server the panel talks to did not answer. Try again later, or look at GET /api/servers.';
    case 'timeout':
      return (
        'The command ran out of time and was stopped. A read can simply be asked again; after a change (a send, an ' +
        'answer), read the result first - it may have happened - before doing it again.'
      );
    default:
      return null;
  }
}

/** Whatever went wrong outside the API: never a stack trace, and never silence. */
async function guarded(run: () => Promise<CallToolResult>, c: ToolContext): Promise<CallToolResult> {
  try {
    return await run();
  } catch (err) {
    c.deps.log.warn(`MCP tool call failed: ${err instanceof Error ? err.message : String(err)}`);
    return text({ error: { code: 'internal', message: 'The panel could not complete this call; its log has the details' } }, true);
  }
}

// ------------------------------------------------------------------ the tools

const FINISHED = new Set(['succeeded', 'failed', 'canceled']);
/** A job's log is cut to its newest lines past this, so its outcome always fits in the answer. */
const LOG_BUDGET = 30_000;

/** The last sentence of the change and destroy tools: what this connection's level reaches. */
function reachNote(access: AccessLevel): string {
  return access === 'full'
    ? 'This connection has Full access: the panel itself too.'
    : "This connection has Manage access: everything inside the sites, but not the panel's own servers, mail, " +
        'offsite destinations, catalog, recipes and settings, nor the backup policy (built-in schedules, schedules ' +
        'that take backups, deleting backups) or deleting sites.';
}

export function registerTools(server: McpServer, c: ToolContext): void {
  const access = c.principal.access;

  server.registerTool(
    'wpl7_api_docs',
    {
      title: 'WPL7 API reference',
      description:
        "The reference for the WPL7 hosting panel's REST API, which the other wpl7_ tools call. With no arguments: how the " +
        'API works, its groups of endpoints and worked examples. {query: "backup"} searches; {group: "wp"} lists a group; ' +
        '{endpoint: "POST /api/sites"} gives one endpoint in full, with the exact JSON Schema of its path, query and body. ' +
        'Each endpoint names the tool that reaches it.',
      inputSchema: z
        .object({
          query: z.string().max(200).optional().describe('Words to search the endpoints for, e.g. "plugin update"'),
          group: z.string().max(40).optional().describe('A group id from the overview, e.g. "sites", "wp", "backups"'),
          endpoint: z.string().max(400).optional().describe('One endpoint, e.g. "POST /api/sites/:slug/backups"'),
        })
        .strict(),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ query, group, endpoint }) =>
      guarded(async () => {
        if (endpoint) return text(endpointDocs(access, c.schemas, endpoint));
        if (query || group) return text(searchDocs(access, query, group));
        return text(docsOverview(access));
      }, c),
  );

  server.registerTool(
    'wpl7_api_get',
    {
      title: 'Read from WPL7',
      description:
        "Read from the WPL7 hosting panel's REST API: sites, servers, jobs, backups, the WordPress inventory, mail, " +
        'visitor traffic and settings. Takes an API path such as /api/sites or /api/sites/my-shop/wp/status (find paths ' +
        "with wpl7_api_docs). With Manage access, a site's own pages, posts, media, menus and users too, drafts included: " +
        'path /api/sites/my-shop/wp/rest, query {"route": "wp/v2/pages?status=any&per_page=100&_fields=id,slug,status,title"}. ' +
        "Changes nothing in the panel or in a site's database. But WordPress renders a page whose content you read, so " +
        'whatever the page does when opened happens, such as sending an email. To read only its source, which renders ' +
        'nothing, put context=edit&_fields=id,title.raw,content.raw into the route; WordPress before 5.3 answers that ' +
        'with the id alone. ' +
        'Answers {status, endpoint, body}; `select` trims long lists to the fields you need.',
      inputSchema: z.object({ path: apiPath, query: queryField.optional(), select: selectField.optional() }).strict(),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ path, query, select }) =>
      guarded(async () => answer(await callApi(c, 'wpl7_api_get', 'get', { method: 'GET', path, query }), select), c),
  );

  server.registerTool(
    'wpl7_wait_for_job',
    {
      title: 'Wait for a WPL7 job',
      description:
        'Wait for a job of the WPL7 hosting panel - what every 202 answer names - to finish, for up to timeoutSeconds ' +
        '(default 25, at most 50). Answers with its status, whether it is done, its result, the log lines after logAfter, ' +
        'and lastSeq to pass as the next logAfter. Call it again while done is false.',
      inputSchema: z
        .object({
          jobId: z.number().int().positive().describe('The job id from a 202 answer'),
          logAfter: z.number().int().min(0).default(0).describe('Only log lines after this lastSeq'),
          timeoutSeconds: z.number().int().min(1).max(50).default(25).describe('How long to wait at most'),
        })
        .strict(),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ jobId, logAfter, timeoutSeconds }) =>
      guarded(async () => {
        // Watch the row - one read of a column - and read through the API once at the end, so
        // a wait is one row in the activity log rather than fifty.
        const deadline = Date.now() + timeoutSeconds * 1000;
        const statusOf = () => c.deps.db.select({ status: jobs.status }).from(jobs).where(eq(jobs.id, jobId)).get()?.status;
        let status = statusOf();
        while (status !== undefined && !FINISHED.has(status) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, Math.min(500, Math.max(0, deadline - Date.now()))));
          status = statusOf();
        }
        const a = await callApi(c, 'wpl7_wait_for_job', 'get', {
          method: 'GET',
          path: `/api/jobs/${jobId}`,
          query: { logAfter },
        });
        if (a.status >= 400) return failure(a);
        return text(jobAnswer(a.body as JobDetail));
      }, c),
  );

  if (mcpGroupReachable('change', access)) {
    server.registerTool(
      'wpl7_api_change',
      {
        title: 'Change something in WPL7',
        description:
          "Make a change through the WPL7 hosting panel's REST API that deletes and overwrites nothing and runs no " +
          'command: create sites, take backups, install, activate and update plugins, themes and WordPress core, start ' +
          'and restart sites, switch PHP, add FTP logins, sign in to wp-admin, create folders. Whatever runs a ' +
          'command, deletes, overwrites or goes live goes through wpl7_api_dangerous. Slow work answers 202 with a ' +
          'job to follow with wpl7_wait_for_job. Find endpoints and their input with wpl7_api_docs; each names the ' +
          `tool that reaches it. ${reachNote(access)}`,
        inputSchema: z
          .object({
            method: z.enum(['POST', 'PUT', 'PATCH', 'DELETE']),
            path: apiPath,
            query: queryField.optional(),
            body: bodyField.optional(),
          })
          .strict(),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      },
      async ({ method, path, query, body }) =>
        guarded(async () => {
          // The routes' body schemas are objects; an omitted body is an empty one, except on DELETE.
          const sent = body ?? (method === 'DELETE' ? undefined : {});
          return answer(await callApi(c, 'wpl7_api_change', 'change', { method, path, query, body: sent }));
        }, c),
    );
  }

  if (mcpGroupReachable('dangerous', access)) {
    server.registerTool(
      'wpl7_api_dangerous',
      {
        title: 'Run, delete or overwrite in WPL7',
        description:
          "Call the endpoints of the WPL7 hosting panel's REST API that it marks destructive - whatever runs a " +
          'command, deletes, overwrites or takes a safety net away: WP-CLI, shell commands and WordPress REST ' +
          'requests in a site, and schedules of them; deleting plugins, themes, files, FTP logins and schedules; bulk ' +
          'runs, which can delete; moving, extracting or compressing files over others, or saving over them; resetting ' +
          "a WordPress or FTP password; going live or changing a site's domains, which rewrites its address " +
          'throughout its database; applying recipes; stopping sites; restoring backups; cancelling jobs - and, with ' +
          'Full access, deleting sites, backups, servers and offsite destinations, settings, DNS records and mail ' +
          'keys, setting servers up, switching backups off and updating the panel. Much of this cannot be undone: ' +
          "tell the user exactly what you are about to do before you do it. To list or read a site's pages, posts, " +
          `media, menus or users, use wpl7_api_get on /api/sites/{site}/wp/rest instead. ${reachNote(access)}`,
        inputSchema: z
          .object({
            method: z.enum(['POST', 'PUT', 'PATCH', 'DELETE']),
            path: apiPath,
            query: queryField.optional(),
            body: bodyField.optional(),
          })
          .strict(),
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      },
      async ({ method, path, query, body }) =>
        guarded(async () => {
          const sent = body ?? (method === 'DELETE' ? undefined : {});
          return answer(await callApi(c, 'wpl7_api_dangerous', 'dangerous', { method, path, query, body: sent }));
        }, c),
    );
  }

  if (mcpGroupReachable('file', access)) {
    server.registerTool(
      'wpl7_read_site_file',
      {
        title: "Read a site's file",
        description:
          "Read a text file of a WPL7 site - relative to its WordPress folder, e.g. wp-config.php or " +
          'wp-content/themes/mytheme/functions.php - by line range, up to 2000 lines a call. Answers with the lines, ' +
          'the total count and an etag: pass the etag to wpl7_write_site_file, so a save never overwrites a change made ' +
          'in between. List a folder with wpl7_api_get /api/sites/{site}/files and query {path}.',
        inputSchema: z
          .object({
            site: siteField,
            path: filePath,
            startLine: z.number().int().min(1).default(1).describe('First line to return, counting from 1'),
            maxLines: z.number().int().min(1).max(2000).default(500).describe('How many lines at most'),
          })
          .strict(),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async ({ site, path, startLine, maxLines }) =>
        guarded(async () => {
          const a = await callApi(c, 'wpl7_read_site_file', 'file', {
            method: 'GET',
            path: `/api/sites/${site}/files/content`,
            query: { path },
          });
          if (a.status >= 400) return failure(a);
          return text(fileAnswer(site, path, a, startLine, maxLines));
        }, c),
    );

    server.registerTool(
      'wpl7_write_site_file',
      {
        title: "Save a site's file",
        description:
          "Save a whole text file of a WPL7 site, relative to its WordPress folder. Needs either the etag " +
          'wpl7_read_site_file gave - refused if the file changed since - or createOnly: true for a new file, refused if ' +
          'one exists. There is no blind overwrite. A .php file is syntax-checked first and refused if it does not ' +
          'parse, so a typo cannot take the site down. `content` is the entire file. It is for text you write or edit ' +
          'here. A binary file, or any file you already have on your own disk, goes through wpl7_upload_site_file.',
        inputSchema: z
          .object({
            site: siteField,
            path: filePath,
            content: z.string().max(1_000_000).describe('The whole file'),
            etag: z.string().regex(/^[0-9a-f]{64}$/, 'the etag wpl7_read_site_file returned').optional(),
            createOnly: z.boolean().optional().describe('A new file: refused if the path exists'),
            crlf: z.boolean().optional().describe('Save with Windows line endings, as the read said the file had'),
          })
          .strict()
          .refine((v) => (v.etag !== undefined) !== (v.createOnly === true), {
            message: 'Send exactly one of etag (to replace a file you read) or createOnly: true (for a new file)',
          }),
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      },
      async ({ site, path, content, etag, createOnly, crlf }) =>
        guarded(async () => {
          const bytes = Buffer.from(crlf ? content.replace(/\r?\n/g, '\r\n') : content, 'utf8');
          const a = await callApi(c, 'wpl7_write_site_file', 'file', {
            method: 'PUT',
            path: `/api/sites/${site}/files/content`,
            query: { path, ...(isPhp(path) ? { lint: 'php' } : {}) },
            raw: bytes,
            headers: createOnly ? { 'if-none-match': '*' } : { 'if-match': `"${etag}"` },
          });
          if (a.status >= 400) return failure(a);
          const saved = a.body as { path: string; etag: string };
          return text({ status: a.status, site, path: saved.path, etag: saved.etag, bytes: bytes.length });
        }, c),
    );

    server.registerTool(
      'wpl7_upload_site_file',
      {
        title: 'Upload a file to a site',
        description:
          'Put a file of any kind on a WPL7 site, relative to its WordPress folder. The way for any file already on your ' +
          'own disk - a zip, an image, text you need not read here - when your shell can reach the panel: give ' +
          'sizeBytes and sha256, and the answer is a curl command that uploads that file, any size, with no bytes ' +
          'through the conversation. A folder: zip it, upload the zip, and extract it with POST ' +
          '/api/sites/{site}/files/extract. Only when your shell cannot reach the panel, send a binary file ' +
          'base64-encoded in contentBase64, up to 1 MiB: every character costs tokens. Text you write or edit goes ' +
          'through wpl7_write_site_file. Refused if something is at the path already, unless overwrite: true. A .php ' +
          'file is syntax-checked first.',
        inputSchema: z
          .object({
            site: siteField,
            path: filePath.describe("Where it goes, relative to the site's WordPress folder, e.g. wp-content/uploads/logo.png"),
            contentBase64: z.string().max(INLINE_BASE64_CHARS).optional().describe("The file's bytes, base64-encoded: a small file"),
            sizeBytes: z.number().int().min(0).max(FILE_LIMITS.uploadBytes).optional().describe('The size of the file on your disk, in bytes'),
            sha256: z
              .string()
              .regex(/^[0-9a-f]{64}$/, 'a SHA-256 as sha256sum prints it: 64 lowercase hex digits')
              .optional()
              .describe("The file's SHA-256, as sha256sum prints it. With contentBase64, checks that the bytes are the ones meant"),
            overwrite: z.boolean().optional().describe('Replace the file already at the path'),
          })
          .strict()
          .refine((v) => v.contentBase64 !== undefined || (v.sizeBytes !== undefined && v.sha256 !== undefined), {
            message: 'Send contentBase64, or sizeBytes and sha256 for a file on your own disk',
          }),
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      },
      async ({ site, path, contentBase64, sizeBytes, sha256, overwrite }) =>
        guarded(async () => {
          if (contentBase64 === undefined) {
            const a = await callApi(c, 'wpl7_upload_site_file', 'file', {
              method: 'POST',
              path: `/api/sites/${site}/files/upload-links`,
              body: { path, size: sizeBytes, sha256, overwrite: overwrite === true },
            });
            if (a.status >= 400) return failure(a, UPLOAD_HINTS);
            return text(uploadCommand(site, path, sizeBytes!, a.body as UploadLinkBody));
          }
          const bytes = fromBase64(contentBase64);
          if (!bytes) return refusal('contentBase64 is not base64: nothing was saved');
          // An empty file only on purpose: no bytes is also what a slip sends, and with overwrite
          // it would empty the file there.
          if (bytes.length === 0 && sizeBytes !== 0) {
            return refusal('contentBase64 holds no bytes: nothing was saved', 'To save an empty file, send sizeBytes: 0 with it.');
          }
          if (bytes.length > INLINE_UPLOAD_BYTES) {
            return refusal(
              `${bytes.length} bytes is more than one call carries (${INLINE_UPLOAD_BYTES})`,
              'Give sizeBytes and sha256 instead, for a curl command that uploads the file from your own disk.',
            );
          }
          if (sizeBytes !== undefined && sizeBytes !== bytes.length) {
            return refusal(`contentBase64 holds ${bytes.length} bytes, not sizeBytes ${sizeBytes}: nothing was saved`);
          }
          const got = crypto.createHash('sha256').update(bytes).digest('hex');
          if (sha256 !== undefined && sha256 !== got) {
            return refusal(
              `The bytes' SHA-256 is ${got}, not ${sha256}: nothing was saved`,
              'contentBase64 is not the file meant - a slip copying it, most likely. Send it again.',
            );
          }
          const a = await callApi(c, 'wpl7_upload_site_file', 'file', {
            method: 'PUT',
            path: `/api/sites/${site}/files/content`,
            query: { path, ...(isPhp(path) ? { lint: 'php' } : {}) },
            raw: bytes,
            headers: overwrite ? {} : { 'if-none-match': '*' },
          });
          if (a.status >= 400) {
            return failure(a, { ...UPLOAD_HINTS, precondition_failed: 'Something is at that path already. Send overwrite: true to replace it.' });
          }
          const saved = a.body as { path: string; etag: string };
          return text({ status: a.status, site, path: saved.path, bytes: bytes.length, sha256: saved.etag });
        }, c),
    );
  }
}

/**
 * Whether a save is PHP, to be syntax-checked first - judged on the path as the route will read
 * it, so `functions.php/`, which the route saves as functions.php, is checked too.
 */
function isPhp(path: string): boolean {
  const parsed = parseSiteFilePath(path);
  return parsed.ok && /\.php$/i.test(parsed.path);
}

// ------------------------------------------------------------------ uploads

/**
 * The most one call carries inline. A model writes base64 out a few characters per token, so
 * anything bigger is better sent from its own disk with an upload link.
 */
const INLINE_UPLOAD_BYTES = 1024 * 1024;
/** Its base64, with room for the line breaks `base64` puts in every 76 characters. */
const INLINE_BASE64_CHARS = 1_500_000;
/** Where an upload goes wrong otherwise than the general hints say. */
const UPLOAD_HINTS = {
  not_found: 'The site, or the folder the file goes into, does not exist; the message says which. Make a folder with wpl7_api_change POST /api/sites/{site}/files/mkdir.',
};

/**
 * Base64 bytes, or null for anything that is not exactly the encoding of some file. Buffer.from
 * skips what it cannot read, so a mangled string would otherwise decode into another file, or
 * into no bytes at all - which, saved with overwrite, empties the file. Line breaks and spaces
 * are dropped and the URL-safe alphabet is taken too. Padding may be left out; where it is
 * there, it is the one or two `=` that end the last group of four, and nothing else is.
 *
 * Each step is one pass over the text, and no pattern here can backtrack: the text is the
 * caller's, up to 1.5 million characters, and the panel serves everyone else meanwhile.
 */
function fromBase64(text: string): Buffer | null {
  const s = text.replace(/\s+/g, '');
  let end = s.length;
  if (s[end - 1] === '=') end--;
  if (s[end - 1] === '=') end--;
  const data = s.slice(0, end);
  // Any other character is not base64 - a third `=`, or one before the end, included.
  if (/[^A-Za-z0-9+/_-]/.test(data)) return null;
  // No number of bytes encodes to one character past a group of four.
  if (data.length % 4 === 1) return null;
  if (end < s.length && (data.length + s.length - end) % 4 !== 0) return null;
  const url = data.replace(/\+/g, '-').replace(/\//g, '_');
  const bytes = Buffer.from(url, 'base64url');
  // Unused bits in the last character make a string that no file encodes to: a copying slip.
  return bytes.toString('base64url') === url ? bytes : null;
}

/** What POST /api/sites/:slug/files/upload-links answers. */
interface UploadLinkBody {
  url: string;
  method: string;
  header: string;
  token: string;
  expiresAt: number;
  chunkBytes: number;
}

/**
 * An upload link as a command to run, which exits 0 only once the file is in place - on the
 * panel's own answer saying so, `"written":{` and the file's entry, and on nothing else. An exit
 * code alone says too little: curl takes a redirect, a proxy's sign-in page say, as success, and
 * every piece of a file is answered 200 until the last. FILE is the app's to fill in.
 *
 * A file that fits in a request goes in one curl: without an offset, a request is the whole
 * file, and the panel refuses one that is not the link's size. A bigger file goes in a loop of
 * pieces, each with its offset, once the file on the disk is found to be the link's size - one
 * that grew would otherwise go short of its new end, and land as the file it was. The loop stops
 * at the first answer that is not the panel's. `-g`: curl reads [ ] and { } in a file name, or a
 * URL, as a pattern of several, and sends nothing for `photo[1].png`.
 *
 * The path goes in as the one argument of a script whose text the shell never expands (a quoted
 * heredoc), and the script reads it from $1. Put into the script itself, a name such as
 * `price$5.csv` would reach curl and dd as `price.csv`, and a quote or a backtick in it would be
 * read as shell.
 */
function uploadCommand(site: string, path: string, size: number, link: UploadLinkBody): Record<string, unknown> {
  const header = `-H '${link.header}: ${link.token}'`;
  const notTaken = `echo "Not in place: the panel did not take the file." >&2; false`;
  const script =
    size <= link.chunkBytes
      ? [
          `r=$(curl -sS -g --fail-with-body -T "$1" ${header} '${link.url}'); printf '%s\\n' "$r"`,
          `case "$r" in *'"written":{'*) ;; *) ${notTaken} ;; esac`,
        ]
      : [
          `f=$1; n=${link.chunkBytes}; i=0; r=`,
          `if [ "$(wc -c < "$f" | tr -dc 0-9)" != ${size} ]; then`,
          `  echo "Not sent: $f is not the ${size} bytes this link is for. Ask for a new link with its size and sha256." >&2; false`,
          'else',
          `  while [ $((i * n)) -lt ${size} ]; do`,
          `    r=$(dd if="$f" bs=$n skip=$i count=1 2>/dev/null | curl -sS -g --fail-with-body -X PUT --data-binary @- ` +
            `-H 'Content-Type: application/octet-stream' ${header} "${link.url}?offset=$((i * n))") || break`,
          `    case "$r" in *'"received":'*) ;; *) break ;; esac`,
          '    i=$((i + 1))',
          '  done',
          `  printf '%s\\n' "$r"`,
          `  case "$r" in *'"written":{'*) ;; *'"written":null'*) echo "Not in place: $f got shorter while it was sent. ` +
            `Ask for a new link with its size and sha256." >&2; false ;; *) ${notTaken} ;; esac`,
          'fi',
        ];
  const command = [`sh -s -- FILE <<'WPL7'`, ...script, 'WPL7'].join('\n');
  let host = '';
  try {
    host = new URL(link.url).host;
  } catch {
    // A panel with no address of its own hands out a bare path.
  }
  return {
    status: 201,
    site,
    path,
    sizeBytes: size,
    expiresAt: new Date(link.expiresAt).toISOString(),
    command,
    next:
      "Run it in your shell with FILE replaced by the path of the file in single quotes, a ' inside it written as " +
      "'\\''. It prints the panel's answer, and exits 0 only once the file is in place. If curl cannot reach " +
      (host || 'the panel') +
      ", your sandbox's network settings may not allow it: ask the user to allow that address. Until then, text goes " +
      'through wpl7_write_site_file, and a small binary file as contentBase64.',
  };
}

// ------------------------------------------------------------------ answers

interface JobDetail {
  job: {
    id: number;
    type: string;
    status: string;
    siteSlug: string | null;
    summary: string | null;
    error: string | null;
    result: Record<string, unknown> | null;
    createdBy: string | null;
    createdAt: number;
    startedAt: number | null;
    finishedAt: number | null;
  };
  logs: { seq: number; ts: number; level: string; message: string }[];
  lastSeq: number;
  logsWithheld?: boolean;
}

/** A job as a wait answers with it: the outcome first, then as much of the newest log as fits. */
function jobAnswer(detail: JobDetail): Record<string, unknown> {
  const { job } = detail;
  const lines = detail.logs.map((l) => (l.level === 'info' ? l.message : `[${l.level}] ${l.message}`));
  let omitted = 0;
  let size = lines.reduce((n, l) => n + l.length + 4, 0);
  while (size > LOG_BUDGET && omitted < lines.length) size -= lines[omitted++]!.length + 4;
  return {
    done: FINISHED.has(job.status),
    status: job.status,
    job: {
      id: job.id,
      type: job.type,
      site: job.siteSlug,
      summary: job.summary,
      startedBy: job.createdBy,
      error: job.error,
      result: job.result,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
    },
    log: lines.slice(omitted),
    ...(omitted > 0 ? { logsOmitted: omitted } : {}),
    lastSeq: detail.lastSeq,
    ...(detail.logsWithheld ? { logsWithheld: "A command's output is not shown at Read only access" } : {}),
  };
}

/**
 * A file's lines, or - for anything that is not UTF-8 text - what it is instead.
 *
 * The text always arrives whole: never clipped by the answer's budget (mcp/shape.ts), and with
 * `endLine` saying exactly how far it goes. An app edits this text and saves it back with the
 * etag, which the file still matches - so text cut short in the answer would be a file cut short
 * on the disk.
 */
function fileAnswer(site: string, path: string, a: ApiAnswer, startLine: number, maxLines: number): Record<string, unknown> {
  const etag = String(a.headers.etag ?? '').replace(/"/g, '');
  const bytes = a.raw;
  // No etag with an answer that shows no text: an etag is what lets wpl7_write_site_file replace
  // a file, and replacing one nobody has read is the blind overwrite that tool refuses.
  const unread = { site, path, sizeBytes: bytes.length };
  const base = { ...unread, etag };
  if (bytes.subarray(0, 8192).includes(0)) {
    return { ...unread, binary: true, note: 'A binary file; its bytes are not shown. To replace it, upload the new one with wpl7_upload_site_file and overwrite: true' };
  }
  let decoded: string;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { ...unread, binary: true, note: 'Not UTF-8 text; its bytes are not shown' };
  }
  const crlf = /\r\n/.test(decoded) && !/(^|[^\r])\n/.test(decoded);
  // The decoder drops a byte-order mark, and a save writes none: in front of <?php it is the
  // classic "headers already sent", so losing it is the fix more often than the damage.
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const lines = decoded.split(/\r?\n/);
  const from = Math.min(startLine - 1, lines.length);
  const envelope = (picked: string[]) => {
    const end = from + picked.length;
    return {
      ...base,
      totalLines: lines.length,
      startLine: from + 1,
      endLine: end,
      ...(crlf ? { crlf: true } : {}),
      ...(bom ? { bom: 'The file starts with a byte-order mark; text leaves it out, and a save does not write it back' } : {}),
      text: picked.join('\n'),
      ...(end < lines.length ? { more: `Lines ${end + 1}-${lines.length} not shown; call again with startLine ${end + 1}` } : {}),
    };
  };
  // What the rest of the answer costs, then as many whole lines as fit beside it - counted as
  // JSON, where every quote and backslash takes two characters and every line break two more.
  const room = ANSWER_BUDGET - JSON.stringify(envelope([])).length - 200;
  const picked: string[] = [];
  let size = 0;
  for (const line of lines.slice(from, from + maxLines)) {
    const cost = JSON.stringify(line).length;
    if (size + cost > room) break;
    picked.push(line);
    size += cost;
  }
  if (picked.length === 0 && from < lines.length) {
    return {
      ...unread,
      totalLines: lines.length,
      startLine: from + 1,
      text: null,
      tooLong: `Line ${from + 1} alone is longer than one answer can carry, so this file cannot be read or edited here`,
    };
  }
  return envelope(picked);
}
