// @docs sites/database, sites/external
import { DB_LIMITS, type DbRowKey } from '../../shared/databases.js';
import type { DbCell, DbQueryDto, DbQueryResultDto, DbRowDto, DbRowsPageDto, DbTableDto, DbTableStructureDto, DbWriteResultDto } from '../../shared/types.js';
import type { SiteRow } from '../db/schema.js';
import { AppError, badGateway, badRequest, conflict, notFound, timedOut } from '../lib/errors.js';
import { buildKeyCondition, buildWhere, formatSql, quoteIdent, splitStatements, type SqlValue } from '../lib/sqlText.js';
import { compareVersions } from '../lib/wpVersions.js';
import { ConnectRefusal, newOp, type ConnectClient, type DbInfo, type DbQueryCell, type DbQueryResult } from './connectClient.js';
import { CONNECT_FILES_VERSION, clientFor } from './connectFiles.js';
import type { ConnectionsService } from './connections.js';
import {
  CutValue,
  ROW_CHARS,
  TABLE_META_SQL,
  fieldKindOf,
  fieldTypeOf,
  parseTableMeta,
  pickColumns,
  publicColumn,
  requireKey,
  toCell,
  writable,
  type DbBrowserPort,
  type DbTarget,
  type DdlAttempt,
  type DbValues,
  type ExecuteOpts,
  type RowsQuery,
  type TableMeta,
} from './dbBrowser.js';
import { PluginSourceError } from './pluginClient.js';

/**
 * The database browser on a site hosted elsewhere: the same SQL the panel sends to a database it
 * hosts (services/dbBrowser.ts), run by WPL7 Connect on the site, on a connection of its own made
 * with WordPress's settings (docs/internal/connect-protocol.md, Database). Its rights are the
 * site's database user's; the browser shows the site's database, and what its SQL reaches is what
 * that user may.
 *
 * Values go into the SQL as mysql2 puts them into a query it sends with values: escaped, never
 * pasted. The plugin's connection is utf8mb4 with NO_BACKSLASH_ESCAPES taken out of its sql_mode,
 * which is what that escaping relies on. A batch runs on one connection: what has to share a
 * session (a transaction, a temporary table, the SQL editor's statements) goes in one. A batch that
 * may change something carries an op, so a request sent again never runs it twice.
 */
export class ConnectDbBrowser implements DbBrowserPort {
  constructor(
    private readonly connections: ConnectionsService,
    private readonly site: SiteRow,
    /** How long a row's change may take, its wait for the row included: the browser's limit (DB_LIMITS.browseSeconds). */
    private readonly writeSeconds: number = DB_LIMITS.browseSeconds,
  ) {}

  private requireVersion(): void {
    const version = this.connections.forSite(this.site).pluginVersion;
    if (version && compareVersions(version, CONNECT_FILES_VERSION) < 0) {
      throw conflict(`WPL7 Connect ${version} on the site has no file or database access: update it to ${CONNECT_FILES_VERSION} or later`);
    }
  }

  private async withClient<T>(work: (c: ConnectClient) => Promise<T>): Promise<T> {
    this.requireVersion();
    const client = clientFor(this.connections, this.site);
    try {
      const out = await work(client);
      this.connections.remember(this.site, client);
      return out;
    } catch (err) {
      if (err instanceof ConnectRefusal) {
        this.connections.remember(this.site, client);
        // wp-config.php may name another database now: asked again, not taken from a minute ago.
        if (err.code === 'database') infoBySite.delete(this.site.id);
        throw refusalOf(err);
      }
      if (err instanceof PluginSourceError) {
        this.connections.remember(this.site, client, { ok: false, error: err.message });
        if (err.code === 'not_found' && err.details?.detail === 'action') {
          throw conflict(`WPL7 Connect on the site is too old for this: update it to ${CONNECT_FILES_VERSION} or later`);
        }
        throw badGateway(err.message);
      }
      throw err;
    } finally {
      client.close();
    }
  }

  /**
   * What the site's database is: its name, server and prefix, or why it cannot be reached. Kept a
   * minute: the tab asks for it with every database name it checks.
   */
  async info(fresh = false): Promise<DbInfo> {
    const kept = infoBySite.get(this.site.id);
    if (!fresh && kept && Date.now() - kept.at < INFO_TTL_MS) return kept.info;
    const info = await this.withClient((c) => c.dbInfo());
    infoBySite.set(this.site.id, { info, at: Date.now() });
    return info;
  }

  /** Which database a request names: the site's own, the one WordPress uses; nothing else is browsed here. */
  async target(database: string): Promise<DbTarget> {
    const info = await this.info();
    if (info.problem || !info.name) throw conflict(info.problem ?? "The site did not say which database it uses");
    if (database !== info.name) throw notFound(`"${database}" is not this site's database`);
    return { database, user: '', password: '' };
  }

  /**
   * The panel's own reads: statements with their values in, in one batch on one connection of the
   * site's, to `database` - the site runs nothing when its connection is on another one by now.
   * What changes something goes through writes().
   */
  private batch(
    database: string,
    statements: { sql: string; values?: SqlValue[] }[],
    opts: { maxRows?: number } = {},
  ): Promise<DbQueryResult[]> {
    const texts = statements.map((s) => (s.values && s.values.length > 0 ? formatSql(s.sql, s.values) : s.sql));
    fitsOneRequest(texts);
    return this.withClient(async (c) => (await c.dbQuery(texts, { database, timeS: DB_LIMITS.browseSeconds, ...opts })).results);
  }

  /**
   * The rows of every result, as mysql2 would hand them over: text, Buffers for bytes, null. Stops
   * at the first error. A result the site cut short (its memory) would look complete, so it is refused.
   */
  private sets(results: DbQueryResult[], expect: number, seconds = DB_LIMITS.browseSeconds): unknown[][][] {
    const out: unknown[][][] = [];
    for (const r of results) {
      if (r.kind === 'error') throw sqlError(r, seconds);
      if (r.kind === 'rows' && r.truncated) throw conflict("The site could not send this much at once: choose fewer rows per page");
      if (r.kind === 'rows') out.push(r.rows.map((row) => row.map(valueOf)));
      else out.push([]);
    }
    if (out.length < expect) throw badGateway('The site answered fewer results than it was asked for');
    return out;
  }

  /**
   * The table's description, as DbBrowserService reads it. Column checks are MariaDB's
   * (CHECK_CONSTRAINTS with TABLE_NAME and LEVEL); MySQL's table has neither, and checks no column
   * the way MariaDB does: there, that query is left out, as an empty result.
   */
  private async meta(database: string, table: string): Promise<TableMeta> {
    const mariadb = /^MariaDB\b/.test((await this.info()).server ?? '');
    const last = TABLE_META_SQL.length - 1;
    const queries = TABLE_META_SQL.map((sql, i) => (i === last && !mariadb ? { sql: 'SELECT NULL, NULL FROM DUAL WHERE FALSE' } : { sql, values: [table] }));
    const results = await this.batch(database, queries);
    // MariaDB before 10.5.10 has no LEVEL there, and before 10.2.22 no such table: no column checks, then.
    if (results.length === TABLE_META_SQL.length && results[last]!.kind === 'error') {
      results[last] = { kind: 'rows', columns: [], rows: [], truncated: false, ms: 0 };
    }
    const meta = parseTableMeta(table, this.sets(results, TABLE_META_SQL.length));
    return mariadb ? meta : { ...meta, columns: meta.columns.map(mysqlDefault) };
  }

  // ---------------------------------------------------------------- reading

  async tables(t: DbTarget): Promise<DbTableDto[]> {
    const results = await this.batch(t.database, [
      {
        sql: `SELECT TABLE_NAME, TABLE_TYPE, ENGINE, TABLE_ROWS, DATA_LENGTH + INDEX_LENGTH, TABLE_COLLATION, TABLE_COMMENT
         FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME`,
      },
    ], { maxRows: 5000 });
    const [rows = []] = this.sets(results, 1);
    return (rows as [string, string, string | null, string | null, string | null, string | null, string | null][]).map(
      ([name, type, engine, rowCount, bytes, collation, comment]) => {
        const view = type === 'VIEW';
        return {
          name: String(name),
          type: view ? ('view' as const) : ('table' as const),
          engine,
          rows: view || rowCount === null ? null : Number(rowCount),
          bytes: view || bytes === null ? null : Number(bytes),
          collation,
          comment: comment ?? '',
        };
      },
    );
  }

  async structure(t: DbTarget, table: string): Promise<DbTableStructureDto> {
    const meta = await this.meta(t.database, table);
    return {
      table: meta.table,
      type: meta.type,
      columns: meta.columns.map(publicColumn),
      indexes: meta.indexes,
      key: meta.key,
      rows: meta.rows,
      foreignKeys: meta.foreignKeys,
    };
  }

  async rows(t: DbTarget, table: string, q: RowsQuery): Promise<DbRowsPageDto> {
    const meta = await this.meta(t.database, table);
    const names = new Set(meta.columns.map((c) => c.name));
    const where = buildWhere(q.filters, names, {
      match: q.match,
      anyColumns: meta.columns.filter((c) => c.kind !== 'binary').map((c) => c.name),
    });
    if (q.sort !== undefined && !names.has(q.sort)) throw badRequest(`The table has no column "${q.sort}"`);
    // As DbBrowserService.rows: ties broken by the key, or by the short columns, so paging is stable.
    const dir = q.dir === 'desc' ? 'DESC' : 'ASC';
    const short = (c: TableMeta['columns'][number]) =>
      c.kind !== 'binary' && !((c.kind === 'text' || c.kind === 'json') && (c.maxLength === null || c.maxLength > 255));
    const tieBreak = (meta.key ?? meta.columns.filter(short).map((c) => c.name)).filter((c) => c !== q.sort);
    const order = q.sort
      ? `ORDER BY ${[q.sort, ...tieBreak].map((c) => `${quoteIdent(c)} ${dir}`).join(', ')}`
      : meta.key
        ? `ORDER BY ${meta.key.map(quoteIdent).join(', ')}`
        : '';
    const from = `FROM ${quoteIdent(meta.table)} ${where.sql} ${order}`.replace(/\s+/g, ' ').trim();
    const picked = pickColumns(meta.columns, DB_LIMITS.cellChars, 32);
    const results = await this.batch(t.database, [{ sql: `SELECT ${picked.sql} ${from} LIMIT ? OFFSET ?`, values: [...where.values, q.limit + 1, q.offset] }], {
      maxRows: q.limit + 1,
    });
    const [data = []] = this.sets(results, 1);
    return {
      columns: meta.columns.map(publicColumn),
      key: meta.key,
      rows: data.slice(0, q.limit).map((row) => picked.cells(row)),
      offset: q.offset,
      limit: q.limit,
      hasMore: data.length > q.limit,
      estimate: q.filters.length === 0 ? meta.rows : null,
      sql: formatSql(`SELECT * ${from} LIMIT ${q.limit} OFFSET ${q.offset}`, where.values),
    };
  }

  async row(t: DbTarget, table: string, key: DbRowKey): Promise<DbRowDto | null> {
    const meta = await this.meta(t.database, table);
    const keyColumns = requireKey(meta);
    const cond = buildKeyCondition(key, keyColumns);
    const long = meta.columns.filter((c) => (c.kind === 'text' || c.kind === 'json') && (c.maxLength === null || c.maxLength > DB_LIMITS.cellChars)).length;
    const fullChars = Math.max(DB_LIMITS.cellChars, Math.min(DB_LIMITS.fullValueBytes, Math.floor(ROW_CHARS / Math.max(1, long))));
    const picked = pickColumns(meta.columns, fullChars, 1024);
    const results = await this.batch(t.database, [{ sql: `SELECT ${picked.sql} FROM ${quoteIdent(meta.table)} WHERE ${cond.sql} LIMIT 1`, values: cond.values }], {
      maxRows: 1,
    });
    const [found = []] = this.sets(results, 1);
    if (!found[0]) return null;
    return { columns: meta.columns.map(publicColumn), key: meta.key, values: picked.cells(found[0]) };
  }

  // ---------------------------------------------------------------- writing

  async insert(t: DbTarget, table: string, values: DbValues): Promise<DbWriteResultDto> {
    const meta = await this.meta(t.database, table);
    const set = writable(meta, values);
    const sql =
      set.length === 0
        ? `INSERT INTO ${quoteIdent(meta.table)} () VALUES ()`
        : `INSERT INTO ${quoteIdent(meta.table)} (${set.map(([c]) => quoteIdent(c)).join(', ')}) VALUES (${set.map(() => '?').join(', ')})`;
    const [res] = await this.writes(t.database, [{ sql, values: set.map(([, v]) => v) }]);
    return { affected: res!.affected, insertId: res!.insert_id && res!.insert_id !== '0' ? res!.insert_id : null };
  }

  async update(t: DbTarget, table: string, key: DbRowKey, values: DbValues): Promise<DbWriteResultDto> {
    const meta = await this.meta(t.database, table);
    const keyColumns = requireKey(meta);
    const set = writable(meta, values);
    if (set.length === 0) throw badRequest('Nothing to change');
    const cond = buildKeyCondition(key, keyColumns);
    const [res] = await this.writes(t.database, [
      { sql: `UPDATE ${quoteIdent(meta.table)} SET ${set.map(([c]) => `${quoteIdent(c)} = ?`).join(', ')} WHERE ${cond.sql} LIMIT 1`, values: [...set.map(([, v]) => v), ...cond.values] },
    ]);
    // The site's connection counts the rows a statement found, as the panel's own do (CLIENT_FOUND_ROWS):
    // 0 means no row has that key any more, not "nothing changed".
    if (res!.affected === 0) throw notFound('That row is no longer there: it was changed or deleted since it was read');
    return { affected: res!.affected, insertId: null };
  }

  async remove(t: DbTarget, table: string, keys: DbRowKey[]): Promise<DbWriteResultDto> {
    const meta = await this.meta(t.database, table);
    const keyColumns = requireKey(meta);
    const statements = keys.map((k) => {
      const cond = buildKeyCondition(k, keyColumns);
      return { sql: `DELETE FROM ${quoteIdent(meta.table)} WHERE ${cond.sql} LIMIT 1`, values: cond.values };
    });
    // In one transaction, undone when one fails.
    const { done, error, rolledBack } = await this.tryWrites(t.database, statements, { transaction: true });
    if (!error) return { affected: done.reduce((n, r) => n + r.affected, 0), insertId: null };
    // A table without transactions (MyISAM) keeps the rows deleted before the error. One with them
    // has them back - whatever the ROLLBACK said of another table, which a trigger may have changed.
    const keeps = meta.engine ? !TRANSACTIONAL_ENGINE.test(meta.engine) : !rolledBack;
    const deleted = keeps ? done.reduce((n, r) => n + r.affected, 0) : 0;
    const details = { ...(error.details && typeof error.details === 'object' ? error.details : {}) };
    const reason = error.message.replace(/; nothing was changed\./, '.');
    if (deleted > 0) {
      throw new AppError(error.code, error.statusCode, `${deleted} of ${keys.length} rows were deleted before this error, and this table cannot undo that: ${reason}`, {
        ...details,
        deleted,
      });
    }
    if (!keeps && !rolledBack) {
      throw new AppError(error.code, error.statusCode, `No row was deleted, but a trigger changed another table, which cannot undo it: ${reason}`, details);
    }
    throw error;
  }

  /** Statements that change something (writes()): each one's `ok`, or the first error as the API's. */
  private async writes(database: string, statements: { sql: string; values?: SqlValue[] }[]): Promise<{ affected: number; insert_id: string }[]> {
    const { done, error } = await this.tryWrites(database, statements);
    if (error) throw error;
    return done;
  }

  /**
   * Statements that change something, in one batch with an op: what each one did up to the first
   * error, and that error as the API's. Watched as the SQL editor's are: a wait for a locked row ends
   * before the limit (writeSeconds), and the batch is stopped on the site at it - MySQL's own limit
   * bounds SELECT only. Stopped, the server undoes the statement it stopped; statements that stand
   * together (a delete of several rows) run in a transaction, which the plugin rolls back, and
   * `rolledBack` false says the ROLLBACK could not undo everything.
   */
  private async tryWrites(
    database: string,
    statements: { sql: string; values?: SqlValue[] }[],
    opts: { transaction?: boolean } = {},
  ): Promise<{ done: { affected: number; insert_id: string }[]; error: AppError | null; rolledBack: boolean }> {
    const texts = statements.map((s) => (s.values && s.values.length > 0 ? formatSql(s.sql, s.values) : s.sql));
    fitsOneRequest(texts);
    const { results, stopped, rolledBack } = await this.watched(
      database,
      texts,
      { timeS: this.writeSeconds, lockWaitS: Math.max(1, this.writeSeconds - 5), transaction: opts.transaction },
      { limitMs: this.writeSeconds * 1000 },
    );
    const done: { affected: number; insert_id: string }[] = [];
    for (const r of results) {
      if (r.kind === 'error') {
        const error =
          r.errno === 1205
            ? conflict('The row is in use (the site is working on it); nothing was changed. Try again in a moment.')
            : stopped === 'time' && r.errno === 1317
              ? timedOut(`The query ran longer than ${this.writeSeconds} seconds and was stopped`)
              : sqlError(r, this.writeSeconds);
        return { done, error, rolledBack };
      }
      done.push(r.kind === 'ok' ? { affected: Number(r.affected) || 0, insert_id: String(r.insert_id ?? '') } : { affected: 0, insert_id: '' });
    }
    if (done.length < statements.length) throw badGateway('The site answered fewer results than it was asked for');
    return { done, error: null, rolledBack };
  }

  // ---------------------------------------------------------------- SQL

  /**
   * The SQL editor's statements, in one batch on one connection: the session they share is theirs.
   * Always under an op, a SELECT too: one can call a function that changes things, and must not
   * run twice. They go to the site in one request, so their time is one limit for all of them
   * together (DB_LIMITS.sqlSeconds, a statement's limit where the panel hosts the site): past it,
   * the statement running then is stopped on the site, MySQL's writes too.
   */
  async run(t: DbTarget, sql: string): Promise<DbQueryDto> {
    const statements = splitStatements(sql);
    if (statements.length === 0) throw badRequest('There is no SQL to run, only comments');
    fitsOneRequest(statements);
    const started = Date.now();
    const { results: raw, stopped } = await this.watched(
      t.database,
      statements,
      { maxRows: DB_LIMITS.resultRows, maxCell: DB_LIMITS.cellChars * 4, timeS: DB_LIMITS.sqlSeconds },
      { limitMs: DB_LIMITS.sqlSeconds * 1000 },
    );
    const results: DbQueryResultDto[] = raw.map((r) => {
      if (r.kind === 'rows') {
        return {
          kind: 'rows' as const,
          columns: r.columns.map((col) => ({ name: col.name, type: fieldTypeOf(col.type, col.charset), kind: fieldKindOf(col.type, col.charset) })),
          rows: r.rows.map((row) => row.map((cell) => toCell(valueOf(cell)) as DbCell)),
          truncated: r.truncated,
          ms: r.ms,
        };
      }
      if (r.kind === 'ok') {
        return { kind: 'ok' as const, affected: r.affected, insertId: r.insert_id && r.insert_id !== '0' ? r.insert_id : null, info: r.info, warnings: r.warnings, ms: r.ms };
      }
      // A statement's own limit is the run's too: no statement passes it before the run does.
      const timeout = r.errno === 1969 || r.errno === 3024 || (stopped === 'time' && r.errno === 1317);
      return { kind: 'error' as const, message: timeout ? runStoppedAfter(DB_LIMITS.sqlSeconds) : r.message, code: codeOf(r.errno) };
    });
    return { results, ms: Date.now() - started };
  }

  /**
   * A batch that may change something, under an op of its own, watched: stopped on the site
   * (db_kill) when `canceled` says so, or once it runs past `limitMs` - MySQL's own limit bounds
   * only SELECT. `stopped` says whether either happened; what the statement did then is in its result.
   */
  private async watched(
    database: string,
    statements: string[],
    opts: { maxRows?: number; maxCell?: number; timeS: number; lockWaitS?: number; transaction?: boolean },
    watch: { limitMs: number; canceled?: () => boolean },
  ): Promise<{ results: DbQueryResult[]; stopped: 'time' | 'canceled' | null; rolledBack: boolean }> {
    const op = newOp();
    const started = Date.now();
    let stopped: 'time' | 'canceled' | null = null;
    let killing: Promise<unknown> | null = null;
    let tries = 0;
    const timer = setInterval(() => {
      if (!stopped) {
        if (watch.canceled?.()) stopped = 'canceled';
        else if (Date.now() - started > watch.limitMs) stopped = 'time';
      }
      // Asked again while the batch runs: it may not have reached its statement the first time.
      if (stopped && !killing && tries < 30) {
        tries++;
        killing = this.withClient((c) => c.dbKill(op))
          .catch(() => false)
          .finally(() => {
            killing = null;
          });
      }
    }, 1000);
    timer.unref?.();
    try {
      const { results, rolledBack } = await this.withClient((c) => c.dbQuery(statements, { ...opts, database, op }));
      return { results, stopped, rolledBack };
    } finally {
      clearInterval(timer);
      await killing;
    }
  }

  async tryDdl(t: DbTarget, attempt: DdlAttempt): Promise<boolean> {
    const temporary = `wpl7_try_${Math.random().toString(16).slice(2, 14)}`;
    const statements = [
      ...(attempt.copyOf ? [`CREATE TEMPORARY TABLE ${quoteIdent(temporary)} LIKE ${quoteIdent(attempt.copyOf)}`] : []),
      attempt.statement(temporary),
    ];
    let results: DbQueryResult[];
    try {
      // Temporary tables only, gone with the connection: nothing of the site's changes.
      results = await this.withClient(async (c) => (await c.dbQuery(['SET SESSION lock_wait_timeout = 5', ...statements], { database: t.database, timeS: 10 })).results);
    } catch {
      return false;
    }
    const at = results.findIndex((r) => r.kind === 'error');
    if (at === -1) return true;
    const failed = results[at] as Extract<DbQueryResult, { kind: 'error' }>;
    // The copy itself failing, a lock not had in time, or what a temporary table cannot have says nothing about the change.
    if (at === 0 || (attempt.copyOf && at === 1)) return false;
    if (failed.errno === 1205 || failed.errno === 1969 || failed.errno === 3024 || /temporary/i.test(failed.message)) return false;
    throw new AppError('validation_error', 400, `The database would refuse this: ${failed.message.split(temporary).join(attempt.table)}`, {
      code: codeOf(failed.errno),
    });
  }

  async lockHolder(): Promise<number | null> {
    return null;
  }

  /**
   * A structure change, for a job: at most 15 minutes (EXTERNAL_DDL_SECONDS), a short wait for the
   * table's lock, and stopped on the site when the job is canceled or runs past that, on MySQL too.
   */
  async execute(t: DbTarget, sql: string, opts: ExecuteOpts): Promise<DbWriteResultDto> {
    const timeS = Math.max(30, Math.min(EXTERNAL_DDL_SECONDS, Math.floor((opts.killAfterMs ?? EXTERNAL_DDL_SECONDS * 1000) / 1000)));
    const { results, stopped } = await this.watched(
      t.database,
      [sql, 'SHOW WARNINGS'],
      { timeS, lockWaitS: Math.max(1, Math.floor(opts.lockWaitSeconds)) },
      { limitMs: timeS * 1000 + 15_000, canceled: opts.canceled },
    );
    const [res, warnings] = results;
    if (!res) throw badGateway('The site did not say how the change went');
    if (res.kind === 'error') {
      if (stopped === 'canceled') throw new AppError('conflict', 409, 'Canceled: the statement was stopped on the site');
      if (stopped === 'time' || res.errno === 1969 || res.errno === 3024) {
        throw timedOut(`The statement ran longer than ${Math.round(timeS / 60)} minutes and was stopped`);
      }
      if (res.errno === 1205) throw conflict('The table is in use (the site is working in it); nothing was changed. Try again in a moment.');
      throw sqlError(res, timeS);
    }
    const list = warnings?.kind === 'rows' ? warnings.rows.map((w) => w.map((v) => String(valueOf(v) ?? '')).join(' ')) : [];
    // Asked to stop too late: it was done by then, and the change is made.
    if (stopped) list.push('It finished before it could be stopped: the change is made.');
    return { affected: res.kind === 'ok' ? res.affected : 0, insertId: null, warnings: list };
  }

  closeIdle(): void {
    // Nothing is kept open: every batch is a connection of its own on the site.
  }
}

const INFO_TTL_MS = 60_000;
/** Storage engines whose changes a ROLLBACK undoes; MyISAM, Aria, MEMORY and the rest keep them. */
const TRANSACTIONAL_ENGINE = /^(InnoDB|RocksDB|TokuDB|ndbcluster|NDB)$/i;
/** What one request to WPL7 Connect carries: its body is at most 1 MiB (docs/internal/connect-protocol.md, Signing). */
const MAX_REQUEST_SQL = 1024 * 1024 - 16 * 1024;
const MAX_STATEMENTS = 1000;

/** Refused here, with what to do, rather than by the site as a 413 the user would see as a 502. */
function fitsOneRequest(statements: string[]): void {
  if (statements.length > MAX_STATEMENTS) throw badRequest(`At most ${MAX_STATEMENTS} statements at once on a site hosted elsewhere`);
  if (Buffer.byteLength(JSON.stringify(statements), 'utf8') > MAX_REQUEST_SQL) {
    throw badRequest('At most 1 MiB of SQL at once on a site hosted elsewhere: run it in parts');
  }
}

/**
 * A column's default as SQL that sets it again, from MySQL's information_schema, which the
 * structure form writes back to keep a default (lib/sqlDdl.ts); MariaDB's reads as such already.
 * MySQL shows a literal bare: a number as it is, a BIT one as b'…', a binary one in hex, and the
 * rest as its text, which goes in quotes. An expression has DEFAULT_GENERATED in EXTRA, and needs
 * the parentheses SHOW CREATE TABLE gives it (CURRENT_TIMESTAMP does without): its text is shown
 * with a backslash before each ' and \ of it, taken out here.
 */
export function mysqlDefault<C extends { default: string | null; extra: string; kind: string; type: string }>(c: C): C {
  const generated = /\bDEFAULT_GENERATED\b/i.test(c.extra);
  const extra = c.extra.replace(/\bDEFAULT_GENERATED\b\s*/i, '').trim();
  const d = c.default;
  if (d === null) return { ...c, extra };
  // MySQL 5.7 marks no expression, but CURRENT_TIMESTAMP is the one a column of its kind can have.
  if (/^current_timestamp(\(\d*\))?$/i.test(d) && (generated || c.kind === 'date')) return { ...c, extra };
  if (generated) return { ...c, extra, default: `(${d.replace(/\\([\\'])/g, '$1')})` };
  const literal =
    (c.kind === 'number' && /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(d)) ||
    (/^bit\b/i.test(c.type) && /^b'[01]*'$/i.test(d)) ||
    (c.kind === 'binary' && /^0x[0-9a-f]*$/i.test(d));
  return { ...c, extra, default: literal ? d : `'${d.replace(/\\/g, '\\\\').replace(/'/g, "''")}'` };
}

/** The editor's run stopped on a site hosted elsewhere: its statements share one limit (ConnectDbBrowser.run). */
const runStoppedAfter = (seconds: number) => `Stopped after ${seconds} seconds (the longest one run may take on a site hosted elsewhere)`;
const infoBySite = new Map<number, { info: DbInfo; at: number }>();

/** The longest a structure change runs on a site hosted elsewhere before it is stopped. */
export const EXTERNAL_DDL_SECONDS = 900;

/** A cell as mysql2 hands a value over: text, a Buffer for bytes, or null; a value the site cut short as a CutValue. */
function valueOf(cell: DbQueryCell): string | Buffer | CutValue | null {
  if (cell === null || cell === undefined) return null;
  if (typeof cell === 'string') return cell;
  if ('c' in cell) return new CutValue(cell.c, cell.n);
  const bytes = Buffer.from(cell.x, 'base64');
  return cell.n !== undefined ? new CutValue(bytes, cell.n) : bytes;
}

/** A refusal of the plugin's about the database, in the API's words. */
function refusalOf(err: ConnectRefusal): AppError {
  switch (err.code) {
    case 'op_unknown':
      return conflict('The site stopped while it ran this, before it said how it went: check the data before running it again');
    case 'op_done':
      return conflict('It ran, but its answer was lost on the way; reload to see the result');
    case 'database':
      return conflict(typeof err.fields.message === 'string' ? err.fields.message.slice(0, 1000) : 'The site cannot reach its database');
    default:
      return conflict(err.message);
  }
}

const CODES: Record<number, string> = {
  1062: 'ER_DUP_ENTRY',
  1064: 'ER_PARSE_ERROR',
  1146: 'ER_NO_SUCH_TABLE',
  1054: 'ER_BAD_FIELD_ERROR',
  1205: 'ER_LOCK_WAIT_TIMEOUT',
  1213: 'ER_LOCK_DEADLOCK',
  1317: 'ER_QUERY_INTERRUPTED',
  1969: 'ER_STATEMENT_TIMEOUT',
  3024: 'ER_QUERY_TIMEOUT',
};

const codeOf = (errno: number): string | null => CODES[errno] ?? (errno ? `ER_${errno}` : null);

/** A failed statement as the API's error, with the database's own words. */
function sqlError(r: { errno: number; message: string }, seconds: number): AppError {
  if (r.errno === 1969 || r.errno === 3024) return timedOut(`The query ran longer than ${seconds} seconds and was stopped`);
  if (r.errno === 1146) return notFound(r.message);
  if (r.errno === 1062) return conflict(r.message);
  return new AppError('validation_error', 400, r.message, { code: codeOf(r.errno) });
}

