// @docs marketing/ai, marketing/bing, marketing/checks, marketing/google, marketing/speed, marketing/verify
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from '@fastify/type-provider-zod';
import { z } from 'zod';
import { siteSlugParam } from '../../../shared/schemas.js';
import {
  aiPromptBody,
  aiPromptParams,
  marketingGoogleQuery,
  marketingPagesQuery,
  siteAiBody,
  trackedSearchBody,
  verificationBody,
  verificationParams,
} from '../../../shared/marketing/schemas.js';
import { and, count, eq } from 'drizzle-orm';
import { actorName, audit, conflict, jobToDto, requireAccess, siteBySlug, viewerOf, type CoreServices } from '../api.js';
import { aiProviders, aiView, MAX_PROMPTS } from './ai/tracking.js';
import { bingView, readBacklinks, syncBing } from './bing/view.js';
import { googleExtras, trackSearch, untrackSearch } from './google/extras.js';
import { indexView } from './google/inspect.js';
import type { SearchConsoleService } from './google/searchConsole.js';
import { mktAiPrompts } from './schema.js';
import type { MarketingService } from './service.js';
import { fetchField, speedDto } from './speed.js';
import { addVerification, removeVerification, verificationOf, verificationsView } from './verify.js';
import { watchSite, watchView } from './watch.js';

const slugParams = z.object({ slug: siteSlugParam });

/** A site's Marketing views beyond its overview (routes.ts): Google's extra numbers and pages, and speed. */
export function registerSiteViewRoutes(app: FastifyInstance, core: CoreServices, m: MarketingService, sc: SearchConsoleService): void {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const bySlug = (slug: string) => siteBySlug(core.db, slug, { kinds: 'any' });

  // ---------------------------------------------------------- Google

  r.get('/api/sites/:slug/marketing/google', { schema: { params: slugParams, querystring: marketingGoogleQuery } }, async (req) =>
    googleExtras(m, sc, bySlug(req.params.slug), req.query.period),
  );

  r.get('/api/sites/:slug/marketing/google/near', { schema: { params: slugParams } }, async (req) => sc.nearPageOne(bySlug(req.params.slug)));

  r.post('/api/sites/:slug/marketing/google/tracked', { schema: { params: slugParams, body: trackedSearchBody } }, async (req) => {
    const site = bySlug(req.params.slug);
    if (!sc.linkRow(site.id)) throw conflict('Link the site to Search Console first.');
    const query = await trackSearch(m, sc, site, req.body.query);
    audit(req, 'marketing', site.slug, 'follow search', { query });
    return { query };
  });

  r.delete('/api/sites/:slug/marketing/google/tracked', { schema: { params: slugParams, querystring: trackedSearchBody } }, async (req, reply) => {
    const site = bySlug(req.params.slug);
    if (untrackSearch(m, site, req.query.query)) audit(req, 'marketing', site.slug, 'unfollow search', { query: req.query.query });
    return reply.status(204).send();
  });

  r.get('/api/sites/:slug/marketing/google/pages', { schema: { params: slugParams, querystring: marketingPagesQuery } }, async (req) =>
    indexView(m, sc, bySlug(req.params.slug), { state: req.query.state, search: req.query.q }),
  );

  // ---------------------------------------------------------- Bing

  r.get('/api/sites/:slug/marketing/bing', { schema: { params: slugParams } }, async (req) => bingView(m, bySlug(req.params.slug)));

  /** Fetch the numbers and links from Bing now, and ask it again on view. */
  r.post('/api/sites/:slug/marketing/bing/sync', { schema: { params: slugParams } }, async (req) => {
    const site = bySlug(req.params.slug);
    if (!m.settings.key('bing')) throw conflict('No Bing key is set. Add one in Settings → Marketing.');
    if (!m.uses('bing', site)) throw conflict('The site is not in Bing Webmaster Tools. To add it, set it up on the Overview with Bing ticked.');
    if (!m.atBing(site)?.verified) throw conflict('Bing has not verified the site. Set it up again on the Overview.');
    m.bingLive.delete(site.id);
    await syncBing(m, site).catch(() => undefined);
    await readBacklinks(m, site).catch(() => undefined);
    return bingView(m, site);
  });

  // ---------------------------------------------------------- AI

  r.get('/api/sites/:slug/marketing/ai', { schema: { params: slugParams } }, async (req) => aiView(m, sc, bySlug(req.params.slug)));

  r.put('/api/sites/:slug/marketing/ai', { schema: { params: slugParams, body: siteAiBody } }, async (req) => {
    const site = bySlug(req.params.slug);
    m.update(site.id, { brand: req.body.brand });
    audit(req, 'marketing', site.slug, 'ai name', { brand: req.body.brand });
    return aiView(m, sc, site);
  });

  r.post('/api/sites/:slug/marketing/ai/prompts', { schema: { params: slugParams, body: aiPromptBody } }, async (req) => {
    const site = bySlug(req.params.slug);
    const n = core.db.select({ n: count() }).from(mktAiPrompts).where(eq(mktAiPrompts.siteId, site.id)).get()?.n ?? 0;
    if (n >= MAX_PROMPTS) throw conflict(`A site has ${MAX_PROMPTS} questions at most. Remove one first.`);
    core.db.insert(mktAiPrompts).values({ siteId: site.id, prompt: req.body.prompt, createdAt: Date.now() }).run();
    audit(req, 'marketing', site.slug, 'ai question', { prompt: req.body.prompt });
    return aiView(m, sc, site);
  });

  r.delete('/api/sites/:slug/marketing/ai/prompts/:id', { schema: { params: aiPromptParams } }, async (req, reply) => {
    const site = bySlug(req.params.slug);
    const gone = core.db.delete(mktAiPrompts).where(and(eq(mktAiPrompts.siteId, site.id), eq(mktAiPrompts.id, req.params.id))).run().changes;
    if (gone > 0) audit(req, 'marketing', site.slug, 'ai question removed', { id: req.params.id });
    return reply.status(204).send();
  });

  /** Put the site's questions to the AI services now: a job, as each answer takes seconds to a minute. */
  r.post('/api/sites/:slug/marketing/ai/ask', { schema: { params: slugParams } }, async (req, reply) => {
    const site = bySlug(req.params.slug);
    if (aiProviders(m).length === 0) throw conflict('No AI service key is set. Add one in Settings → Marketing.');
    const n = core.db.select({ n: count() }).from(mktAiPrompts).where(eq(mktAiPrompts.siteId, site.id)).get()?.n ?? 0;
    if (n === 0) throw conflict('Add a question first.');
    m.refuseSecond('marketing.aiAnswers', site);
    // Not holding the site: the answers touch nothing on it (tasks.ts says the lane).
    const job = core.worker.enqueue('marketing.aiAnswers', { siteId: site.id, by: actorName(req) }, undefined, { lane: 'marketing-ai', siteSlug: site.slug });
    audit(req, 'marketing', site.slug, 'ask ai', { job: job.id });
    return reply.status(202).header('location', `/api/jobs/${job.id}`).send({ job: jobToDto(job, viewerOf(req)) });
  });

  // ---------------------------------------------------------- verification for other services

  r.get('/api/sites/:slug/marketing/verifications', { schema: { params: slugParams } }, async (req) => verificationsView(m, bySlug(req.params.slug)));

  r.post('/api/sites/:slug/marketing/verifications', { schema: { params: slugParams, body: verificationBody } }, async (req) => {
    // A record in the DNS account is DNS work, which is Full everywhere else (Search Console's add too).
    if (req.body.method === 'txt') requireAccess(req, 'full', 'adding a TXT record in Cloudflare (method txt)');
    const site = bySlug(req.params.slug);
    await addVerification(m, core, site, req.body);
    audit(req, 'marketing', site.slug, 'verification', { method: req.body.method, name: req.body.name, label: req.body.label ?? null });
    return verificationsView(m, site);
  });

  r.delete('/api/sites/:slug/marketing/verifications/:id', { schema: { params: verificationParams } }, async (req, reply) => {
    const site = bySlug(req.params.slug);
    if (verificationOf(m, site.id, req.params.id)?.method === 'txt') requireAccess(req, 'full', 'removing a TXT record in Cloudflare');
    const removed = await removeVerification(m, core, site, req.params.id);
    if (removed) audit(req, 'marketing', site.slug, 'verification removed', { id: req.params.id, left: removed.left });
    if (removed?.left) throw conflict(`Removed from the list. ${removed.left}`);
    return reply.status(204).send();
  });

  // ---------------------------------------------------------- speed

  r.get('/api/sites/:slug/marketing/speed', { schema: { params: slugParams } }, async (req) => speedDto(m, bySlug(req.params.slug)));

  /** Fetch the field data now: a few seconds. */
  r.post('/api/sites/:slug/marketing/speed/fetch', { schema: { params: slugParams } }, async (req) => {
    const site = bySlug(req.params.slug);
    if (!m.settings.key('google')) throw conflict('No Google API key is set. Add one in Settings → Marketing.');
    const blocked = m.noAddress(site);
    if (blocked) throw conflict(blocked);
    await fetchField(m, site).catch(() => undefined);
    return speedDto(m, site);
  });

  /** Test the home page at Google: a job, as Google takes up to a minute and a half. */
  r.post('/api/sites/:slug/marketing/speed/test', { schema: { params: slugParams } }, async (req, reply) => {
    const site = bySlug(req.params.slug);
    if (!m.settings.key('google')) throw conflict('No Google API key is set. Add one in Settings → Marketing.');
    const blocked = m.noAddress(site);
    if (blocked) throw conflict(blocked);
    m.refuseSecond('marketing.speedTest', site);
    // Google loads the page: nothing here holds the site.
    const job = core.worker.enqueue('marketing.speedTest', { siteId: site.id }, undefined, { lane: 'marketing', siteSlug: site.slug });
    audit(req, 'marketing', site.slug, 'speed test', { job: job.id });
    return reply.status(202).header('location', `/api/jobs/${job.id}`).send({ job: jobToDto(job, viewerOf(req)) });
  });

  // ---------------------------------------------------------- top pages

  r.get('/api/sites/:slug/marketing/watch', { schema: { params: slugParams } }, async (req) => watchView(m, bySlug(req.params.slug)));

  /** Open the top pages now: up to 20, four at a time. */
  r.post('/api/sites/:slug/marketing/watch/check', { schema: { params: slugParams } }, async (req) => {
    const site = bySlug(req.params.slug);
    const blocked = m.cannotOpen(site);
    if (blocked) throw conflict(blocked);
    await watchSite(m, sc, site);
    return watchView(m, site);
  });
}
