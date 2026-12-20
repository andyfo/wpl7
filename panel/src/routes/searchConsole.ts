// @docs integrations/search-console
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from '@fastify/type-provider-zod';
import { z } from 'zod';
import {
  searchConsoleAddBody,
  searchConsoleCallbackQuery,
  searchConsoleClientBody,
  searchConsoleLinkBody,
  searchConsoleReportQuery,
  searchConsoleSitemapBody,
  siteSlugParam,
} from '../../shared/schemas.js';
import { actorName, actorOf, audit } from '../lib/audit.js';
import { jobToDto, viewerOf } from '../lib/dto.js';
import { conflict } from '../lib/errors.js';
import { requireAccess } from '../plugins/auth.js';
import { SETTINGS_PATH } from '../services/searchConsole.js';
import type { AppDeps } from './deps.js';

const slugParams = z.object({ slug: siteSlugParam });

/**
 * Google Search Console (services/searchConsole.ts): the Google account in Settings -> Search
 * Console, and each site's link to a property of it, its numbers and its sitemaps.
 */
export function registerSearchConsoleRoutes(app: FastifyInstance, deps: AppDeps): void {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const sc = deps.searchConsole;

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
    sc.siteView(deps.sites.bySlug(req.params.slug, { kinds: 'any' })),
  );

  r.put('/api/sites/:slug/search-console', { schema: { params: slugParams, body: searchConsoleLinkBody } }, async (req) => {
    const site = deps.sites.bySlug(req.params.slug, { kinds: 'any' });
    const link = await sc.link(site, req.body.property, actorName(req));
    audit(req, 'searchConsole', site.slug, 'link', { property: link.property });
    return link;
  });

  r.delete('/api/sites/:slug/search-console', { schema: { params: slugParams } }, async (req, reply) => {
    const site = deps.sites.bySlug(req.params.slug, { kinds: 'any' });
    if (sc.unlink(site.id)) audit(req, 'searchConsole', site.slug, 'unlink', {});
    return reply.status(204).send();
  });

  r.post('/api/sites/:slug/search-console/add', { schema: { params: slugParams, body: searchConsoleAddBody } }, async (req, reply) => {
    // A file in the site is Manage, as the site's files are. A record in the DNS account is DNS
    // work, which is Full everywhere else: go-live's manageDns too.
    if (req.body.method === 'dns') requireAccess(req, 'full', 'adding a TXT record in Cloudflare (method dns)');
    const site = deps.sites.bySlug(req.params.slug, { kinds: 'any' });
    const problem = (await sc.addOptions(site))[req.body.method].problem;
    if (problem) throw conflict(problem);
    const job = deps.worker.enqueue(
      'site.searchConsoleAdd',
      { siteId: site.id, method: req.body.method, by: actorName(req) },
      { id: site.id, slug: site.slug, serverId: site.serverId },
      // Calls to Google and a DNS record: nothing that holds the site's server.
      { lane: 'search-console', siteSlug: site.slug },
    );
    audit(req, 'searchConsole', site.slug, 'add', { method: req.body.method, job: job.id });
    return reply.status(202).header('location', `/api/jobs/${job.id}`).send({ job: jobToDto(job, viewerOf(req)) });
  });

  r.get('/api/sites/:slug/search-console/report', { schema: { params: slugParams, querystring: searchConsoleReportQuery } }, async (req) =>
    sc.report(deps.sites.bySlug(req.params.slug, { kinds: 'any' }), req.query.period),
  );

  r.get('/api/sites/:slug/search-console/sitemaps', { schema: { params: slugParams } }, async (req) =>
    sc.sitemaps(deps.sites.bySlug(req.params.slug, { kinds: 'any' })),
  );

  r.post('/api/sites/:slug/search-console/sitemaps', { schema: { params: slugParams, body: searchConsoleSitemapBody } }, async (req) => {
    const site = deps.sites.bySlug(req.params.slug, { kinds: 'any' });
    const answer = await sc.submitSitemap(site, req.body.url);
    audit(req, 'searchConsole', site.slug, 'sitemap', { url: req.body.url });
    return answer;
  });
}
