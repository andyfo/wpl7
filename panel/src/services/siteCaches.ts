// @docs help/troubleshooting, sites/caching
import path from 'node:path';
import crypto from 'node:crypto';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { noCacheRules, parseSiteCacheRules, siteKeepSeconds, type SiteCacheRules } from '../../shared/cacheRules.js';
import type { SiteCacheCheck } from '../../shared/types.js';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import { jobs, sites, type ServerRow, type SiteRow } from '../db/schema.js';
import type { JobWorker } from '../jobs/worker.js';
import { hostedSites, isContainerApp, isExternal, isPhpSite, siteImageSites } from '../lib/siteKind.js';
import type { ServerHandle } from '../servers/registry.js';
import { fitCpus, type DockerPort } from './docker.js';
import { siteScheme } from './labels.js';
import { defaultMailFrom } from './mailAuth.js';
import type { PanelSettings } from './settings.js';
import {
  PAGE_CACHE_DIR_IN_CONTAINER,
  REDIS_SOCKET_IN_CONTAINER,
  SITE_STACK_PORT,
  renderFpmPool,
  renderNginxSite,
  renderPhpIni,
  renderRedisConf,
  siteBodyLimitMb,
  stackSizing,
  type SiteStack,
} from './siteStack.js';
import { sitePaths, siteRuntimeFrom, siteUploadMaxMb } from './siteSpec.js';
import { handSetUploadMb, iniQuantityMb, newUploadsIni, strayUploadLines, uploadsDiffer, withUploadMax } from './uploadsIni.js';
import { asSiteUser } from './wp.js';
import { renderWpCachePhp } from './wpCachePhp.js';

/**
 * A site's caches, as they reach its server: the files in `config/runtime/`, which a stack 2
 * container mounts read-only at /etc/wpl7-runtime (services/siteStack.ts says what they hold).
 *
 * They are written before every create and start (ensureSiteMountSources), for a stack 1 container
 * too: it doesn't mount them, and the day it is replaced by a stack 2 one they are already right.
 * So nothing depends on a copy of them: they do travel in a backup's archive, as part of config/, but
 * a restore takes only wordpress/ and uploads.ini out of that, and a move's arrival deletes them.
 *
 * The panel's two lines in the site's uploads.ini, its max upload size, are brought along at the same
 * times (syncUploadsIni): a restore puts back the archive's file, and nginx's body limit is read from it.
 */

type CacheSettings = Pick<PanelSettings, 'sitePageCache' | 'sitePageCacheSeconds' | 'siteCpuLimit' | 'siteMemoryLimitMb' | 'sitePidsLimit' | 'siteUploadMaxMb'>;
export type CacheSettingsReader = { get<K extends keyof CacheSettings>(key: K): CacheSettings[K] };

/** What the files are worked out from. */
export type SiteCacheRow = Pick<
  SiteRow,
  'id' | 'slug' | 'app' | 'domains' | 'pageCache' | 'objectCache' | 'cacheRules' | 'cpuLimit' | 'memoryLimitMb' | 'pidsLimit' | 'uploadMaxMb'
>;

/** What writing the files takes: the database too, for a max upload size kept from a hand-edited uploads.ini. */
type FileServices = { config: Config; settings: CacheSettingsReader; db: Db };

/** Whether the site keeps a page cache: what it says for itself, or what Settings says. */
export function effectivePageCache(settings: CacheSettingsReader, site: Pick<SiteRow, 'pageCache' | 'app'>): boolean {
  // nginx stores only what wp-cache.php marks, which a PHP site never loads: its nginx gets the
  // pass-through, whatever the setting says. A container app has no nginx of the panel's.
  if (site.app === 'php' || site.app === 'container') return false;
  if (site.pageCache === 'on') return true;
  if (site.pageCache === 'off') return false;
  return settings.get('sitePageCache') ?? true;
}

/** How long the site keeps a page, in seconds. */
export function effectiveKeepSeconds(settings: CacheSettingsReader, rules: Pick<SiteCacheRules, 'keepSeconds'>): number {
  return siteKeepSeconds(rules, Number(settings.get('sitePageCacheSeconds')));
}

/**
 * What a container's PHP and Redis get sized from. A site with no CPU cap can use every core the
 * host has, and one with a cap above them is fitted to them when its container is made, so the
 * workers follow the host in both cases. When the host can't be asked, what the site says will do.
 */
export async function runtimeSizes(docker: Pick<DockerPort, 'hostCpus'>, settings: CacheSettingsReader, site: SiteCacheRow): Promise<{ memoryMb: number; cpus: number | null }> {
  const host = await docker.hostCpus();
  const { memoryMb, cpus } = stackSizing(fitCpus(siteRuntimeFrom(settings, site), host));
  return { memoryMb, cpus: cpus ?? host };
}

/** Where a site's runtime files are on its server. */
export function runtimeFilePaths(config: Config, slug: string) {
  const dir = sitePaths(config, slug).runtimeDir;
  return {
    nginx: path.join(dir, 'nginx-site.conf'),
    fpmPool: path.join(dir, 'php-fpm-pool.conf'),
    phpIni: path.join(dir, 'php.ini'),
    wpCache: path.join(dir, 'wp-cache.php'),
    redis: path.join(dir, 'redis.conf'),
    /** Who the site's mail is from when a script names no sender (mailAuth.ts defaultMailFrom). */
    mailFrom: path.join(dir, 'mail-from'),
  };
}

/**
 * The site's default sender, which the image's wpl7-sendmail reads for each message that names
 * none. Nothing reloads it. An image from before the wrapper doesn't read it, and is none the worse.
 */
export function writeMailFrom(server: Pick<ServerHandle, 'files'>, config: Config, site: Pick<SiteRow, 'slug' | 'app' | 'domains'>): Promise<void> {
  // No wpl7-sendmail in a container app to read it.
  if (isContainerApp(site)) return Promise.resolve();
  const [primary] = JSON.parse(site.domains) as string[];
  return writeRuntimeFile(server, runtimeFilePaths(config, site.slug).mailFrom, `${defaultMailFrom(site.app, primary ?? '')}\n`);
}

/**
 * One runtime file. Replaced, not rewritten: the folder is what the container mounts, so what reads
 * the file sees the old one or the new one, never part of one. World-readable, because nginx's
 * workers, PHP-FPM's and Redis all read them as www-data.
 */
export function writeRuntimeFile(server: Pick<ServerHandle, 'files'>, file: string, content: string): Promise<void> {
  return server.files.writeFile(file, content, { atomic: true, mode: 0o644 });
}

/** The nginx file for a site as it is now. `warn` hears about each stored rule left out. */
export async function renderSiteNginx(
  server: Pick<ServerHandle, 'files'>,
  s: { config: Config; settings: CacheSettingsReader },
  site: SiteCacheRow,
  rules: SiteCacheRules,
  warn: (message: string) => void,
): Promise<string> {
  const uploadsIni = await server.files.readOptional(sitePaths(s.config, site.slug).uploadsIni);
  return renderNginxSite({ pageCache: effectivePageCache(s.settings, site), rules, warn, maxBodyMb: siteBodyLimitMb(uploadsIni ?? '') });
}

/** The WordPress side of the site's caches as it is now. */
export function renderSiteWpCache(settings: CacheSettingsReader, site: SiteCacheRow, rules: SiteCacheRules, warn: (message: string) => void): string {
  return renderWpCachePhp({ pageCache: effectivePageCache(settings, site), keepSeconds: effectiveKeepSeconds(settings, rules), rules, warn });
}

/** Redis's file while the object cache is on, and none otherwise: the image starts Redis when it finds one. */
export async function writeRedisConf(server: Pick<ServerHandle, 'files'>, config: Config, site: Pick<SiteRow, 'slug' | 'objectCache'>, memoryMb: number): Promise<void> {
  const file = runtimeFilePaths(config, site.slug).redis;
  if (site.objectCache) await writeRuntimeFile(server, file, renderRedisConf(memoryMb));
  else await server.files.rm(file);
}

/** Where a job's log goes, when there is one. */
type Told = { warn(message: string): void; info?(message: string): void };

/**
 * Bring the panel's two lines in a site's uploads.ini to its max upload size, with the rest of the
 * file as it was, or write the file for a site that has none, or an empty one. Rewritten in place,
 * never replaced: the container mounts this one file, and would go on reading a replaced one's old
 * copy. Staged, because the rest of it is in no other place.
 *
 * A file from before the panel set uploads, where someone changed them by hand, has what it let
 * the site take kept as the site's own max upload size, unless the site already has one: nothing
 * that worked before is taken away. Says so in `ctx`, and so it does of a line someone added later
 * that the panel's own replace.
 *
 * Returns the file as it was (null: there was none) and as it is now. Nothing reads a change until
 * PHP-FPM reloads or the container starts.
 */
export async function syncUploadsIni(
  server: Pick<ServerHandle, 'files'>,
  s: FileServices,
  site: Pick<SiteRow, 'id' | 'slug' | 'uploadMaxMb'>,
  ctx?: Told,
): Promise<{ before: string | null; after: string }> {
  const file = sitePaths(s.config, site.slug).uploadsIni;
  const before = await server.files.readOptional(file);
  // Nothing PHP could run on: the operator's part is written again too.
  const text = before === null || before.replace(/^\uFEFF/, '').trim() === '' ? null : before;
  const say = (message: string) => (ctx?.info ? ctx.info(message) : ctx?.warn(message));
  let own = site.uploadMaxMb;
  const handSet = text === null || own !== null ? null : handSetUploadMb(text);
  if (handSet !== null && handSet !== siteUploadMaxMb(s.settings, { uploadMaxMb: null })) {
    // Only while the site still has none: a value saved meanwhile is the one that counts.
    const kept = s.db
      .update(sites)
      .set({ uploadMaxMb: handSet, updatedAt: Date.now() })
      .where(and(eq(sites.id, site.id), isNull(sites.uploadMaxMb)))
      .returning({ id: sites.id })
      .get();
    if (kept) say(`${site.slug}: kept ${handSet} MB, set by hand in uploads.ini, as the site's own max upload size.`);
    own = kept ? handSet : (s.db.select({ own: sites.uploadMaxMb }).from(sites).where(eq(sites.id, site.id)).get()?.own ?? null);
  }
  const stray = text === null ? [] : strayUploadLines(text);
  if (stray.length > 0) {
    ctx?.warn(`${site.slug}: ${stray.join(', ')} in uploads.ini replaced by the site's max upload size, which is set under Limits on its Settings tab.`);
  }
  const mb = siteUploadMaxMb(s.settings, { uploadMaxMb: own });
  const after = text === null ? newUploadsIni(mb) : withUploadMax(text, mb);
  if (after !== before) {
    // A site whose folder someone removed, or a demo one, which has only its files.
    if (before === null) await server.files.mkdirp(path.dirname(file));
    await server.files.writeFile(file, after, { staged: true });
  }
  return { before, after };
}

/** The new max upload size, when the sync changed what PHP takes. */
const movedTo = (uploads: { before: string | null; after: string }): number | null =>
  uploadsDiffer(uploads.before, uploads.after) ? iniQuantityMb(uploads.after, 'upload_max_filesize') : null;

/**
 * Write every runtime file of a site from what the panel says now, and the panel's lines in its
 * uploads.ini first, because nginx's file is worked out from it. Nothing reads them until the
 * container that mounts them starts, or until it is told to reload.
 *
 * Both renderers leave out the same stored rule that can't be used, so `ctx` hears of it once.
 */
export async function writeSiteRuntimeFiles(
  server: Pick<ServerHandle, 'files' | 'docker'>,
  s: FileServices,
  site: SiteCacheRow,
  ctx?: Told,
): Promise<{ before: string | null; after: string }> {
  const uploads = await syncUploadsIni(server, s, site, ctx);
  const told = new Set<string>();
  const warn = (message: string) => {
    if (told.has(message)) return;
    told.add(message);
    ctx?.warn(message);
  };
  const rules = parseSiteCacheRules(site.cacheRules);
  const files = runtimeFilePaths(s.config, site.slug);
  const { memoryMb, cpus } = await runtimeSizes(server.docker, s.settings, site);
  await server.files.mkdirp(sitePaths(s.config, site.slug).runtimeDir, { mode: 0o755 });
  await writeRuntimeFile(server, files.nginx, await renderSiteNginx(server, s, site, rules, warn));
  await writeRuntimeFile(server, files.fpmPool, renderFpmPool(memoryMb, cpus));
  await writeRuntimeFile(server, files.phpIni, renderPhpIni(memoryMb));
  await writeRuntimeFile(server, files.wpCache, renderSiteWpCache(s.settings, site, rules, warn));
  await writeRedisConf(server, s.config, site, memoryMb);
  await writeMailFrom(server, s.config, site);
  return uploads;
}

/**
 * What a site's container runs, for what only works on one stack: a cache clear has nothing to
 * clear on stack 1, and the object cache has no Redis there. Null when it has no container.
 */
export async function siteContainerStack(docker: Pick<DockerPort, 'containerStack'>, containerName: string): Promise<SiteStack | null> {
  return (await docker.containerStack(containerName))?.stack ?? null;
}

// ---------------------------------------------------------------------------
// Applying a change to a running container

/** A service in the container refused what the panel wrote. What it runs stays as it was. */
export class RuntimeRefusedError extends Error {}

/**
 * How long PHP may keep reading the old wp-cache.php after it is replaced: OPcache checks a file
 * every 2 seconds, and a request can be drawing a page under the old rules for a moment longer.
 */
const OLD_RULES_LINGER_MS = 3000;

type RuntimeServices = FileServices & { log: { warn(message: string): void } };

/**
 * Docker Desktop's file sharing can show a file that was just replaced at its old size for a moment,
 * and nginx then refuses it for being cut short. A server's bind mount has no such delay, so all this
 * costs there is that a real refusal comes two seconds later.
 */
const RELOAD_TRIES = 3;

type Service = 'nginx' | 'php' | 'redis';

async function reload(server: Pick<ServerHandle, 'docker'>, container: string, service: Service): Promise<string | null> {
  let said = '';
  for (let attempt = 1; attempt <= RELOAD_TRIES; attempt++) {
    const res = await server.docker.exec(container, ['wpl7-reload', service], { timeoutMs: 45_000 });
    if (res.exitCode === 0) return null;
    said = (`${res.stderr}\n${res.stdout}`.trim().split('\n').slice(-3).join(' ') || `exit code ${res.exitCode}`).slice(0, 300);
    if (attempt < RELOAD_TRIES) await new Promise((r) => setTimeout(r, 1000));
  }
  return said;
}

async function restore(server: Pick<ServerHandle, 'files'>, file: string, previous: string | null): Promise<void> {
  if (previous === null) await server.files.rm(file);
  else await writeRuntimeFile(server, file, previous);
}

/**
 * Bring a site's runtime files, and the panel's lines in its uploads.ini, to what the panel says now
 * and, on a running stack 2 container, have what reads them take them, without a restart. Only what
 * changed gets reloaded: a PHP-FPM reload empties OPcache and ends long requests after 10 s, so
 * nothing causes one unless the sizes or the max upload size changed. `uploadMaxMb` is the new max
 * upload size when it changed, and `live` whether it is in force already: a stopped container,
 * and a stack 1 one, read it at their next start.
 *
 * A file a service refuses is put back and the call fails, leaving the site as it was: the rule
 * values are checked before they get this far, so that would be a bug, and a site must outlive it.
 * So is every file whose service has not reloaded yet when anything else fails: left new, the next
 * pass would find it current and reload nothing.
 *
 * A change to the nginx file or to wp-cache.php can mean anything for what was stored, so it empties
 * the page cache: an expired page whose refresh is no longer stored would otherwise go on being
 * served, and a page's key may have changed. Switching the cache back on is no exception, because
 * the files outlive Off. It clears a second time once PHP can no longer hold the old rules.
 */
export async function applySiteCaches(
  server: Pick<ServerHandle, 'files' | 'docker'>,
  s: RuntimeServices,
  site: SiteRow,
  ctx?: Told,
): Promise<{ reloaded: string[]; cleared: boolean; uploadMaxMb: number | null; live: boolean }> {
  // A container app has none of these files, and its image may carry a wpl7.stack label of its own.
  if (isContainerApp(site)) return { reloaded: [], cleared: false, uploadMaxMb: null, live: false };
  const live = (await siteContainerStack(server.docker, site.containerName)) === 2 && (await server.docker.containerState(site.containerName)) === 'running';
  // Nothing reads them until the next start, which is what they are for.
  if (!live) {
    const uploads = await writeSiteRuntimeFiles(server, s, site, ctx);
    return { reloaded: [], cleared: false, uploadMaxMb: movedTo(uploads), live: false };
  }

  // Before nginx's file, which takes its body limit from it.
  const uploads = await syncUploadsIni(server, s, site, ctx);
  const uploadsMove = uploadsDiffer(uploads.before, uploads.after);
  // What each service has yet to take, to put back. Entered before the file is written.
  const untaken: { service: Service; putBack: () => Promise<void> }[] = [];
  const taken = (service: Service) => untaken.splice(0, untaken.length, ...untaken.filter((u) => u.service !== service));
  const before = uploads.before;
  if (uploadsMove && before !== null) {
    untaken.push({ service: 'php', putBack: () => server.files.writeFile(sitePaths(s.config, site.slug).uploadsIni, before, { staged: true }) });
  }
  try {
    const told = new Set<string>();
    const warn = (message: string) => {
      if (told.has(message)) return;
      told.add(message);
      ctx?.warn(message);
    };
    const rules = parseSiteCacheRules(site.cacheRules);
    const files = runtimeFilePaths(s.config, site.slug);
    const { memoryMb, cpus } = await runtimeSizes(server.docker, s.settings, site);
    await server.files.mkdirp(sitePaths(s.config, site.slug).runtimeDir, { mode: 0o755 });
    const reloaded: string[] = [];

    const nginx = await renderSiteNginx(server, s, site, rules, warn);
    const oldNginx = await server.files.readOptional(files.nginx);
    if (nginx !== oldNginx) {
      untaken.push({ service: 'nginx', putBack: () => restore(server, files.nginx, oldNginx) });
      await writeRuntimeFile(server, files.nginx, nginx);
      const refused = await reload(server, site.containerName, 'nginx');
      if (refused) throw new RuntimeRefusedError(`nginx refused this site's caching settings: ${refused}`);
      taken('nginx');
      reloaded.push('nginx');
    }

    // PHP reads this one by itself, on its next request.
    const wpCache = renderSiteWpCache(s.settings, site, rules, warn);
    const oldWpCache = await server.files.readOptional(files.wpCache);
    if (wpCache !== oldWpCache) await writeRuntimeFile(server, files.wpCache, wpCache);

    const pool = renderFpmPool(memoryMb, cpus);
    const ini = renderPhpIni(memoryMb);
    const oldPool = await server.files.readOptional(files.fpmPool);
    const oldIni = await server.files.readOptional(files.phpIni);
    // PHP reads uploads.ini when it starts again too. A change to the comment alone is no reason to.
    if (pool !== oldPool || ini !== oldIni || uploadsMove) {
      untaken.push(
        { service: 'php', putBack: () => restore(server, files.fpmPool, oldPool) },
        { service: 'php', putBack: () => restore(server, files.phpIni, oldIni) },
      );
      await writeRuntimeFile(server, files.fpmPool, pool);
      await writeRuntimeFile(server, files.phpIni, ini);
      const refused = await reload(server, site.containerName, 'php');
      if (refused) throw new RuntimeRefusedError(`PHP-FPM refused this site's sizes: ${refused}`);
      taken('php');
      reloaded.push('PHP-FPM');
    }

    const redis = site.objectCache ? renderRedisConf(memoryMb) : null;
    const oldRedis = await server.files.readOptional(files.redis);
    if (redis !== oldRedis) {
      untaken.push({ service: 'redis', putBack: () => restore(server, files.redis, oldRedis) });
      await restore(server, files.redis, redis);
      const refused = await reload(server, site.containerName, 'redis');
      if (refused) throw new RuntimeRefusedError(`Redis refused this site's settings: ${refused}`);
      taken('redis');
      reloaded.push('Redis');
    }

    // A PHP site has no page cache to clear, and its Redis is never emptied (clearSiteCaches).
    const stale = (nginx !== oldNginx || wpCache !== oldWpCache) && !isPhpSite(site);
    if (stale) {
      await clearSiteCaches(server, site);
      await clearAgainSoon(server, s, site);
    }
    return { reloaded, cleared: stale, uploadMaxMb: movedTo(uploads), live: true };
  } catch (err) {
    // Last in, first out. What cannot be put back is no reason to hide why the call failed.
    for (const { putBack } of untaken.reverse()) await putBack().catch(() => undefined);
    throw err;
  }
}

async function clearAgainSoon(server: Pick<ServerHandle, 'docker'>, s: RuntimeServices, site: SiteRow): Promise<void> {
  const again = () =>
    clearSiteCaches(server, site).catch((err: unknown) => {
      s.log.warn(`Page cache of "${site.slug}": a second clear failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  // A timer in a test outlives the world it was made for, and could land on what comes next.
  if (s.config.nodeEnv === 'test') await again();
  else setTimeout(again, OLD_RULES_LINGER_MS).unref();
}

// ---------------------------------------------------------------------------
// Clearing

/** `find` complains when nginx removes a file first, which is no failure. */
export const CLEAR_PAGE_CACHE = ['sh', '-c', `find ${PAGE_CACHE_DIR_IN_CONTAINER} -mindepth 1 -type f -delete 2>/dev/null; exit 0`];
export const FLUSH_REDIS = ['redis-cli', '-s', REDIS_SOCKET_IN_CONTAINER, 'FLUSHALL'];

/**
 * Empty what a site's container has stored, as the site's own user: the page cache's files, and
 * Redis when it runs. Deleting a file is all a purge takes: nginx treats a missing one as a miss.
 * False when there was nothing to clear: stack 1 has no caches, and a stopped container empties
 * them when it starts.
 */
export async function clearSiteCaches(server: Pick<ServerHandle, 'docker'>, site: Pick<SiteRow, 'containerName' | 'objectCache' | 'app'>): Promise<boolean> {
  const { docker } = server;
  if ((await siteContainerStack(docker, site.containerName)) !== 2) return false;
  if ((await docker.containerState(site.containerName)) !== 'running') return false;
  await docker.exec(site.containerName, CLEAR_PAGE_CACHE, asSiteUser(60_000));
  // A PHP site's Redis holds its app's own data, which nothing here may empty.
  if (site.objectCache && !isPhpSite(site)) await docker.exec(site.containerName, FLUSH_REDIS, asSiteUser(30_000));
  return true;
}

/** A job's deadline is over by the time it clears, and a server that went away must not hold its lane. */
const CLEAR_PATIENCE_MS = 90_000;

/**
 * The same after something changed what visitors see. Never a reason to fail what caused it: a
 * page stays stale for at most its keep time, and there is a button.
 */
export async function clearAfterChange(s: { servers: { handleFor(id: number): Pick<ServerHandle, 'docker'> }; log: { warn(message: string): void } }, site: SiteRow): Promise<void> {
  // A PHP site has no page cache, and its Redis is its app's own: sessions, queues, whatever it
  // keeps there. The panel never empties it. A container app has neither.
  if (isExternal(site) || site.app !== 'wordpress') return;
  let timer: NodeJS.Timeout | undefined;
  const patience = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('its server did not answer in time')), CLEAR_PATIENCE_MS);
  });
  try {
    await Promise.race([clearSiteCaches(s.servers.handleFor(site.serverId), site), patience]);
  } catch (err) {
    s.log.warn(`Could not clear the caches of "${site.slug}": ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    clearTimeout(timer);
  }
}

/** WP-CLI's words that only look, whichever group they follow. */
const READ_ONLY_VERBS = new Set(['list', 'get', 'status', 'exists', 'is-active', 'is-installed', 'path', 'version', 'search', 'count', 'pluck', 'has', 'check-update', 'verify-checksums', 'size', 'tables', 'type']);
/** Groups with groups in them: `cron event list`, `post meta get`, `language core list`. */
const NESTED_GROUPS = new Set(['event', 'schedule', 'core', 'plugin', 'theme', 'meta', 'term', 'session', 'application-password', 'option', 'item', 'location', 'auto-updates', 'mod']);

/**
 * Whether a WP-CLI command only reads, so an AI session looking around a site doesn't empty its
 * cache. Anything not known to read counts as a change: an unneeded clear costs a few page loads,
 * and a missed one shows visitors an old page.
 */
export function wpCliOnlyReads(args: readonly string[]): boolean {
  const words = args.filter((arg) => !arg.startsWith('-'));
  const [group, verb, nested] = words;
  if (group === undefined) return true;
  if (group === 'help' || group === 'cli') return true;
  if (verb === undefined) return false;
  if (READ_ONLY_VERBS.has(verb)) return true;
  return NESTED_GROUPS.has(verb) && nested !== undefined && READ_ONLY_VERBS.has(nested);
}

// ---------------------------------------------------------------------------
// Check a URL

function responseHeaders(text: string): { status: number | null; headers: Map<string, string> } {
  const lines = text.split(/\r?\n/);
  const status = /^HTTP\/[\d.]+\s+(\d{3})/.exec(lines[0] ?? '');
  const headers = new Map<string, string>();
  for (const line of lines.slice(1)) {
    const at = line.indexOf(':');
    if (at > 0) headers.set(line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim());
  }
  return { status: status ? Number(status[1]) : null, headers };
}

/**
 * Ask a site's nginx for a page, the way a visitor with no cookies would, and say what the cache did
 * with it. A page that wasn't stored yet is asked for a second time, because only that shows whether
 * it would be. The answers come from the headers every page carries (services/siteStack.ts).
 */
export async function checkSiteUrl(server: Pick<ServerHandle, 'docker'>, config: Pick<Config, 'tlsMode'>, site: Pick<SiteRow, 'containerName' | 'domains'>, path: string): Promise<SiteCacheCheck> {
  const [host] = JSON.parse(site.domains) as string[];
  const ask = async () => {
    const res = await server.docker.exec(
      site.containerName,
      [
        'curl', '-sS', '-g', '--path-as-is', '--max-time', '30', '-o', '/dev/null', '-D', '-',
        '-A', 'Mozilla/5.0 (compatible; wpl7-check/1)',
        '-H', `Host: ${host}`,
        '-H', `X-Forwarded-Proto: ${siteScheme(config.tlsMode)}`,
        `http://127.0.0.1:${SITE_STACK_PORT}${path.replace(/[^\x21-\x7e]/gu, encodeURIComponent)}`,
      ],
      asSiteUser(45_000),
    );
    if (res.exitCode !== 0) throw new Error((res.stderr.trim() || `curl exited with ${res.exitCode}`).slice(0, 300));
    return responseHeaders(res.stdout);
  };

  let answer = await ask();
  const cache = () => answer.headers.get('x-cache-status')?.toUpperCase() ?? '';
  const reason = () => answer.headers.get('x-cache-skipped') ?? null;
  if (cache() === 'BYPASS') {
    return reason() === 'off' ? { state: 'off', reason: null, status: answer.status } : { state: 'skipped', reason: reason(), status: answer.status };
  }
  if (cache() === 'MISS' || cache() === 'EXPIRED') {
    if (reason() === null) answer = await ask();
    if (cache() !== 'HIT') return { state: 'not-stored', reason: reason() ?? 'not a WordPress page', status: answer.status };
  }
  if (cache() === 'STALE') return { state: 'stale', reason: null, status: answer.status };
  if (cache() === 'HIT' || cache() === 'REVALIDATED') return { state: 'cached', reason: null, status: answer.status };
  return { state: 'not-stored', reason: 'no answer from the page cache', status: answer.status };
}

// ---------------------------------------------------------------------------
// A panel update

const RUNTIME_DIGEST_KEY = 'site.runtimeDigest';

/** What the renderers make of a site that changed nothing, so a release that changes them shows. */
function runtimeDigest(): string {
  const rules = noCacheRules();
  const hash = crypto.createHash('sha256');
  for (const pageCache of [true, false]) {
    hash.update(renderNginxSite({ pageCache, rules }));
    hash.update(renderWpCachePhp({ pageCache, keepSeconds: 3600, rules }));
  }
  hash.update(renderFpmPool(512, 2)).update(renderPhpIni(512)).update(renderRedisConf(512));
  // The panel's lines in uploads.ini: a release that changes them brings every site's file along.
  hash.update(newUploadsIni(64));
  return hash.digest('hex');
}

const runtimeDigestKey = (serverId: number) => `${RUNTIME_DIGEST_KEY}.${serverId}`;

/** Every site on this server has had what this panel renders: a job did it, with nothing left out. */
export function markRuntimeApplied(settings: { setRaw(key: string, value: unknown): void }, serverId: number): void {
  settings.setRaw(runtimeDigestKey(serverId), runtimeDigest());
}

/**
 * A release improves the built-in rules, and a site that didn't touch them is meant to get that, not
 * only at its next restart. So the servers still on what an older panel rendered get the job that
 * brings their sites along. It marks a server when it has done so, and until then this tries again,
 * on the next sweep: a server that was away, or a job that failed, must not miss a release for good.
 * From the boot and hourly sweep rather than an update hook: a box that builds from its own checkout
 * gets no hooks.
 */
export function sweepSiteRuntime(
  s: { db: Db; settings: { getRaw(key: string): unknown }; servers: { listRows(): Pick<ServerRow, 'id' | 'status'>[] } },
  worker: { enqueue: JobWorker['enqueue'] },
): number[] {
  const digest = runtimeDigest();
  // Runtime files are the site image's: a server with only container apps on it has none to rewrite.
  const hosting = new Set(
    s.db.selectDistinct({ serverId: sites.serverId }).from(sites).where(and(hostedSites(), siteImageSites())).all().map((row) => row.serverId),
  );
  const queued: number[] = [];
  for (const server of s.servers.listRows()) {
    if (!hosting.has(server.id) || server.status === 'unreachable' || server.status === 'provisioning') continue;
    if (s.settings.getRaw(runtimeDigestKey(server.id)) === digest) continue;
    const waiting = s.db
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.type, 'server.applySiteLimits'), eq(jobs.serverId, server.id), inArray(jobs.status, ['queued', 'running'])))
      .get();
    if (waiting) continue;
    worker.enqueue('server.applySiteLimits', { serverId: server.id }, undefined, { serverId: server.id });
    queued.push(server.id);
  }
  return queued;
}
