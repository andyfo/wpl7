// @docs integrations/search-console
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from '@fastify/type-provider-zod';
import { z } from 'zod';
import { siteSlugParam } from '../../../../shared/schemas.js';
import {
  searchConsoleAddBody,
  searchConsoleCallbackQuery,
  searchConsoleClientBody,
  searchConsoleLinkBody,
  searchConsoleReportQuery,
  searchConsoleSitemapBody,
} from '../../../../shared/marketing/schemas.js';
import { actorName, actorOf, audit, conflict, jobToDto, requireAccess, siteBySlug, viewerOf, type CoreServices } from '../../api.js';
import { endAlerts, PROPERTY_ALERTS } from '../alerts.js';
import { marketingOf } from '../runtime.js';
import { SETTINGS_PATH, type SearchConsoleService } from './searchConsole.js';

const slugParams = z.object({ slug: siteSlugParam });

/**
 * Google Search Console (google/searchConsole.ts): the Google account in Settings -> Marketing, and
 * each site's link to a property of it, its numbers and its sitemaps.
 */
export function registerSearchConsoleRoutes(app: FastifyInstance, core: CoreServices, sc: SearchConsoleService): void {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const bySlug = (slug: string) => siteBySlug(core.db, slug, { kinds: 'any' });

  r.get('/api/search-console', async () => sc.status());

  /** The client the panel signs in to Google with. The secret is in no answer. */
  r.put('/api/search-console/client', { schema: { body: searchConsoleClientBody } }, async (req) => {
    await sc.setClient(req.body.clientId, req.body.clientSecret);
    req.log.info({ searchConsole: { op: 'client' }, ...actorOf(req) }, 'Search Console: the Google client was saved');
    return sc.status();
  });

  /** The address of Google's sign-in, for the browser to go to. */
  r.post('/api/search-console/connect', async (req) => ({ url: sc.startConnect(actorName(req)) }));

  /**
   * Where Google sends the browser back. Open: the session cookie is SameSite=Strict, so it does not
   * come along on a redirect from Google; the state, made by a Connect, is what ties the two together.
   */
  // Not logged: Google's address carries the sign-in code.
  r.get('/api/search-console/callback', { schema: { querystring: searchConsoleCallbackQuery }, logLevel: 'silent' }, async (req, reply) => {
    const result = await sc.finishConnect(req.query);
    return reply.redirect(`${SETTINGS_PATH}&google=${result}`);
  });

  r.delete('/api/search-console/connection', async (req) => {
    await sc.disconnect();
    req.log.info({ searchConsole: { op: 'disconnect' }, ...actorOf(req) }, 'Search Console: the Google account was disconnected');
    return sc.status();
  });

  r.get('/api/search-console/properties', async () => ({ items: await sc.properties() }));

  // ------------------------------------------------------------ one site

  r.get('/api/sites/:slug/search-console', { schema: { params: slugParams } }, async (req) =>
    sc.siteView(bySlug(req.params.slug)),
  );

  r.put('/api/sites/:slug/search-console', { schema: { params: slugParams, body: searchConsoleLinkBody } }, async (req) => {
    const site = bySlug(req.params.slug);
    const link = await sc.link(site, req.body.property, actorName(req));
    // The end of an Unlink. Whether a set-up adds the site to Google stays as it was chosen.
    const m = marketingOf(core).marketing;
    if (m.row(site.id)?.googleUnlinked) m.update(site.id, { googleUnlinked: false });
    audit(req, 'searchConsole', site.slug, 'link', { property: link.property });
    return link;
  });

  r.delete('/api/sites/:slug/search-console', { schema: { params: slugParams } }, async (req, reply) => {
    const site = bySlug(req.params.slug);
    const m = marketingOf(core).marketing;
    // An Add that waits or runs would link it again: it ends at its next request. So does the Google part of a
    // set-up that runs, and the next one, which a move starts on its own, leaves Google out (MarketingService.uses).
    const job = core.worker.activeSiteJob(site.id);
    const adding = job?.type === 'site.searchConsoleAdd';
    if (adding) core.worker.cancel(job.id);
    m.update(site.id, { googleUnlinked: true });
    if (sc.unlink(site.id) || adding) {
      await endAlerts(m, site.id, PROPERTY_ALERTS);
      audit(req, 'searchConsole', site.slug, 'unlink', {});
    }
    return reply.status(204).send();
  });

  r.post('/api/sites/:slug/search-console/add', { schema: { params: slugParams, body: searchConsoleAddBody } }, async (req, reply) => {
    // A file in the site is Manage, as the site's files are. A record in the DNS account is DNS
    // work, which is Full everywhere else: go-live's manageDns too.
    if (req.body.method === 'dns') requireAccess(req, 'full', 'adding a TXT record in Cloudflare (method dns)');
    const site = bySlug(req.params.slug);
    const problem = (await sc.addOptions(site))[req.body.method].problem;
    if (problem) throw conflict(problem);
    const job = core.worker.enqueue(
      'site.searchConsoleAdd',
      { siteId: site.id, method: req.body.method, by: actorName(req) },
      { id: site.id, slug: site.slug, serverId: site.serverId },
      // Calls to Google and a DNS record: nothing that holds the site's server.
      { lane: 'search-console', siteSlug: site.slug },
    );
    // Whoever adds it wants it there: a set-up keeps it so, also at a new address. Kept from here on, so an
    // Unlink while the job waits or runs comes after it.
    marketingOf(core).marketing.choose(site.id, { google: true });
    audit(req, 'searchConsole', site.slug, 'add', { method: req.body.method, job: job.id });
    return reply.status(202).header('location', `/api/jobs/${job.id}`).send({ job: jobToDto(job, viewerOf(req)) });
  });

  r.get('/api/sites/:slug/search-console/report', { schema: { params: slugParams, querystring: searchConsoleReportQuery } }, async (req) =>
    sc.report(bySlug(req.params.slug), req.query.period),
  );

  r.get('/api/sites/:slug/search-console/sitemaps', { schema: { params: slugParams } }, async (req) =>
    sc.sitemaps(bySlug(req.params.slug)),
  );

  r.post('/api/sites/:slug/search-console/sitemaps', { schema: { params: slugParams, body: searchConsoleSitemapBody } }, async (req) => {
    const site = bySlug(req.params.slug);
    const answer = await sc.submitSitemap(site, req.body.url);
    audit(req, 'searchConsole', site.slug, 'sitemap', { url: req.body.url });
    return answer;
  });
}
