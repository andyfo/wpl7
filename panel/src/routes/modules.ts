// @docs reference/modules
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from '@fastify/type-provider-zod';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { actorOf } from '../lib/audit.js';
import { conflict, notFound } from '../lib/errors.js';
import type { AppDeps } from './deps.js';

/** How long a delete waits for what the module had begun before it was switched off: a request or two to a service. */
const DRAIN_MS = 30_000;

const idParams = z.object({ id: z.string().regex(/^[a-z][a-z0-9-]{0,30}$/) });
const switchBody = z.object({ enabled: z.boolean() }).strict();

/**
 * The modules (src/modules): which are on, the switch, and deleting what a module that is off has
 * kept. A module that is off keeps its data, so switching it back on carries on where it stopped.
 */
export function registerModuleRoutes(app: FastifyInstance, deps: AppDeps): void {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const host = deps.modules;
  const list = () => ({ items: host.list().map((m) => ({ id: m.id, name: m.name, enabled: host.enabled(m.id) })) });
  const known = (id: string) => {
    const def = host.definition(id);
    if (!def) throw notFound(`No module "${id}"`);
    return def;
  };

  r.get('/api/modules', async () => list());

  r.put('/api/modules/:id', { schema: { params: idParams, body: switchBody } }, async (req) => {
    const def = known(req.params.id);
    host.setEnabled(def.id, req.body.enabled);
    // What the sites' hooks plugin should hold may have changed with it: the next cron run looks.
    deps.siteHooks.forgetAll();
    req.log.info({ module: { id: def.id, enabled: req.body.enabled }, ...actorOf(req) }, `${def.name} switched ${req.body.enabled ? 'on' : 'off'}`);
    return list();
  });

  /**
   * Everything the module kept: its tables' rows, its settings, and what it holds of them in memory.
   * Only while it is off, and once what it had begun is over: a late answer would write rows again.
   */
  r.delete('/api/modules/:id/data', { schema: { params: idParams } }, async (req, reply) => {
    const def = known(req.params.id);
    const refuseOn = () => {
      if (host.enabled(def.id)) throw conflict(`Turn ${def.name} off first.`);
    };
    refuseOn();
    if (!(await host.settled(def.id, DRAIN_MS))) throw conflict(`${def.name} is still finishing what it had begun. Try again in a minute.`);
    // Not switched on again meanwhile.
    refuseOn();
    // Queued by a request that was under way at the switch-off: on again, it would start from nothing.
    host.endJobs(def.id);
    const runtime = host.runtime(def.id);
    deps.db.transaction((tx) => {
      for (const table of runtime.tables ?? []) tx.run(sql.raw(`DELETE FROM "${table.replace(/"/g, '')}"`));
      for (const key of runtime.settingsKeys ?? []) deps.settings.setRaw(key, null);
    });
    await runtime.forget?.();
    req.log.info({ module: { id: def.id, deleted: true }, ...actorOf(req) }, `${def.name}: its data was deleted`);
    return reply.status(204).send();
  });
}
