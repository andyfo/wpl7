// @docs marketing/overview, sites/domains
import { sites, type ModuleRuntime, type PanelModule, type RegistryEntry } from '../api.js';
import { marketingAiAnswers, marketingAiAnswersPayload } from './ai/tracking.js';
import { endAlerts } from './alerts.js';
import { siteSearchConsoleAdd, siteSearchConsoleAddPayload } from './google/addJob.js';
import { registerSearchConsoleRoutes } from './google/routes.js';
import { CALLBACK_PATH, SearchConsoleService, SETTINGS_KEYS as SEARCH_CONSOLE_KEYS } from './google/searchConsole.js';
import { listenForMarks, movedTo, RANKING_SETTINGS_KEY } from './marks.js';
import { listenForWatch } from './watch.js';
import { REPORT_SENT_KEY } from './report.js';
import { placeSiteFiles } from './siteFiles.js';
import { registerMarketingRoutes } from './routes.js';
import { MODULE_ID, untilCanceled, whileItGoesOn } from './runtime.js';
import { MarketingService } from './service.js';
import { MARKETING_SETTINGS_KEYS, MarketingSettingsStore } from './settings.js';
import { marketingSetup, marketingSetupPayload } from './setupJob.js';
import { registerSiteViewRoutes } from './siteRoutes.js';
import { marketingSpeedTest, marketingSpeedTestPayload } from './speed.js';
import { marketingTasks } from './tasks.js';
import { headTagsOf } from './verify.js';
import { GOOGLE_HUB } from './websub.js';

/**
 * Marketing: telling search engines and AI assistants about the sites, and seeing what they make
 * of them (docs: Marketing). Everything here talks to a service outside the panel, or exists only
 * for how a site is found; the core goes on the same without it (Settings → Marketing → Use
 * Marketing).
 */
export interface MarketingRuntime extends ModuleRuntime {
  searchConsole: SearchConsoleService;
  marketing: MarketingService;
}

const MIN = 60_000;

export const marketing: PanelModule<MarketingRuntime> = {
  id: MODULE_ID,
  name: 'Marketing',
  defaultOn: true,
  jobs: {
    // A few calls to Google, and two minutes of waiting at most for it to see a new DNS record.
    'site.searchConsoleAdd': { payloadSchema: siteSearchConsoleAddPayload, handler: untilCanceled(siteSearchConsoleAdd), timeoutMs: 10 * MIN } as RegistryEntry,
    // Reading the sitemaps, Bing, and Google's add with its waiting.
    'marketing.setup': { payloadSchema: marketingSetupPayload, handler: untilCanceled(marketingSetup), timeoutMs: 20 * MIN } as RegistryEntry,
    // Two lab tests at Google, side by side: a minute and a half each at most.
    'marketing.speedTest': { payloadSchema: marketingSpeedTestPayload, handler: untilCanceled(marketingSpeedTest), timeoutMs: 5 * MIN } as RegistryEntry,
    // Ten questions to three services, side by side: a minute and a half each at most.
    'marketing.aiAnswers': { payloadSchema: marketingAiAnswersPayload, handler: untilCanceled(marketingAiAnswers), timeoutMs: 20 * MIN } as RegistryEntry,
  },
  setup(ctx) {
    const core = ctx.core;
    // Refused while the module is off (host.ts), and once what a run is for has ended (runtime.ts).
    const fetch = whileItGoesOn(ctx.fetch);
    const pageFetch = whileItGoesOn(ctx.pageFetch);
    const searchConsole = new SearchConsoleService(core.db, core.config, core.settings, core.dns, core.connections, ctx.log, fetch, pageFetch);
    const settings = new MarketingSettingsStore(core.settings);
    const m = new MarketingService(core, settings, fetch, pageFetch, ctx.log);

    // ---------------------------------------------------------- what the core tells us

    ctx.hooks.on('site.wentLive', MODULE_ID, (e) => {
      // Whoever made it live chose to keep them out for now, also when its WordPress lets them in, and
      // when a set-up from before still waits. Of a deleted site that is back nobody knows what was
      // chosen: that a person sets it up is the only safe answer.
      if (e.searchEngines === false || e.restored) return void m.setupDue.delete(e.siteId);
      // On its own only WordPress, which says whether search engines may come (startSetups). A PHP site
      // or a container app is as often a private tool as a website, and does not say: a person sets it
      // up. A site set up before had no domain for a while: a new one is news, as below.
      if (m.row(e.siteId)?.setUpAt || (m.setsUpAlone(e.siteId) && m.site(e.siteId)?.app === 'wordpress')) m.setupDue.add(e.siteId);
    });
    ctx.hooks.on('site.domainsChanged', MODULE_ID, (e) => {
      // A site that is set up tells the engines about its new address, and Bing and Google learn it.
      // An alias that comes or goes changes nothing for them.
      if (movedTo(m, e) && m.row(e.siteId)?.setUpAt) m.setupDue.add(e.siteId);
    });
    ctx.hooks.on('job.finished', MODULE_ID, async (e) => {
      if (e.siteId !== null && e.type !== 'marketing.setup') await m.startSetups(e.siteId);
    });
    ctx.hooks.on('site.contentChanged', MODULE_ID, (e) => {
      const site = m.site(e.siteId);
      // Its WordPress keeps search engines out, as one moved aside does: set up or not, they hear nothing of it.
      if (!site || !e.searchEngines) return;
      if (e.overflow) m.queueAll(site);
      m.queue(site, e.changed, 'changed');
      m.queue(site, e.removed, 'removed');
    });
    // Nothing but sending them needs WordPress to note the changed pages, or its feeds to name a hub.
    ctx.hooks.addFilter('site.noteChanges', MODULE_ID, (since, { siteId }) => {
      const own = m.sendsSince(siteId);
      return own === null ? since : Math.min(since ?? own, own);
    });
    ctx.hooks.addFilter('site.robotsRules', MODULE_ID, (lines, { siteId }) => {
      const own = m.robotsLines(siteId);
      return own.length > 0 ? [...lines, ...own] : lines;
    });
    ctx.hooks.addFilter('site.headTags', MODULE_ID, (tags, { siteId }) => {
      const own = headTagsOf(m, siteId);
      return own.length > 0 ? [...tags, ...own] : tags;
    });
    // Feed readers subscribed at Google's hub hear of a new post at once; the pings go there (service.ts).
    ctx.hooks.addFilter('site.feedHubs', MODULE_ID, (hubs, { siteId }) => (settings.get().webSub && m.sendsSince(siteId) !== null ? [...hubs, GOOGLE_HUB] : hubs));

    listenForMarks(ctx.hooks, m);
    listenForWatch(ctx.hooks, m);

    return {
      searchConsole,
      marketing: m,
      routes: (app) => {
        registerSearchConsoleRoutes(app, core, searchConsole);
        registerMarketingRoutes(app, core, m);
        registerSiteViewRoutes(app, core, m, searchConsole);
      },
      // Google's redirect back from a sign-in, which the SameSite=Strict session cookie does not come
      // along on: the one-time state a signed-in Connect made is checked by the route itself.
      publicPaths: [CALLBACK_PATH],
      tasks: marketingTasks({ core, m, sc: searchConsole }),
      // In the order they are emptied: a table before the one it refers to.
      tables: [
        'site_search_console',
        'site_search_daily',
        'mkt_sites',
        'mkt_queue',
        'mkt_sends',
        'mkt_pages',
        'mkt_sent_pages',
        'mkt_google_daily',
        'mkt_tracked_daily',
        'mkt_tracked',
        'mkt_index_daily',
        'mkt_bing_daily',
        'mkt_backlinks',
        'mkt_speed',
        'mkt_watch',
        'mkt_verifications',
        'mkt_ai_runs',
        'mkt_ai_prompts',
        'mkt_marks',
      ],
      settingsKeys: [...SEARCH_CONSOLE_KEYS, ...MARKETING_SETTINGS_KEYS, RANKING_SETTINGS_KEY, REPORT_SENT_KEY],
      // The IndexNow key files and verification files leave the sites with the module, and come back with it.
      switched: async (on) => {
        const [{ done, skipped }] = await Promise.all([placeSiteFiles(m, on), on ? m.noteAllAgain() : null]);
        if (done + skipped > 0) m.log.info(`Marketing: files ${on ? 'put back in' : 'taken out of'} ${done} sites${skipped > 0 ? `, ${skipped} skipped` : ''}`);
      },
      forget: async () => {
        m.forget();
        searchConsole.forget();
        for (const { id } of core.db.select({ id: sites.id }).from(sites).all()) await endAlerts(m, id);
      },
    };
  },
};
