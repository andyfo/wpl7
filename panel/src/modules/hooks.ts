// @docs reference/modules
import type { Logger } from '../services/index.js';

/**
 * What the core tells its modules about, each after it happened. A module listens; the core never
 * waits for it and never learns whether anyone listened: a listener that throws, hangs or is slow
 * costs the core nothing, and the core works the same with no module at all.
 */
export interface PanelEvents {
  /**
   * A site got its first domains of its own, `domains[0]` the one the others redirect to: on going
   * live, with a container app's first route on one, or once it is made (new, from a package, or again
   * from the backup of a deleted site). It may not answer on them yet: their DNS can still point
   * elsewhere, and an app with mounts is made stopped. `searchEngines`: whether they may come, as
   * chosen for a WordPress site then; null when nobody was asked. Its WordPress can say otherwise.
   * `restored`: a deleted site, made again. What a module kept of it was deleted with it, and its domains
   * may be served elsewhere by now.
   */
  'site.wentLive': { siteId: number; slug: string; domains: string[]; searchEngines: boolean | null; restored: boolean };
  /**
   * A live site's own domains changed, primary first in both lists. Not sent for a go-live. For a site
   * hosted elsewhere: it took the new address WPL7 Connect found, on the same host when only http,
   * https or its folder changed.
   */
  'site.domainsChanged': { siteId: number; slug: string; before: string[]; after: string[] };
  /** The uptime check found the site down (enough failures in a row), or answering again. */
  'site.down': { siteId: number; slug: string; since: number };
  'site.up': { siteId: number; slug: string; downSince: number };
  /** A job ended, however it ended. */
  'job.finished': { id: number; type: string; siteId: number | null; status: 'succeeded' | 'failed' | 'canceled' };
  /**
   * WordPress said pages changed: published, updated, unpublished or deleted (the hooks drop-in,
   * services/siteHooks.ts). Only of the sites a module asks for with the filter `site.noteChanges`, only
   * what changed since the time it names, and only while the site's WordPress let search engines in;
   * `searchEngines` says whether it does now. `overflow`: more changed than the drop-in keeps; treat every
   * page as changed.
   */
  'site.contentChanged': { siteId: number; slug: string; changed: string[]; removed: string[]; overflow: boolean; searchEngines: boolean };
}

/**
 * What the core asks its modules for. Each filter is handed the value so far and hands it back,
 * changed or not; synchronous, so asking costs no waiting. A filter that throws is skipped.
 */
export interface PanelFilters {
  /**
   * From when on (ms) the site's changed pages are wanted: its WordPress notes them for `site.contentChanged`.
   * Null while nobody wants them. Where several modules do, the earliest time counts.
   */
  'site.noteChanges': { value: number | null; context: { siteId: number } };
  /** Lines the site's robots.txt gets after its own (services/siteHooks.ts writes them). */
  'site.robotsRules': { value: string[]; context: { siteId: number } };
  /** Meta tags every page of the site gets in its head, such as a service's proof that the site is yours. */
  'site.headTags': { value: { name: string; content: string }[]; context: { siteId: number } };
  /** WebSub hubs the site's feeds name, so readers that subscribe hear of new posts at once. */
  'site.feedHubs': { value: string[]; context: { siteId: number } };
}

export type EventName = keyof PanelEvents;
export type FilterName = keyof PanelFilters;

type Listener<K extends EventName> = (payload: PanelEvents[K]) => void | Promise<void>;
type Filter<K extends FilterName> = (value: PanelFilters[K]['value'], context: PanelFilters[K]['context']) => PanelFilters[K]['value'];

/** Who added a listener or a filter: `core`, or a module's id. A module's run only while it is on. */
export type HookOwner = string;

interface Entry<F> {
  owner: HookOwner;
  fn: F;
}

/**
 * The core's events and filters. Listeners run after the event, each on its own: one that throws
 * is logged and the others still run. A module that is switched off is skipped here, so it needs
 * no check of its own in every listener.
 */
export class Hooks {
  private readonly listeners = new Map<EventName, Entry<Listener<EventName>>[]>();
  private readonly filters = new Map<FilterName, Entry<Filter<FilterName>>[]>();

  constructor(
    private readonly log: Logger,
    /** Whether an owner's listeners and filters run now. The core's always do. */
    private readonly active: (owner: HookOwner) => boolean = () => true,
    /** Told of what each listener does until it is over: a module's own work (ModuleHost.track). */
    private readonly track: (owner: HookOwner, work: Promise<void>) => void = () => undefined,
  ) {}

  /** Listen to an event. Returns the way to stop listening. */
  on<K extends EventName>(event: K, owner: HookOwner, fn: Listener<K>): () => void {
    const list = this.listeners.get(event) ?? [];
    const entry = { owner, fn: fn as Listener<EventName> };
    list.push(entry);
    this.listeners.set(event, list);
    return () => {
      const at = list.indexOf(entry);
      if (at >= 0) list.splice(at, 1);
    };
  }

  /**
   * Tell the listeners, and return at once: they run after the caller's own work, never inside it.
   * What they do is theirs to log; an error of theirs ends up in the panel's log, not with the caller.
   */
  emit<K extends EventName>(event: K, payload: PanelEvents[K]): void {
    void this.emitAndWait(event, payload);
  }

  /** As emit, but resolves once every listener has finished. For tests, and for nothing in the core. */
  async emitAndWait<K extends EventName>(event: K, payload: PanelEvents[K]): Promise<void> {
    const list = (this.listeners.get(event) ?? []).filter((l) => this.active(l.owner));
    const run = async (l: Entry<Listener<EventName>>): Promise<void> => {
      // A tick later, so a listener that does its work synchronously still runs after the caller.
      await Promise.resolve();
      try {
        await (l.fn as Listener<K>)(payload);
      } catch (err) {
        this.log.warn(`${l.owner}: ${event} listener failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    await Promise.all(
      list.map((l) => {
        const work = run(l);
        this.track(l.owner, work);
        return work;
      }),
    );
  }

  addFilter<K extends FilterName>(name: K, owner: HookOwner, fn: Filter<K>): () => void {
    const list = this.filters.get(name) ?? [];
    const entry = { owner, fn: fn as unknown as Filter<FilterName> };
    list.push(entry);
    this.filters.set(name, list);
    return () => {
      const at = list.indexOf(entry);
      if (at >= 0) list.splice(at, 1);
    };
  }

  /** The value after every filter that is on, in the order they were added. */
  apply<K extends FilterName>(name: K, value: PanelFilters[K]['value'], context: PanelFilters[K]['context']): PanelFilters[K]['value'] {
    let out = value;
    for (const f of this.filters.get(name) ?? []) {
      if (!this.active(f.owner)) continue;
      try {
        out = (f.fn as unknown as Filter<K>)(out, context);
      } catch (err) {
        this.log.warn(`${f.owner}: ${name} filter failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return out;
  }
}

/**
 * Tell the modules what a change of a site's domains was, once it is saved: `site.wentLive` when it
 * has some of its own for the first time (`before` is null for a new site), `site.domainsChanged`
 * when a live one's changed, nothing when neither. The dev address is not one of its own.
 */
export function tellDomains(
  hooks: Pick<Hooks, 'emit'>,
  site: { id: number; slug: string; devHostname: string | null },
  before: { live: boolean; domains: string[] } | null,
  after: { live: boolean; domains: string[] },
  { searchEngines = null, restored = false }: Partial<Pick<PanelEvents['site.wentLive'], 'searchEngines' | 'restored'>> = {},
): void {
  const own = (d: { live: boolean; domains: string[] } | null) => (d?.live ? d.domains.filter((host) => host !== site.devHostname) : []);
  const [was, is] = [own(before), own(after)];
  if (is.length === 0) return;
  if (was.length === 0) hooks.emit('site.wentLive', { siteId: site.id, slug: site.slug, domains: is, searchEngines, restored });
  else if (was.join(' ') !== is.join(' ')) hooks.emit('site.domainsChanged', { siteId: site.id, slug: site.slug, before: was, after: is });
}
