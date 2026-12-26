// @docs integrations/api
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from '@fastify/type-provider-zod';
import { Cron } from 'croner';
import { z } from 'zod';
import {
  apiActivityQuery,
  apiKeyCreateBody,
  historyQuery,
  offsiteCopyTypes,
  settingsUpdateBody,
  siteSlugParam,
  siteTrafficQuery,
  trafficExclusionCreateBody,
  trafficExclusionsQuery,
  type BackupType,
} from '../../shared/schemas.js';
import { WP_LOCALES } from '../../shared/locales.js';
import { backupBeforeUpdatesOf } from '../../shared/updateBackups.js';
import { actorName, actorOf } from '../lib/audit.js';
import { jobToDto, viewerOf } from '../lib/dto.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { mcpUnavailableReason } from '../lib/panelUrl.js';
import { changeProblem, defaultsOf, everySitesOwnCounts, resolveCounts } from '../services/backupPolicy.js';
import { PANEL_GIT_SHA, PANEL_VERSION } from '../lib/version.js';
import { ftpPortsProblem } from '../services/ftpConfig.js';
import type { AppDeps } from './deps.js';

const idParams = z.object({ id: z.coerce.number().int().positive() });
// Addressing an existing site: no reserved-name check, see siteSlugParam.
const slugParams = z.object({ slug: siteSlugParam });

/** What a site's Backups tab says of the destinations: the kinds they copy, and who deletes the copies. */
function offsiteSummary(destinations: { enabled: boolean; retentionMode: string; copyTypes: string[] }[]): {
  offsiteCopyTypes: BackupType[];
  offsitePrunedCopyTypes: BackupType[];
  offsiteProviderCopyTypes: BackupType[];
  offsiteRetention: 'panel' | 'provider' | 'mixed' | null;
} {
  const active = destinations.filter((d) => d.enabled);
  const kinds = new Set(active.flatMap((d) => d.copyTypes));
  const pruned = new Set(active.filter((d) => d.retentionMode !== 'external').flatMap((d) => d.copyTypes));
  const provider = new Set(active.filter((d) => d.retentionMode === 'external').flatMap((d) => d.copyTypes));
  const external = destinations.filter((d) => d.retentionMode === 'external').length;
  return {
    // In the order the destination form lists them: scheduled, manual, final…
    offsiteCopyTypes: offsiteCopyTypes.filter((t) => kinds.has(t)),
    offsitePrunedCopyTypes: offsiteCopyTypes.filter((t) => pruned.has(t)),
    offsiteProviderCopyTypes: offsiteCopyTypes.filter((t) => provider.has(t)),
    offsiteRetention: destinations.length === 0 ? null : external === 0 ? 'panel' : external === destinations.length ? 'provider' : 'mixed',
  };
}

/**
 * Settings that are gone, with what does their work now. PUT /api/settings refuses them rather than
 * dropping them, so a client that sets one learns that it does nothing, as a destination body with
 * its old count is refused (routes/backupDestinations.ts).
 */
const GONE_SETTINGS: Record<string, string> = {
  backupKeepLocal: 'backupKeepLocal is gone: backupRetention 0 keeps no backups on the server once they are copied',
  panelBackupKeepDays: "panelBackupKeepDays is gone: the panel's own backups are kept by backupRetention, the count",
  remotePanelBackupKeepDays: "remotePanelBackupKeepDays is gone: the panel's own copies are kept by remoteBackupRetention, the count",
};

/** Asked of the body as sent, before the schema drops the keys it does not know. */
async function refuseGoneSettings(req: FastifyRequest): Promise<void> {
  if (req.body === null || typeof req.body !== 'object') return;
  const gone = Object.keys(GONE_SETTINGS).find((key) => key in (req.body as object));
  if (gone) throw badRequest(GONE_SETTINGS[gone]!);
}

export function registerMiscRoutes(app: FastifyInstance, deps: AppDeps): void {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.get('/api/health', async () => ({ ok: true }));

  r.get('/api/meta', async () => {
    const serverRows = deps.servers.listRows();
    return {
      phpVersions: deps.settings.get('phpVersions') ?? [],
      defaultPhpVersion: deps.settings.get('defaultPhpVersion'),
      defaultLocale: deps.settings.get('defaultLocale'),
      defaultAdminEmail: deps.settings.get('defaultAdminEmail') ?? '',
      locales: WP_LOCALES,
      devDomain: serverRows.find((s) => s.id === 1)?.devDomain || deps.config.devDomain,
      panelDomain: deps.config.panelDomain,
      tlsMode: deps.config.tlsMode,
      mailMode: deps.config.mailMode,
      version: PANEL_VERSION,
      gitSha: PANEL_GIT_SHA,
      // Scheduled backups fire on this process's clock, so the schedule editor labels
      // its preview with it - "03:00" means nothing until you know whose 03:00 it is.
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      // The site page describes the schedule rather than assuming it; it is a cron
      // expression the operator can set to anything, not a fixed nightly run.
      backupCron: deps.settings.get('backupCron'),
      backupsPaused: deps.schedulers.backupsPaused(),
      // What a site's Backups tab offers as its defaults: the keep period, the count of scheduled
      // backups its server keeps (0 = none, a backup leaves once copied), and the remote count
      // (null = as on the server).
      backupKeepDays: deps.settings.get('backupKeepDays') ?? 0,
      backupRetention: deps.settings.backupCountOnServer(),
      remoteBackupRetention: deps.settings.get('remoteBackupRetention') ?? null,
      remoteBackupKeepDays: deps.settings.get('remoteBackupKeepDays') ?? null,
      ...offsiteSummary(deps.offsite.list().map((d) => ({ enabled: d.enabled === 1, retentionMode: d.retentionMode, copyTypes: deps.offsite.copyTypesOf(d) }))),
      // Whether an update backs a site up first, for the sites without a setting of their own:
      // the update buttons ask, or say what happens, from it.
      backupBeforeUpdates: backupBeforeUpdatesOf(null, deps.settings.get('backupBeforeUpdates')),
      // Where each server keeps its backups, so Settings and the site page can say so
      // without every page learning to call the storage endpoint.
      backupRoots: deps.storage.roots(),
      offsiteConfigured: deps.offsite.anyConfigured(),
      servers: serverRows.map((s) => ({ id: s.id, name: s.name, devDomain: s.devDomain, status: s.status })),
      defaultServerId: deps.settings.get('defaultServerId') || 1,
      multiServer: serverRows.length > 1,
      dnsManaged: deps.dns.enabled,
      // Each module (src/modules), whether it is on, and what it adds while it is: the pages it has.
      modules: deps.modules.meta(),
      // The sidebar's "update available" link. Read from the cached check, so this endpoint
      // stays a database read however unreachable GitHub is.
      channel: deps.config.channel,
      updateAvailable: deps.updates.status().updateAvailable,
      maintenance: deps.system.maintenance(),
      // The Support page's ways out. Also in /api/system/about, but that one asks the host
      // a question, and Support is the page someone opens when the host is the problem.
      repoUrl: deps.config.repoUrl,
      communityUrl: deps.config.communityUrl,
    };
  });

  // ------------------------------------------------------------------ monitor

  r.get('/api/monitor/overview', async () => deps.monitor.overview());

  r.get(
    '/api/monitor/servers/:id/history',
    { schema: { params: idParams, querystring: historyQuery } },
    async (req) => {
      if (!deps.servers.rowById(req.params.id)) throw notFound(`Server #${req.params.id} not found`);
      return {
        ...deps.monitor.serverHistory(req.params.id, req.query.hours),
        sampleIntervalMs: (deps.settings.get('monitorStatsIntervalSec') || 60) * 1000,
      };
    },
  );

  r.get(
    '/api/monitor/sites/:slug/history',
    { schema: { params: slugParams, querystring: historyQuery } },
    async (req) => {
      const site = deps.sites.bySlug(req.params.slug, { kinds: 'any' });
      return { samples: deps.monitor.history(site.id, req.query.hours) };
    },
  );

  /**
   * Per-site visitor statistics. Read straight out of the rollups the access-log ingest
   * maintains, so this is a database read however long the range is.
   */
  r.get(
    '/api/sites/:slug/traffic',
    { schema: { params: slugParams, querystring: siteTrafficQuery } },
    async (req) => {
      const site = deps.sites.bySlug(req.params.slug);
      return deps.traffic.siteTraffic(site.id, site.serverId, req.query.days);
    },
  );

  /** The addresses visitor statistics leave out: every one, or those that apply to one site. */
  r.get('/api/traffic/exclusions', { schema: { querystring: trafficExclusionsQuery } }, async (req) => {
    const site = req.query.siteSlug ? deps.sites.bySlug(req.query.siteSlug) : null;
    return { items: deps.traffic.exclusions(site?.id) };
  });

  r.post('/api/traffic/exclusions', { schema: { body: trafficExclusionCreateBody } }, async (req, reply) => {
    const site = req.body.siteSlug ? deps.sites.bySlug(req.body.siteSlug) : null;
    const added = deps.traffic.addExclusion({ address: req.body.address, siteId: site?.id ?? null, note: req.body.note || null, by: actorName(req) });
    req.log.info(
      { traffic: { op: 'exclude', address: added.address, site: added.siteSlug }, ...actorOf(req) },
      `visitor statistics: not counting ${added.address} on ${added.siteSlug ?? 'all sites'}`,
    );
    return reply.status(201).send(added);
  });

  r.delete('/api/traffic/exclusions/:id', { schema: { params: idParams } }, async (req, reply) => {
    const removed = deps.traffic.removeExclusion(req.params.id);
    req.log.info(
      { traffic: { op: 'count again', address: removed.address, site: removed.siteSlug }, ...actorOf(req) },
      `visitor statistics: counting ${removed.address} again on ${removed.siteSlug ?? 'all sites'}`,
    );
    return reply.status(204).send();
  });

  // ----------------------------------------------------------------- settings

  r.get('/api/settings', async () => ({
    settings: deps.settings.getAll(),
    // Beside the default they differ from, so Settings can name them.
    ownBackupKeepDays: deps.sites.ownBackupKeepDays(),
    ownBackupSettings: deps.sites.ownBackupSettings(),
    ownBackupBeforeUpdates: deps.sites.ownBackupBeforeUpdates(),
    ownSiteLimits: deps.sites.ownSiteLimits(),
  }));

  r.put('/api/settings', { schema: { body: settingsUpdateBody }, preValidation: refuseGoneSettings }, async (req) => {
    if (req.body.backupCron !== undefined) {
      try {
        new Cron(req.body.backupCron, { paused: true }).stop();
      } catch {
        throw badRequest(`"${req.body.backupCron}" is not a valid cron expression`);
      }
    }
    if (req.body.phpVersions && req.body.defaultPhpVersion === undefined) {
      const current = deps.settings.get('defaultPhpVersion');
      if (!req.body.phpVersions.includes(current)) {
        throw badRequest(`phpVersions must include the default PHP version (${current})`);
      }
    }
    if (req.body.defaultPhpVersion !== undefined) {
      const offered = req.body.phpVersions ?? deps.settings.get('phpVersions') ?? [];
      if (!offered.includes(req.body.defaultPhpVersion)) {
        throw badRequest('defaultPhpVersion must be one of phpVersions');
      }
    }
    if (req.body.defaultServerId !== undefined) {
      const server = deps.servers.rowById(req.body.defaultServerId);
      if (!server) throw badRequest(`Server #${req.body.defaultServerId} does not exist`);
      if (server.status !== 'ok') throw badRequest(`Server "${server.name}" is ${server.status}`);
    }
    const ftpKeys = ['ftpEnabled', 'ftpSftpPort', 'ftpOfferFtps', 'ftpPort', 'ftpPassivePortStart', 'ftpPassivePortEnd'] as const;
    const ftpChanged = ftpKeys.some((k) => req.body[k] !== undefined);
    const current = deps.settings.getAll();
    // None kept on the server takes somewhere they are kept instead, and a count there: "as on the
    // server" would be none. Every site that follows these defaults has to be able to keep them too.
    // Asked only when a count changes, so other settings still save.
    const count = req.body.backupRetention ?? deps.settings.backupCountOnServer();
    const remoteCount = req.body.remoteBackupRetention !== undefined ? req.body.remoteBackupRetention : (current.remoteBackupRetention ?? null);
    const countsChanged =
      (req.body.backupRetention !== undefined && req.body.backupRetention !== deps.settings.backupCountOnServer()) ||
      (req.body.remoteBackupRetention !== undefined && req.body.remoteBackupRetention !== (current.remoteBackupRetention ?? null));
    if (countsChanged) {
      const before = defaultsOf(deps.settings);
      const after = { server: count, remote: remoteCount };
      const copying = deps.offsite.copiesScheduledBackups();
      // The defaults themselves, as a site with nothing of its own goes by them; only a change that
      // makes them short, so a destination removed since blocks no other change.
      if (changeProblem(resolveCounts(before, null), resolveCounts(after, null), copying)) {
        if (!copying) {
          throw badRequest('backupRetention 0 keeps no backups on the server once they are copied: add a remote destination that copies scheduled backups first');
        }
        throw badRequest('backupRetention 0 needs a number in remoteBackupRetention: how many backups each site keeps remotely, 0 = every one');
      }
      // The sites these defaults leave short, that were not before: a site short already - its
      // destination removed since - blocks no change that leaves its counts as they are.
      const stuck = everySitesOwnCounts(deps.db).flatMap((site) => {
        const problem = changeProblem(resolveCounts(before, site), resolveCounts(after, site), copying);
        return problem ? [`${site.slug}: ${problem}`] : [];
      });
      if (stuck.length > 0) {
        throw badRequest(`Not with the backup settings these sites have of their own. ${stuck.slice(0, 10).join('; ')}`);
      }
    }
    // Only switching it on is refused: one that is on stays switchable, whatever changed since.
    const mcpProblem = mcpUnavailableReason(deps.config);
    if (req.body.mcpEnabled === true && current.mcpEnabled !== true && mcpProblem) {
      throw conflict(`MCP cannot be switched on: ${mcpProblem}. See docs/mcp.md`);
    }
    // The same job brings the sites' caches and their max upload size along.
    const limitKeys = ['siteCpuLimit', 'siteMemoryLimitMb', 'sitePidsLimit', 'siteUploadMaxMb', 'sitePageCache', 'sitePageCacheSeconds'] as const;
    const limitsChanged = limitKeys.some((k) => req.body[k] !== undefined && req.body[k] !== current[k]);
    // Switching FTP off always works: nothing will listen, so no port can be wrong.
    if (ftpChanged && (req.body.ftpEnabled ?? current.ftpEnabled) !== false) {
      const problem = ftpPortsProblem(
        {
          sftpPort: req.body.ftpSftpPort ?? current.ftpSftpPort,
          offerFtps: req.body.ftpOfferFtps ?? current.ftpOfferFtps,
          ftpPort: req.body.ftpPort ?? current.ftpPort,
          passiveStart: req.body.ftpPassivePortStart ?? current.ftpPassivePortStart,
          passiveEnd: req.body.ftpPassivePortEnd ?? current.ftpPassivePortEnd,
        },
        [22, 80, 443, ...deps.servers.listRows().map((s) => s.sshPort)],
      );
      if (problem) throw badRequest(problem);
    }
    const settings = deps.settings.update(req.body);
    if (req.body.backupCron !== undefined) deps.schedulers.scheduleBackups(settings.backupCron);
    // Who is trusted to say who the visitor is: the rules that key on the visitor follow.
    if (req.body.securityTrustedProxies !== undefined) deps.proxyRanges.changed();
    // The default protection reaches every site that follows it; the fleet's rules follow.
    const protectionKeys = ['securityLevel', 'securityOverrides', 'securityBypassPrivate'] as const;
    if (protectionKeys.some((k) => req.body[k] !== undefined)) void deps.security.kickAll();
    // Enforcement off empties every server's list; on puts it back.
    if (req.body.securityEnforcement !== undefined) void deps.firewall.kickAll();
    // New ports, or FTP switched on or off: every server's gateway is set up again (or
    // removed) in the background - the settings form does not wait for a dozen servers.
    if (ftpChanged) void deps.ftp.kickAll();
    // Switching address collection off has to mean the stored ones go, not just that no
    // more are added - otherwise the setting reads as a promise it does not keep.
    // Adminer switched off ends the sessions open now and stops it everywhere, rather than once
    // idle: it is the switch for when an advisory is out.
    if (req.body.adminerEnabled === false && current.adminerEnabled !== false) {
      void deps.adminer.turnedOff().catch((err: unknown) => deps.log.warn(`Adminer: could not stop it everywhere: ${String(err)}`));
    }
    if (req.body.trafficStoreIps === false) {
      const forgotten = deps.traffic.forgetIps() + deps.securityEvents.forgetIps();
      if (forgotten > 0) deps.log.info(`Visitor statistics: forgot ${forgotten} stored address rows`);
    }
    // Switching the vulnerability feed off has to clear the severities the site list shows
    // right now, not at the next scan - and switching it on has to fill them in without
    // waiting six hours for one either. The refresh runs in the background: it is a few
    // hundred cached lookups, and the settings form should not hang on them.
    if (req.body.vulnerabilityFeed !== undefined) {
      if (req.body.vulnerabilityFeed) {
        void deps.vulnerabilities
          .refreshReferenced()
          .then(() => deps.wpInventory.recount())
          .catch((err: unknown) => deps.log.warn(`Vulnerability feed refresh failed: ${String(err)}`));
      } else {
        deps.wpInventory.recount();
      }
    }
    // New ceilings have to reach the sites that already exist, not just the containers built
    // from now on: one job per server changes them in place, on every site without its own.
    // Returned so the form can say so.
    const jobs = limitsChanged ? deps.sites.applyLimits() : [];
    return { settings, jobs: jobs.map((job) => jobToDto(job, viewerOf(req))) };
  });

  // ----------------------------------------------------------------- api keys

  r.get('/api/api-keys', async () => ({ items: deps.apiKeys.list(deps.apiActivity.countsByKey(24)) }));

  /**
   * The API request log. Static segment, so it is matched before `/api/api-keys/:id` -
   * and `:id` is a coerced number anyway, which "activity" could never satisfy.
   */
  r.get('/api/api-keys/activity', { schema: { querystring: apiActivityQuery } }, async (req) => {
    const { items, total } = deps.apiActivity.list({
      keyId: req.query.keyId,
      outcome: req.query.outcome,
      method: req.query.method,
      search: req.query.search,
      sinceHours: req.query.hours,
      limit: req.query.limit,
      offset: req.query.offset,
    });
    return {
      items,
      total,
      last24h: deps.apiActivity.last24h(),
      retentionDays: deps.settings.get('apiActivityRetentionDays') || 30,
      maxRows: deps.apiActivity.maxRows,
    };
  });

  r.delete('/api/api-keys/activity', async () => ({ removed: deps.apiActivity.clear() }));

  r.post('/api/api-keys', { schema: { body: apiKeyCreateBody } }, async (req, reply) => {
    const created = deps.apiKeys.create(req.body.name, req.body.access);
    return reply.status(201).send(created); // token is present exactly once, here
  });

  r.delete('/api/api-keys/:id', { schema: { params: idParams } }, async (req, reply) => {
    if (!deps.apiKeys.revoke(req.params.id)) throw notFound(`API key #${req.params.id} not found`);
    return reply.status(204).send();
  });
}
