// @docs sites/create, sites/domains, sites/settings
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from '@fastify/type-provider-zod';
import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import {
  backupBeforeUpdatesBody,
  backupKeepDaysBody,
  backupsEnabledBody,
  siteBackupSettingsBody,
  type SiteBackupSettingsBody,
  domainsUpdateBody,
  offsiteEnabledBody,
  goLiveBody,
  mailSuspensionBody,
  phpUpdateBody,
  siteCacheBody,
  siteCacheCheckBody,
  siteCreateBody,
  siteDeleteQuery,
  siteLimitsBody,
  siteCronBody,
  siteMailTestBody,
  siteMoveBody,
  siteRecoverBody,
  siteSlugParam,
  siteWebRootBody,
} from '../../shared/schemas.js';
import { moveCleanups } from '../db/schema.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { changeProblem, countsOf } from '../services/backupPolicy.js';
import { customCronProblem } from '../services/schedules.js';
import { jobToDto, seesCommands, viewerOf } from '../lib/dto.js';
import { requireAccess } from '../plugins/auth.js';
import { checkSiteUrl, clearSiteCaches, siteContainerStack } from '../services/siteCaches.js';
import type { AppDeps } from './deps.js';
import type { MoveCheckDto } from '../../shared/types.js';
import { isPhpSite, phpNoPageCache } from '../lib/siteKind.js';
import { oldCopyWaits, resolveTargetServer } from '../services/sites.js';
import { queueSiteRecovery, siteRecoveryReport } from '../services/recovery.js';
import { checkMove } from '../services/housekeeping.js';
import { audit } from '../lib/audit.js';

/**
 * A domain becomes the sender domain of the site that claims it (services/mail.ts
 * senderOwners), and its mail goes out signed with the DKIM key of that domain - or of the
 * domain it is under: the signing policy gives every key its subdomains too
 * (services/mailDkim.ts renderSigningPolicy), and signs for whatever the site owns. Where that key
 * is not one of this site's own domains - kept after its site was deleted, made ahead of a
 * migration, or another site's - claiming the domain would let this site sign mail as someone
 * else. That is mail identity, Full's (docs/mcp.md), not work inside a site.
 */
export function holdSigningDomainsOf(deps: Pick<AppDeps, 'mail'>, req: FastifyRequest, domains: string[], held: string[] = []): void {
  const own = new Set(held.map((d) => d.toLowerCase()));
  const foreign = deps.mail
    .listDkimKeys()
    .map((key) => key.domain.toLowerCase())
    .filter((k) => !own.has(k));
  const claimed = domains.filter((d) => {
    const name = d.toLowerCase();
    return !own.has(name) && foreign.some((k) => name === k || name.endsWith(`.${k}`));
  });
  if (claimed.length > 0) {
    const what = `a domain whose mail would be signed with a DKIM key this site does not hold (${claimed.join(', ')})`;
    requireAccess(req, 'full', what);
  }
}

// Addressing an existing site: no reserved-name check, see siteSlugParam.
const slugParams = z.object({ slug: siteSlugParam });
const cronLineParams = z.object({ slug: siteSlugParam, id: z.coerce.number().int().positive() });

export function registerSiteRoutes(app: FastifyInstance, deps: AppDeps): void {
  const r = app.withTypeProvider<ZodTypeProvider>();

  const holdSigningDomains = (req: FastifyRequest, domains: string[], held: string[] = []) => holdSigningDomainsOf(deps, req, domains, held);

  r.get('/api/sites', async () => ({ items: deps.sites.list() }));

  r.post('/api/sites', { schema: { body: siteCreateBody } }, async (req, reply) => {
    holdSigningDomains(req, req.body.domains ?? []);
    if (req.body.app === 'container') {
      // An app's hosts are its routes': the ones no site holds become its own, the others are borrowed.
      const { own, borrowed } = deps.apps.hostsOfCreate(req.body, resolveTargetServer(deps, req.body.serverId));
      holdSigningDomains(req, own);
      if (borrowed.length > 0) requireAccess(req, 'full', `a route on another site's domain (${borrowed.join(', ')})`);
    }
    const prepared = await deps.sites.assertCanCreate(req.body);
    const { job } = deps.sites.create(req.body, prepared);
    return reply.status(202).header('location', `/api/jobs/${job.id}`).send({ job: jobToDto(job, viewerOf(req)) });
  });

  // A container app's failed deploys come with their last lines only for whoever may read its log.
  r.get('/api/sites/:slug', { schema: { params: slugParams } }, async (req) =>
    deps.sites.detail(req.params.slug, { logTails: seesCommands(viewerOf(req)) }),
  );

  r.delete(
    '/api/sites/:slug',
    { schema: { params: slugParams, querystring: siteDeleteQuery } },
    async (req, reply) => {
      const job = deps.sites.delete(req.params.slug, req.query.finalBackup, req.query.deleteBackups);
      return reply.status(202).header('location', `/api/jobs/${job.id}`).send({ job: jobToDto(job, viewerOf(req)) });
    },
  );

  for (const action of ['start', 'stop', 'restart'] as const) {
    r.post(`/api/sites/:slug/${action}`, { schema: { params: slugParams } }, async (req, reply) => {
      const job = deps.sites.action(req.params.slug, action);
      return reply.status(202).header('location', `/api/jobs/${job.id}`).send({ job: jobToDto(job, viewerOf(req)) });
    });
  }

  // A PHP site's cron lines (services/siteCron.ts). They run commands, so they are Manage's, as the shell is.
  r.get('/api/sites/:slug/cron', { schema: { params: slugParams } }, async (req) => ({
    lines: deps.siteCron.list(deps.sites.bySlug(req.params.slug, { app: 'siteImage' })),
  }));

  r.put('/api/sites/:slug/cron', { schema: { params: slugParams, body: siteCronBody } }, async (req) => {
    const site = deps.sites.bySlug(req.params.slug, { app: 'siteImage' });
    const lines = deps.siteCron.save(site, req.body.lines);
    audit(req, 'cron', site.slug, 'save', { lines: lines.length });
    return { lines };
  });

  r.post('/api/sites/:slug/cron/:id/run', { schema: { params: cronLineParams } }, async (req) => {
    const site = deps.sites.bySlug(req.params.slug, { app: 'siteImage' });
    const line = deps.siteCron.runNow(site, req.params.id);
    audit(req, 'cron', site.slug, 'run now', { line: line.id });
    return { line };
  });

  /** A PHP site's web root, in force at once on a running site; 409 with Apache's words when it refuses it. */
  r.put('/api/sites/:slug/web-root', { schema: { params: slugParams, body: siteWebRootBody } }, async (req, reply) => {
    await deps.sites.setWebRoot(req.params.slug, req.body.webRoot);
    return reply.send(await deps.sites.detail(req.params.slug));
  });

  /** A test message from the site, as its own code sends one: wp_mail(), or PHP's mail() on a PHP site. */
  r.post('/api/sites/:slug/mail/test', { schema: { params: slugParams, body: siteMailTestBody } }, async (req) =>
    deps.sites.testMail(req.params.slug, req.body.to),
  );

  r.put('/api/sites/:slug/php', { schema: { params: slugParams, body: phpUpdateBody } }, async (req, reply) => {
    const site = deps.sites.bySlug(req.params.slug, { app: 'siteImage' });
    await deps.sites.assertPhpImageOn(site, site.serverId, req.body.phpVersion);
    const job = deps.sites.changePhp(req.params.slug, req.body.phpVersion);
    return reply.status(202).header('location', `/api/jobs/${job.id}`).send({ job: jobToDto(job, viewerOf(req)) });
  });

  r.post('/api/sites/:slug/go-live', { schema: { params: slugParams, body: goLiveBody } }, async (req, reply) => {
    // Going live is Manage; having the panel write the A records - of any name in the DNS
    // account, not only this site's - is DNS work, which is Full everywhere else.
    if (req.body.manageDns) requireAccess(req, 'full', 'writing DNS records (manageDns)');
    const current = deps.sites.bySlug(req.params.slug);
    holdSigningDomains(req, req.body.domains, JSON.parse(current.domains) as string[]);
    const job = deps.sites.updateDomains(req.params.slug, req.body.domains, req.body.keepDevAlias, true, {
      manageDns: req.body.manageDns,
      allowSearchEngines: req.body.allowSearchEngines,
    });
    return reply.status(202).header('location', `/api/jobs/${job.id}`).send({ job: jobToDto(job, viewerOf(req)) });
  });

  r.put(
    '/api/sites/:slug/domains',
    { schema: { params: slugParams, body: domainsUpdateBody } },
    async (req, reply) => {
      const site = deps.sites.bySlug(req.params.slug);
      holdSigningDomains(req, req.body.domains, JSON.parse(site.domains) as string[]);
      const job = deps.sites.updateDomains(req.params.slug, req.body.domains, site.keepDevAlias === 1, false);
      return reply.status(202).header('location', `/api/jobs/${job.id}`).send({ job: jobToDto(job, viewerOf(req)) });
    },
  );

  /**
   * Re-apply the isolation policy to every site at once. The upgrade path after a policy
   * change: one job per site, serialized per server by the queue, each rolling back on its
   * own if the recreated container does not come up.
   */
  r.post('/api/sites/reconcile-all', async (req, reply) => {
    const jobs = deps.sites.reconcileAll();
    return reply.status(202).send({ jobs: jobs.map((job) => jobToDto(job, viewerOf(req))) });
  });

  /**
   * Re-apply the current isolation policy to one site (networks, capability drops, resource
   * ceilings, relay credential). Needed for sites created before a policy change; safe and
   * idempotent for the rest.
   */
  r.post('/api/sites/:slug/reconcile', { schema: { params: slugParams } }, async (req, reply) => {
    const job = deps.sites.reconcile(req.params.slug);
    return reply.status(202).header('location', `/api/jobs/${job.id}`).send({ job: jobToDto(job, viewerOf(req)) });
  });

  /**
   * A site's own backup settings, checked: a schedule croner can run, and counts that can be kept -
   * none on the server needs its copies, and a number of them (services/backupPolicy.ts). Counts are
   * only asked when one changes, so a destination removed since blocks no other change.
   */
  const applyBackupSettings = (slug: string, body: SiteBackupSettingsBody) => {
    const site = deps.sites.bySlug(slug, { kinds: 'any' });
    if (body.schedule !== undefined && body.schedule !== null && body.schedule !== 'off') {
      const problem = customCronProblem(body.schedule);
      if (problem) throw badRequest(`schedule: ${problem}`);
    }
    if (body.onServer !== undefined || body.remoteCopies !== undefined) {
      const own = {
        backupRetention: body.onServer !== undefined ? body.onServer : site.backupRetention,
        remoteBackupRetention: body.remoteCopies !== undefined && body.remoteCopies !== 'none' ? body.remoteCopies : site.remoteBackupRetention,
        offsiteEnabled: body.remoteCopies === undefined ? site.offsiteEnabled : body.remoteCopies === 'none' ? 0 : 1,
      };
      const problem = changeProblem(countsOf(deps.settings, site), countsOf(deps.settings, own), deps.offsite.copiesScheduledBackups());
      if (problem) throw badRequest(`${site.slug}: ${problem}`);
    }
    deps.sites.setBackupSettings(slug, body);
  };

  r.put(
    '/api/sites/:slug/backup-settings',
    { schema: { params: slugParams, body: siteBackupSettingsBody } },
    async (req, reply) => {
      applyBackupSettings(req.params.slug, req.body);
      // Copies on again: its backups still on the server are copied now.
      if (req.body.remoteCopies !== undefined && req.body.remoteCopies !== 'none') deps.offsite.kick();
      return reply.send(await deps.sites.detail(req.params.slug));
    },
  );

  /** Take one site in or out of the scheduled backups: `schedule` 'off', or back on its own or Settings'. */
  r.put(
    '/api/sites/:slug/backups-enabled',
    { schema: { params: slugParams, body: backupsEnabledBody } },
    async (req, reply) => {
      const site = deps.sites.bySlug(req.params.slug, { kinds: 'any' });
      applyBackupSettings(req.params.slug, { schedule: req.body.enabled ? site.backupCron : 'off' });
      return reply.send(await deps.sites.detail(req.params.slug));
    },
  );

  /**
   * After how many days this site's backups are deleted: `null` puts it back on the panel's
   * setting, 0 keeps them. The nightly housekeeping deletes them (BackupService.expire).
   */
  r.put(
    '/api/sites/:slug/backups-keep-days',
    { schema: { params: slugParams, body: backupKeepDaysBody } },
    async (req, reply) => {
      deps.sites.setBackupKeepDays(req.params.slug, req.body.days);
      return reply.send(await deps.sites.detail(req.params.slug));
    },
  );

  /**
   * Whether an update of this site backs it up first: always, never, or ask whoever starts it.
   * `null` puts it back on the panel's setting. The update routes read it (wpBulk.backupFirst).
   */
  r.put(
    '/api/sites/:slug/backup-before-updates',
    { schema: { params: slugParams, body: backupBeforeUpdatesBody } },
    async (req, reply) => {
      deps.sites.setBackupBeforeUpdates(req.params.slug, req.body.value);
      return reply.send(await deps.sites.detail(req.params.slug));
    },
  );

  /** The page cache's switch, keep time and rules, and the object cache's switch, which queues a job. */
  r.put('/api/sites/:slug/cache', { schema: { params: slugParams, body: siteCacheBody } }, async (req, reply) => {
    const { job } = await deps.sites.setCache(req.params.slug, req.body);
    const site = await deps.sites.detail(req.params.slug);
    if (!job) return reply.send({ site, job: null });
    return reply
      .status(202)
      .header('location', `/api/jobs/${job.id}`)
      .send({ site, job: jobToDto(job, viewerOf(req)) });
  });

  /** What the page cache and Redis hold needs a running container on stack 2 to be there at all. */
  const liveCacheOf = async (slug: string) => {
    const site = deps.sites.bySlug(slug, { app: 'siteImage' });
    const server = deps.servers.handleFor(site.serverId);
    if ((await siteContainerStack(server.docker, site.containerName)) !== 2) throw conflict('This site still runs the old PHP setup, which has no page cache.');
    if ((await server.docker.containerState(site.containerName)) !== 'running') throw conflict('The site is not running.');
    return { site, server };
  };

  r.post('/api/sites/:slug/cache/clear', { schema: { params: slugParams } }, async (req) => {
    // Whatever state it is in: a PHP site has nothing here to clear, and its Redis is its own.
    const php = deps.sites.bySlug(req.params.slug, { app: 'siteImage' });
    if (isPhpSite(php)) throw conflict(phpNoPageCache(php.slug));
    const { site, server } = await liveCacheOf(req.params.slug);
    return { cleared: await clearSiteCaches(server, site) };
  });

  r.post('/api/sites/:slug/cache/check', { schema: { params: slugParams, body: siteCacheCheckBody } }, async (req) => {
    const { site, server } = await liveCacheOf(req.params.slug);
    return checkSiteUrl(server, deps.config, site, req.body.path);
  });

  /**
   * The site container's own CPU, memory and process limits: each left out stays as it is, null
   * puts it back on Settings. 202 with the server.applySiteLimits that brings the container to
   * them; 200 with no job when what the container should have did not change.
   */
  r.put('/api/sites/:slug/limits', { schema: { params: slugParams, body: siteLimitsBody } }, async (req, reply) => {
    const { job } = deps.sites.setLimits(req.params.slug, req.body);
    const site = await deps.sites.detail(req.params.slug);
    if (!job) return reply.send({ site, job: null });
    return reply
      .status(202)
      .header('location', `/api/jobs/${job.id}`)
      .send({ site, job: jobToDto(job, viewerOf(req)) });
  });

  /** Take one site in or out of the offsite copies. Existing copies are left alone. */
  r.put(
    '/api/sites/:slug/offsite-enabled',
    { schema: { params: slugParams, body: offsiteEnabledBody } },
    async (req, reply) => {
      // `remoteCopies` 'none', or back on its own count or Settings'.
      const site = deps.sites.bySlug(req.params.slug, { kinds: 'any' });
      applyBackupSettings(req.params.slug, { remoteCopies: req.body.enabled ? site.remoteBackupRetention : 'none' });
      if (req.body.enabled) deps.offsite.kick();
      return reply.send(await deps.sites.detail(req.params.slug));
    },
  );

  /** Resume (or suspend) a site's outbound mail after the abuse guard stopped it. */
  r.put(
    '/api/sites/:slug/mail-suspension',
    { schema: { params: slugParams, body: mailSuspensionBody } },
    async (req, reply) => {
      const site = deps.sites.bySlug(req.params.slug);
      await deps.mail.setSiteMailSuspended(site.id, req.body.suspended, req.body.reason);
      // Awaited, not handed to send() as a promise: Fastify serializes that as `{}`.
      return reply.send(await deps.sites.detail(site.slug));
    },
  );

  r.post('/api/sites/:slug/move', { schema: { params: slugParams, body: siteMoveBody } }, async (req, reply) => {
    const site = deps.sites.bySlug(req.params.slug);
    await deps.sites.assertPhpImageOn(site, req.body.targetServerId);
    await deps.sites.assertAppRoutesOn(site, req.body.targetServerId);
    const job = deps.sites.move(req.params.slug, req.body);
    return reply.status(202).header('location', `/api/jobs/${job.id}`).send({ job: jobToDto(job, viewerOf(req)) });
  });

  // Tear down the source copy of a moved site once its DNS points at the new server.
  /**
   * The site's pending move cleanup that Finalize now and Check now act on. A recovered site's old
   * server has to answer first: its copy there is stopped then (jobs/handlers/recover.ts), and the
   * day before it goes counts from that.
   */
  const handedOver = (siteId: number) => {
    const pending = deps.db
      .select()
      .from(moveCleanups)
      .where(and(eq(moveCleanups.siteId, siteId), eq(moveCleanups.status, 'pending')))
      .all();
    if (pending.length === 0) throw notFound('No pending move cleanup for this site');
    const cleanup = pending.find((c) => c.handover === 'done');
    if (!cleanup) {
      const name = deps.servers.rowById(pending[0]!.sourceServerId)?.name ?? `server #${pending[0]!.sourceServerId}`;
      throw conflict(`The site's old copy on "${name}" is not stopped yet: "${name}" has not answered since the site left it. ${oldCopyWaits(name)}`);
    }
    return cleanup;
  };

  r.post('/api/sites/:slug/move/finalize', { schema: { params: slugParams } }, async (req, reply) => {
    const site = deps.sites.bySlug(req.params.slug);
    const cleanup = handedOver(site.id);
    const job = deps.worker.enqueue(
      'site.moveFinalize',
      { cleanupId: cleanup.id },
      { id: site.id, slug: site.slug, serverId: cleanup.sourceServerId },
      { serverId: cleanup.sourceServerId },
    );
    return reply.status(202).header('location', `/api/jobs/${job.id}`).send({ job: jobToDto(job, viewerOf(req)) });
  });

  /** Whether the site can come back from its backups, from which, and onto which servers (services/recovery.ts). */
  r.get('/api/sites/:slug/recovery', { schema: { params: slugParams } }, async (req) => {
    const site = deps.sites.bySlug(req.params.slug, { kinds: 'any' });
    return siteRecoveryReport(deps, site);
  });

  r.post('/api/sites/:slug/recover', { schema: { params: slugParams, body: siteRecoverBody } }, async (req, reply) => {
    const site = deps.sites.bySlug(req.params.slug, { kinds: 'any' });
    const job = await queueSiteRecovery(deps, site, req.body);
    audit(req, 'site', site.slug, 'recover', { ...req.body });
    return reply.status(202).header('location', `/api/jobs/${job.id}`).send({ job: jobToDto(job, viewerOf(req)) });
  });

  // The daily check of a moved site, now: where each hostname points, and the old copy's removal,
  // queued when the daily check would queue it.
  r.post('/api/sites/:slug/move/check', { schema: { params: slugParams } }, async (req, reply) => {
    const site = deps.sites.bySlug(req.params.slug);
    const cleanup = handedOver(site.id);
    const check = await checkMove(cleanup);
    const job = check.ready
      ? deps.worker.enqueue(
          'site.moveFinalize',
          { cleanupId: cleanup.id },
          { id: site.id, slug: site.slug, serverId: cleanup.sourceServerId },
          { serverId: cleanup.sourceServerId },
        )
      : null;
    const body: MoveCheckDto = { hosts: check.hosts, dueAt: check.dueAt, job: job && jobToDto(job, viewerOf(req)) };
    if (!job) return reply.send(body);
    return reply.status(202).header('location', `/api/jobs/${job.id}`).send(body);
  });
}
