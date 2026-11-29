// @docs sites/groups
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from '@fastify/type-provider-zod';
import { z } from 'zod';
import {
  siteGroupCreateBody,
  siteGroupOrderBody,
  siteGroupParam,
  siteGroupPlaceBody,
  siteGroupUpdateBody,
  type SiteGroupDto,
  type SiteGroupUpdateBody,
} from '../../shared/siteGroups.js';
import { siteSlugParam } from '../../shared/schemas.js';
import { actorOf } from '../lib/audit.js';
import { SiteGroupsService } from '../services/siteGroups.js';
import type { AppDeps } from './deps.js';

const params = z.object({ id: siteGroupParam });

/**
 * One structured line per change, naming who, as lib/audit.ts writes them for a site's changes.
 * `group`: its id, `all`, or null for a change to every group's place.
 */
function audit(req: FastifyRequest, group: number | string | null, op: string, fields: Record<string, unknown>): void {
  const message = group === null ? `site groups: ${op}` : `site group: ${op} on group ${group}`;
  req.log.info({ siteGroup: { group, op, ...fields }, ...actorOf(req) }, message);
}
const siteParams = z.object({ id: siteGroupParam, slug: siteSlugParam });

/** What a change's audit line says it did: the sites added and taken out, and for a whole list, how many. */
export function changeFields(body: SiteGroupUpdateBody, group: SiteGroupDto): Record<string, unknown> {
  return {
    ...(body.name !== undefined ? { name: group.name } : {}),
    ...(body.sort !== undefined ? { sort: group.sort } : {}),
    ...(body.sites !== undefined ? { sites: body.sites.length } : {}),
    ...(body.add !== undefined ? { add: body.add } : {}),
    ...(body.remove !== undefined ? { remove: body.remove } : {}),
    ...(body.order !== undefined ? { order: body.order.length } : {}),
  };
}

/** The Sites page's groups. A change to one changes how the list shows, never a site. */
export function registerSiteGroupRoutes(app: FastifyInstance, deps: AppDeps): void {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const groups = new SiteGroupsService(deps.db);

  r.get('/api/site-groups', async () => groups.list());

  r.post('/api/site-groups', { schema: { body: siteGroupCreateBody } }, async (req, reply) => {
    const group = groups.create(req.body);
    audit(req, group.id, 'create', { name: group.name, sites: group.sites.length });
    return reply.code(201).send({ group });
  });

  // Before /:id, which would read "order" as a group.
  r.put('/api/site-groups/order', { schema: { body: siteGroupOrderBody } }, async (req) => {
    const list = groups.order(req.body.ids);
    audit(req, null, 'order', { ids: req.body.ids });
    return list;
  });

  r.get('/api/site-groups/:id', { schema: { params } }, async (req) => ({ group: groups.get(req.params.id) }));

  r.patch('/api/site-groups/:id', { schema: { params, body: siteGroupUpdateBody } }, async (req) => {
    const group = groups.update(req.params.id, req.body);
    audit(req, group.id, 'change', changeFields(req.body, group));
    return { group };
  });

  r.delete('/api/site-groups/:id', { schema: { params } }, async (req, reply) => {
    groups.remove(req.params.id);
    audit(req, req.params.id, 'delete', {});
    return reply.code(204).send();
  });

  r.post('/api/site-groups/:id/sites', { schema: { params, body: siteGroupPlaceBody } }, async (req) => {
    const group = groups.place(req.params.id, req.body);
    audit(req, group.id, 'place', {
      sites: req.body.sites,
      ...(req.body.before ? { before: req.body.before } : {}),
      ...(req.body.from !== undefined ? { from: req.body.from } : {}),
    });
    return { group };
  });

  r.delete('/api/site-groups/:id/sites/:slug', { schema: { params: siteParams } }, async (req) => {
    const group = groups.removeSite(req.params.id, req.params.slug);
    audit(req, group.id, 'remove site', { site: req.params.slug });
    return { group };
  });
}
