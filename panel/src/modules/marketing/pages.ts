// @docs marketing/checks
import { and, eq, sql } from 'drizzle-orm';
import { isExternal, ModuleOffError, type SiteRow } from '../api.js';
import { sitemapAlert } from './alerts.js';
import { hostsOf } from './google/searchConsole.js';
import { parseRobots, robotsVerdict, type RobotsTxt } from './robots.js';
import { mktPages, mktSentPages } from './schema.js';
import type { MarketingService } from './service.js';
import {
  diffPages,
  findSitemaps,
  NOTHING_READ,
  notThere,
  offSiteUrls,
  readSitemaps,
  readsSince,
  sitemapCandidates,
  type HowRead,
  type SitemapEntry,
  type SitemapGet,
  type SitemapRead,
} from './sitemaps.js';

const MIB = 1024 * 1024;
const DAY = 86_400_000;
/** Pages written in one go. The panel does its other work between two: a site can list 50,000. */
const WRITE_BATCH = 500;

/** The site's own hostnames: where its robots.txt, sitemaps and pages may be fetched from, and redirect to. */
export function siteHostsOf(m: MarketingService, site: SiteRow): string[] {
  if (isExternal(site)) {
    const home = m.home(site);
    if (!home) return [];
    try {
      return [new URL(home).hostname.toLowerCase()];
    } catch {
      return [];
    }
  }
  return hostsOf(site).filter((h) => h !== site.devHostname?.toLowerCase());
}

/**
 * Whether a page is the site's: at one of its addresses and, for a site that lives in a folder, in
 * that folder - the rest of the host is another site's. Takes addresses as `new URL()` writes them.
 */
export function ownPages(m: MarketingService, site: SiteRow): (url: string) => boolean {
  const home = m.home(site);
  if (!home) return () => false;
  const folder = new URL(home).pathname;
  const starts = siteHostsOf(m, site).flatMap((host) => [`https://${host}${folder}`, `http://${host}${folder}`]);
  return (url) => starts.some((s) => url.startsWith(s));
}

/** A sitemap file through the outbound guard: a redirect is an answer, followed by readSitemaps. */
export function sitemapGetOf(m: MarketingService): SitemapGet {
  return async (url) => {
    const page = await m.pageFetch(url, { maxBytes: 10 * MIB, timeoutMs: 20_000, accept: 'application/xml, text/xml;q=0.9, */*;q=0.5' });
    return { status: page.status, body: page.body, contentType: page.contentType, location: page.location, truncated: page.truncated };
  };
}

/**
 * The site's robots.txt, following redirects only to its own addresses. Null when it did not
 * answer; 'allow-all' or 'disallow-all' when its answer means that (robotsVerdict).
 */
export async function fetchRobots(m: MarketingService, origin: string, hosts: string[]): Promise<{ robots: RobotsTxt | 'allow-all' | 'disallow-all'; text: string | null; status: number | null }> {
  let url = `${origin}/robots.txt`;
  for (let hop = 0; hop < 4; hop++) {
    let page;
    try {
      page = await m.pageFetch(url, { maxBytes: 512 * 1024, timeoutMs: 10_000, accept: 'text/plain' });
    } catch (err) {
      // Refused by a switch-off: it says nothing of the site.
      if (err instanceof ModuleOffError) throw err;
      return { robots: robotsVerdict(null) as 'disallow-all', text: null, status: null };
    }
    if (page.status >= 300 && page.status < 400 && page.location) {
      let next: URL;
      try {
        next = new URL(page.location, url);
      } catch {
        return { robots: 'allow-all', text: null, status: page.status };
      }
      if (!/^https?:$/.test(next.protocol) || !hosts.includes(next.hostname.toLowerCase())) return { robots: 'allow-all', text: null, status: page.status };
      url = next.href;
      continue;
    }
    const verdict = robotsVerdict(page.status);
    if (verdict !== 'parse') return { robots: verdict, text: null, status: page.status };
    const text = page.body.toString('utf8');
    return { robots: parseRobots(text), text, status: page.status };
  }
  return { robots: 'allow-all', text: null, status: null };
}

export interface PagesRead {
  sitemaps: string[];
  pages: number;
  added: string[];
  changed: string[];
  removed: string[];
  error: string | null;
  /** The sitemap files read whole. */
  whole: string[];
  /** A later read may find more to send: a place that may have some did not answer now, or there were no pages. */
  again: boolean;
}

/** Which of the pages a read finds are queued for sending. */
export type SendFrom =
  /** None: set-up sends the pages itself. */
  | 'none'
  /** The pages no read found before because its sitemap was empty, or could not be read until now. */
  | 'first'
  /** What is new, changed and gone since the last read. */
  | 'changes'
  /**
   * The changes, and every page that may have changed for all its sitemap says: one without a date, or
   * dated in the last two days. For when WordPress says more changed than it kept a list of.
   */
  | 'overflow';

/** What a read of the site's sitemaps sends: its changes, but not where WordPress says those itself. */
export const sendsOf = (m: MarketingService, site: SiteRow): SendFrom => (m.changesFrom(site) === 'sitemaps' ? 'changes' : 'first');

const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

/** What a read changes of the pages kept. */
interface PageChanges {
  /** Those that are new, have another date, or were `unseen`. */
  listed: SitemapEntry[];
  unseen: string[];
  gone: string[];
}

/** Keep what a read found, a batch at a time. */
async function savePages(m: MarketingService, siteId: number, { listed, unseen, gone }: PageChanges, now: number): Promise<void> {
  const db = m.core.db;
  const save = db
    .insert(mktPages)
    .values({
      siteId,
      url: sql.placeholder('url'),
      lastmod: sql.placeholder('lastmod'),
      firstSeenAt: now,
      // It may have gone out before its sitemap listed it (MarketingService.markSent).
      sentAt: sql`(SELECT sent_at FROM mkt_sent_pages WHERE site_id = ${siteId} AND url = ${sql.placeholder('url')})`,
    })
    .onConflictDoUpdate({ target: [mktPages.siteId, mktPages.url], set: { lastmod: sql`excluded.lastmod`, unseen: false } })
    .prepare();
  const page = and(eq(mktPages.siteId, siteId), eq(mktPages.url, sql.placeholder('url')));
  const mark = db.update(mktPages).set({ unseen: true }).where(page).prepare();
  const drop = db.delete(mktPages).where(page).prepare();
  const writes = [
    ...listed.map((p) => () => save.run({ url: p.loc, lastmod: p.lastmod })),
    ...unseen.map((url) => () => mark.run({ url })),
    ...gone.map((url) => () => drop.run({ url })),
  ];
  for (let i = 0; i < writes.length; i += WRITE_BATCH) {
    if (i > 0) await breathe();
    db.transaction(() => writes.slice(i, i + WRITE_BATCH).forEach((write) => write()));
  }
  db.run(sql`DELETE FROM mkt_sent_pages WHERE site_id = ${siteId} AND url IN (SELECT url FROM mkt_pages WHERE site_id = ${siteId})`);
}

/** What a site's sitemaps are looked for with. */
interface Lookup {
  origin: string;
  home: string;
  hosts: string[];
  isOwn: (url: string) => boolean;
  allowed: (url: string) => boolean;
  /** Where they are, as far as is sure. */
  known: string[];
}

/** The same places, on whatever domain: a site that moves to another one takes its sitemaps along. */
function samePlaces(a: string[], b: string[]): boolean {
  const place = (url: string) => url.slice(new URL(url).origin.length);
  const places = new Set(b.map(place));
  return a.length === b.length && a.every((url) => places.has(place(url)));
}

/**
 * Where a site's sitemaps are, and what they list: those robots.txt names, else the first at a usual
 * address. A site in a folder shares the host's robots.txt, which names those of whatever is at the
 * root: its own come first, then the usual addresses in its folder, and the host's last - one of those
 * may list its pages too.
 *
 * A place that does not answer now, or with a page, may still have them, name them or lead to them.
 * Then they are read where they were (`known`), and at the next place that has some only once
 * every one of those is gone. `unanswered` says which places did not answer, and `named` whether
 * robots.txt names the site's own.
 */
async function siteSitemaps(m: MarketingService, at: Lookup): Promise<{ starts: string[]; read: SitemapRead | null; unanswered: string[]; named: boolean }> {
  const { origin, home, allowed, known } = at;
  const get = sitemapGetOf(m);
  const unanswered: string[] = [];
  const whereTheyWere = async () => {
    const read = await readSitemaps(known, get, { allowed });
    const gone = known.every((url) => notThere(read.files.find((f) => f.url === url)?.status ?? null));
    return gone ? null : { starts: known, read, unanswered, named: false };
  };
  const { robots, status } = await fetchRobots(m, origin, at.hosts);
  const noRobots = typeof robots === 'string' && !notThere(status);
  if (noRobots) {
    unanswered.push(`${origin}/robots.txt: ${status === null ? 'No answer.' : `The server answered HTTP ${status}.`}`);
    const there = await whereTheyWere();
    if (there) return there;
  }
  const inRobots = sitemapCandidates(home, typeof robots === 'string' ? null : robots).fromRobots.filter(allowed);
  let starts = inRobots.filter(at.isOwn);
  const named = starts.length > 0;
  if (!named) {
    const usual = await findSitemaps(home, null, get, { allowed });
    unanswered.push(...usual.unanswered.map((u) => `${u.url}: ${u.error}`));
    if (usual.unanswered.some((u) => known.includes(u.url))) return { starts: known, read: null, unanswered, named };
    if ((usual.unanswered.length > 0 || usual.other) && !noRobots) {
      const there = await whereTheyWere();
      if (there) return there;
    }
    starts = usual.starts;
  }
  if (starts.length === 0) starts = inRobots;
  return { starts, read: starts.length > 0 ? await readSitemaps(starts, get, { allowed }) : null, unanswered, named };
}

/**
 * Read a site's sitemaps and keep its pages (mkt_pages): what is new, changed and gone since the
 * last read. Where WordPress cannot say what changed (a site hosted elsewhere, a PHP site), this is
 * how the changes are found; `send` says which pages are queued for the search engines. None are while
 * the site's WordPress keeps search engines out: its pages are only kept. One read of a site at a time: what
 * changed is told from the pages the read before it kept.
 */
export function readSitePages(m: MarketingService, site: SiteRow, opts: ReadOptions): Promise<PagesRead> {
  return m.lookAt('sitemaps', site, (now) => readPages(m, now, opts));
}

/**
 * A set-up sends all of the site's pages now. So whatever a read finds from here on is news, also in a sitemap
 * that has given no pages yet since sending was turned on. In its turn among the reads, as each goes by what the
 * one before it kept.
 */
export function allTold(m: MarketingService, site: SiteRow, checkpoint: () => void): Promise<void> {
  return m.lookAt('sitemaps', site, async () => {
    // It may have been canceled while it waited.
    checkpoint();
    // Where no read has found any pages yet, those of the first that does are sent anyway.
    if (m.row(site.id)?.pagesReadAt == null) return;
    m.update(site.id, { pagesReadAt: Date.now(), readsSince: null });
    m.core.db
      .update(mktPages)
      .set({ unseen: false })
      .where(and(eq(mktPages.siteId, site.id), eq(mktPages.unseen, true)))
      .run();
  });
}

interface ReadOptions {
  /** May be asked for once they are read, as what it depends on can change meanwhile. */
  send: SendFrom | (() => SendFrom);
  /** Sitemaps whose pages an 'overflow' sent already, and not once more. */
  done?: ReadonlySet<string>;
}

async function readPages(m: MarketingService, site: SiteRow, opts: ReadOptions): Promise<PagesRead> {
  const db = m.core.db;
  const origin = m.origin(site);
  const home = m.home(site);
  const none: Omit<PagesRead, 'error' | 'again'> = { sitemaps: [], pages: 0, added: [], changed: [], removed: [], whole: [] };
  if (!origin || !home) return { ...none, error: 'The site has no address of its own yet.', again: true };
  const hosts = siteHostsOf(m, site);
  const isOwn = ownPages(m, site);
  const allowed = (url: string) => {
    try {
      const u = new URL(url);
      return /^https?:$/.test(u.protocol) && hosts.includes(u.hostname.toLowerCase());
    } catch {
      return false;
    }
  };
  const last = m.row(site.id);
  const began = Date.now();
  const before = JSON.parse(last?.sitemaps ?? '[]') as string[];
  const known = before.filter(allowed);
  const { starts, read, unanswered, named } = await siteSitemaps(m, { origin, home, hosts, isOwn, allowed, known });
  // Whether its WordPress lets search engines in. One that does not say is asked again before the pages go
  // (MarketingService.sendQueued).
  const open = opts.send === 'none' || (await m.letsEnginesIn(site)) !== false;
  // Switched off or stopped meanwhile: what was refused says nothing of the site. From here on all of it is kept.
  m.assertOn();
  const send = !open ? 'none' : typeof opts.send === 'function' ? opts.send() : opts.send;

  const now = Date.now();
  const current = read ? read.urls.filter((u) => isOwn(u.loc)) : [];
  if (!read && unanswered.length > 0) {
    // They may be where they were: the sitemaps and the pages known stay.
    const error = unanswered.slice(0, 3).join(' ');
    m.update(site.id, { sitemapsReadAt: began, sitemapError: error });
    return { ...none, error, again: open };
  }
  // The host's own, which list none of the pages of a site in a folder, are not the site's.
  if (!read || (!starts.some(isOwn) && current.length === 0 && read.errors.length === 0)) {
    const error = 'No sitemap found: robots.txt names none for this site, and none is at the usual addresses.';
    m.update(site.id, { sitemaps: JSON.stringify([]), sitemapsUnsure: null, sitemapsReadAt: began, sitemapError: error, sitemapOffsite: null });
    return { ...none, error, again: open };
  }
  const kept = db.select({ url: mktPages.url, lastmod: mktPages.lastmod, unseen: mktPages.unseen }).from(mktPages).where(eq(mktPages.siteId, site.id)).all();
  const previous = new Map(kept.map((p) => [p.url, p.lastmod]));
  const unseen = new Set(kept.filter((p) => p.unseen).map((p) => p.url));
  const diff = diffPages(previous, current);
  // What changed before sending was turned on is not to be sent (MarketingService.sendsSince), but the first read
  // of a sitemap since then finds that too. Only a page's date tells the two apart there, and for a page that no
  // read since has listed (`unseen`): one without a date, or gone, is left.
  const since = m.sendsSince(site.id) ?? 0;
  const first = last?.pagesReadAt != null && last.pagesReadAt < since;
  // Other sitemaps than before are the site's for sure once robots.txt names them, or two reads in a row find them:
  // for this once, that may be missing, or the place that has the site's own, or one of these may lead to another.
  const own = read.files.filter((f) => f.via === null && !f.alias).map((f) => f.url);
  const unsure = last?.sitemapsUnsure ? (JSON.parse(last.sitemapsUnsure) as string[]) : null;
  const twice = unsure !== null && samePlaces(own, unsure);
  const sure = twice || samePlaces(own, before) || (named && own.length === starts.length);
  // Only then does a read say what is gone, and not when a cap cut it short, or one of them failed. Nor does the
  // first since then with one that is empty: it may be so for a moment, and its pages in another by the next.
  const complete = sure && !read.truncated && read.errors.length === 0 && !(first && read.files.some((f) => f.urls === 0));
  const removed = complete ? diff.removed : [];
  const noted = JSON.parse(last?.readsSince ?? 'null') as { since: number; reads: [string, HowRead][] } | null;
  const { byDate, reads } = readsSince(noted?.since === since ? new Map(noted.reads) : first ? NOTHING_READ : new Map(), read.files, named);
  const listed = new Map(current.map((p) => [p.loc, p]));
  const datedFrom = (at: number) => {
    const from = new Date(at).toISOString();
    return (url: string) => (listed.get(url)!.lastmod ?? '') >= from;
  };
  const datedSince = datedFrom(since);
  const newsIn = (url: string) => !unseen.has(url) && listed.get(url)!.sitemaps.some((sitemap) => !byDate.has(sitemap));
  const toSend = (urls: string[]) => urls.filter((url) => datedSince(url) || newsIn(url));

  // Queued before they are kept: should the panel stop in between, the next read finds them again.
  if (send === 'first' && (previous.size === 0 || last?.sitemapError || unsure)) {
    // Without those WordPress said were new, and which went out.
    const sent = new Set(db.select({ url: mktSentPages.url }).from(mktSentPages).where(eq(mktSentPages.siteId, site.id)).all().map((p) => p.url));
    m.queue(site, toSend(diff.added).filter((url) => !sent.has(url)), 'changed');
  } else if (send === 'changes' || send === 'overflow') {
    const changed = new Set(toSend([...diff.added, ...diff.changed]));
    if (send === 'overflow') {
      const lately = datedFrom(Math.max(now - 2 * DAY, since));
      const done = (p: (typeof current)[number]) => p.sitemaps.some((sitemap) => opts.done?.has(sitemap));
      for (const p of current) if (!done(p) && (p.lastmod === null || lately(p.loc))) changed.add(p.loc);
    }
    m.queue(site, [...changed], 'changed');
    if (!first) m.queue(site, removed.filter((url) => !unseen.has(url)), 'removed');
  }
  await savePages(
    m,
    site.id,
    {
      listed: current.filter((p) => !previous.has(p.loc) || previous.get(p.loc) !== p.lastmod || unseen.has(p.loc)),
      unseen: first && !complete && current.length > 0 ? diff.removed.filter((url) => !unseen.has(url)) : [],
      gone: removed,
    },
    now,
  );

  const error = read.errors.length > 0 ? read.errors.slice(0, 3).join(' ') : null;
  // Pages listed on other addresses are not the site's to send, but a check says so: a site moved
  // from another domain often still lists the old one.
  const offsite = offSiteUrls(read.urls.filter((u) => !isOwn(u.loc)), hosts, new URL(origin).protocol === 'https:' ? 'https' : 'http').otherHosts;
  m.update(site.id, {
    sitemaps: sure || before.length === 0 ? JSON.stringify(own) : undefined,
    sitemapsUnsure: sure ? null : JSON.stringify(own),
    sitemapsReadAt: began,
    pagesReadAt: current.length > 0 ? began : undefined,
    // What a read got that began before then may be older.
    readsSince: began < since || [...reads.values()].every((how) => how === 'whole') ? null : JSON.stringify({ since, reads: [...reads] }),
    sitemapError: error,
    sitemapOffsite: offsite.length > 0 ? JSON.stringify(offsite.slice(0, 10)) : null,
  });
  // The pages of others that were found only once are no loss.
  if (complete && (!unsure || twice) && m.row(site.id)?.setUpAt) {
    await sitemapAlert(m, site, previous.size, current.length).catch((err: unknown) => m.log.warn(`Marketing: alert for ${site.slug} not sent: ${err instanceof Error ? err.message : String(err)}`));
  }
  return {
    sitemaps: own,
    pages: current.length,
    added: diff.added,
    changed: diff.changed,
    removed,
    error,
    whole: read.files.filter((f) => f.kind === 'urlset' && !f.error).map((f) => f.url),
    again: open && (current.length === 0 || read.files.some((f) => f.later) || !sure),
  };
}
