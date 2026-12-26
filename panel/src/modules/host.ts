// @docs reference/modules
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { BuiltinTask } from '../jobs/schedulers.js';
import type { RegistryEntry } from '../jobs/registry.js';
import { conflict, ModuleOffError } from '../lib/errors.js';
import type { PageFetch } from '../lib/guardedFetch.js';
import type { CoreServices, Logger } from '../services/index.js';
import type { SettingsService } from '../services/settings.js';
import type { Hooks } from './hooks.js';

/**
 * A part of the panel that sits on top of the core rather than inside it, and can be switched off:
 * its routes, background tasks, listeners and filters all stop, its queued jobs are canceled, what it
 * had begun makes no further request, its pages go from the panel, and the core goes on as if it had
 * never been there. What a module may use of the core is src/modules/api.ts.
 *
 * The definition is the same for every panel the process runs (tests run many): what belongs to
 * one panel - its database, its services - comes from `setup`, once per panel. Job handlers reach
 * their panel's module through the services they are handed (`ModuleHost.runtime`), never a closure.
 */
export interface PanelModule<R extends ModuleRuntime = ModuleRuntime> {
  /** Settings key, URL segment, hook owner: `marketing`. */
  id: string;
  /** How the panel names it: "Marketing". */
  name: string;
  /** On for a panel that never chose. */
  defaultOn: boolean;
  /** Job types the module runs, by name. Their handlers find the module with `ModuleHost.runtime`. */
  jobs?: Record<string, RegistryEntry>;
  /** The module for one panel: its services, routes, tasks and listeners. */
  setup(ctx: ModuleContext): R;
}

/** What `setup` gives back. Everything is optional: a module may be only listeners. */
export interface ModuleRuntime {
  /** Registered once, inside a scope that answers 404 while the module is off. */
  routes?(app: FastifyInstance): void;
  /** Routes that skip the sign-in, each checking its own token (plugins/auth.ts). */
  publicPaths?: readonly string[];
  tasks?: ModuleTask[];
  /** Added to GET /api/meta, under `modules.<id>`, while the module is on. */
  meta?(): Record<string, unknown>;
  /** The module was switched on or off: put right what lives outside the panel, such as files in sites. */
  switched?(on: boolean): Promise<void>;
  /** Tables of its own, deleted by "Delete data" (DELETE /api/modules/:id/data). */
  tables?: readonly string[];
  /** Settings rows of its own (keys), deleted with its data. */
  settingsKeys?: readonly string[];
  /** Its data was deleted: drop what it holds in memory from it - tokens, answers, what waits its turn. */
  forget?(): void | Promise<void>;
}

/** A background task of a module's: as a built-in one, with the interval its timer fires at. */
export type ModuleTask = Omit<BuiltinTask, 'group'> & { everyMs: number; group?: BuiltinTask['group'] };

/** What a module is given to set itself up with. */
export interface ModuleContext {
  /** The core's services, through the narrow view src/modules/api.ts gives modules (ModuleCore). */
  core: CoreServices;
  hooks: Hooks;
  /**
   * Calls to services on the internet. Refused (ModuleOffError) while the module is off, so a run
   * the switch-off caught at work sends nothing more. Tests hand in their fakes.
   */
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** Pages a site's own address names, through the outbound guard (lib/guardedFetch.ts). Refused while off too. */
  pageFetch: PageFetch;
  log: Logger;
  /** The module's own id, for the hooks it adds. */
  owner: string;
}

const enabledKey = (id: string) => `module.${id}.enabled`;
const onSinceKey = (id: string) => `module.${id}.onSince`;

/** What a job of a module's says that the switch-off came before. */
export const notRun = (def: Pick<PanelModule, 'name'>): string => `${def.name} was switched off, so this was not run.`;

/**
 * The modules this panel has, and which are on. One per panel (CoreServices.modules), built with
 * the definitions src/modules/installed.ts names.
 */
export class ModuleHost {
  private readonly runtimes = new Map<string, ModuleRuntime>();
  /** What each module has under way: ticks, requests, jobs, listeners, and what a switch left to do. */
  private readonly underWay = new Map<string, Set<Promise<unknown>>>();
  /** What follows each module's switches, one after another: off then on again quickly, the second waits. */
  private readonly switching = new Map<string, Promise<unknown>>();
  private readonly switches = new Map<string, number>();
  private core: Pick<CoreServices, 'worker'> | null = null;

  constructor(
    private readonly definitions: readonly PanelModule[],
    private readonly settings: Pick<SettingsService, 'getRaw' | 'setRaw'>,
    private readonly log: Logger,
  ) {}

  list(): readonly PanelModule[] {
    return this.definitions;
  }

  definition(id: string): PanelModule | undefined {
    return this.definitions.find((m) => m.id === id);
  }

  /** Whether a module is on. `core` (the owner of the core's own hooks) always is. */
  enabled(id: string): boolean {
    if (id === 'core') return true;
    const def = this.definition(id);
    if (!def) return false;
    const value = this.settings.getRaw(enabledKey(id));
    return typeof value === 'boolean' ? value : def.defaultOn;
  }

  /**
   * Switch a module on or off. Off, its jobs end with it: left in the queue, one would do its work
   * after all once the module is on again. What it keeps outside the panel follows in the background.
   */
  setEnabled(id: string, on: boolean): void {
    if (!this.definition(id)) throw new Error(`No module "${id}"`);
    const was = this.enabled(id);
    this.settings.setRaw(enabledKey(id), on);
    if (was === on) return;
    if (on) this.settings.setRaw(onSinceKey(id), Date.now());
    this.switches.set(id, this.switchCount(id) + 1);
    if (!on) this.endJobs(id);
    const runtime = this.runtimes.get(id);
    if (!runtime?.switched) return;
    const next = (this.switching.get(id) ?? Promise.resolve())
      .then(() => runtime.switched!(on))
      .catch((err: unknown) => {
        this.log.warn(`${id}: switching ${on ? 'on' : 'off'} left something undone: ${err instanceof Error ? err.message : String(err)}`);
      });
    this.switching.set(id, next);
    void this.track(id, next);
  }

  /** How often the module was switched while the panel runs: tells work that began before a switch from work begun since. */
  switchCount(id: string): number {
    return this.switches.get(id) ?? 0;
  }

  /** When the module was last switched on; 0 for one that never was off. It heard nothing of what happened before. */
  onSince(id: string): number {
    const at = this.settings.getRaw(onSinceKey(id));
    return typeof at === 'number' ? at : 0;
  }

  /** Cancel the module's jobs that wait, and ask those that run to stop at their next step. */
  endJobs(id: string): void {
    const def = this.definition(id);
    if (def?.jobs) this.core?.worker.endAll(Object.keys(def.jobs), notRun(def));
  }

  /** Note a piece of a module's work until it is over, for `settled` to wait for. Hands the work back. */
  track<T>(id: string, work: Promise<T>): Promise<T> {
    let set = this.underWay.get(id);
    if (!set) this.underWay.set(id, (set = new Set()));
    set.add(work);
    const over = () => void set.delete(work);
    work.then(over, over);
    return work;
  }

  /**
   * Wait until nothing of a module's is under way any more, `withinMs` at most; whether that came. A
   * module that is off begins nothing new, so what it kept can then be deleted for good.
   */
  async settled(id: string, withinMs: number): Promise<boolean> {
    const until = Date.now() + withinMs;
    for (;;) {
      const work = this.underWay.get(id);
      if (!work || work.size === 0) return true;
      const left = until - Date.now();
      if (left <= 0) return false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.allSettled([...work]), new Promise((resolve) => (timer = setTimeout(resolve, left)))]);
      clearTimeout(timer);
    }
  }

  /** Set every module up for this panel. Once, before the server, the worker and the schedulers. */
  load(ctx: Omit<ModuleContext, 'owner'>): void {
    this.core = ctx.core;
    for (const def of this.definitions) {
      if (this.runtimes.has(def.id)) continue;
      const whileOn = <A extends unknown[], T>(request: (...args: A) => Promise<T>) => async (...args: A): Promise<T> => {
        if (!this.enabled(def.id)) throw new ModuleOffError(def.name);
        return request(...args);
      };
      this.runtimes.set(def.id, def.setup({ ...ctx, fetch: whileOn(ctx.fetch), pageFetch: whileOn(ctx.pageFetch), owner: def.id }));
    }
  }

  /** A module's runtime for this panel, as its own code knows its type. */
  runtime<R extends ModuleRuntime>(id: string): R {
    const runtime = this.runtimes.get(id);
    if (!runtime) throw new Error(`Module "${id}" is not loaded`);
    return runtime as R;
  }

  /** Every module's background tasks, each with the module that owns it. */
  tasks(): (ModuleTask & { owner: string })[] {
    return this.definitions.flatMap((d) =>
      (this.runtimes.get(d.id)?.tasks ?? []).map((t) => ({ ...t, owner: d.id, tick: (how) => this.track(d.id, (async () => t.tick(how))()) })),
    );
  }

  publicPaths(): string[] {
    return [...this.runtimes.values()].flatMap((r) => [...(r.publicPaths ?? [])]);
  }

  /**
   * Each module's routes, in a scope of its own that answers 404 while the module is off. A request can
   * take its time to come in, so the switch is asked again right before the handler: one that was on
   * its way when the module was switched off does nothing, also when it is on again by then.
   */
  async registerRoutes(app: FastifyInstance, refusal: (def: PanelModule) => Error): Promise<void> {
    for (const def of this.definitions) {
      const runtime = this.runtimes.get(def.id);
      if (!runtime?.routes) continue;
      await app.register(async (scope) => {
        const began = new WeakMap<FastifyRequest, number>();
        scope.addHook('onRequest', async (req) => {
          if (!this.enabled(def.id)) throw refusal(def);
          began.set(req, this.switchCount(def.id));
        });
        const ready = (req: FastifyRequest) => {
          if (!this.enabled(def.id)) throw refusal(def);
          if (began.get(req) !== this.switchCount(def.id)) throw conflict(`${def.name} was switched off meanwhile. Try again.`);
        };
        // A request is under way until its handler is done, whether or not the caller still waits.
        const track = (work: Promise<unknown>) => this.track(def.id, work);
        scope.addHook('onRoute', (route) => {
          const { handler } = route;
          route.handler = function (req, reply) {
            ready(req);
            const out: unknown = handler.call(this, req, reply);
            return out instanceof Promise ? track(out) : out;
          };
        });
        runtime.routes!(scope);
      });
    }
  }

  /** For GET /api/meta: each module, whether it is on, and what it adds while it is. */
  meta(): Record<string, { name: string; enabled: boolean } & Record<string, unknown>> {
    const out: Record<string, { name: string; enabled: boolean } & Record<string, unknown>> = {};
    for (const def of this.definitions) {
      const on = this.enabled(def.id);
      const extra = on ? (this.runtimes.get(def.id)?.meta?.() ?? {}) : {};
      out[def.id] = { ...extra, name: def.name, enabled: on };
    }
    return out;
  }
}
