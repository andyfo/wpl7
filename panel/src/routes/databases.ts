// @docs databases/overview, sites/database, sites/database-structure
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from '@fastify/type-provider-zod';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  DB_LIMITS,
  dbAlterBody,
  dbCreateBody,
  dbCreateTableBody,
  dbPreviewQuery,
  dbImportBody,
  dbParams,
  dbRowDeleteBody,
  dbRowFilters,
  dbRowInsertBody,
  dbRowKey,
  dbRowQuery,
  dbRowUpdateBody,
  dbRowsQuery,
  dbSqlBody,
  dbTableParams,
  dbUploadParams,
  dbUploadQuery,
  unusedDbParams,
} from '../../shared/databases.js';
import { siteSlugParam } from '../../shared/schemas.js';
import type { DbDdlPreviewDto } from '../../shared/types.js';
import { serverDatabases, type SiteRow } from '../db/schema.js';
import { AppError, badRequest, conflict, forbidden, notFound, tooManyRequests } from '../lib/errors.js';
import { actorName, audit as auditLog } from '../lib/audit.js';
import { attachmentDisposition } from '../lib/contentDisposition.js';
import { jobToDto, viewerOf } from '../lib/dto.js';
import { alterTableSql, createTableSql, describeChanges, dropTableSql, truncateTableSql } from '../lib/sqlDdl.js';
import { tsStamp } from '../services/backup.js';
import type { DbBrowserPort, DbTarget, DdlAttempt } from '../services/dbBrowser.js';
import { ConnectDbBrowser } from '../services/connectDb.js';
import { clearAfterChange } from '../services/siteCaches.js';
import { hasDatabase, isExternal, noDatabase } from '../lib/siteKind.js';
import type { AppDeps } from './deps.js';

/**
 * A site's databases, and every server's: what they hold (the browser), what they are called and
 * how big they are, their login, and the jobs that add, drop, refill or re-key them.
 *
 * The browser's queries run as the site's own database user (services/dbBrowser.ts), so what a
 * request can reach is held by MariaDB, not by these routes alone: they add which database of the
 * site's is meant, and that nothing changes one while a job is replacing it.
 */

const slugParams = z.object({ slug: siteSlugParam });

/**
 * The one kind of job a change made in the browser may run beside: a backup reads the database
 * and replaces nothing. A restore, an import or a move replaces it whole, and a row written
 * meanwhile would vanish without a word.
 */
const DB_SAFE_JOBS = new Set(['backup.create']);

/** Request bodies held in memory at once, across every upload chunk. */
const MAX_INFLIGHT_BYTES = 64 * 1024 * 1024;

/** JSON bodies that carry a row's values or a block of SQL: larger than the panel's usual 1 MiB. */
const BIG_JSON = 20 * 1024 * 1024;

/** A single SELECT and the like: someone reading a site through the SQL box doesn't empty its cache. */
function sqlOnlyReads(sql: string): boolean {
  const statement = sql.trim().replace(/;\s*$/, '');
  return /^(?:select|show|describe|desc|explain)\b/i.test(statement) && !statement.includes(';') && !/\binto\s+(?:out|dump)file\b/i.test(statement);
}

export async function registerDatabaseRoutes(app: FastifyInstance, deps: AppDeps): Promise<void> {
  // Its own scope: the raw-body parser below is for the upload chunks alone (as in routes/files.ts).
  await app.register(async (scope) => {
    scope.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload));
    registerRoutes(scope, deps);
  });
}

function registerRoutes(app: FastifyInstance, deps: AppDeps): void {
  const r = app.withTypeProvider<ZodTypeProvider>();
  let inflightBytes = 0;

  /** A hosted site, whatever its state: reading what it has is always fine. */
  const siteOf = (slug: string): SiteRow => deps.sites.bySlug(slug);

  /** A site that exists in full: not one being created or deleted, whose database may not be there. */
  const usableSite = (slug: string): SiteRow => {
    const site = siteOf(slug);
    if (site.status === 'provisioning' || site.status === 'deleting') {
      throw conflict(`Site "${site.slug}" is ${site.status}; its databases are not available`);
    }
    return site;
  };

  /**
   * A site whose database can be browsed: a hosted one that exists in full, or one hosted elsewhere
   * whose WPL7 Connect is connected. A site hosted elsewhere is browsed and changed through it
   * (services/connectDb.ts); its database's name, user and password are its own, never the panel's.
   */
  const browsable = (slug: string): SiteRow => {
    const site = deps.sites.bySlug(slug, { kinds: 'any' });
    if (!isExternal(site)) return usableSite(slug);
    if (site.status !== 'connected') throw conflict(`"${site.slug}" is disconnected. Reconnect it from its Settings tab.`);
    return site;
  };

  /** A usable site that has a database of its own: a PHP site may have none, and then nothing here applies. */
  const withDatabase = (slug: string): SiteRow => {
    const site = usableSite(slug);
    if (!hasDatabase(site)) throw noDatabase(site.slug);
    return site;
  };

  const browser = (site: SiteRow): DbBrowserPort =>
    isExternal(site) ? new ConnectDbBrowser(deps.connections, site) : deps.servers.handleFor(site.serverId).dbBrowser;

  /** Which of the site's databases a request means, as whom. */
  const targetOf = (site: SiteRow, database: string): Promise<DbTarget> | DbTarget =>
    isExternal(site) ? new ConnectDbBrowser(deps.connections, site).target(database) : deps.databases.targetFor(site, database);

  /** A site hosted elsewhere: the one database WordPress uses there, as WPL7 Connect describes it. */
  const externalInfo = async (site: SiteRow, req: FastifyRequest) => {
    let info: Awaited<ReturnType<ConnectDbBrowser['info']>> | null = null;
    let problem: string | null = null;
    if (site.status !== 'connected') problem = 'The site is disconnected. Reconnect it from its Settings tab.';
    else {
      try {
        info = await new ConnectDbBrowser(deps.connections, site).info(true);
        problem = info.problem;
      } catch (err) {
        problem = err instanceof AppError ? err.message : 'The panel could not reach the site.';
        if (!(err instanceof AppError)) req.log.warn(`database info of "${site.slug}" failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const name = info?.name ?? null;
    return {
      name,
      user: null,
      host: '',
      port: 0,
      tablePrefix: info?.prefix ?? site.tablePrefix,
      databases: name ? [{ name, kind: 'site' as const, size: null, missing: false, createdAt: null }] : [],
      serverName: '',
      scannedAt: null,
      scanError: null,
      adminer: 'Adminer opens databases of sites the panel hosts.',
      external: { server: info?.server ?? null, problem },
    };
  };

  /** A change, with the site held (JobWorker.holdSite): refused while a job but a backup has it, and no job starts meanwhile. */
  const changing = async <T>(site: SiteRow, work: () => Promise<T>, changesPages = true): Promise<T> => {
    const release = deps.worker.holdSite(site, DB_SAFE_JOBS);
    try {
      return await work();
    } finally {
      release();
      // What visitors see comes out of this database, and a change can land even if the answer failed.
      if (changesPages) await clearAfterChange(deps, site);
    }
  };

  const audit = (req: FastifyRequest, site: SiteRow, op: string, fields: Record<string, unknown>): void =>
    auditLog(req, 'database', site.slug, op, fields);

  const accepted = (reply: FastifyReply, req: FastifyRequest, job: Parameters<typeof jobToDto>[0]) =>
    reply.status(202).header('location', `/api/jobs/${job.id}`).send({ job: jobToDto(job, viewerOf(req)) });

  /** JSON a query value carries (a filter list, a row's key), checked against its schema. */
  const parseJson = <T>(raw: string | undefined, schema: z.ZodType<T>, what: string, fallback: T): T => {
    if (raw === undefined || raw === '') return fallback;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw badRequest(`${what} is not JSON`);
    }
    const checked = schema.safeParse(parsed);
    if (!checked.success) throw badRequest(`${what}: ${checked.error.issues[0]?.message ?? 'not valid'}`);
    return checked.data;
  };

  /**
   * A dump is served from the panel's own origin, and dev sites share the panel's registrable
   * domain: the strict session cookie still goes along with what their pages start. Only the
   * panel's own pages, or an address the operator typed, download one (as in routes/files.ts).
   */
  const refuseForeignReads = (req: FastifyRequest): void => {
    if (req.authVia !== 'session') return;
    const from = req.headers['sec-fetch-site'];
    if (from !== undefined && from !== 'same-origin' && from !== 'none') {
      throw forbidden('A database can only be downloaded from the panel itself');
    }
  };

  // ------------------------------------------------------------------ every database

  r.get('/api/databases', async () => deps.databases.list());

  r.post('/api/databases/scan', async () => {
    await deps.databases.scanAll();
    return deps.databases.list();
  });

  r.delete('/api/databases/:serverId/:name', { schema: { params: unusedDbParams } }, async (req, reply) => {
    const { serverId, name } = req.params;
    if (!deps.servers.rowById(serverId)) throw notFound(`Server #${serverId} not found`);
    const claim = deps.databases.claimOf(serverId, name);
    if (claim) {
      throw conflict(
        claim.kind === 'moveCopy'
          ? `"${name}" is the old copy of ${claim.slug}, left by a move; finalize the move to drop it`
          : `"${name}" belongs to ${claim.slug}; delete it from the site instead`,
      );
    }
    const known = deps.db
      .select()
      .from(serverDatabases)
      .where(and(eq(serverDatabases.serverId, serverId), eq(serverDatabases.name, name)))
      .get();
    if (!known) throw notFound(`No database "${name}" was found on that server; refresh the list`);
    const job = deps.worker.enqueue('database.deleteUnused', { serverId, name }, undefined, { serverId });
    req.log.info({ database: { serverId, op: 'delete-unused', name } }, `database: delete unused "${name}"`);
    return accepted(reply, req, job);
  });

  // ------------------------------------------------------------------ a site's databases

  r.get('/api/sites/:slug/databases', { schema: { params: slugParams } }, async (req) => {
    const site = deps.sites.bySlug(req.params.slug, { kinds: 'any' });
    if (isExternal(site)) return externalInfo(site, req);
    return { ...deps.databases.siteInfo(site), adminer: deps.adminer.unavailable(), external: null };
  });

  // A link that hands over a database session is for a person in a browser: not an API key, not MCP.
  r.post('/api/sites/:slug/databases/:db/adminer', { schema: { params: dbParams } }, async (req) => {
    if (req.authVia !== 'session' || !req.user) throw forbidden('Only an admin signed in to the panel can open Adminer');
    const site = usableSite(req.params.slug);
    const { database } = deps.databases.targetFor(site, req.params.db);
    const off = deps.adminer.unavailable();
    if (off) throw conflict(off);
    const url = deps.adminer.open({ userId: req.user.id, panelSid: req.session.sessionId, siteId: site.id, database });
    audit(req, site, 'open in adminer', { db: database });
    return { url };
  });

  // The site's own database, for a PHP site made without one. As site.create makes it: wp_<slug>.
  r.post('/api/sites/:slug/database', { schema: { params: slugParams } }, async (req, reply) => {
    const site = usableSite(req.params.slug);
    if (hasDatabase(site)) throw conflict(`"${site.slug}" has a database already: ${site.dbName}`);
    const job = deps.worker.enqueue('database.create', { siteId: site.id, own: true, createdBy: actorName(req) }, site);
    audit(req, site, 'create own', {});
    return accepted(reply, req, job);
  });

  r.post('/api/sites/:slug/databases', { schema: { params: slugParams, body: dbCreateBody } }, async (req, reply) => {
    const site = usableSite(req.params.slug);
    // They log in as the site's own user, so there has to be one.
    if (!hasDatabase(site)) throw conflict(`"${site.slug}" has no database of its own yet. Create it first: the others share its user.`);
    const { name } = req.body;
    deps.databases.assertNameFree(name);
    const onServer = deps.db
      .select()
      .from(serverDatabases)
      .where(and(eq(serverDatabases.serverId, site.serverId), eq(serverDatabases.name, name)))
      .get();
    if (onServer) throw conflict(`A database called "${name}" is already on the site's server; pick another name`);
    const job = deps.worker.enqueue('database.create', { siteId: site.id, name, createdBy: actorName(req) }, site);
    audit(req, site, 'add', { name });
    return accepted(reply, req, job);
  });

  r.delete('/api/sites/:slug/databases/:db', { schema: { params: dbParams } }, async (req, reply) => {
    const site = usableSite(req.params.slug);
    if (req.params.db === site.dbName) throw conflict("The site's own database goes only with the site");
    if (!deps.databases.extraNames(site.id).includes(req.params.db)) {
      throw notFound(`"${req.params.db}" is not one of this site's databases`);
    }
    const job = deps.worker.enqueue('database.delete', { siteId: site.id, name: req.params.db }, site);
    audit(req, site, 'delete', { name: req.params.db });
    return accepted(reply, req, job);
  });

  r.post('/api/sites/:slug/database-password/reveal', { schema: { params: slugParams } }, async (req) => {
    const site = siteOf(req.params.slug);
    if (!hasDatabase(site)) throw noDatabase(site.slug);
    audit(req, site, 'reveal-password', {});
    return { password: site.dbPassword };
  });

  r.post('/api/sites/:slug/database-password', { schema: { params: slugParams } }, async (req, reply) => {
    const site = withDatabase(req.params.slug);
    const job = deps.worker.enqueue('database.password', { siteId: site.id }, site);
    audit(req, site, 'change-password', {});
    return accepted(reply, req, job);
  });

  // ------------------------------------------------------------------ export and import

  r.get('/api/sites/:slug/databases/:db/export', { schema: { params: dbParams } }, async (req, reply) => {
    refuseForeignReads(req);
    const site = usableSite(req.params.slug);
    const { database } = deps.databases.targetFor(site, req.params.db);
    const server = deps.servers.handleFor(site.serverId);
    const gzip = zlib.createGzip();
    // A reader that went away errors the stream, which is what stops the dump on the server:
    // a stream merely closed would leave a remote mariadb-dump stalled until its deadline.
    reply.raw.on('close', () => {
      if (!reply.raw.writableFinished) gzip.destroy(new Error('The download was cancelled'));
    });
    server.dbAdmin.dumpToStream(database, gzip).then(
      () => {
        if (!gzip.writableEnded) gzip.end();
      },
      (err: unknown) => {
        req.log.warn(`Export of ${database} failed: ${err instanceof Error ? err.message : String(err)}`);
        gzip.destroy(err instanceof Error ? err : new Error(String(err)));
      },
    );
    audit(req, site, 'export', { db: database });
    const stamp = tsStamp(new Date()).slice(0, 13); // YYYYMMDD-HHMM, UTC
    return reply
      .header('content-type', 'application/gzip')
      .header('content-disposition', attachmentDisposition(`${database}-${stamp}.sql.gz`))
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'no-store')
      .send(gzip);
  });

  r.put(
    '/api/sites/:slug/database-uploads/:id',
    {
      schema: { params: dbUploadParams, querystring: dbUploadQuery },
      config: { rateLimit: { max: 1200, timeWindow: 60_000 } },
    },
    async (req) => {
      const site = withDatabase(req.params.slug);
      const { offset, size } = req.query;
      const server = deps.servers.handleFor(site.serverId);
      const file = deps.databases.uploadPath(site, req.params.id);
      deps.databases.assertUploadFree(req.params.id);
      const { body, release } = await readBody(req, DB_LIMITS.chunkBytes);
      try {
        if (offset + body.length > size) throw badRequest('The chunk goes past the size given');
        if (offset === 0) {
          const dir = deps.databases.uploadDir(site);
          await server.files.mkdirp(dir, { mode: 0o700 });
          const disk = await server.files.statvfs(dir).catch(() => null);
          // The dump, and room for the database it becomes: at least as much again.
          if (disk && disk.freeBytes < size * 3) {
            throw new AppError(
              'conflict',
              507,
              `Not enough free disk on the site's server: ${Math.round(disk.freeBytes / 1e6)} MB free, about ${Math.round((size * 3) / 1e6)} MB needed`,
            );
          }
          await server.files.writeFile(file, body, { mode: 0o600 });
        } else {
          const have = (await server.files.stat(file))?.sizeBytes ?? 0;
          if (have !== offset) throw conflict(`The upload has ${have} bytes; send the chunk from there`, { received: have });
          await server.files.appendFile(file, body);
        }
        const received = offset + body.length;
        return { received, complete: received === size };
      } finally {
        release();
      }
    },
  );

  r.delete('/api/sites/:slug/database-uploads/:id', { schema: { params: dbUploadParams } }, async (req, reply) => {
    const site = siteOf(req.params.slug);
    deps.databases.assertUploadFree(req.params.id);
    await deps.servers.handleFor(site.serverId).files.rm(deps.databases.uploadPath(site, req.params.id));
    return reply.status(204).send();
  });

  r.post('/api/sites/:slug/databases/:db/import', { schema: { params: dbParams, body: dbImportBody } }, async (req, reply) => {
    const site = usableSite(req.params.slug);
    const { database } = deps.databases.targetFor(site, req.params.db);
    const file = deps.databases.uploadPath(site, req.body.uploadId);
    if (!(await deps.servers.handleFor(site.serverId).files.stat(file))) {
      throw notFound('That upload is not on the server; upload the file again');
    }
    const job = deps.worker.enqueue(
      'database.import',
      { siteId: site.id, database, uploadId: req.body.uploadId, empty: req.body.empty, backupFirst: req.body.backupFirst },
      site,
    );
    audit(req, site, 'import', { db: database, empty: req.body.empty, backupFirst: req.body.backupFirst });
    return accepted(reply, req, job);
  });

  // ------------------------------------------------------------------ the browser

  r.get('/api/sites/:slug/databases/:db/tables', { schema: { params: dbParams } }, async (req) => {
    const site = browsable(req.params.slug);
    return { items: await browser(site).tables(await targetOf(site, req.params.db)) };
  });

  r.get('/api/sites/:slug/databases/:db/tables/:table', { schema: { params: dbTableParams } }, async (req) => {
    const site = browsable(req.params.slug);
    return browser(site).structure(await targetOf(site, req.params.db), req.params.table);
  });

  r.get(
    '/api/sites/:slug/databases/:db/tables/:table/rows',
    { schema: { params: dbTableParams, querystring: dbRowsQuery } },
    async (req) => {
      const site = browsable(req.params.slug);
      const q = req.query;
      return browser(site).rows(await targetOf(site, req.params.db), req.params.table, {
        offset: q.offset,
        limit: q.limit,
        sort: q.sort,
        dir: q.dir,
        filters: parseJson(q.filters, dbRowFilters, 'filters', []),
        match: q.match,
      });
    },
  );

  r.get(
    '/api/sites/:slug/databases/:db/tables/:table/row',
    { schema: { params: dbTableParams, querystring: dbRowQuery } },
    async (req) => {
      const site = browsable(req.params.slug);
      const key = parseJson(req.query.key, dbRowKey, 'key', {});
      const row = await browser(site).row(await targetOf(site, req.params.db), req.params.table, key);
      if (!row) throw notFound('That row is no longer there: it was changed or deleted since it was read');
      return row;
    },
  );

  r.post(
    '/api/sites/:slug/databases/:db/tables/:table/rows',
    { schema: { params: dbTableParams, body: dbRowInsertBody }, bodyLimit: BIG_JSON },
    async (req) => {
      const site = browsable(req.params.slug);
      const target = await targetOf(site, req.params.db);
      return changing(site, async () => {
        const res = await browser(site).insert(target, req.params.table, req.body.values);
        audit(req, site, 'insert-row', { db: target.database, table: req.params.table, columns: Object.keys(req.body.values) });
        return res;
      });
    },
  );

  r.patch(
    '/api/sites/:slug/databases/:db/tables/:table/rows',
    { schema: { params: dbTableParams, body: dbRowUpdateBody }, bodyLimit: BIG_JSON },
    async (req) => {
      const site = browsable(req.params.slug);
      const target = await targetOf(site, req.params.db);
      return changing(site, async () => {
        const res = await browser(site).update(target, req.params.table, req.body.key, req.body.values);
        audit(req, site, 'update-row', {
          db: target.database,
          table: req.params.table,
          key: req.body.key,
          columns: Object.keys(req.body.values),
        });
        return res;
      });
    },
  );

  r.post(
    '/api/sites/:slug/databases/:db/tables/:table/rows/delete',
    { schema: { params: dbTableParams, body: dbRowDeleteBody } },
    async (req) => {
      const site = browsable(req.params.slug);
      const target = await targetOf(site, req.params.db);
      return changing(site, async () => {
        let res: Awaited<ReturnType<ReturnType<typeof browser>['remove']>>;
        try {
          res = await browser(site).remove(target, req.params.table, req.body.keys);
        } catch (err) {
          // A table without transactions kept some of the rows deleted before an error: they are gone,
          // and the log says who deleted how many.
          const deleted = (err as { details?: { deleted?: unknown } }).details?.deleted;
          if (typeof deleted === 'number' && deleted > 0) {
            audit(req, site, 'delete-rows', { db: target.database, table: req.params.table, rows: deleted, of: req.body.keys.length });
          }
          throw err;
        }
        audit(req, site, 'delete-rows', { db: target.database, table: req.params.table, rows: req.body.keys.length });
        return res;
      });
    },
  );

  r.post(
    '/api/sites/:slug/databases/:db/query',
    { schema: { params: dbParams, body: dbSqlBody }, bodyLimit: BIG_JSON },
    async (req) => {
      const site = browsable(req.params.slug);
      const target = await targetOf(site, req.params.db);
      return changing(
        site,
        async () => {
          // The SQL itself is not logged: it may carry anything, a password included.
          audit(req, site, 'sql', { db: target.database, chars: req.body.sql.length });
          return browser(site).run(target, req.body.sql);
        },
        !sqlOnlyReads(req.body.sql),
      );
    },
  );

  // ------------------------------------------------------------------ table structure

  /**
   * A structure change, built and checked here against the table as it is (lib/sqlDdl.ts): its SQL
   * for a preview, or a job that runs it. A job, because an ALTER on a big table outlives a request.
   */
  const structureChange = async (
    req: FastifyRequest,
    reply: FastifyReply,
    site: SiteRow,
    target: DbTarget,
    statements: string[],
    summary: string,
    preview: boolean,
    attempt?: DdlAttempt,
  ) => {
    for (const sql of statements) {
      if (sql.length > DB_LIMITS.ddlChars) {
        throw badRequest(`That makes a statement of ${sql.length.toLocaleString('en')} characters; a change takes at most ${DB_LIMITS.ddlChars.toLocaleString('en')}`);
      }
    }
    if (attempt) await browser(site).tryDdl(target, attempt);
    if (preview) return reply.send({ statements } satisfies DbDdlPreviewDto);
    const { database } = target;
    const job = deps.worker.enqueue('database.alter', { siteId: site.id, database, summary, statements }, site);
    audit(req, site, 'structure', { db: database, summary });
    return accepted(reply, req, job);
  };

  /** A temporary copy cannot tell whether a table's new name is taken: the list of tables can. */
  const nameFree = async (site: SiteRow, target: DbTarget, name: string) => {
    if ((await browser(site).tables(target)).some((t) => t.name === name)) throw badRequest(`There is a table called "${name}" already`);
  };

  r.post(
    '/api/sites/:slug/databases/:db/tables/:table/alter',
    { schema: { params: dbTableParams, body: dbAlterBody }, bodyLimit: BIG_JSON },
    async (req, reply) => {
      const site = browsable(req.params.slug);
      const target = await targetOf(site, req.params.db);
      const structure = await browser(site).structure(target, req.params.table);
      const sql = alterTableSql(structure, req.body.changes);
      const renamed = req.body.changes.find((c) => c.op === 'rename');
      if (renamed) await nameFree(site, target, renamed.name);
      // Tried without what a temporary table cannot take: foreign keys, and a new name.
      const tried = req.body.changes.filter((c) => c.op !== 'addForeignKey' && c.op !== 'dropForeignKey' && c.op !== 'rename');
      const attempt: DdlAttempt | undefined =
        tried.length > 0 ? { table: structure.table, copyOf: structure.table, statement: (tmp) => alterTableSql({ ...structure, table: tmp }, tried) } : undefined;
      return structureChange(req, reply, site, target, [sql], describeChanges(structure.table, req.body.changes), req.body.preview, attempt);
    },
  );

  r.post(
    '/api/sites/:slug/databases/:db/tables',
    { schema: { params: dbParams, body: dbCreateTableBody }, bodyLimit: BIG_JSON },
    async (req, reply) => {
      const site = browsable(req.params.slug);
      const target = await targetOf(site, req.params.db);
      const sql = createTableSql(req.body);
      await nameFree(site, target, req.body.name);
      return structureChange(req, reply, site, target, [sql], `Create table ${req.body.name}`, req.body.preview, {
        table: req.body.name,
        statement: (tmp) => createTableSql({ ...req.body, name: tmp }, { temporary: true }),
      });
    },
  );

  r.delete(
    '/api/sites/:slug/databases/:db/tables/:table',
    { schema: { params: dbTableParams, querystring: dbPreviewQuery } },
    async (req, reply) => {
      const site = browsable(req.params.slug);
      const target = await targetOf(site, req.params.db);
      const structure = await browser(site).structure(target, req.params.table);
      const summary = `Drop ${structure.type === 'view' ? 'view' : 'table'} ${structure.table}`;
      return structureChange(req, reply, site, target, [dropTableSql(structure)], summary, req.query.preview === 'true');
    },
  );

  r.post(
    '/api/sites/:slug/databases/:db/tables/:table/truncate',
    { schema: { params: dbTableParams, querystring: dbPreviewQuery } },
    async (req, reply) => {
      const site = browsable(req.params.slug);
      const target = await targetOf(site, req.params.db);
      const structure = await browser(site).structure(target, req.params.table);
      const sql = truncateTableSql(structure);
      return structureChange(req, reply, site, target, [sql], `Empty table ${structure.table}`, req.query.preview === 'true');
    },
  );

  // ------------------------------------------------------------------ bodies

  /** An upload chunk's body, whole, once the caller is known (as routes/files.ts reads its own). */
  async function readBody(req: FastifyRequest, max: number): Promise<{ body: Buffer; release: () => void }> {
    const encoding = req.headers['content-encoding'];
    if (encoding && encoding !== 'identity') {
      throw new AppError('validation_error', 415, 'Send the chunk as it is (no Content-Encoding)');
    }
    const length = Number(req.headers['content-length']);
    if (!Number.isSafeInteger(length) || length < 1) {
      throw new AppError('validation_error', 411, 'Send a Content-Length: the size has to be known up front');
    }
    if (length > max) throw new AppError('validation_error', 413, `Too large: at most ${max} bytes per chunk`);
    if (!(req.body instanceof Readable)) throw new AppError('validation_error', 415, 'Send the chunk as application/octet-stream');
    if (inflightBytes + length > MAX_INFLIGHT_BYTES) {
      throw tooManyRequests('The panel is receiving too much at once; retry in a moment');
    }
    inflightBytes += length;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      inflightBytes -= length;
    };
    try {
      const chunks: Buffer[] = [];
      let got = 0;
      for await (const chunk of req.body as Readable) {
        got += (chunk as Buffer).length;
        if (got > length) throw badRequest('The body is longer than its Content-Length');
        chunks.push(chunk as Buffer);
      }
      if (got !== length) throw badRequest('The body is shorter than its Content-Length');
      return { body: Buffer.concat(chunks, length), release };
    } catch (err) {
      release();
      throw err;
    }
  }
}
