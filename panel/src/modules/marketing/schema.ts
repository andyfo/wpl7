// @docs integrations/search-console
/**
 * The Marketing module's tables (src/modules/marketing). drizzle.config.ts reads this file beside
 * src/db/schema.ts, so they are in the panel's one migration sequence; the module lists them in
 * its runtime (`tables`) for "Delete Marketing data".
 */
import { index, integer, primaryKey, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { sites } from '../tables.js';

/**
 * The Google Search Console property a site's search numbers come from (google/searchConsole.ts):
 * one at most per site, one the Google account in Settings -> Marketing can read. Linked by
 * hand, or added and verified by the panel. Unlinking deletes the row and the site's daily numbers.
 */
export const siteSearchConsole = sqliteTable('site_search_console', {
  siteId: integer('site_id')
    .primaryKey()
    .references(() => sites.id, { onDelete: 'cascade' }),
  /** As Search Console names it: `sc-domain:example.com` (Domain) or `https://example.com/` (URL prefix). */
  property: text('property').notNull(),
  linkedBy: text('linked_by'),
  linkedAt: integer('linked_at').notNull(),
  /** The last fetch of the daily numbers that worked, and the error of the last one, when it failed. */
  syncedAt: integer('synced_at'),
  syncError: text('sync_error'),
  /**
   * The first day Google may still change (its `first_incomplete_date`): the next fetch starts there,
   * or a few days earlier. NULL = every stored day is final.
   */
  incompleteFrom: text('incomplete_from'),
  /**
   * The first day whose numbers are this property's. The days before it are of the property the site
   * was linked to before it moved to another address: never fetched again. NULL = every day.
   */
  fromDay: text('from_day'),
  /** The day each of the other kinds of numbers was last fetched (JSON {kind: day}): one not in it is fetched whole. */
  extrasFetched: text('extras_fetched'),
});

/**
 * A linked site's Search Console numbers, one row per day (Pacific Time, Search Console's day).
 * Kept while the link stands, also past the 16 months Google keeps them.
 */
export const siteSearchDaily = sqliteTable(
  'site_search_daily',
  {
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    /** YYYY-MM-DD. */
    day: text('day').notNull(),
    clicks: integer('clicks').notNull(),
    impressions: integer('impressions').notNull(),
    /** Google's average position that day: a period's is weighted by impressions. */
    position: real('position').notNull(),
  },
  (t) => [primaryKey({ columns: [t.siteId, t.day] })],
);

/**
 * A site's Marketing state. Nothing is sent for a site until it is set up (`setUpAt`): by going
 * live while Settings -> Marketing says to, or with Set up on its Marketing tab.
 */
export const mktSites = sqliteTable('mkt_sites', {
  siteId: integer('site_id')
    .primaryKey()
    .references(() => sites.id, { onDelete: 'cascade' }),
  setUpAt: integer('set_up_at'),
  setUpBy: text('set_up_by'),
  /** Whether going live sets it up; NULL = as Settings says. */
  onLive: integer('on_live', { mode: 'boolean' }),
  /**
   * Whether it goes into the panel's accounts at Google (Search Console) and Bing. NULL = by where the
   * site is: yes for one hosted here, no for one hosted elsewhere, which is often somebody else's to add.
   */
  useGoogle: integer('use_google', { mode: 'boolean' }),
  useBing: integer('use_bing', { mode: 'boolean' }),
  /** Unlinked from Google by a person: it stays out until it is linked or added there again. Then the choice above counts as before. */
  googleUnlinked: integer('google_unlinked', { mode: 'boolean' }).notNull().default(false),
  /** Send its changed pages to IndexNow (and Bing, with a Bing key). */
  notify: integer('notify', { mode: 'boolean' }).notNull().default(true),
  /** When that was last turned on, or the first set-up began: what changed before is not sent (MarketingService.sendsSince). */
  sendsSince: integer('sends_since'),
  /** Its IndexNow key: the file `<key>.txt` in its web root shows the site is its own. */
  indexNowKey: text('index_now_key'),
  /** AI training for this site: 'allow', 'block', or NULL for what Settings says. */
  aiTraining: text('ai_training'),
  /** The site's address in Bing Webmaster Tools once added, and whether the account of the Bing key has it verified. */
  bingSite: text('bing_site'),
  bingVerified: integer('bing_verified', { mode: 'boolean' }).notNull().default(false),
  /** The sitemaps found (JSON string[]), when a read of them last began, and what went wrong. */
  sitemaps: text('sitemaps'),
  /** Those the last read found instead, while they may be others for that once: the site's when the next finds the same. */
  sitemapsUnsure: text('sitemaps_unsure'),
  sitemapsReadAt: integer('sitemaps_read_at'),
  sitemapError: text('sitemap_error'),
  /** From when on what changes is new to the pages kept (mkt_pages): the last read that found any began, or a set-up since sent them all (allTold in pages.ts). */
  pagesReadAt: integer('pages_read_at'),
  /** How much of each sitemap was read since sending was turned on: JSON {since, reads}, when that was and a ReadsSince map (sitemaps.ts). NULL = all of them, whole. */
  readsSince: text('reads_since'),
  /** Pages the last read listed on other addresses (JSON {host, count}[]): a site moved from another domain. */
  sitemapOffsite: text('sitemap_offsite'),
  /** The last checks (JSON MarketingCheckDto[]) and when they ran. Whether Bing and Google have the site is not kept (accountChecks). */
  checks: text('checks'),
  checkedAt: integer('checked_at'),
  /** The last fetch of Bing's numbers that worked, and the error of the last one, when it failed. */
  bingSyncedAt: integer('bing_synced_at'),
  bingSyncError: text('bing_sync_error'),
  /** When Bing's links to the site were last read. */
  linksReadAt: integer('links_read_at'),
  /** When the site's questions were last put to the AI services. */
  aiAskedAt: integer('ai_asked_at'),
  /** The name people know the site by, looked for in AI answers besides its domains; null = the site's title. */
  brand: text('brand'),
  /** When the top pages were last fetched. */
  watchedAt: integer('watched_at'),
});

/** Pages waiting to be sent, one row per page: a page saved ten times in a minute goes once. */
export const mktQueue = sqliteTable(
  'mkt_queue',
  {
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    url: text('url').notNull(),
    /** 'changed' (new or updated) or 'removed'. Both go to IndexNow: it fetches the page and sees which. */
    kind: text('kind').notNull(),
    queuedAt: integer('queued_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.siteId, t.url] })],
);

/** What was sent where and how it went: the Marketing tab's "Sent" list. Kept 90 days. */
export const mktSends = sqliteTable(
  'mkt_sends',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    /** 'indexnow' | 'bing' | 'websub' | 'bing-sitemap' | 'google-sitemap'. */
    service: text('service').notNull(),
    at: integer('at').notNull(),
    urls: integer('urls').notNull(),
    ok: integer('ok', { mode: 'boolean' }).notNull(),
    status: integer('status'),
    message: text('message'),
    /** The first page sent, to show what it was about. */
    sample: text('sample'),
  },
  (t) => [index('mkt_sends_site_at').on(t.siteId, t.at)],
);

/**
 * A site's pages as its sitemaps list them: how new and changed pages are found where WordPress
 * cannot say (sites hosted elsewhere, PHP sites), and the pages Google is asked about.
 */
export const mktPages = sqliteTable(
  'mkt_pages',
  {
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    url: text('url').notNull(),
    lastmod: text('lastmod'),
    /** Listed by no read since sending was turned on, the first of which marks it so: whether what changed of it is news, or that it is gone, nobody can say. */
    unseen: integer('unseen', { mode: 'boolean' }).notNull().default(false),
    firstSeenAt: integer('first_seen_at').notNull(),
    /** When the page was last sent to search engines: Google is asked about it a day later. */
    sentAt: integer('sent_at'),
    /** What Google's URL Inspection said last: 'indexed' | 'not-indexed' | 'unknown', its own words, and when. */
    indexState: text('index_state'),
    indexDetail: text('index_detail'),
    /** The rest of the inspection (JSON PageIndexInfo): fetch, robots.txt, noindex, canonicals, link. */
    indexInfo: text('index_info'),
    lastCrawlAt: integer('last_crawl_at'),
    inspectedAt: integer('inspected_at'),
  },
  (t) => [primaryKey({ columns: [t.siteId, t.url] })],
);

/**
 * Pages sent that no sitemap lists yet: WordPress says a page is new before the next read finds it. The
 * time moves to its mkt_pages row once there is one; a page that never comes is let go of after a month.
 */
export const mktSentPages = sqliteTable(
  'mkt_sent_pages',
  {
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    url: text('url').notNull(),
    sentAt: integer('sent_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.siteId, t.url] })],
);

/**
 * Google's numbers beyond web search, one row per day and kind: 'ai' (AI Overviews and AI Mode),
 * 'image', 'video', 'news', 'discover', 'googleNews', 'branded', 'nonBranded'. Fetched with the
 * daily numbers of site_search_daily, from the same property.
 */
export const mktGoogleDaily = sqliteTable(
  'mkt_google_daily',
  {
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    day: text('day').notNull(),
    kind: text('kind').notNull(),
    clicks: integer('clicks').notNull(),
    impressions: integer('impressions').notNull(),
  },
  (t) => [primaryKey({ columns: [t.siteId, t.day, t.kind] })],
);

/** Searches a site follows: their daily numbers are kept like the site's own (mkt_tracked_daily). */
export const mktTracked = sqliteTable(
  'mkt_tracked',
  {
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    query: text('query').notNull(),
    addedAt: integer('added_at').notNull(),
    /** The day its numbers were last fetched; NULL: all Google has is fetched next. */
    fetchedDay: text('fetched_day'),
  },
  (t) => [primaryKey({ columns: [t.siteId, t.query] })],
);

export const mktTrackedDaily = sqliteTable(
  'mkt_tracked_daily',
  {
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    query: text('query').notNull(),
    day: text('day').notNull(),
    clicks: integer('clicks').notNull(),
    impressions: integer('impressions').notNull(),
    position: real('position').notNull(),
  },
  (t) => [primaryKey({ columns: [t.siteId, t.query, t.day] })],
);

/** How many of a site's pages Google had indexed, by day: the trend of the URL Inspection results. */
export const mktIndexDaily = sqliteTable(
  'mkt_index_daily',
  {
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    day: text('day').notNull(),
    indexed: integer('indexed').notNull(),
    notIndexed: integer('not_indexed').notNull(),
    unchecked: integer('unchecked').notNull(),
  },
  (t) => [primaryKey({ columns: [t.siteId, t.day] })],
);

/** A site's numbers from Bing Webmaster Tools, one row per day. Nulls: Bing said nothing of it that day. */
export const mktBingDaily = sqliteTable(
  'mkt_bing_daily',
  {
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    day: text('day').notNull(),
    clicks: integer('clicks'),
    impressions: integer('impressions'),
    inIndex: integer('in_index'),
    crawled: integer('crawled'),
    crawlErrors: integer('crawl_errors'),
    blocked: integer('blocked'),
  },
  (t) => [primaryKey({ columns: [t.siteId, t.day] })],
);

/** Pages elsewhere that link to the site, as Bing knows them: new ones and lost ones show. */
export const mktBacklinks = sqliteTable(
  'mkt_backlinks',
  {
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    /** The site's page linked to, and the page linking. */
    target: text('target').notNull(),
    source: text('source').notNull(),
    anchor: text('anchor'),
    firstSeenAt: integer('first_seen_at').notNull(),
    lastSeenAt: integer('last_seen_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.siteId, t.target, t.source] })],
);

/**
 * A site's speed: Chrome's field data (CrUX, JSON SpeedFieldDto) for its origin, fetched daily, with
 * its weekly history; and the last lab test (PageSpeed Insights, JSON SpeedLabDto), run by hand.
 */
export const mktSpeed = sqliteTable('mkt_speed', {
  siteId: integer('site_id')
    .primaryKey()
    .references(() => sites.id, { onDelete: 'cascade' }),
  field: text('field'),
  fieldAt: integer('field_at'),
  fieldError: text('field_error'),
  history: text('history'),
  historyAt: integer('history_at'),
  lab: text('lab'),
  labAt: integer('lab_at'),
  labError: text('lab_error'),
});

/**
 * The pages that bring a site the most visits, fetched daily and after updates: what a visitor and
 * a search engine get there (JSON WatchSnapshot), and the snapshot before, to show what changed.
 */
export const mktWatch = sqliteTable(
  'mkt_watch',
  {
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    url: text('url').notNull(),
    snapshot: text('snapshot'),
    previous: text('previous'),
    checkedAt: integer('checked_at'),
    /** What is wrong with the page now, in a few words; null when nothing is. */
    problem: text('problem'),
    /** When it broke, for a page that was fine before; null while it is fine, and for one that never was. */
    brokeAt: integer('broke_at'),
  },
  (t) => [primaryKey({ columns: [t.siteId, t.url] })],
);

/**
 * Proof for another service (Yandex, Pinterest...) that the site is the operator's: a meta tag in
 * its pages, a file in its web root or a TXT record. Kept in place while the row stands.
 */
export const mktVerifications = sqliteTable('mkt_verifications', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  siteId: integer('site_id')
    .notNull()
    .references(() => sites.id, { onDelete: 'cascade' }),
  /** 'meta' | 'file' | 'txt'. */
  method: text('method').notNull(),
  /** The meta tag's name, the file's name, or the record's name (empty for the domain itself). */
  name: text('name').notNull(),
  /** The meta tag's content, the file's content, or the TXT value. */
  value: text('value').notNull(),
  /** What it is for, as the operator named it: "Yandex". */
  label: text('label'),
  /** A TXT record's full name, as it was written: the site can move to another domain, the record stays there. */
  fqdn: text('fqdn'),
  createdAt: integer('created_at').notNull(),
  placedAt: integer('placed_at'),
  error: text('error'),
});

/** Questions a site's AI answer tracking puts to the AI services. */
export const mktAiPrompts = sqliteTable('mkt_ai_prompts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  siteId: integer('site_id')
    .notNull()
    .references(() => sites.id, { onDelete: 'cascade' }),
  prompt: text('prompt').notNull(),
  createdAt: integer('created_at').notNull(),
});

/** Each time a question was put to one AI service, and whether the answer named or cited the site. */
export const mktAiRuns = sqliteTable(
  'mkt_ai_runs',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    promptId: integer('prompt_id')
      .notNull()
      .references(() => mktAiPrompts.id, { onDelete: 'cascade' }),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    model: text('model'),
    askedAt: integer('asked_at').notNull(),
    /** The site's pages among the sources the answer cited, and the best place among them (1 = first). */
    cited: integer('cited', { mode: 'boolean' }).notNull().default(false),
    position: integer('position'),
    /** The answer's text names the site (its domain or its name). */
    mentioned: integer('mentioned', { mode: 'boolean' }).notNull().default(false),
    /** JSON: the site's own cited links, and the other domains cited. */
    links: text('links'),
    others: text('others'),
    error: text('error'),
    /** What the call cost, in US dollars, as estimated from the service's prices. */
    cost: real('cost'),
  },
  (t) => [index('mkt_ai_runs_site').on(t.siteId, t.askedAt)],
);

/**
 * What happened to a site, for the marks on its charts: going live, a domain change, an outage, an
 * update. Kept from the panel's events while Marketing is on (index.ts), a year at most.
 */
export const mktMarks = sqliteTable(
  'mkt_marks',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    /** ChartMarkDto['kind'], but 'ranking' (Google's, for every site) and 'sent' (mkt_sends). */
    kind: text('kind').notNull(),
    at: integer('at').notNull(),
    /** An outage's end; null while it lasts, and for anything that is a moment. */
    until: integer('until'),
    label: text('label').notNull(),
  },
  (t) => [index('mkt_marks_site_at').on(t.siteId, t.at)],
);
