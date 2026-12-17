// @docs help/troubleshooting, plugins/recipes, sites/domains
import dns from 'node:dns/promises';
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/index.js';
import { sites, type ServerRow, type SiteRow } from '../../db/schema.js';
import type { Config } from '../../config.js';
import type { JobContext } from '../context.js';
import { siteScheme } from '../../services/labels.js';
import { writeSiteRuntimeFiles } from '../../services/siteCaches.js';
import { DEFAULT_UPLOADS_INI, asideContainerName, sitePaths } from '../../services/siteSpec.js';
import { ensureSiteNetwork } from '../../services/siteNetwork.js';
import { mailLogin, renderMsmtprc, type SenderOwner } from '../../services/mailAuth.js';
import type { CoreServices } from '../../services/index.js';
import type { FilesPort } from '../../lib/files.js';
import type { ContainerState, DockerPort } from '../../services/docker.js';
import type { ServerHandle } from '../../servers/registry.js';
import { httpProbe, httpProbeAttempts, type ProbeAttempt, type ProbeOpts } from '../../lib/httpProbe.js';
import type { RecipeHook } from '../../../shared/recipes.js';
import type { HookVars, RecipeOutcome } from '../../services/licenses.js';
import { hasDatabase, isContainerApp, isExternal, isPhpSite, type SiteApps, type SiteKinds } from '../../lib/siteKind.js';
import { appRows, ensureAppFolders, runningReference } from '../../services/appSpec.js';

/**
 * The site a job works on. An external site is refused unless the job is one that works for both
 * kinds and says so: a job written for hosted sites must never reach Docker with one. A PHP site
 * or a container app is refused by a job for WordPress only, which says so with
 * `{ app: 'wordpress' }`, and a container app by a job for the site image (`{ app: 'siteImage' }`):
 * the second line behind the routes' own refusal.
 */
export function loadSite(db: Db, siteId: number, opts: { kinds?: SiteKinds; app?: SiteApps } = {}): SiteRow {
  const site = db.select().from(sites).where(eq(sites.id, siteId)).get();
  if (!site) throw new Error(`Site #${siteId} no longer exists`);
  if ((opts.kinds ?? 'hosted') === 'hosted' && isExternal(site)) {
    throw new Error(`"${site.slug}" is an external site: this job works only for sites the panel hosts.`);
  }
  if (opts.app === 'wordpress' && site.app !== 'wordpress') {
    throw new Error(`"${site.slug}" is ${site.app === 'php' ? 'a PHP site' : 'a container app'}: this job works only for WordPress sites.`);
  }
  if (opts.app === 'siteImage' && isContainerApp(site)) {
    throw new Error(`"${site.slug}" is a container app: this job works only for sites on the site image.`);
  }
  if (opts.app === 'container' && !isContainerApp(site)) {
    throw new Error(`"${site.slug}" is not a container app.`);
  }
  return site;
}

export function siteDomains(site: SiteRow): string[] {
  return JSON.parse(site.domains) as string[];
}

export function siteUrl(config: Config, primary: string): string {
  return `${siteScheme(config.tlsMode)}://${primary}`;
}

export function updateSiteRow(db: Db, siteId: number, patch: Partial<typeof sites.$inferInsert>): void {
  db.update(sites).set({ ...patch, updatedAt: Date.now() }).where(eq(sites.id, siteId)).run();
}

export const isUnderDevDomain = (host: string, devDomain: string) =>
  host === devDomain || host.endsWith(`.${devDomain}`);

/** Warn (never fail) when a custom domain does not resolve to the site's server yet. */
export async function dnsPreflight(
  config: Config,
  server: ServerRow,
  domains: string[],
  ctx: JobContext<unknown>,
): Promise<void> {
  const expectedIp = server.publicIp;
  if (config.tlsMode === 'none' || !expectedIp) return;
  for (const domain of domains) {
    if (server.devDomain && isUnderDevDomain(domain, server.devDomain)) continue;
    try {
      const addrs = await dns.resolve4(domain);
      if (!addrs.includes(expectedIp)) {
        ctx.warn(
          `DNS check: ${domain} resolves to ${addrs.join(', ') || 'nothing'} instead of ${expectedIp}. ` +
            `TLS certificate issuance will fail until the A record points there.`,
        );
      }
    } catch {
      ctx.warn(`DNS check: could not resolve ${domain}. Point an A record at ${expectedIp} for TLS to work.`);
    }
  }
}

/**
 * The wordpress entrypoint copies core into an empty bind mount shortly after start.
 * wp-cli before that copy finishes fails confusingly, so wait for the marker files
 * (checked on the server that hosts the site).
 */
export async function waitForWordPressFiles(
  files: FilesPort,
  wordpressDir: string,
  ctx: JobContext<unknown>,
  timeoutMs = 120_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  // A check that failed counts as "not yet": nothing is done on a "no" here but to look again,
  // and the deadline below still ends the wait.
  const there = (file: string) => files.exists(`${wordpressDir}/${file}`).catch(() => false);
  const ready = async () => (await there('wp-config.php')) && (await there('wp-includes/version.php'));
  while (!(await ready())) {
    if (Date.now() > deadline) {
      const entries = await files.readdir(wordpressDir).catch(() => []);
      if (entries.length > 0) {
        throw new Error(
          'WordPress files did not finish copying (partial copy blocks the image entrypoint). Delete the site and retry.',
        );
      }
      throw new Error('WordPress container did not populate its files in time - check `docker logs` for the site container.');
    }
    ctx.checkCanceled();
    await new Promise((r) => setTimeout(r, 2000));
  }
}

/**
 * Probe the site, retrying for up to `timeoutMs` — its services need a few seconds after
 * container start. Inside the stack this hits the site container directly; otherwise it
 * goes through Traefik with the site's Host header (see lib/httpProbe for why this is
 * not `fetch`, and why a 404 counts as down).
 *
 * This gates destructive steps — the move cutover and the PHP-switch rollback — so it
 * must not be able to report success for a hostname Traefik does not actually route.
 */
export async function probeSite(
  server: ServerHandle,
  containerName: string,
  hostHeader: string,
  timeoutMs = 30_000,
  opts: ProbeOpts = {},
): Promise<boolean> {
  return httpProbe(server.probeUrlFor(containerName), hostHeader, timeoutMs, opts);
}

/** `probeSite`, for a caller who has to say what the site answered. `attemptTimeoutMs`: how long one try may take. */
export function probeSiteAttempt(
  server: ServerHandle,
  containerName: string,
  hostHeader: string,
  timeoutMs = 30_000,
  attemptTimeoutMs?: number,
  opts: ProbeOpts = {},
): Promise<ProbeAttempt> {
  return httpProbeAttempts(server.probeUrlFor(containerName), hostHeader, timeoutMs, { attemptTimeoutMs, ...opts });
}

/** How a site's probe is to read its answer: a PHP site's own 4xx is an answer (lib/httpProbe.ts). */
export const probeOptsFor = (site: Pick<SiteRow, 'app'>): ProbeOpts => (isPhpSite(site) ? { siteOwn4xx: true } : {});

/**
 * The site's own description of itself, beside its files. A container app's carries its settings
 * too, without a secret: no registry token, no environment value (services/apps.ts).
 */
export async function writeSiteJson(server: ServerHandle, s: Pick<CoreServices, 'config' | 'db'>, site: SiteRow): Promise<void> {
  const config = s.config;
  const p = sitePaths(config, site.slug);
  const app = isContainerApp(site) ? appRows(s.db, site.id) : null;
  const manifest = {
    slug: site.slug,
    title: site.title,
    domains: JSON.parse(site.domains),
    devHostname: site.devHostname,
    phpVersion: site.phpVersion,
    app: site.app,
    webRoot: site.webRoot,
    database: hasDatabase(site),
    locale: site.locale,
    status: site.status,
    dbName: site.dbName,
    dbUser: site.dbUser,
    tablePrefix: site.tablePrefix,
    containerName: site.containerName,
    serverId: site.serverId,
    ...(app
      ? {
          container: {
            source: app.settings.source,
            // The one its digest came by, as the backup's manifest has it: the app's own may name another repository since.
            reference: runningReference(s.db, app.settings),
            digest: app.settings.digest,
            imageId: app.settings.imageId,
            port: app.settings.port,
            mounts: app.mounts.map((m) => ({ name: m.name, path: m.containerPath, writable: m.writable === 1, inBackups: m.inBackups === 1 })),
          },
        }
      : {}),
    updatedAt: new Date().toISOString(),
  };
  await server.files.mkdirp(p.root);
  await server.files.writeFile(p.siteJson, JSON.stringify(manifest, null, 2));
}

/**
 * Write the site's msmtp configuration: its own relay login and password. Without it the
 * container has no way to authenticate and `wp_mail()` stops working, so this runs on
 * every path that builds or repairs a site.
 *
 * A site with no credential still gets the file (see renderMsmtprc) - it is a bind mount
 * source, and a missing one costs the site its container, not just its mail.
 *
 * Mode 0644 because msmtp reads it as uid 33 inside the container. The file sits in the
 * site's own directory, which no other site container mounts, and the credential it holds
 * authorizes exactly one thing: sending as this site's own domains.
 */
export async function writeSiteRelayConfig(
  server: ServerHandle,
  config: Config,
  site: Pick<SiteRow, 'slug' | 'mailPassword'>,
  ctx?: Pick<JobContext<unknown>, 'warn'>,
): Promise<void> {
  const p = sitePaths(config, site.slug);
  if (!site.mailPassword) {
    ctx?.warn(`Site "${site.slug}" has no relay credential yet; wp_mail() will not send until it is reconciled.`);
  }
  await server.files.mkdirp(p.configDir);
  await server.files.writeFile(p.msmtprc, renderMsmtprc(mailLogin(site.slug), site.mailPassword ?? null), {
    mode: 0o644,
  });
}

/** What the mount helpers need: where the files go, the protection they carry, and the site's caches. */
export type MountServices = Pick<CoreServices, 'config' | 'security' | 'settings' | 'db' | 'worker'>;

/**
 * Make every file the site container bind-mounts exist, as a file, before Docker is asked
 * to run it.
 *
 * A bind whose source is missing is not an error to Docker: it CREATES the source, as a
 * directory. The image has a regular file at each of these paths, so the container then
 * fails with "not a directory" - and the directory Docker just made is still there, so
 * every later attempt fails identically, including the rollback that is supposed to put the
 * working container back. One site missing its msmtprc (created before per-site mail auth,
 * or restored from an archive older than it) therefore turns a routine action into a site
 * with no container at all, and no way out through the panel.
 *
 * Binds are resolved when the container STARTS, not only when it is created, so guarding
 * the create paths alone is not enough: plain Start puts the directory straight back, which
 * also undoes a by-hand `rm -rf`. Every start goes through startSiteContainer for that
 * reason.
 *
 * So: repair the directory if one is there, then (re)write the contents. Cheap enough to
 * run before every start, which is the only placement that actually holds - a call site
 * that forgets is a site that can be destroyed by a routine action. The same placement is
 * what makes the site's hardening files (services/siteHardening.ts) follow its protection
 * as it is now, whatever an older archive or a move brought along, and the runtime files its
 * caches are made of (services/siteCaches.ts) follow its settings.
 */
export async function ensureSiteMountSources(
  server: ServerHandle,
  s: MountServices,
  site: Pick<SiteRow, 'id' | 'slug' | 'mailPassword' | 'app' | 'webRoot'>,
  ctx?: Pick<JobContext<unknown>, 'warn'>,
): Promise<void> {
  // A container app binds none of these, only its own folders, owned by the user it runs as.
  if (isContainerApp(site)) {
    const rows = appRows(s.db, site.id);
    if (rows) await ensureAppFolders(server.files, s.config, site, rows.settings, rows.mounts);
    return;
  }
  const p = sitePaths(s.config, site.slug);
  await server.files.mkdirp(p.configDir);

  for (const bind of [p.uploadsIni, p.msmtprc, p.securityApacheConf]) {
    if (await server.files.isDirectory(bind)) {
      ctx?.warn(`Removing the empty directory Docker created at ${bind} in place of the file it mounts.`);
      await server.files.rm(bind);
    }
  }

  // There before anything else is: the runtime files below bring the panel's lines in it to the
  // site's max upload size, and an operator's own lines stay as they are.
  if (!(await server.files.exists(p.uploadsIni))) await server.files.writeFile(p.uploadsIni, DEFAULT_UPLOADS_INI);
  await writeSiteRelayConfig(server, s.config, site, ctx);
  await s.security.prepareHardening(server, site);
  // Read here rather than taken from the caller: a job holds the row it began with, which can be
  // an hour old by now, and a cache setting changed since must not be put back by this start. The
  // site's uploads.ini comes with them: the operator's lines as they are, the panel's max upload
  // size as the site has it now (services/siteCaches.ts syncUploadsIni).
  await s.worker.inRuntimeTurn(site.id, async () => {
    const current = s.db.select().from(sites).where(eq(sites.id, site.id)).get();
    if (current) await writeSiteRuntimeFiles(server, s, current, ctx);
  });
}

/**
 * Should the site's container be running once this job is done?
 *
 * Only `exited` means "was running and was deliberately stopped" - the one intent a job
 * that recreates a container has to preserve. `created` means it has never run: it was
 * built and never started, or its start failed. There is nothing to preserve there, so the
 * registry's own status decides, exactly as for a container that is missing entirely.
 *
 * Reading `created` as `exited` is what left a site 404ing after a repair job: the failed
 * start had parked the container in `created`, the job read that as "stopped on purpose",
 * rebuilt it perfectly and then left it down, reporting success.
 */
export function shouldSiteRun(state: ContainerState, site: Pick<SiteRow, 'status'>): boolean {
  if (state === 'running') return true;
  if (state === 'exited') return false;
  return site.status === 'running';
}

/**
 * shouldSiteRun, for a job that is about to replace a site's container. While a change has left the
 * old one aside (replaceContainer), whatever has the site's name is that change's: an exited one is
 * a replacement that failed, not a site stopped on purpose, so the registry decides. `state` is the
 * one under the site's name, when the caller has it.
 */
export async function siteShouldRun(
  docker: Pick<DockerPort, 'containerState'>,
  site: Pick<SiteRow, 'status' | 'containerName'>,
  state?: ContainerState,
): Promise<boolean> {
  if ((await docker.containerState(asideContainerName(site.containerName))) !== 'missing') return site.status === 'running';
  return shouldSiteRun(state ?? (await docker.containerState(site.containerName)), site);
}

/**
 * Remove a site's container for good, with the old one a change may have left aside
 * (replaceContainer): for a site that leaves a server, or a leftover where one arrives. Left
 * behind, that old container would come back as the site's at its next change, and on a slug
 * used again, as another site's. `volumes` for a container app's (DockerPort removeContainer).
 */
export async function removeSiteContainers(docker: Pick<DockerPort, 'removeContainer'>, containerName: string, opts?: { volumes?: boolean }): Promise<void> {
  await docker.removeContainer(asideContainerName(containerName), opts);
  await docker.removeContainer(containerName, opts);
}

/** A site, as much of it as the mount helpers need. */
type StartableSite = Pick<SiteRow, 'id' | 'slug' | 'mailPassword' | 'containerName' | 'app' | 'webRoot'>;

/**
 * Start a site container, having first made the files it bind-mounts exist.
 *
 * Use this for EVERY site start - `docker.startContainer` directly is what let a plain
 * Start recreate the directory it was failing on. See ensureSiteMountSources.
 */
export async function startSiteContainer(
  server: ServerHandle,
  s: MountServices,
  site: StartableSite,
  ctx?: Pick<JobContext<unknown>, 'warn'>,
): Promise<void> {
  await ensureSiteMountSources(server, s, site, ctx);
  await server.docker.startContainer(site.containerName);
}

/** Restart, with the same guard: a restart re-resolves the binds exactly as a start does. */
export async function restartSiteContainer(
  server: ServerHandle,
  s: MountServices,
  site: StartableSite,
  ctx?: Pick<JobContext<unknown>, 'warn'>,
): Promise<void> {
  await ensureSiteMountSources(server, s, site, ctx);
  await server.docker.restartContainer(site.containerName, stopGraceOf(s.db, site));
}

/**
 * How long a stop of the site's container waits for it to end: a container app's own grace, so a
 * worker in it can finish; undefined for every other site, which keeps Docker's call's default.
 */
export function stopGraceOf(db: Db, site: Pick<SiteRow, 'id' | 'app'>): number | undefined {
  if (!isContainerApp(site)) return undefined;
  return appRows(db, site.id)?.settings.stopGraceSec;
}

/** Create/repair the site's network and report infrastructure that could not be attached. */
export async function attachSiteNetwork(
  ctx: Pick<JobContext<unknown>, 'warn'>,
  server: ServerHandle,
  slug: string,
): Promise<void> {
  const { missing } = await ensureSiteNetwork(server.docker, slug);
  if (missing.length > 0) {
    ctx.warn(
      `Not attached to the site network (not running on this server): ${missing.join(', ')}. ` +
        `The panel re-attaches them automatically once they are up.`,
    );
  }
}

/** Push the relay's logins and sender map to every server, reporting the ones it could not reach. */
export async function syncRelayAuth(
  ctx: Pick<JobContext<unknown>, 'warn'>,
  s: CoreServices,
  slug?: string,
  extraOwners?: SenderOwner[],
): Promise<void> {
  const results = await s.mail
    .syncMailAuthEverywhere({
      ...(slug ? { forceLogins: [mailLogin(slug)] } : {}),
      ...(extraOwners?.length ? { extraOwners } : {}),
    })
    .catch((err: unknown) => {
      ctx.warn(`Mail relay registration failed: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    });
  for (const failed of results.filter((r) => !r.ok)) {
    ctx.warn(`Mail relay not updated on "${failed.name}": ${failed.detail}`);
  }
}

/**
 * Point WordPress (home/siteurl + content) at `newUrl`. The current URL is read from
 * WordPress itself rather than derived from the registry row, so the rewrite is resumable:
 * whatever an earlier attempt left behind, it converges on `newUrl`.
 *
 * `inside` runs in the same started-if-needed window, after the rewrite and the recipes'
 * `afterUrlChange` hook - and also when WordPress already used `newUrl`: it is whatever else the
 * caller needs done while the container is up anyway.
 */
export async function rewriteWordPressUrls(
  ctx: JobContext<unknown>,
  s: CoreServices,
  server: ServerHandle,
  site: SiteRow,
  fallbackOldUrl: string,
  newUrl: string,
  wasRunning: boolean,
  /** `skipExtensions`: the rewrite itself runs with the site's plugins and theme left out (WpService). */
  opts: { inside?: (container: string) => Promise<void>; skipExtensions?: boolean } = {},
): Promise<void> {
  // A PHP site and a container app have no WordPress to rewrite; their callers skip them, and
  // nothing is started for them.
  if (site.app !== 'wordpress') return;
  // wp-cli runs via `docker exec`, so the container has to be up. Skipping the rewrite
  // for a stopped site left it flagged live while WordPress still redirected every
  // request to the old dev URL - visible only once someone started it again.
  if (!wasRunning) {
    ctx.info('Site is stopped; starting it briefly to rewrite the WordPress URLs…');
    await startSiteContainer(server, s, site, ctx);
  }
  // Passed on only when asked for: every other caller's commands stay exactly as they were.
  const wpOpts: [] | [{ skipExtensions: boolean }] = opts.skipExtensions ? [{ skipExtensions: true }] : [];
  try {
    const currentUrl = (await server.wp.optionGet(site.containerName, 'home', ...wpOpts)) || fallbackOldUrl;
    if (currentUrl === newUrl) {
      ctx.info(`WordPress already uses ${newUrl}; no URL rewrite needed.`);
    } else {
      ctx.info(`Updating WordPress URLs (${currentUrl} -> ${newUrl})…`);
      await server.wp.optionUpdate(site.containerName, 'home', newUrl, ...wpOpts);
      await server.wp.optionUpdate(site.containerName, 'siteurl', newUrl, ...wpOpts);
      ctx.info('Running search-replace across all tables (guids preserved)…');
      const res = await server.wp.searchReplace(site.containerName, currentUrl, newUrl, ...wpOpts);
      ctx.info(res.stdout.trim().split('\n').slice(-1)[0] ?? 'search-replace done');
      // Still inside the started-if-needed window: licensed plugins tie their activation to
      // the URL, and Breakdance keeps URLs in JSON that search-replace does not reach.
      await runLicenseHook(ctx, s, server, site, 'afterUrlChange', { url: newUrl, oldUrl: currentUrl, newUrl });
    }
    await opts.inside?.(site.containerName);
  } finally {
    if (!wasRunning) {
      ctx.info('Stopping the site again (it was stopped before the domain change).');
      await server.docker.stopContainer(site.containerName).catch((err: unknown) => {
        ctx.warn(`Could not stop the site again: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  }
}

/**
 * Run a plugin-recipe hook for a site (services/licenses.ts) and put what came of it in
 * the job log. Never fails the job: a vendor's licensing server being down, or a key that
 * turns out wrong, is a warning in the middle of creating or moving a site, not a reason
 * to abandon it - the site page has an "Activate" button for afterwards.
 */
export async function runLicenseHook(
  ctx: JobContext<unknown>,
  s: CoreServices,
  server: ServerHandle,
  site: SiteRow,
  hook: RecipeHook,
  vars: HookVars,
  opts: { only?: string } = {},
): Promise<RecipeOutcome[]> {
  // Recipes are for WordPress plugins: a PHP site or a container app has none. Their callers skip them too.
  if (site.app !== 'wordpress') return [];
  try {
    return await s.licenses.runHook(server, site, hook, vars, { info: (m) => ctx.info(m), warn: (m, w) => ctx.warn(m, w) }, opts);
  } catch (err) {
    ctx.warn(
      `Plugin recipes could not run (${err instanceof Error ? err.message : String(err)}); ` +
        "activate licenses from the site's WordPress tab once it is up.",
    );
    return [];
  }
}

/**
 * wp-cli needs a running container. Starting a stopped site is fine, but leaving it
 * running afterwards contradicts the site's own `stopped` status - the panel then showed
 * "stopped" for a site that was serving traffic (and burning memory). Returns a restore
 * function the caller must run in a `finally`.
 */
export async function requireRunning(
  ctx: JobContext<unknown>,
  server: ServerHandle,
  s: MountServices,
  site: SiteRow,
): Promise<() => Promise<void>> {
  const state = await server.docker.containerState(site.containerName);
  if (state === 'missing') throw new Error('Site container does not exist');
  if (state === 'running') return async () => undefined;
  ctx.info('Site is stopped; starting it for this operation…');
  await startSiteContainer(server, s, site, ctx);
  return async () => {
    ctx.info('Stopping the site again (it was stopped before this operation).');
    await server.docker.stopContainer(site.containerName).catch((err) => {
      ctx.warn(`Could not stop the site again: ${err instanceof Error ? err.message : err}`);
    });
  };
}
