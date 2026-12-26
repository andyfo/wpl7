// @docs marketing/overview, marketing/site
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from '@fastify/type-provider-zod';
import { z } from 'zod';
import { actorName, audit, conflict, isExternal, jobToDto, siteBySlug, viewerOf, type CoreServices } from '../api.js';
import {
  marketingKeyBody,
  marketingKeyParams,
  marketingSettingsBody,
  marketingSetupBody,
  marketingSubmitBody,
  siteMarketingBody,
} from '../../../shared/marketing/schemas.js';
import { endAlerts, SET_UP_ALERTS } from './alerts.js';
import { runChecks } from './checks.js';
import { readSitePages, sendsOf } from './pages.js';
import type { MarketingService } from './service.js';

const slugParams = z.object({ slug: z.string() });

/** Marketing's own endpoints: each site's tab, Settings → Marketing and Sites → Marketing. */
export function registerMarketingRoutes(app: FastifyInstance, core: CoreServices, m: MarketingService): void {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const bySlug = (slug: string) => siteBySlug(core.db, slug, { kinds: 'any' });

  r.get('/api/sites/:slug/marketing', { schema: { params: slugParams } }, async (req) => m.dto(bySlug(req.params.slug)));

  r.put('/api/sites/:slug/marketing', { schema: { params: slugParams, body: siteMarketingBody } }, async (req) => {
    const site = bySlug(req.params.slug);
    if (typeof req.body.onLive === 'boolean' && (isExternal(site) || site.app !== 'wordpress')) throw conflict('Only a WordPress site hosted here is set up when it goes live.');
    // Not sending any more: what waits is dropped, not sent later by surprise. Nor is what changes until it is on again.
    const turnedOn = req.body.notify === true && m.row(site.id)?.notify === false;
    m.update(site.id, { ...req.body, sendsSince: turnedOn ? Date.now() : undefined });
    if (req.body.notify === false) m.dropWaiting(site.id);
    // Its robots.txt lines and feed hub follow at the next cron run.
    if (req.body.aiTraining !== undefined || req.body.notify !== undefined) core.siteHooks.forget(site.id);
    // Whoever turned it on may change a page right after.
    if (turnedOn && m.sendsSince(site.id) !== null && m.cannotOpen(site) === null && !core.worker.activeSiteJob(site.id)) {
      await m.noteChanges(site).catch(() => core.siteHooks.forget(site.id));
    }
    audit(req, 'marketing', site.slug, 'change', req.body);
    return m.dto(site);
  });

  r.post('/api/sites/:slug/marketing/setup', { schema: { params: slugParams, body: marketingSetupBody.nullish() } }, async (req, reply) => {
    const site = bySlug(req.params.slug);
    const can = m.canSetUp(site);
    if (!can.ok) throw conflict(can.reason);
    const accounts = req.body ?? {};
    const job = core.worker.enqueue(
      'marketing.setup',
      { siteId: site.id, by: actorName(req) },
      { id: site.id, slug: site.slug, serverId: site.serverId },
      // Calls to the search engines and a file or two on the site: nothing that holds its server.
      { lane: 'marketing', siteSlug: site.slug },
    );
    // Kept from here on: the job may wait, and what is chosen meanwhile, such as Unlink, comes after it.
    m.choose(site.id, accounts);
    // One that waited to start on its own is this one.
    m.setupDue.delete(site.id);
    audit(req, 'marketing', site.slug, 'set up', { ...accounts, job: job.id });
    return reply.status(202).header('location', `/api/jobs/${job.id}`).send({ job: jobToDto(job, viewerOf(req)) });
  });

  /** Stop telling search engines about the site. Its key file, Bing and Google entries stay. Only a person sets it up again. */
  r.delete('/api/sites/:slug/marketing/setup', { schema: { params: slugParams } }, async (req) => {
    const site = bySlug(req.params.slug);
    // A set-up that waits or runs would set it up again: it ends at its next step.
    m.setupDue.delete(site.id);
    const job = core.worker.activeSiteJob(site.id);
    if (job?.type === 'marketing.setup') core.worker.cancel(job.id);
    // Set up once more some day, it sends its changes, whatever was chosen for it before.
    m.update(site.id, { setUpAt: null, setUpBy: null, onLive: false, notify: true });
    m.dropWaiting(site.id);
    await endAlerts(m, site.id, SET_UP_ALERTS);
    // Its WordPress stops noting changed pages, and its feeds stop naming the hub.
    core.siteHooks.forget(site.id);
    audit(req, 'marketing', site.slug, 'stop', {});
    return m.dto(site);
  });

  r.post('/api/sites/:slug/marketing/check', { schema: { params: slugParams } }, async (req) => {
    const site = bySlug(req.params.slug);
    const blocked = m.cannotOpen(site);
    if (blocked) throw conflict(blocked);
    await readSitePages(m, site, { send: sendsOf(m, site) }).catch(() => undefined);
    await runChecks(m, site);
    return m.dto(site);
  });

  r.post('/api/sites/:slug/marketing/submit', { schema: { params: slugParams, body: marketingSubmitBody } }, async (req) => {
    const site = bySlug(req.params.slug);
    const row = m.row(site.id);
    if (!row?.setUpAt) throw conflict('Set the site up first.');
    // The engines open what they are told of.
    const blocked = m.cannotOpen(site);
    if (blocked) throw conflict(blocked);
    const home = m.home(site)!;
    const urls = req.body.urls?.length ? req.body.urls : [home];
    const own = m.sendable(site);
    const foreign = urls.find((u) => !own(u));
    if (foreign) throw conflict(`${foreign} is not under ${home}.`);
    const sent = await m.deliver(site, row, urls, 'now');
    if (sent === null) throw conflict(m.nowhere(site));
    audit(req, 'marketing', site.slug, 'submit', { urls: urls.length, ok: sent.ok });
    return m.dto(site);
  });

  r.get('/api/marketing/settings', async () => m.settings.dto());

  r.put('/api/marketing/settings', { schema: { body: marketingSettingsBody } }, async (req) => {
    const before = m.settings.get();
    m.settings.update(req.body);
    // The default AI training choice is in every site's robots.txt that does not choose its own;
    // WebSub's hub is in every set-up WordPress site's feeds.
    if ((req.body.aiTraining !== undefined && req.body.aiTraining !== before.aiTraining) || (req.body.webSub !== undefined && req.body.webSub !== before.webSub)) {
      core.siteHooks.forgetAll();
    }
    audit(req, 'marketing', '', 'settings', req.body);
    return m.settings.dto();
  });

  r.put('/api/marketing/keys/:name', { schema: { params: marketingKeyParams, body: marketingKeyBody } }, async (req) => {
    m.settings.setKey(req.params.name, req.body.key);
    if (req.params.name === 'bing') await m.bingKeyChanged();
    audit(req, 'marketing', '', req.body.key ? 'key saved' : 'key removed', { key: req.params.name });
    return m.settings.dto();
  });

  r.get('/api/marketing/sites', async () => ({ items: m.fleet() }));
}
