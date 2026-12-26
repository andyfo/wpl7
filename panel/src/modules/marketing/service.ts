// @docs marketing/overview, marketing/sites
import { and, count, desc, eq, gte, inArray, isNotNull, lt, lte, max, sql, sum } from 'drizzle-orm';
import { conflict, isContainerApp, isExternal, jobs, ModuleOffError, siteScheme, sites, Turns, type CoreServices, type FetchFn, type Logger, type PageFetch, type SiteRow } from '../api.js';
import type {
  AiTraining,
  MarketingCheckDto,
  MarketingFleetRowDto,
  MarketingKeyName,
  MarketingSendDto,
  SiteMarketingDto,
} from '../../../shared/marketing/types.js';
import type { MarketingSetupBody } from '../../../shared/marketing/schemas.js';
import { BingClient, BingError, sameSite, type BingSite } from './bing/client.js';
import { BING_SYNC_EVERY_MS, type BingLive } from './bing/view.js';
import { fileElsewhere, ownHostNeeded, ownHostOf } from './google/searchConsole.js';
import { MAX_URLS as INDEXNOW_MAX_URLS, submitIndexNow } from './indexnow.js';
import { AI_TRAINING_LINES } from './robots.js';
import { during, marketingOf, MODULE_ID, RunOverError, runIsOver } from './runtime.js';
import { mktPages, mktQueue, mktSends, mktSentPages, mktSites, siteSearchConsole, siteSearchDaily } from './schema.js';
import type { MarketingSettingsStore } from './settings.js';
import { placeKey } from './siteFiles.js';
import { feedTopicsFor, publishWebSub } from './websub.js';

export type MktSiteRow = typeof mktSites.$inferSelect;

/** What a send did. */
export interface Delivery {
  /** The addresses done with: sent, or not the site's address to send. */
  done: string[];
  /** How many went. */
  sent: number;
  /** Whether all of the site's went. */
  ok: boolean;
  /** Why the rest did not, where only some went. */
  why?: string;
}

/** An API key as a run of requests uses it (MarketingService.keyInUse). */
export interface KeyInUse {
  readonly key: string;
  /** For the requests made with it: refused once Settings has another key, or none. */
  readonly fetch: FetchFn;
  /** Whether it is still the one in Settings. */
  stands(): boolean;
  /** What the service said of it, for Settings to show; null once it works. Nothing is noted of a key that was changed since. */
  note(problem: string | null): void;
}

export type SendService = MarketingSendDto['service'];
/** What a send is for: the site's changes, a person's Send home page now, or a set-up. */
type SendFor = 'queue' | 'now' | 'setup';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
/** Pages a site may have waiting; past it the oldest are dropped, for the engines to find in its sitemap. */
const MAX_QUEUED = 10_000;
/** Addresses in one statement, where they are named one by one. */
const SQL_BATCH = 500;
/** Sends kept for the Sent list. */
const SENDS_KEEP_MS = 90 * DAY;
/** How long a page that went out may take to come into its site's sitemap. */
const UNLISTED_KEEP_MS = 30 * DAY;
/** After a send that failed, wait this long before the next try: 1 min, 5 min, 30 min, 2 h. */
const BACKOFF_MS = [MIN, 5 * MIN, 30 * MIN, 120 * MIN];
/** Pages sent in one go: IndexNow takes 10,000; Bing's own API 500. */
const BING_BATCH = 500;

/** The ways a site's pages go: to IndexNow, or to Bing with this key. What one has them wait for holds up no other. */
const toIndexNow = (siteId: number) => `${siteId} indexnow`;
const toBing = (siteId: number, key: string) => `${siteId} bing ${key}`;

/** An address as `new URL()` writes it, which is how the pages of a sitemap are kept; as it is when it is none. */
function asListed(url: string): string {
  try {
    return new URL(url).href;
  } catch {
    return url;
  }
}

/** Lines in the Sent list's message column are kept this short. */
const clip = (text: string, max = 300) => (text.length > max ? `${text.slice(0, max)}…` : text);

/**
 * Marketing's part of each site: whether it is set up, the pages waiting to be sent and where
 * they went, its IndexNow key and its checks. Nothing is sent for a site that is not set up.
 */
export class MarketingService {
  /** A robots.txt, or a page that was fine, that does not answer is asked again this much later (checks.ts, watch.ts). */
  retryMs = 5_000;
  /** After a send that failed, by the way it went (`way`): when the next try may go. */
  private readonly backoff = new Map<string, { failures: number; nextAt: number }>();
  /** Sites to set up (again) once the job that changed them is over (startSetups). */
  readonly setupDue = new Set<number>();
  /**
   * Sites whose sitemaps are to be read again soon, from when, and until when a read that fails is
   * tried again: WordPress said more changed than it kept a list of (tasks.ts). `done`: the sitemaps
   * whose pages were sent for it already.
   */
  readonly sitemapsDue = new Map<number, { from: number; until: number; done?: ReadonlySet<string> }>();
  /**
   * Sites of whose sitemaps not all answered yet since sending was turned on (`since`): `files` are those that
   * did, in which what is new counts from then on (pages.ts).
   */
  readonly readSince = new Map<number, { since: number; files: ReadonlySet<string> }>();
  /** Sites whose top pages are to be fetched again soon: an update, going live or a domain change (watch.ts). */
  readonly watchDue = new Set<number>();
  /** What Bing said when a site's Bing view was last opened, and of which address (bing/view.ts). */
  readonly bingLive = new Map<number, { at: number; url: string; value: BingLive }>();
  /** What Bing is asked of its account is numbered in the order it is asked, and what is kept of a site with it (keepBing). */
  private bingAsked = 0;
  private readonly bingKept = new Map<number, number>();
  /** From when on Bing is asked again about the sites it has not verified (task marketing-bing). */
  bingRecheckAt = 0;
  /** Properties whose URL Inspection allowance is used up, each with the day it was (google/inspect.ts). */
  readonly inspectSpent = new Map<string, string>();
  /**
   * Work on the files Marketing keeps in a site, one piece at a time for each site (siteFiles.ts). A
   * switch-off takes its turn too, so a file whose write was under way is on the list by then.
   */
  readonly fileTurns = new Turns<number>();
  /**
   * The IndexNow keys of sites that have none yet, whose file was tried: the site may have it, though it never
   * said so before nobody waited for that any more. The next try uses the same one, and it is taken out with the others.
   */
  readonly triedKeys = new Map<number, string>();
  private readonly looks = new Turns<string>();

  constructor(
    readonly core: CoreServices,
    readonly settings: MarketingSettingsStore,
    readonly fetch: FetchFn,
    /** Pages the site's own address names: its robots.txt, sitemaps, home page, key file. */
    readonly pageFetch: PageFetch,
    readonly log: Logger,
  ) {}

  /**
   * Whether Marketing is on now, and what the run that asks is for still stands (runtime.ts, `during`).
   * Without either every request is refused, so what runs through many asks between them, and ends there
   * rather than counting each as a failure.
   */
  get isOn(): boolean {
    return this.core.modules.enabled(MODULE_ID) && !runIsOver();
  }

  /** Between a run's requests and keeping what they gave: refused by a switch-off, or by Stop, they say nothing of the site. */
  assertOn(): void {
    if (!this.core.modules.enabled(MODULE_ID)) throw new ModuleOffError('Marketing');
    if (runIsOver()) throw new RunOverError();
  }

  /**
   * An API key for a run of requests; null when none is saved. Changing or removing it in Settings ends its
   * use at the next request, so a run asks whether it still `stands` before it takes an error for the site's.
   */
  keyInUse(name: MarketingKeyName): KeyInUse | null {
    const key = this.settings.key(name);
    if (!key) return null;
    const stands = () => this.settings.key(name) === key;
    return {
      key,
      stands,
      fetch: async (url, init) => {
        if (!stands()) throw conflict('The key was changed or removed.');
        return this.fetch(url, init);
      },
      note: (problem) => {
        if (stands()) this.settings.setProblem(name, problem);
      },
    };
  }

  /**
   * One look at a site at a time, for each kind of look: two at once, and the one that began first, with
   * the older answers, could have the last word. `work` gets the site as it is in its turn, and reads what
   * it compares with there.
   */
  lookAt<T>(what: 'sitemaps' | 'checks' | 'top pages' | 'speed', site: SiteRow, work: (site: SiteRow) => Promise<T>): Promise<T> {
    return this.looks.take(`${what} ${site.id}`, () => work(this.site(site.id) ?? site));
  }

  /** The data was deleted (ModuleRuntime.forget): nothing of it stays in memory. */
  forget(): void {
    this.backoff.clear();
    this.setupDue.clear();
    this.sitemapsDue.clear();
    this.readSince.clear();
    this.watchDue.clear();
    this.bingLive.clear();
    this.bingKept.clear();
    this.inspectSpent.clear();
    this.triedKeys.clear();
  }

  // ------------------------------------------------------------ rows

  row(siteId: number): MktSiteRow | undefined {
    return this.core.db.select().from(mktSites).where(eq(mktSites.siteId, siteId)).get();
  }

  ensureRow(siteId: number): MktSiteRow {
    this.core.db.insert(mktSites).values({ siteId }).onConflictDoNothing().run();
    return this.row(siteId)!;
  }

  update(siteId: number, patch: Partial<Omit<MktSiteRow, 'siteId'>>): MktSiteRow {
    const row = this.ensureRow(siteId);
    if (Object.values(patch).every((v) => v === undefined)) return row;
    this.core.db.update(mktSites).set(patch).where(eq(mktSites.siteId, siteId)).run();
    return this.row(siteId)!;
  }

  /**
   * Refuse a second queued or running job of this type for the site. The jobs that touch nothing
   * on a site (AI answers, a speed test) are queued without holding it, so its backups, updates and
   * restores go on meanwhile; this keeps them to one at a time per site all the same.
   */
  refuseSecond(type: 'marketing.aiAnswers' | 'marketing.speedTest', site: SiteRow): void {
    const active = this.core.db
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.type, type), eq(jobs.siteSlug, site.slug), inArray(jobs.status, ['queued', 'running'])))
      .get();
    if (active) throw conflict(`One is queued or running already: job #${active.id}.`);
  }

  site(siteId: number): SiteRow | undefined {
    return this.core.db.select().from(sites).where(eq(sites.id, siteId)).get();
  }

  // ------------------------------------------------------------ the site's address

  /**
   * Where visitors reach the site, without a trailing slash: its own primary domain, or for a site
   * hosted elsewhere where WPL7 Connect found it. Null for a hosted site that has only its dev
   * address: that is not one to tell search engines about.
   */
  origin(site: SiteRow): string | null {
    if (isExternal(site)) {
      const home = this.core.connections.findForSite(site.id)?.homeUrl;
      if (!home) return null;
      try {
        return new URL(home).origin;
      } catch {
        return null;
      }
    }
    const host = ownHostOf(site);
    return host ? `${siteScheme(this.core.config.tlsMode)}://${host}` : null;
  }

  /** Why the site has no address search engines may know; null when it has one. */
  noAddress(site: SiteRow): string | null {
    if (this.origin(site)) return null;
    return isExternal(site) ? 'WPL7 Connect has not said where the site is yet.' : ownHostNeeded(site);
  }

  /** The site's home page, ending in /, as `new URL()` writes it. A site hosted elsewhere may live in a folder. */
  home(site: SiteRow): string | null {
    const origin = this.origin(site);
    if (!origin) return null;
    if (!isExternal(site)) return `${origin}/`;
    const { pathname } = new URL(this.core.connections.findForSite(site.id)!.homeUrl!);
    return `${origin}${pathname.replace(/\/?$/, '/')}`;
  }

  /**
   * Whether an address is one to send for the site: its home page, or a page under it. The site's
   * IndexNow key file is there, and is good for nothing outside: one such address, on the host's root
   * or on the site's other name (www or not), has IndexNow refuse all those sent with it.
   */
  sendable(site: SiteRow): (url: string) => boolean {
    const home = this.home(site);
    return (url) => {
      try {
        return home !== null && new URL(url).href.startsWith(home);
      } catch {
        return false;
      }
    };
  }

  /**
   * Where a file has to be added by hand, for people; null where the panel can write it. A container app
   * serves only what its image holds, and WPL7 Connect writes only in WordPress's folder, which may
   * not be the site's home: there a file shows nobody that the home is the site's own.
   */
  byHand(site: SiteRow): string | null {
    if (isContainerApp(site)) return "the app's root";
    const home = this.home(site);
    return isExternal(site) && home && fileElsewhere(this.core.connections, site, home) ? home : null;
  }

  /**
   * Whether the site goes into the panel's account at Google (Search Console) or Bing: what was chosen for
   * it, else yes for a site hosted here and no for one hosted elsewhere. That one is often a customer's, who
   * has it in accounts of their own. Unlink keeps it out of Google whatever was chosen.
   */
  uses(account: 'google' | 'bing', site: SiteRow, row = this.row(site.id)): boolean {
    if (account === 'google' && row?.googleUnlinked) return false;
    return (account === 'google' ? row?.useGoogle : row?.useBing) ?? !isExternal(site);
  }

  /** Keep what was ticked for a set-up; an account that was left out stays as chosen before. Google ticked anew is the last word on an Unlink too. */
  choose(siteId: number, { google, bing }: MarketingSetupBody): void {
    this.update(siteId, { useGoogle: google, useBing: bing, googleUnlinked: google === undefined ? undefined : false });
  }

  /**
   * The site as Bing Webmaster Tools lists it, and whether the account of the Bing key has it verified
   * (recheckBing). Null when it was never there, when it is not to be, and once it moved: what Bing said was
   * of its old address, until it is set up at the new one.
   */
  atBing(site: SiteRow, row = this.row(site.id)): { url: string; verified: boolean } | null {
    const home = this.home(site);
    return row?.bingSite && home && this.uses('bing', site, row) && sameSite(row.bingSite, home) ? { url: row.bingSite, verified: row.bingVerified } : null;
  }

  /**
   * Keep how the account of the Bing key has the site, unless an answer that was asked for later is kept
   * already. When that changes, whatever else Bing said of the site before is dropped.
   */
  keepBing(siteId: number, url: string, verified: boolean, asked = ++this.bingAsked): void {
    if ((this.bingKept.get(siteId) ?? 0) > asked) return;
    this.bingKept.set(siteId, asked);
    const row = this.ensureRow(siteId);
    if (row.bingSite === url && row.bingVerified === verified) return;
    this.update(siteId, { bingSite: url, bingVerified: verified, bingSyncError: null });
    this.bingLive.delete(siteId);
  }

  /**
   * Ask Bing which sites the account of its key has verified, and keep it for each site that was put in Bing.
   * What is kept of them was said to the key before, which may be another account's, or before Bing took one
   * off. A site this account does not have keeps its address here: its own account's key, saved again, finds
   * it. When Bing does not answer, nothing changes. A site it has not verified is asked about again later
   * (bingRecheckAt): it may be verified at Bing by hand, or the last question had no answer.
   */
  async recheckBing(): Promise<void> {
    const key = this.keyInUse('bing');
    const put = this.core.db.select({ siteId: mktSites.siteId }).from(mktSites).where(isNotNull(mktSites.bingSite)).all();
    if (!key || put.length === 0) return;
    const asked = ++this.bingAsked;
    // Sooner without an answer than after one.
    this.bingRecheckAt = Date.now() + 60 * MIN;
    let listed: BingSite[];
    try {
      listed = await new BingClient(key.key, key.fetch).getUserSites();
    } catch (err) {
      if (err instanceof BingError && err.keyRefused) key.note(err.message);
      return;
    }
    if (!this.isOn || !key.stands()) return;
    this.bingRecheckAt = Date.now() + BING_SYNC_EVERY_MS;
    for (const { siteId } of put) {
      // None once the site is deleted.
      const url = this.row(siteId)?.bingSite;
      if (!url) continue;
      const at = listed.find((x) => sameSite(x.url, url));
      this.keepBing(siteId, at?.url ?? url, at?.verified ?? false, asked);
    }
  }

  /** After a request Bing refused: a key it does not take shows in Settings, and a site it does not let the key use is asked about again. */
  async heedBing(key: KeyInUse, err: unknown): Promise<void> {
    if (!(err instanceof BingError)) return;
    if (err.keyRefused) key.note(err.message);
    if (err.reason === 'not-authorized' && key.stands()) await this.recheckBing();
  }

  /** Settings has another Bing key now, or none: what Bing said until then, it said to the one before. */
  async bingKeyChanged(): Promise<void> {
    this.bingLive.clear();
    this.core.db.update(mktSites).set({ bingSyncError: null }).run();
    await this.recheckBing();
  }

  /** Why the site's own pages are not opened now; null when they are. A site someone disconnected is left alone. */
  cannotOpen(site: SiteRow): string | null {
    if (site.status === 'stopped') return 'The site is stopped. Start it first.';
    if (site.status === 'disconnected') return 'The site is disconnected. Reconnect it first.';
    return this.noAddress(site);
  }

  /** Whether the site can be set up, and why not. */
  canSetUp(site: SiteRow): SiteMarketingDto['canSetUp'] {
    if (site.status === 'deleting' || site.status === 'provisioning') return { ok: false, reason: 'The site is not ready.' };
    const blocked = this.cannotOpen(site);
    if (blocked) return { ok: false, reason: blocked };
    if (!isExternal(site) && this.core.config.tlsMode === 'none') return { ok: false, reason: 'The panel serves sites over plain http here.' };
    return { ok: true };
  }

  /**
   * Start the set-ups that wait (setupDue), all or one site's: one job per site at a time. A stopped
   * site's waits until it runs: the set-up opens its pages and writes into it. A WordPress site that
   * keeps search engines out, as a staging site does, is left to a person. One whose WordPress does
   * not answer is asked again the next time.
   */
  async startSetups(only?: number): Promise<void> {
    for (const siteId of [...this.setupDue]) {
      if (!this.isOn) return;
      if (only !== undefined && siteId !== only) continue;
      const waiting = this.setupReady(siteId);
      if (!waiting) continue;
      // Stop, or a setup a person asks for, ends the asking.
      const allowed = await during(() => this.setupDue.has(siteId), () => this.letsEnginesIn(waiting));
      // It took a moment: Stop, the switch, the setting or another job may have come first.
      const site = this.isOn ? this.setupReady(siteId) : null;
      if (!site || allowed === null) continue;
      if (!allowed) {
        this.setupDue.delete(siteId);
        this.log.info(`Marketing: ${site.slug} was not set up on its own: its WordPress keeps search engines out`);
        continue;
      }
      try {
        this.core.worker.enqueue('marketing.setup', { siteId, by: null }, { id: site.id, slug: site.slug, serverId: site.serverId }, { lane: 'marketing', siteSlug: site.slug });
        this.setupDue.delete(siteId);
      } catch {
        // Another job got there first: the next tick tries again.
      }
    }
  }

  /** The site, when its set-up waits and could start now. One that cannot be set up, or not on its own, waits no more. */
  private setupReady(siteId: number): SiteRow | null {
    if (!this.setupDue.has(siteId)) return null;
    const site = this.site(siteId);
    if (site?.status === 'stopped') return null;
    if (!site || !this.canSetUp(site).ok || !this.setsUpAlone(siteId)) {
      this.setupDue.delete(siteId);
      return null;
    }
    return this.core.worker.activeSiteJob(siteId) ? null : site;
  }

  /**
   * Whether the panel sets the site up on its own: one set up before, at its new address; any other when it
   * goes live, if that was chosen for it, or else in Settings.
   */
  setsUpAlone(siteId: number): boolean {
    const row = this.row(siteId);
    return !!row?.setUpAt || (row?.onLive ?? this.settings.get().tellOnLive);
  }

  /** Whether going live will set the site up. Null where there is no question: it is live or set up already, or not a WordPress site hosted here. */
  private onLive(site: SiteRow, row: MktSiteRow | undefined): boolean | null {
    return !isExternal(site) && site.app === 'wordpress' && !row?.setUpAt && !this.origin(site) ? this.setsUpAlone(site.id) : null;
  }

  /**
   * Whether a site lets search engines in, as far as the panel can tell: WordPress has a setting for it, asked
   * for here or through WPL7 Connect. Null when WordPress does not answer, or what it is asked for ends
   * meanwhile. A request of the core's, so it is asked here first whether it may go.
   */
  async letsEnginesIn(site: SiteRow): Promise<boolean | null> {
    this.assertOn();
    if (isExternal(site)) return this.core.connections.searchEnginesAllowed(site, { canceled: () => !this.isOn });
    if (site.app !== 'wordpress') return true;
    try {
      return await this.core.servers.handleFor(site.serverId).wp.searchEnginesAllowed(site.containerName);
    } catch {
      return null;
    }
  }

  /** How a site's changed pages are found: WordPress says (services/siteHooks.ts), or its sitemaps are read. */
  changesFrom(site: SiteRow): SiteMarketingDto['changesFrom'] {
    return !isExternal(site) && site.app === 'wordpress' ? 'wordpress' : 'sitemaps';
  }

  /**
   * From when on the site's changed pages are sent; null while they are not. What changed before sending was
   * turned on, for the site or with Marketing, stays unsaid: whoever turned it off meant that. Both ways of
   * finding changes may come upon it later: WordPress notes on until its plugin is taken away, and a site's
   * sitemaps are read hours apart.
   */
  sendsSince(siteId: number): number | null {
    const row = this.row(siteId);
    return row?.setUpAt && row.notify ? Math.max(row.sendsSince ?? 0, this.core.modules.onSince(MODULE_ID)) : null;
  }

  /**
   * Have the site's WordPress note its changed pages from here on, rather than from its next cron run, up to 5
   * minutes later. That run puts right what fails here, and what a server that does not answer now has missed.
   */
  async noteChanges(site: SiteRow): Promise<void> {
    if (this.changesFrom(site) !== 'wordpress') return;
    const server = this.core.servers.handleFor(site.serverId);
    if (server.row.status !== 'unreachable') await this.core.siteHooks.ensure(server, site);
  }

  /**
   * The same once sending is turned on again, for one site or with Marketing for all: someone may change a page
   * right after. Not while a job works on the site, which may put other files in place.
   */
  async noteAgain(site: SiteRow): Promise<void> {
    if (this.sendsSince(site.id) === null || this.cannotOpen(site) !== null || this.core.worker.activeSiteJob(site.id)) return;
    await this.noteChanges(site).catch(() => this.core.siteHooks.forget(site.id));
  }

  /** Marketing was switched on: every site that sends its changes, one after another. */
  async noteAllAgain(): Promise<void> {
    for (const { siteId } of this.core.db.select({ siteId: mktSites.siteId }).from(mktSites).where(isNotNull(mktSites.setUpAt)).all()) {
      const site = this.site(siteId);
      if (site && this.isOn) await this.noteAgain(site);
    }
  }

  aiTrainingOf(row: MktSiteRow | undefined): AiTraining {
    return (row?.aiTraining as AiTraining | null) ?? this.settings.get().aiTraining;
  }

  /** The lines a site's robots.txt gets from Marketing (core filter `site.robotsRules`). */
  robotsLines(siteId: number): string[] {
    return this.aiTrainingOf(this.row(siteId)) === 'block' ? [...AI_TRAINING_LINES] : [];
  }

  // ------------------------------------------------------------ the queue

  /** Pages to send for a set-up site that sends; returns how many were added. Only its own addresses. */
  queue(site: SiteRow, urls: string[], kind: 'changed' | 'removed'): number {
    if (urls.length === 0) return 0;
    const row = this.row(site.id);
    if (!row?.setUpAt || !row.notify) return 0;
    // More than may wait: a sitemap lists its newest pages last.
    const own = urls.map(asListed).filter(this.sendable(site)).slice(-MAX_QUEUED);
    if (own.length === 0) return 0;
    const now = Date.now();
    const add = this.core.db
      .insert(mktQueue)
      .values({ siteId: site.id, url: sql.placeholder('url'), kind, queuedAt: now })
      .onConflictDoUpdate({ target: [mktQueue.siteId, mktQueue.url], set: { kind, queuedAt: now } })
      .prepare();
    this.core.db.transaction(() => own.forEach((url) => add.run({ url })));
    // Only the newest wait.
    const waiting = this.queued(site.id);
    if (waiting > MAX_QUEUED) {
      this.core.db.run(
        sql`DELETE FROM mkt_queue WHERE site_id = ${site.id} AND url IN (SELECT url FROM mkt_queue WHERE site_id = ${site.id} ORDER BY queued_at ASC LIMIT ${waiting - MAX_QUEUED})`,
      );
    }
    return own.length;
  }

  /** The pages that wait to be sent for a site, the longest-waiting first: as many as go at once. */
  waiting(siteId: number): string[] {
    return this.core.db
      .select({ url: mktQueue.url })
      .from(mktQueue)
      .where(eq(mktQueue.siteId, siteId))
      .orderBy(mktQueue.queuedAt)
      .limit(INDEXNOW_MAX_URLS)
      .all()
      .map((r) => r.url);
  }

  queued(siteId: number): number {
    return this.core.db.select({ n: count() }).from(mktQueue).where(eq(mktQueue.siteId, siteId)).get()?.n ?? 0;
  }

  /** More changed than WordPress kept a list of: the home page now, the rest from the sitemaps (tasks.ts). */
  queueAll(site: SiteRow): void {
    const home = this.home(site);
    // Only for a site that sends: turned on later, it starts from what changes then.
    if (home && this.queue(site, [home], 'changed') > 0) this.sitemapsDue.set(site.id, { from: 0, until: Date.now() + DAY });
  }

  /** What waits to be sent for a site is not to go any more: it was stopped, does not send, or keeps search engines out. */
  dropWaiting(siteId: number): void {
    this.core.db.delete(mktQueue).where(eq(mktQueue.siteId, siteId)).run();
    this.sitemapsDue.delete(siteId);
  }

  /**
   * Whether a set-up of the site is under way, or about to start. It sends all of the site's pages, those that
   * wait among them. Sent beside it as well, they would go twice, and Bing counts each. What still waits after
   * it goes with the next tick.
   */
  private settingUp(siteId: number): boolean {
    return this.setupDue.has(siteId) || this.core.worker.activeSiteJob(siteId)?.type === 'marketing.setup';
  }

  /**
   * Why no more pages of the site go out now, for people; null while they may. A run asks before each request:
   * Stop, Send changed pages off and the switch end it there, and a set-up what the queue was sending.
   */
  private sendingEnded(siteId: number, why: SendFor): string | null {
    const row = this.row(siteId);
    if (!this.isOn || !row?.setUpAt || !(why === 'now' || row.notify)) return 'sending was turned off.';
    return why === 'queue' && this.settingUp(siteId) ? 'the setup sends the others.' : null;
  }

  /**
   * The site and its row, when what waits for it can go now. A site that is not to send any more has it
   * dropped. A stopped one's waits until it runs, as what the engines would find there is an error, and a
   * disconnected one's until it is connected again. While a site is set up, what waits goes with that.
   */
  private sender(siteId: number): { site: SiteRow; row: MktSiteRow } | null {
    const site = this.site(siteId);
    const row = this.row(siteId);
    if (!site || !row?.setUpAt || !row.notify || !this.origin(site)) {
      this.dropWaiting(siteId);
      return null;
    }
    return this.cannotOpen(site) === null && !this.settingUp(siteId) ? { site, row } : null;
  }

  /** The way a site's pages go as Settings, and what was chosen for it, are now (deliver). */
  private way(site: SiteRow): string {
    return this.settings.get().indexNow ? toIndexNow(site.id) : toBing(site.id, this.uses('bing', site) ? this.settings.key('bing') : '');
  }

  /** Whether there is a service to send the site's pages to (deliver). */
  private somewhere(site: SiteRow, row: MktSiteRow): boolean {
    return this.settings.get().indexNow || (this.settings.key('bing') !== '' && !!this.atBing(site, row)?.verified);
  }

  /**
   * Send what is waiting, site by site (task marketing-notify, every minute): to IndexNow, which
   * Bing and the other engines that take it share, or to Bing's own API when IndexNow is off. A
   * site whose send failed waits a while; its pages stay queued. Its WordPress is asked first
   * whether search engines may come: it may have closed to them while the pages waited.
   */
  async sendQueued(now = Date.now()): Promise<{ sites: number; urls: number; failed: number }> {
    const due = this.core.db.select({ siteId: mktQueue.siteId }).from(mktQueue).groupBy(mktQueue.siteId).all();
    let sitesSent = 0;
    let urls = 0;
    let failed = 0;
    for (const { siteId } of due) {
      // Switched off meanwhile: what waits goes when it is on again.
      if (!this.isOn) break;
      const waiting = this.sender(siteId);
      if (!waiting || !this.somewhere(waiting.site, waiting.row)) continue;
      const way = this.way(waiting.site);
      const wait = this.backoff.get(way);
      if (wait && wait.nextAt > now) continue;
      const allowed = await during(() => this.sender(siteId) !== null, () => this.letsEnginesIn(waiting.site));
      if (!this.isOn) break;
      if (allowed === false) {
        this.dropWaiting(siteId);
        continue;
      }
      // Asking took a moment: as the site is now.
      const sender = this.sender(siteId);
      if (!sender) continue;
      const { site, row } = sender;
      if (allowed === null) {
        // A job that updates the site, or puts another copy in place, is no failure: a minute later again.
        if (this.core.worker.activeSiteJob(siteId)) continue;
        this.record(siteId, this.settings.get().indexNow ? 'indexnow' : 'bing', this.queued(siteId), false, null, 'Not sent yet: WordPress did not answer.', this.home(site));
        failed++;
        this.backOff(way, wait, now);
        continue;
      }
      const picked = Date.now();
      const d = await this.deliver(site, row, this.waiting(siteId), 'queue');
      if (d === null) continue;
      this.dequeue(siteId, d.done, picked);
      if (d.sent > 0) sitesSent++;
      urls += d.sent;
      if (d.ok) {
        this.backoff.delete(way);
      } else if (this.way(site) === way && this.sendingEnded(siteId, 'queue') === null) {
        // Another way by now, or a set-up that began, is no failure: the rest goes that way next, or with it.
        failed++;
        this.backOff(way, wait, now);
      }
    }
    return { sites: sitesSent, urls, failed };
  }

  /** Take pages that are done with off the queue. One that changed again after they were `picked` still waits. */
  dequeue(siteId: number, urls: string[], picked: number): void {
    for (let i = 0; i < urls.length; i += SQL_BATCH) {
      this.core.db
        .delete(mktQueue)
        .where(and(eq(mktQueue.siteId, siteId), inArray(mktQueue.url, urls.slice(i, i + SQL_BATCH)), lte(mktQueue.queuedAt, picked)))
        .run();
    }
  }

  /** A site's send failed: the next try waits, longer each time. `had` is what it waited for before this one. */
  private backOff(way: string, had: { failures: number; nextAt: number } | undefined, now: number): void {
    const failures = (had?.failures ?? 0) + 1;
    const nextAt = now + BACKOFF_MS[Math.min(failures, BACKOFF_MS.length) - 1]!;
    // A service that said how long to wait (holdOff) is waited for at least that long.
    const asked = this.backoff.get(way);
    this.backoff.set(way, { failures, nextAt: asked && asked !== had && asked.nextAt > nextAt ? asked.nextAt : nextAt });
  }

  /**
   * Send `urls` of a site: IndexNow when it is on, else Bing's own API when there is a key and Bing
   * verified the site. Null when there is nowhere to send (`nowhere` says why). Settings are asked again
   * after each wait: a service turned off meanwhile gets nothing more.
   */
  async deliver(site: SiteRow, row: MktSiteRow, all: string[], why: SendFor): Promise<Delivery | null> {
    const indexNow = () => this.settings.get().indexNow;
    const home = this.home(site)!;
    // The others are done with too: left out, rather than failing the rest.
    const own = this.sendable(site);
    const urls: string[] = [];
    const others: string[] = [];
    for (const url of all) (own(url) ? urls : others).push(url);
    if (urls.length === 0) return { done: all, sent: 0, ok: true };
    let key = indexNow() ? row.indexNowKey : null;
    let noKey: string | null = null;
    if (indexNow() && !key) {
      // Set up while IndexNow was off, or its key file could not be written then.
      try {
        key = await placeKey(this, site, () => {
          if (this.sendingEnded(site.id, why)) throw conflict('Sending was turned off.');
        });
      } catch (err) {
        noKey = `The IndexNow key file could not be written: ${err instanceof Error ? err.message : String(err)}`;
      }
      if (this.sendingEnded(site.id, why)) return { done: others, sent: 0, ok: false };
      if (!indexNow()) key = noKey = null;
    }
    if (key) {
      const res = await submitIndexNow(this.fetch, {
        host: new URL(home).hostname,
        key,
        keyLocation: `${home}${key}.txt`,
        urls: urls.slice(0, INDEXNOW_MAX_URLS),
      }).catch((err: unknown) => ({ ok: false, status: null, message: err instanceof Error ? err.message : String(err), retryAfterMs: null }));
      this.record(site.id, 'indexnow', urls.length, res.ok, res.status, res.message, urls[0]!);
      if (res.retryAfterMs) this.holdOff(toIndexNow(site.id), res.retryAfterMs);
      if (res.ok) this.markSent(site.id, urls);
      if (res.ok && why !== 'setup') await this.pingFeeds(site, why);
      return res.ok ? { done: all, sent: urls.length, ok: true } : { done: others, sent: 0, ok: false };
    }
    const bingKey = this.keyInUse('bing');
    const atBing = this.atBing(site, row);
    if (bingKey && atBing?.verified) {
      const bing = new BingClient(bingKey.key, bingKey.fetch);
      const way = toBing(site.id, bingKey.key);
      const sent: string[] = [];
      /** `why`: what kept Bing from taking them all. */
      const done = (why: string | null): Delivery => {
        if (sent.length > 0) {
          this.record(site.id, 'bing', sent.length, true, 200, why && `Bing took ${sent.length} of ${urls.length}: ${why}`, sent[0]!);
          this.markSent(site.id, sent);
        }
        return { done: [...others, ...sent], sent: sent.length, ok: why === null, ...(why ? { why } : {}) };
      };
      /** Whether the pages still go to Bing, with this key. */
      const stands = () => bingKey.stands() && this.uses('bing', site);
      /** What ended while Bing was asked: sending, or the way there. Null while neither did. */
      const ended = (): Delivery | Promise<Delivery | null> | null => {
        const over = this.sendingEnded(site.id, why);
        if (over) return done(over);
        if (stands()) return null;
        // With nothing sent yet, from the start again as the choices are now.
        if (sent.length === 0) return this.deliver(site, this.row(site.id) ?? row, all, why);
        return done(bingKey.stands() ? 'the site is not to be in Bing any more.' : 'the Bing key was changed or removed.');
      };
      try {
        // Bing refuses a whole batch bigger than what the site's quota has left: as many as it takes,
        // and the rest wait for the next day.
        const quota = await bing.getUrlSubmissionQuota(atBing.url);
        if (!stands()) return ended();
        const left = Math.min(quota.daily, quota.monthly);
        for (let at = 0; at < Math.min(urls.length, left); at += BING_BATCH) {
          const over = ended();
          if (over) return over;
          const part = urls.slice(at, Math.min(at + BING_BATCH, left));
          await bing.submitUrlBatch(atBing.url, part);
          sent.push(...part);
        }
        bingKey.note(null);
        if (sent.length < urls.length) {
          this.holdOff(way, BACKOFF_MS.at(-1)!);
          if (sent.length === 0) this.record(site.id, 'bing', urls.length, false, null, "The site's quota at Bing is used up for today.", urls[0]!);
          return done("the site's quota for today is used up.");
        }
        return done(null);
      } catch (err) {
        // Refused by a switch-off, or said of a key or a site that is not to be used any more: nothing to wait out.
        if (!this.isOn || !stands()) return ended();
        const message = err instanceof Error ? err.message : String(err);
        // Bing slows the whole account down, for an hour or more; a used-up quota lasts the day.
        if (err instanceof BingError && (err.reason === 'throttled' || err.reason === 'quota')) this.holdOff(way, BACKOFF_MS.at(-1)!);
        this.record(site.id, 'bing', urls.length - sent.length, false, err instanceof BingError ? err.httpStatus || null : null, message, urls[sent.length]!);
        await this.heedBing(bingKey, err);
        return done(message);
      }
    }
    if (noKey) {
      this.record(site.id, 'indexnow', urls.length, false, null, noKey, urls[0]!);
      return { done: others, sent: 0, ok: false };
    }
    return null;
  }

  /** Why there is nowhere to send a site's pages (deliver), for people. */
  nowhere(site: SiteRow): string {
    const bing = !this.settings.key('bing') ? 'there is no Bing key' : this.uses('bing', site) ? 'Bing has not verified the site' : 'the site is not in Bing';
    return `Nowhere to send pages: IndexNow is off in Settings → Marketing, and ${bing}.`;
  }

  /** Don't send the site's pages this way again for `ms`: the service asked to wait. */
  private holdOff(way: string, ms: number): void {
    const had = this.backoff.get(way);
    this.backoff.set(way, { failures: had?.failures ?? 0, nextAt: Math.max(had?.nextAt ?? 0, Date.now() + ms) });
  }

  /** Tell the feed hub (WebSub) that a WordPress site's feed changed. Its answer is noted, never a reason to fail. */
  async pingFeeds(site: SiteRow, why: SendFor): Promise<void> {
    if (this.sendingEnded(site.id, why) || !this.settings.get().webSub || site.app !== 'wordpress') return;
    const topics = feedTopicsFor(this.home(site)!.replace(/\/$/, ''));
    const answers = await publishWebSub(this.fetch, { topics }).catch(() => []);
    if (answers.length === 0) return;
    const ok = answers.every((a) => a.ok);
    this.record(site.id, 'websub', answers.length, ok, answers.find((a) => !a.ok)?.status ?? answers[0]!.status, ok ? null : (answers.find((a) => !a.ok)?.message ?? null), answers[0]!.topic);
  }

  /**
   * The pages went out: Google is asked about them a day later (inspect.ts). For one that no sitemap
   * lists yet, the time waits until a read finds it (pages.ts).
   */
  markSent(siteId: number, urls: string[], at = Date.now()): void {
    const { db } = this.core;
    const waits = db
      .insert(mktSentPages)
      .values({ siteId, url: sql.placeholder('url'), sentAt: at })
      .onConflictDoUpdate({ target: [mktSentPages.siteId, mktSentPages.url], set: { sentAt: at } })
      .prepare();
    const sent = urls.map(asListed);
    for (let i = 0; i < sent.length; i += SQL_BATCH) {
      const part = sent.slice(i, i + SQL_BATCH);
      db.transaction(() => {
        const listed = db
          .update(mktPages)
          .set({ sentAt: at })
          .where(and(eq(mktPages.siteId, siteId), inArray(mktPages.url, part)))
          .returning({ url: mktPages.url })
          .all();
        const found = new Set(listed.map((p) => p.url));
        for (const url of part) if (!found.has(url)) waits.run({ url });
      });
    }
  }

  /** Note a send for the Sent list. One a switch-off refused was no send: not noted. */
  record(siteId: number, service: SendService, urls: number, ok: boolean, status: number | null, message: string | null, sample: string | null): void {
    if (!ok && !this.isOn) return;
    this.core.db.insert(mktSends).values({ siteId, service, at: Date.now(), urls, ok, status, message: message ? clip(message) : null, sample }).run();
  }

  /** Sends older than SENDS_KEEP_MS go, and pages that went out and never came into a sitemap. */
  prune(now = Date.now()): number {
    this.core.db.delete(mktSentPages).where(lt(mktSentPages.sentAt, now - UNLISTED_KEEP_MS)).run();
    return this.core.db.delete(mktSends).where(lt(mktSends.at, now - SENDS_KEEP_MS)).run().changes;
  }

  // ------------------------------------------------------------ answers

  sends(siteId: number, limit = 20): MarketingSendDto[] {
    return this.core.db
      .select()
      .from(mktSends)
      .where(eq(mktSends.siteId, siteId))
      .orderBy(desc(mktSends.at), desc(mktSends.id))
      .limit(limit)
      .all()
      .map((r) => ({ id: r.id, service: r.service as SendService, at: r.at, urls: r.urls, ok: r.ok, status: r.status, message: r.message, sample: r.sample }));
  }

  /** What the last check of the site found (checks.ts), and whether Bing and Google have it now. None before its first check. */
  checksOf(site: SiteRow, row = this.row(site.id)): MarketingCheckDto[] {
    if (!row?.checks) return [];
    try {
      const list = JSON.parse(row.checks) as unknown;
      return Array.isArray(list) ? [...(list as MarketingCheckDto[]), ...this.accountChecks(site, row)] : [];
    } catch {
      return [];
    }
  }

  /**
   * Whether Bing and Google have the site, where it is to be there. A property linked by hand is checked too.
   * The panel knows this itself, so it is not kept with a check: a link, an Unlink or another key would leave
   * it wrong until the next one, half a day later.
   */
  accountChecks(site: SiteRow, row = this.row(site.id)): MarketingCheckDto[] {
    if (this.noAddress(site)) return [];
    const out: MarketingCheckDto[] = [];
    if (this.settings.key('bing') && this.uses('bing', site, row)) {
      out.push(
        this.atBing(site, row)?.verified
          ? { id: 'bing', state: 'ok', title: 'In Bing Webmaster Tools', detail: null }
          : { id: 'bing', state: 'warn', title: 'Not verified in Bing Webmaster Tools', detail: 'Set up again to add it.' },
      );
    }
    const sc = marketingOf(this.core).searchConsole;
    const link = sc.linkRow(site.id);
    if (sc.connected() && (link || this.uses('google', site, row))) {
      out.push(
        !link
          ? { id: 'google', state: 'info', title: 'Not in Google Search Console', detail: 'Add it on the Google tab.' }
          : sc.covers(site, link.property)
            ? { id: 'google', state: 'ok', title: 'In Google Search Console', detail: null }
            : {
                id: 'google',
                state: 'warn',
                title: 'Google Search Console has the site at another address',
                detail: `It is linked to ${link.property}. Link its new address on the Google tab: the numbers so far stay.`,
              },
      );
    }
    return out;
  }

  dto(site: SiteRow): SiteMarketingDto {
    const row = this.row(site.id);
    const job = this.core.worker.activeSiteJob(site.id);
    const atBing = this.atBing(site, row);
    return {
      canSetUp: this.canSetUp(site),
      home: this.home(site),
      setUpAt: row?.setUpAt ?? null,
      setUpBy: row?.setUpBy ?? null,
      onLive: this.onLive(site, row),
      accounts: {
        google: marketingOf(this.core).searchConsole.connected() ? this.uses('google', site, row) : null,
        bing: this.settings.key('bing') ? this.uses('bing', site, row) : null,
      },
      notify: row?.notify ?? true,
      aiTraining: (row?.aiTraining as AiTraining | null) ?? null,
      aiTrainingDefault: this.settings.get().aiTraining,
      indexNowKey: row?.indexNowKey ?? null,
      changesFrom: this.changesFrom(site),
      sitemaps: row?.sitemaps ? (JSON.parse(row.sitemaps) as string[]) : [],
      sitemapsReadAt: row?.sitemapsReadAt ?? null,
      sitemapError: row?.sitemapError ?? null,
      pages: this.core.db.select({ n: count() }).from(mktPages).where(eq(mktPages.siteId, site.id)).get()?.n ?? 0,
      queued: this.queued(site.id),
      bing: { site: atBing?.url ?? null, verified: atBing?.verified ?? false, keySet: this.settings.key('bing') !== '' },
      checks: this.checksOf(site, row),
      checkedAt: row?.checkedAt ?? null,
      sends: this.sends(site.id),
      setupJob: job?.type === 'marketing.setup' ? job.id : null,
      setupWaits: this.setupDue.has(site.id),
    };
  }

  /** Sites -> Marketing: every site, with what Marketing knows of it. */
  fleet(): MarketingFleetRowDto[] {
    const all = this.core.db.select().from(sites).all().filter((s) => s.status !== 'deleting');
    const rows = new Map(this.core.db.select().from(mktSites).all().map((r) => [r.siteId, r]));
    const lastSends = new Map(
      this.core.db
        .select({ siteId: mktSends.siteId, at: max(mktSends.at) })
        .from(mktSends)
        .groupBy(mktSends.siteId)
        .all()
        .map((r) => [r.siteId, r.at ?? null]),
    );
    const lastOk = new Map(
      this.core.db
        .select({ siteId: mktSends.siteId, at: mktSends.at, ok: mktSends.ok })
        .from(mktSends)
        .where(sql`${mktSends.id} IN (SELECT max(id) FROM mkt_sends GROUP BY site_id)`)
        .all()
        .map((r) => [r.siteId, r.ok]),
    );
    const since = new Date(Date.now() - 28 * DAY).toISOString().slice(0, 10);
    const linked = new Set(this.core.db.select({ siteId: siteSearchConsole.siteId }).from(siteSearchConsole).all().map((r) => r.siteId));
    const numbers = new Map(
      this.core.db
        .select({ siteId: siteSearchDaily.siteId, clicks: sum(siteSearchDaily.clicks), impressions: sum(siteSearchDaily.impressions) })
        .from(siteSearchDaily)
        .where(gte(siteSearchDaily.day, since))
        .groupBy(siteSearchDaily.siteId)
        .all()
        .map((r) => [r.siteId, { clicks: Number(r.clicks ?? 0), impressions: Number(r.impressions ?? 0) }]),
    );
    /** Set up, not set up, only a dev address: the page says one of the three. */
    const group = (r: MarketingFleetRowDto) => (r.isLive ? (r.setUpAt ? 0 : 1) : 2);
    return all
      .map((site) => {
        const row = rows.get(site.id);
        const checks = this.checksOf(site, row);
        const n = numbers.get(site.id);
        return {
          slug: site.slug,
          title: site.title,
          url: this.home(site),
          kind: (isExternal(site) ? 'external' : 'hosted') as MarketingFleetRowDto['kind'],
          isLive: isExternal(site) || ownHostOf(site) !== null,
          setUpAt: row?.setUpAt ?? null,
          notify: row?.notify ?? true,
          lastSentAt: lastSends.get(site.id) ?? null,
          lastSendOk: lastOk.get(site.id) ?? null,
          problems: checks.filter((c) => c.state === 'fail').length,
          warnings: checks.filter((c) => c.state === 'warn').length,
          clicks: linked.has(site.id) ? (n?.clicks ?? 0) : null,
          impressions: linked.has(site.id) ? (n?.impressions ?? 0) : null,
        };
      })
      .sort((a, b) => group(a) - group(b) || a.title.localeCompare(b.title));
  }
}
