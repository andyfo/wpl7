// @docs marketing/checks, security/privacy
/**
 * The top pages watch: the pages that bring a site the most visits - by Google's clicks when the
 * site is linked to Search Console, else by the panel's own page views - fetched daily, and after
 * an update, a go-live or a domain change. What a visitor and a search engine get there is kept,
 * with the snapshot before, so a page that breaks, or quietly says noindex, shows at once.
 */
import { and, desc, eq, gte, isNotNull, notInArray, sql } from 'drizzle-orm';
import type { SiteWatchDto, WatchedPageDto, WatchSnapshotDto } from '../../../shared/marketing/types.js';
import { ModuleOffError, type FetchedPage, type Hooks, type SiteRow } from '../api.js';
import { siteTrafficPaths } from '../tables.js';
import { watchAlert } from './alerts.js';
import type { SearchConsoleService } from './google/searchConsole.js';
import { SITE_CHANGES } from './marks.js';
import { ownPages, siteHostsOf } from './pages.js';
import { canonicalOf, headerNoindex, metaContent, metaNoindex, readTags } from './pageTags.js';
import { MODULE_ID } from './runtime.js';
import { mktWatch } from './schema.js';
import type { MarketingService } from './service.js';

const DAY = 86_400_000;
export const WATCH_EVERY_MS = DAY;
export const WATCH_PAGES = 20;
/** A page that broke is watched until it is fine again, this long at most: it may be gone for good. */
const BROKEN_KEEP_MS = 28 * DAY;
const PARALLEL = 4;

/** Fetch a site's top pages again soon after a change that may break them. */
export function listenForWatch(hooks: Hooks, m: MarketingService): void {
  hooks.on('site.wentLive', MODULE_ID, (e) => void m.watchDue.add(e.siteId));
  hooks.on('site.domainsChanged', MODULE_ID, (e) => void m.watchDue.add(e.siteId));
  hooks.on('job.finished', MODULE_ID, (e) => {
    // A failed update may have changed the site as much as one that went through.
    if (e.siteId !== null && e.status !== 'canceled' && SITE_CHANGES.includes(e.type)) m.watchDue.add(e.siteId);
  });
}

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

const clip = (s: string | null, n = 300) => (s && s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** An address the page names, in full; null without one, or with one that is none. */
function addressOf(named: string | null, url: string): string | null {
  try {
    return named ? new URL(named, url).href : null;
  } catch {
    return null;
  }
}

/** What the page gives: read from its answer, never from more than its first half megabyte. */
export function snapshotOf(page: Omit<FetchedPage, 'truncated'>, url: string): WatchSnapshotDto {
  const tags = readTags(page.body.toString('utf8'));
  return {
    status: page.status,
    location: addressOf(page.location, url) ?? page.location,
    noindex: headerNoindex(page.headers['x-robots-tag']) || metaNoindex(tags),
    canonical: addressOf(canonicalOf(tags), url),
    title: clip(tags.title),
    description: clip(metaContent(tags, 'name', 'description')),
    ogTitle: clip(metaContent(tags, 'property', 'og:title')),
    ogImage: addressOf(metaContent(tags, 'property', 'og:image') ?? metaContent(tags, 'property', 'og:image:url'), url),
    ogImageOk: null,
    type: page.contentType?.split(';')[0]!.trim().toLowerCase() || null,
    error: null,
  };
}

/** Whether it is a web page: a file (a PDF, a price list as JSON) has no title to look for. */
const isWebPage = (s: WatchSnapshotDto) => s.type === null || /^(text\/html|application\/xhtml\+xml)$/.test(s.type);

/** What is wrong with the page, in a few words; null when nothing is. */
export function problemOf(s: WatchSnapshotDto, hosts: string[]): string | null {
  if (s.error) return `Did not answer: ${s.error}`;
  if (s.status >= 400) return `Answers HTTP ${s.status}`;
  if (s.status >= 300) {
    try {
      const to = s.location ? new URL(s.location) : null;
      if (to && !hosts.includes(to.hostname.toLowerCase())) return `Redirects to another site: ${to.hostname}`;
    } catch {
      /* unreadable: nothing to say */
    }
    return null;
  }
  if (s.noindex) return 'Says noindex: search engines leave it out';
  if (s.canonical) {
    try {
      const c = new URL(s.canonical);
      if (!hosts.includes(c.hostname.toLowerCase())) return `Names another site as its canonical address: ${c.hostname}`;
    } catch {
      /* not an address */
    }
  }
  if (!s.title && isWebPage(s)) return 'Has no title';
  if (s.ogImage && s.ogImageOk === false) return 'Its share image (og:image) does not load';
  return null;
}

/** What may be a blip on the way rather than the page: no answer, an error of the server's, a share image that did not load. */
const mayPass = (s: WatchSnapshotDto) => s.error !== null || s.status === 429 || s.status >= 500 || s.ogImageOk === false;

const WATCHED: (keyof WatchSnapshotDto)[] = ['status', 'location', 'noindex', 'canonical', 'title', 'description', 'ogTitle', 'ogImage', 'ogImageOk', 'type'];

export function changedFields(now: WatchSnapshotDto | null, before: WatchSnapshotDto | null): (keyof WatchSnapshotDto)[] {
  if (!now || !before) return [];
  return WATCHED.filter((k) => now[k] !== before[k]);
}

/** The pages to watch: Google's most clicked of the last 28 days, else the most viewed of the last 28 days. */
export async function pagesToWatch(m: MarketingService, sc: SearchConsoleService, site: SiteRow): Promise<string[]> {
  const home = m.home(site);
  const origin = m.origin(site);
  if (!home || !origin) return [];
  const pages = new Set<string>([home]);
  const isOwn = ownPages(m, site);
  if (sc.linkRow(site.id) && sc.connected()) {
    try {
      // More than are watched: a property can hold more than the site (the rest of a host whose
      // folder it lives in, an address it moved from).
      for (const url of await sc.topPages(site, WATCH_PAGES * 5)) {
        if (pages.size >= WATCH_PAGES) break;
        if (isOwn(url)) pages.add(url);
      }
    } catch {
      // Google not answering now: the panel's own counts instead.
    }
  }
  if (pages.size < WATCH_PAGES) {
    const since = Date.now() - 28 * DAY;
    const rows = m.core.db
      .select({ path: siteTrafficPaths.path, views: sql<number>`sum(${siteTrafficPaths.views})` })
      .from(siteTrafficPaths)
      .where(and(eq(siteTrafficPaths.siteId, site.id), gte(siteTrafficPaths.day, since)))
      .groupBy(siteTrafficPaths.path)
      .orderBy(desc(sql`sum(${siteTrafficPaths.views})`))
      .limit(WATCH_PAGES * 2)
      .all();
    for (const r of rows) {
      if (pages.size >= WATCH_PAGES) break;
      if (!r.path.startsWith('/')) continue;
      try {
        // Anyone can ask a site for "//other.example/", which names another host.
        const { href } = new URL(r.path, `${origin}/`);
        if (isOwn(href)) pages.add(href);
      } catch {
        /* not a path */
      }
    }
  }
  return [...pages];
}

/** Open pages, a few at a time: quick for a person waiting on Check now, and gentle on the site. */
async function openPages(m: MarketingService, urls: string[]): Promise<Map<string, WatchSnapshotDto>> {
  const images = new Map<string, Promise<boolean>>();
  const imageOk = (url: string) => {
    let ok = images.get(url);
    if (!ok) {
      ok = m
        .pageFetch(url, { maxBytes: 1024, timeoutMs: 10_000, accept: 'image/*' })
        .then((img) => img.status < 300 || (img.status < 400 && !!img.location))
        .catch((err: unknown) => {
          if (err instanceof ModuleOffError) throw err;
          return false;
        });
      images.set(url, ok);
    }
    return ok;
  };
  const look = async (url: string): Promise<WatchSnapshotDto> => {
    try {
      const page = await m.pageFetch(url, { maxBytes: 512 * 1024, timeoutMs: 15_000, accept: 'text/html' });
      const snap = snapshotOf(page, url);
      if (snap.ogImage && snap.status < 300) snap.ogImageOk = await imageOk(snap.ogImage);
      return snap;
    } catch (err) {
      // Refused by a switch-off: it says nothing of the page.
      if (err instanceof ModuleOffError) throw err;
      return { status: 0, location: null, noindex: false, canonical: null, title: null, description: null, ogTitle: null, ogImage: null, ogImageOk: null, type: null, error: errMsg(err) };
    }
  };
  const snaps = new Map<string, WatchSnapshotDto>();
  for (let i = 0; i < urls.length; i += PARALLEL) {
    m.assertOn();
    const batch = urls.slice(i, i + PARALLEL);
    const got = await Promise.all(batch.map(look));
    batch.forEach((url, j) => snaps.set(url, got[j]!));
  }
  m.assertOn();
  return snaps;
}

/**
 * Fetch the site's top pages and keep what they give. Returns the pages that broke: fine at the last
 * look, and not now. A page that never was fine - a shop's cart says noindex, a members' page answers
 * 403 - did not break: its problem shows on the tab, and no email says it. One look at a site at a time.
 */
export function watchSite(m: MarketingService, sc: SearchConsoleService, site: SiteRow): Promise<Watched> {
  return m.lookAt('top pages', site, (now) => watch(m, sc, now));
}

interface Watched {
  checked: number;
  broke: string[];
  fixed: string[];
}

async function watch(m: MarketingService, sc: SearchConsoleService, site: SiteRow): Promise<Watched> {
  const db = m.core.db;
  const now = Date.now();
  const before = new Map(db.select().from(mktWatch).where(eq(mktWatch.siteId, site.id)).all().map((r) => [r.url, r]));
  const urls = await pagesToWatch(m, sc, site);
  // A page that broke soon brings no visits: watched on all the same, until it is fine again.
  const isOwn = ownPages(m, site);
  const stillBroken = [...before.values()].filter((r) => r.brokeAt !== null && r.brokeAt > now - BROKEN_KEEP_MS && isOwn(r.url) && !urls.includes(r.url));
  urls.push(...stillBroken.slice(0, WATCH_PAGES).map((r) => r.url));
  const hosts = siteHostsOf(m, site);
  const snaps = await openPages(m, urls);
  // One that was fine is opened once more a little later before it counts as broken.
  const again = urls.filter((url) => before.get(url)?.problem === null && mayPass(snaps.get(url)!));
  if (again.length > 0) {
    await new Promise((resolve) => setTimeout(resolve, m.retryMs));
    for (const [url, snap] of await openPages(m, again)) snaps.set(url, snap);
  }
  const broke: string[] = [];
  const fixed: string[] = [];
  for (const url of urls) {
    const snap = snaps.get(url)!;
    const problem = problemOf(snap, hosts);
    const old = before.get(url);
    const oldSnap = old?.snapshot ? (JSON.parse(old.snapshot) as WatchSnapshotDto) : null;
    const justBroke = problem !== null && old?.problem === null;
    if (justBroke) broke.push(url);
    if (!problem && old?.brokeAt) fixed.push(url);
    const brokeAt = justBroke ? now : problem ? (old?.brokeAt ?? null) : null;
    const changed = changedFields(snap, oldSnap).length > 0;
    db.insert(mktWatch)
      .values({ siteId: site.id, url, snapshot: JSON.stringify(snap), previous: null, checkedAt: now, problem, brokeAt })
      .onConflictDoUpdate({
        target: [mktWatch.siteId, mktWatch.url],
        // The snapshot before is the last one that differed: an unchanged day keeps what changed last.
        set: { snapshot: JSON.stringify(snap), checkedAt: now, problem, brokeAt, ...(changed ? { previous: old?.snapshot ?? null } : {}) },
      })
      .run();
  }
  // Pages that dropped out of the top go.
  if (urls.length > 0) db.delete(mktWatch).where(and(eq(mktWatch.siteId, site.id), notInArray(mktWatch.url, urls))).run();
  const row = m.update(site.id, { watchedAt: Date.now() });
  // Alerts are for the sites that are set up, like the checks' (Check now on one that is not says nothing).
  if (row.setUpAt) {
    await watchAlert(m, site, brokenPages(m, site.id), fixed.length > 0).catch((err: unknown) => m.log.warn(`Marketing: alert for ${site.slug} not sent: ${errMsg(err)}`));
  }
  return { checked: urls.length, broke, fixed };
}

export function watchView(m: MarketingService, site: SiteRow): SiteWatchDto {
  const rows = m.core.db.select().from(mktWatch).where(eq(mktWatch.siteId, site.id)).all();
  const parse = (t: string | null) => (t ? (JSON.parse(t) as WatchSnapshotDto) : null);
  const pages: WatchedPageDto[] = rows
    .map((r) => {
      const snapshot = parse(r.snapshot);
      const previous = parse(r.previous);
      return { url: r.url, checkedAt: r.checkedAt, problem: r.problem, snapshot, previous, changed: changedFields(snapshot, previous) };
    })
    .sort((a, b) => Number(!!b.problem) - Number(!!a.problem) || b.changed.length - a.changed.length);
  return { watchedAt: m.row(site.id)?.watchedAt ?? null, blocked: m.cannotOpen(site), pages };
}

export interface BrokenPage {
  url: string;
  problem: string;
  brokeAt: number;
}

/** The pages that broke and are not fine again, the last one first, for the alert. */
function brokenPages(m: MarketingService, siteId: number): BrokenPage[] {
  return m.core.db
    .select({ url: mktWatch.url, problem: mktWatch.problem, brokeAt: mktWatch.brokeAt })
    .from(mktWatch)
    .where(and(eq(mktWatch.siteId, siteId), isNotNull(mktWatch.brokeAt)))
    .orderBy(desc(mktWatch.brokeAt))
    .all()
    .filter((r): r is BrokenPage => !!r.problem);
}

