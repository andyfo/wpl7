// @docs automations/schedules, marketing/overview
/**
 * Marketing's background tasks (Settings -> Tasks): each works on the sites that are set up, a few
 * at a time, and says what it did. test/unit/schedulers.test.ts pins the list.
 */
import { asc, isNotNull } from 'drizzle-orm';
import { ModuleOffError, type CoreServices, type ModuleTask } from '../api.js';
import { AI_EVERY_MS, aiProviders } from './ai/tracking.js';
import { BING_SYNC_EVERY_MS, LINKS_EVERY_MS, readBacklinks, syncBing } from './bing/view.js';
import { runChecks } from './checks.js';
import { inspectDue } from './google/inspect.js';
import { SYNC_EVERY_MS, type SearchConsoleService } from './google/searchConsole.js';
import { pruneMarks, refreshRankingUpdates } from './marks.js';
import { readSitePages, sendsOf } from './pages.js';
import { sendMonthlyReport } from './report.js';
import { during, plural } from './runtime.js';
import { clicksAlert } from './alerts.js';
import { mktAiPrompts, mktSites, mktSpeed, siteSearchConsole } from './schema.js';
import type { MarketingService, MktSiteRow } from './service.js';
import { FIELD_EVERY_MS, fetchField } from './speed.js';
import { WATCH_EVERY_MS, watchSite } from './watch.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
/** How often a site's sitemaps are read: where they are how changes are found, and where WordPress says. */
const SITEMAPS_EVERY_MS = { sitemaps: 6 * HOUR, wordpress: 24 * HOUR } as const;
const CHECKS_EVERY_MS = 12 * HOUR;
/** Sites read or checked in one tick: each is a few requests to the site, one after another. */
const PER_TICK = 5;
const SETTINGS = '/settings?tab=marketing';

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export interface TaskDeps {
  core: CoreServices;
  m: MarketingService;
  sc: SearchConsoleService;
}

export function marketingTasks(d: TaskDeps): ModuleTask[] {
  const { core, m, sc } = d;
  /** The sites that are set up, the one checked longest ago first. */
  const setUpIds = () =>
    core.db
      .select({ siteId: mktSites.siteId })
      .from(mktSites)
      .where(isNotNull(mktSites.setUpAt))
      .orderBy(asc(mktSites.checkedAt), asc(mktSites.siteId))
      .all()
      .map((r) => r.siteId);
  const isSetUp = (siteId: number) => !!m.row(siteId)?.setUpAt;
  /**
   * Each of them as it is at its turn, while Marketing is on: Stop, or the switch, may come while the
   * ones before it are worked on.
   */
  function* inTurn(ids = setUpIds()): Generator<MktSiteRow> {
    for (const id of ids) {
      if (!m.isOn) return;
      const row = m.row(id);
      if (row?.setUpAt) yield row;
    }
  }
  /**
   * A set-up site's work, which Stop ends at its next request, whoever that goes to. Whether it is still set
   * up is asked again after it: one that was stopped is neither done nor failed.
   */
  const whileSetUp = <T>(siteId: number, work: () => Promise<T>): Promise<T> => during(() => isSetUp(siteId), work);
  /**
   * A site whose own pages can be opened now. One that is stopped waits until it runs, and one busy with
   * a job until that is over: an update answers for its site meanwhile, with an error.
   */
  const openable = (siteId: number) => {
    const site = m.site(siteId);
    return site && m.cannotOpen(site) === null && !core.worker.activeSiteJob(site.id) ? site : null;
  };
  /**
   * A look at a set-up site's own pages, which ends as well once they cannot be opened: a job may start while
   * it waits for its turn, or for an answer. It throws a ModuleOffError then, keeps nothing, and a later tick
   * looks again.
   */
  const whileOpenable = <T>(siteId: number, work: () => Promise<T>): Promise<T> => during(() => isSetUp(siteId) && openable(siteId) !== null, work);
  /** When each site was last asked about at Bing, or tried (task marketing-bing). */
  const bingTried = new Map<number, number>();
  /** Google's numbers just came: clicks that halved, on any linked site. */
  const clicksAlerts = async () => {
    for (const { siteId } of core.db.select({ siteId: siteSearchConsole.siteId }).from(siteSearchConsole).all()) {
      if (!m.isOn) break;
      const site = m.site(siteId);
      if (site) await clicksAlert(m, site).catch((err: unknown) => m.log.warn(`Marketing: alert for ${site.slug} not sent: ${errText(err)}`));
    }
  };

  return [
    {
      key: 'search-console',
      group: 'background',
      name: 'Search Console',
      description: "Fetches each linked site's daily numbers from Google Search Console: the newest days again until Google calls them final.",
      pausable: true,
      pauseWarning: "The sites' Search Console numbers stop growing until you resume.",
      everyMs: 10 * MIN,
      cadence: () => ({ everyMs: SYNC_EVERY_MS, text: 'Every 6 hours per site, checked every 10 minutes', settingsHref: SETTINGS }),
      nextRunAt: () => sc.nextDue(),
      // Run now fetches every linked site; the timer, those whose six hours are up.
      tick: async (how) => {
        const { synced, failed } = await sc.syncAll({ due: how !== 'manual' });
        if (synced > 0) await clicksAlerts();
        if (synced + failed === 0) return { idle: true };
        if (failed > 0) {
          return { outcome: 'failed', error: `${plural(failed, 'site')} not fetched`, message: synced > 0 ? `${plural(synced, 'site')} fetched` : null };
        }
        return { message: `${plural(synced, 'site')} fetched` };
      },
    },
    {
      key: 'marketing-notify',
      group: 'background',
      name: 'Tell search engines',
      description: 'Sends the pages that changed on sites that are set up to IndexNow, or to Bing. A send that fails is tried again later.',
      pausable: true,
      pauseWarning: 'Changed pages wait, and go when you resume.',
      everyMs: MIN,
      cadence: () => ({ everyMs: MIN, text: 'Every minute', settingsHref: SETTINGS }),
      tick: async () => {
        const { sites, urls, failed } = await m.sendQueued();
        // After the sends: a WordPress that does not answer is asked again every minute, and holds none of them up.
        await m.startSetups();
        if (sites + failed === 0) return { idle: true };
        if (failed > 0) return { outcome: 'failed', error: `${plural(failed, 'site')} not sent`, message: sites > 0 ? `${plural(urls, 'page')} sent` : null };
        return { message: `${plural(urls, 'page')} of ${plural(sites, 'site')} sent` };
      },
    },
    {
      key: 'marketing-sitemaps',
      group: 'background',
      name: 'Read sitemaps',
      description: 'Reads the sitemaps of sites that are set up. Where WordPress cannot say what changed (sites hosted elsewhere, PHP sites), this finds the changes to send.',
      pausable: true,
      pauseWarning: 'Changes of sites hosted elsewhere and PHP sites are not found until you resume.',
      everyMs: 10 * MIN,
      cadence: () => ({ everyMs: SITEMAPS_EVERY_MS.sitemaps, text: 'Every 6 hours per site (WordPress sites: daily)', settingsHref: SETTINGS }),
      tick: async (how) => {
        const now = Date.now();
        let read = 0;
        let failed = 0;
        for (const row of inTurn()) {
          if (read + failed >= PER_TICK && how !== 'manual') break;
          const site = openable(row.siteId);
          if (!site) continue;
          const overflow = m.sitemapsDue.get(site.id);
          // One whose changes are sent again does not wait: what changes from here on is told from this read.
          const from = m.changesFrom(site);
          const since = Math.max(now - SITEMAPS_EVERY_MS[from], from === 'sitemaps' ? (m.sendsSince(site.id) ?? 0) : 0);
          const due = (overflow && overflow.from <= now) || how === 'manual' || !row.sitemapsReadAt || row.sitemapsReadAt < since;
          if (!due) continue;
          // It is waited for no more once the site is stopped, or sending is turned off.
          const send = () => (overflow && m.sitemapsDue.get(site.id) === overflow ? 'overflow' : sendsOf(m, site));
          const result = await whileOpenable(site.id, () => readSitePages(m, site, { send, done: overflow?.done })).catch((err: unknown) =>
            err instanceof ModuleOffError ? null : { error: errText(err), again: true, whole: [] },
          );
          if (!result || !isSetUp(site.id)) continue;
          // One more overflow since then is still to be read. A sitemap that did not answer is tried again,
          // for its own pages: those of the others are sent.
          if (overflow && m.sitemapsDue.get(site.id) === overflow) {
            const done = new Set([...(overflow.done ?? []), ...result.whole]);
            if (result.again && now + HOUR < overflow.until) m.sitemapsDue.set(site.id, { ...overflow, from: now + HOUR, done });
            else m.sitemapsDue.delete(site.id);
          }
          if (result.error) failed++;
          else read++;
        }
        if (read + failed === 0) return { idle: true };
        if (failed > 0) return { outcome: 'failed', error: `${plural(failed, 'site')} not read`, message: read > 0 ? `${plural(read, 'site')} read` : null };
        return { message: `${plural(read, 'site')} read` };
      },
    },
    {
      key: 'marketing-checks',
      group: 'background',
      name: 'Check sites for search engines',
      description:
        "Checks each set-up site's robots.txt, home page, sitemaps and IndexNow key, whether Bing and Google have it, and whether Google lists it as unsafe. Sends the monthly report when it is on.",
      pausable: true,
      pauseWarning: "The Marketing tab's checks, and the alerts they raise, wait until you resume.",
      everyMs: 30 * MIN,
      cadence: () => ({ everyMs: CHECKS_EVERY_MS, text: 'Every 12 hours per site', settingsHref: SETTINGS }),
      tick: async (how) => {
        m.prune();
        pruneMarks(m);
        const report = await sendMonthlyReport(m).catch(() => 'failed' as const);
        const cutoff = Date.now() - CHECKS_EVERY_MS;
        let checked = 0;
        for (const row of inTurn()) {
          if (checked >= PER_TICK && how !== 'manual') break;
          if (how !== 'manual' && row.checkedAt && row.checkedAt >= cutoff) continue;
          const site = openable(row.siteId);
          if (!site) continue;
          const over = await whileOpenable(site.id, () => runChecks(m, site)).then(
            () => false,
            (err: unknown) => err instanceof ModuleOffError,
          );
          if (!over && isSetUp(site.id)) checked++;
        }
        const reported = report === 'sent' ? 'Monthly report sent' : null;
        if (checked === 0) return reported ? { message: reported } : { idle: true };
        return { message: `${plural(checked, 'site')} checked${reported ? `; ${reported.toLowerCase()}` : ''}` };
      },
    },
    {
      key: 'marketing-bing',
      group: 'background',
      name: 'Bing Webmaster Tools',
      description: "Fetches each set-up site's numbers from Bing Webmaster Tools (clicks, impressions, the crawl), and once a week who links to it. Needs the Bing key.",
      pausable: true,
      pauseWarning: 'The Bing view is not renewed until you resume.',
      everyMs: 10 * MIN,
      cadence: () => ({ everyMs: BING_SYNC_EVERY_MS, text: 'Every 6 hours per site; links weekly', settingsHref: SETTINGS }),
      tick: async (how) => {
        if (!m.settings.key('bing')) return { idle: true };
        const now = Date.now();
        // Those Bing has not verified, with one question for all of them: it may have by now.
        const unverified = (row: MktSiteRow) => {
          const site = m.site(row.siteId);
          return !!site && m.atBing(site, row)?.verified === false;
        };
        if ((how === 'manual' || now >= m.bingRecheckAt) && [...inTurn()].some(unverified)) await m.recheckBing();
        let fetched = 0;
        let failed = 0;
        let why = '';
        // The longest-waiting first, and one that was just tried not again for an hour: sites that keep
        // failing never keep the others from their turn.
        const tried = (siteId: number) => bingTried.get(siteId) ?? 0;
        for (const row of inTurn(setUpIds().sort((a, b) => tried(a) - tried(b)))) {
          const site = m.site(row.siteId);
          if (!site || !m.atBing(site, row)?.verified) continue;
          if (fetched + failed >= PER_TICK && how !== 'manual') break;
          if (how !== 'manual' && tried(row.siteId) > now - HOUR) continue;
          const syncDue = how === 'manual' || !row.bingSyncedAt || row.bingSyncedAt < now - BING_SYNC_EVERY_MS;
          const linksDue = how === 'manual' || !row.linksReadAt || row.linksReadAt < now - LINKS_EVERY_MS;
          if (!syncDue && !linksDue) continue;
          const key = m.keyInUse('bing');
          if (!key) break;
          bingTried.set(row.siteId, Date.now());
          try {
            await whileSetUp(site.id, async () => {
              if (syncDue) await syncBing(m, site);
              if (linksDue) await readBacklinks(m, site);
            });
            fetched++;
          } catch (err) {
            if (!m.isOn) break;
            if (!isSetUp(site.id) || !m.uses('bing', site)) continue;
            // Its key is another by now, or gone: no failure of the site's either. The next tick asks with the new one.
            if (!key.stands()) {
              bingTried.delete(row.siteId);
              continue;
            }
            failed++;
            why ||= errText(err);
            if (m.settings.problem('bing')) break;
          }
        }
        if (fetched + failed === 0) return { idle: true };
        if (failed > 0) return { outcome: 'failed', error: `${plural(failed, 'site')} not fetched: ${why}`, message: fetched > 0 ? `${plural(fetched, 'site')} fetched` : null };
        return { message: `${plural(fetched, 'site')} fetched` };
      },
    },
    {
      key: 'marketing-ai',
      group: 'jobs',
      name: 'Ask AI services',
      description: "Each week, puts each site's questions to the AI services whose keys are set, and keeps whether their answers cite the site.",
      pausable: true,
      pauseWarning: 'The AI view gets no new answers until you resume.',
      everyMs: HOUR,
      cadence: () => ({ everyMs: AI_EVERY_MS, text: 'Weekly per site with questions', settingsHref: SETTINGS }),
      tick: async (how) => {
        if (aiProviders(m).length === 0) return { idle: true };
        const now = Date.now();
        const withPrompts = new Set(core.db.selectDistinct({ siteId: mktAiPrompts.siteId }).from(mktAiPrompts).all().map((r) => r.siteId));
        let queued = 0;
        for (const siteId of withPrompts) {
          const row = m.row(siteId);
          if (how !== 'manual' && row?.aiAskedAt && row.aiAskedAt > now - AI_EVERY_MS) continue;
          const site = m.site(siteId);
          if (!site) continue;
          try {
            m.refuseSecond('marketing.aiAnswers', site);
            // Not holding the site, in a lane of their own: a week's answers hold up neither the
            // site's backups nor a set-up.
            core.worker.enqueue('marketing.aiAnswers', { siteId, by: null }, undefined, { lane: 'marketing-ai', siteSlug: site.slug });
            queued++;
          } catch {
            // Its answers are on their way already.
          }
        }
        return queued === 0 ? { idle: true } : { message: `${plural(queued, 'site')} queued` };
      },
    },
    {
      key: 'marketing-inspect',
      group: 'background',
      name: 'Pages in Google',
      description: "Asks Google's URL Inspection whether each page of a set-up site linked to Search Console is in Google's index: the pages sent a day earlier first, then the rest in turn.",
      pausable: true,
      pauseWarning: "What the Google view says of each page stops being renewed until you resume.",
      everyMs: 10 * MIN,
      cadence: () => ({ everyMs: 10 * MIN, text: `Up to ${m.settings.get().inspectPerDay.toLocaleString('en-US')} pages a day per site`, settingsHref: SETTINGS }),
      tick: async (how) => {
        const { asked, failed } = await inspectDue(m, sc, { manual: how === 'manual' });
        if (asked + failed === 0) return { idle: true };
        if (failed > 0) return { outcome: 'failed', error: `${plural(failed, 'page')} not asked about`, message: asked > 0 ? `${plural(asked, 'page')} asked about` : null };
        return { message: `${plural(asked, 'page')} asked about` };
      },
    },
    {
      key: 'marketing-speed',
      group: 'background',
      name: 'Speed from Chrome',
      description: "Fetches each set-up site's speed as Chrome's users measured it (the Chrome UX Report), and Google's ranking updates for the charts. Needs the Google API key.",
      pausable: true,
      pauseWarning: 'The Speed view and its alerts are not renewed until you resume.',
      everyMs: 30 * MIN,
      cadence: () => ({ everyMs: FIELD_EVERY_MS, text: 'Daily per site', settingsHref: SETTINGS }),
      tick: async (how) => {
        // Google's ranking updates: for the charts of the sites set up or linked to Search Console,
        // with or without a key. Nothing is fetched while there are none.
        const charted = setUpIds().length > 0 || core.db.select({ siteId: siteSearchConsole.siteId }).from(siteSearchConsole).limit(1).all().length > 0;
        if (charted) {
          await refreshRankingUpdates(m, how === 'manual').catch((err: unknown) => {
            if (m.isOn) m.log.warn(`Marketing: Google's ranking updates were not fetched: ${errText(err)}`);
          });
        }
        if (!m.settings.key('google')) return { idle: true };
        const now = Date.now();
        const read = new Map(core.db.select({ siteId: mktSpeed.siteId, fieldAt: mktSpeed.fieldAt }).from(mktSpeed).all().map((r) => [r.siteId, r.fieldAt]));
        let fetched = 0;
        let failed = 0;
        let why = '';
        for (const row of inTurn()) {
          if (fetched + failed >= PER_TICK * 2 && how !== 'manual') break;
          const at = read.get(row.siteId);
          if (how !== 'manual' && at && at > now - FIELD_EVERY_MS) continue;
          const site = m.site(row.siteId);
          if (!site || !m.origin(site)) continue;
          const key = m.keyInUse('google');
          if (!key) break;
          try {
            await whileSetUp(site.id, () => fetchField(m, site));
            fetched++;
          } catch (err) {
            if (!m.isOn) break;
            if (!isSetUp(site.id) || !key.stands()) continue;
            failed++;
            why ||= errText(err);
            // A key Google refuses fails every site alike.
            if (m.settings.problem('google')) break;
          }
        }
        if (fetched + failed === 0) return { idle: true };
        if (failed > 0) return { outcome: 'failed', error: `${plural(failed, 'site')} not fetched: ${why}`, message: fetched > 0 ? `${plural(fetched, 'site')} fetched` : null };
        return { message: `${plural(fetched, 'site')} fetched` };
      },
    },
    {
      key: 'marketing-watch',
      group: 'background',
      name: 'Watch top pages',
      description: "Opens the pages that bring each set-up site most of its visits, and keeps what they say to search engines: the answer, noindex, the canonical address, the title. Also after updates.",
      pausable: true,
      pauseWarning: 'Top pages that break are not noticed until you resume.',
      everyMs: 5 * MIN,
      cadence: () => ({ everyMs: WATCH_EVERY_MS, text: 'Daily per site, and minutes after an update', settingsHref: SETTINGS }),
      tick: async (how) => {
        const now = Date.now();
        let watched = 0;
        let broke = 0;
        let failed = 0;
        let why = '';
        for (const row of inTurn()) {
          if (watched + failed >= PER_TICK && how !== 'manual') break;
          const due = how === 'manual' || m.watchDue.has(row.siteId) || !row.watchedAt || row.watchedAt < now - WATCH_EVERY_MS;
          if (!due) continue;
          const site = openable(row.siteId);
          if (!site) continue;
          m.watchDue.delete(row.siteId);
          try {
            const r = await whileOpenable(site.id, () => watchSite(m, sc, site));
            broke += r.broke.length;
            watched++;
          } catch (err) {
            if (err instanceof ModuleOffError) {
              // Switched off, stopped or busy by then: still to be watched.
              m.watchDue.add(site.id);
              continue;
            }
            failed++;
            why ||= errText(err);
          }
        }
        if (watched + failed === 0) return { idle: true };
        const message = `${plural(watched, 'site')} watched${broke > 0 ? `, ${plural(broke, 'page')} broke` : ''}`;
        if (failed > 0) return { outcome: 'failed', error: `${plural(failed, 'site')} not watched: ${why}`, message };
        return { message };
      },
    },
  ];
}

