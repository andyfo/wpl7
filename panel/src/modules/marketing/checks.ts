// @docs marketing/checks, security/privacy
import { and, count, eq, like } from 'drizzle-orm';
import { isContainerApp, isExternal, type FetchedPage, type SiteRow } from '../api.js';
import { checksAlerts } from './alerts.js';
import type { MarketingCheckDto } from '../../../shared/marketing/types.js';
import { fetchRobots, siteHostsOf } from './pages.js';
import { canonicalOf, headerNoindex, metaNoindex, readTags } from './pageTags.js';
import { AI_TRAINING_LINES, checkCrawlers, CRAWLERS } from './robots.js';
import { marketingOf } from './runtime.js';
import type { MarketingService } from './service.js';
import { mktPages } from './schema.js';
import { GoogleApiError } from './google/crux.js';
import { searchWebRisk, threatLabel } from './google/webRisk.js';

const names = (list: string[]) => (list.length <= 3 ? list.join(', ') : `${list.slice(0, 3).join(', ')} and ${list.length - 3} more`);

/** Redirects followed from the home page: as many as Google's crawler follows. */
const HOME_HOPS = 10;

interface Landing {
  /** The page it ended on, and its answer. */
  url: string;
  page: FetchedPage;
  /** Why it did not end on a page of the site: redirects to another site (`to`), in a circle, or to nowhere. */
  lost: { why: 'away'; to: string } | { why: 'circle' } | { why: 'nowhere' } | null;
}

/** Open the home page and follow its redirects while they stay on the site: search engines index the page they end on. */
async function openHome(m: MarketingService, home: string, hosts: string[]): Promise<Landing> {
  const seen = new Set<string>();
  let url = home;
  for (;;) {
    seen.add(url);
    const page = await m.pageFetch(url, { maxBytes: 512 * 1024, timeoutMs: 15_000, accept: 'text/html' });
    if (page.status < 300 || page.status >= 400) return { url, page, lost: null };
    let to: URL | null = null;
    try {
      if (page.location) to = new URL(page.location, url);
    } catch {
      // Not an address.
    }
    if (!to) return { url, page, lost: { why: 'nowhere' } };
    to.hash = '';
    if (!hosts.includes(to.hostname.toLowerCase())) return { url, page, lost: { why: 'away', to: to.href } };
    if (seen.has(to.href) || seen.size > HOME_HOPS) return { url, page, lost: { why: 'circle' } };
    url = to.href;
  }
}

/**
 * What stands between the site and search engines: its robots.txt, its home page, its sitemaps,
 * its IndexNow key, and whether Bing and Google know it. Each request goes through the outbound
 * guard. Run at setup, every 12 hours for a site that is set up, and on Check now; one run of a site at a time.
 */
export function runChecks(m: MarketingService, site: SiteRow): Promise<MarketingCheckDto[]> {
  return m.lookAt('checks', site, (now) => check(m, now));
}

async function check(m: MarketingService, site: SiteRow): Promise<MarketingCheckDto[]> {
  const out: MarketingCheckDto[] = [];
  const origin = m.origin(site);
  const home = m.home(site);
  if (!origin || !home) return [{ id: 'address', state: 'info', title: 'No address for search engines', detail: m.noAddress(site) }];
  const hosts = siteHostsOf(m, site);
  const row = m.row(site.id);

  // robots.txt. One that does not answer is asked again a little later: a blip on the way is no news.
  let fetched = await fetchRobots(m, origin, hosts);
  if (fetched.robots === 'disallow-all') {
    // Not one that a switch-off refused.
    m.assertOn();
    await new Promise((resolve) => setTimeout(resolve, m.retryMs));
    fetched = await fetchRobots(m, origin, hosts);
  }
  const { robots, text, status } = fetched;
  if (robots === 'disallow-all') {
    out.push(
      status
        ? { id: 'robots', state: 'fail', title: 'robots.txt does not answer', detail: `It answers HTTP ${status}: search engines stop crawling the site until it does.` }
        : // No answer at all: the panel's own way to the site may be what failed, so a warning, not an alert.
          {
            id: 'robots',
            state: 'warn',
            title: 'robots.txt did not answer the panel',
            detail: 'Search engines stop crawling a site whose robots.txt does not answer them. Check again in a while.',
          },
    );
  } else {
    // The host's one robots.txt, for the folder the site is in.
    const verdicts = checkCrawlers(robots, [new URL(home).pathname]);
    const blocked = (purpose: string) => verdicts.filter((v) => v.purpose === purpose && v.blocked.length > 0).map((v) => v.token);
    const search = blocked('search');
    const aiSearch = blocked('ai-search');
    const training = blocked('training');
    out.push(
      search.length > 0
        ? { id: 'robots-search', state: 'fail', title: `robots.txt blocks ${names(search)}`, detail: 'The site is left out of their search results.' }
        : { id: 'robots-search', state: 'ok', title: 'Search engines may crawl the site', detail: null },
    );
    out.push(
      aiSearch.length > 0
        ? { id: 'robots-ai-search', state: 'warn', title: `robots.txt blocks ${names(aiSearch)}`, detail: "The site is left out of these AI assistants' answers." }
        : { id: 'robots-ai-search', state: 'ok', title: 'AI assistants may read the site for their answers', detail: null },
    );
    const wantBlock = m.aiTrainingOf(row) === 'block';
    const allTraining = CRAWLERS.filter((c) => c.purpose === 'training').length;
    if (wantBlock && training.length < allTraining) {
      // The panel's lines go only into the robots.txt a hosted WordPress site makes, through the
      // panel's plugin, with the next WordPress cron run. A robots.txt file in the web root is
      // served instead of it, and other sites have no plugin: there the lines are to be copied.
      const byPlugin = site.app === 'wordpress' && !isExternal(site);
      // The plugin does not hold the lines yet: they are on their way.
      const pending = byPlugin && !m.core.siteHooks.isCurrent(site);
      out.push({
        id: 'robots-training',
        state: 'warn',
        title: 'AI training is not refused everywhere',
        detail: pending
          ? 'The panel adds its lines within about 5 minutes of the change. Check again then.'
          : text === null
            ? 'The site has no robots.txt. Add one with these lines:'
            : byPlugin
              ? "The site's robots.txt is a file, so the panel's lines are not in it. Add these lines to it:"
              : "Add these lines to the site's robots.txt:",
        copy: pending ? null : AI_TRAINING_LINES.join('\n'),
      });
    } else if (wantBlock) {
      out.push({ id: 'robots-training', state: 'ok', title: 'AI companies are asked not to train on the site', detail: null });
    } else {
      out.push({
        id: 'robots-training',
        state: 'info',
        title: training.length > 0 ? `AI training refused for ${names(training)}` : 'AI companies may train on the site',
        detail: null,
      });
    }
  }

  // The home page.
  try {
    const { url, page, lost } = await openHome(m, home, hosts);
    const header = page.headers['x-robots-tag'] ?? '';
    const tags = readTags(page.body.toString('utf8'));
    const via = url === home ? '' : `It redirects to ${url}. `;
    if (lost?.why === 'away') {
      out.push({ id: 'home', state: 'warn', title: `Home page redirects (HTTP ${page.status})`, detail: `To ${lost.to}. Search engines index the address it ends on.` });
    } else if (lost?.why === 'circle') {
      out.push({ id: 'home', state: 'fail', title: 'Home page redirects in a circle', detail: `${via}Search engines never get to a page.` });
    } else if (lost) {
      out.push({ id: 'home', state: 'warn', title: `Home page redirects (HTTP ${page.status})`, detail: `${via}Its answer does not say where to.` });
    } else if (page.status >= 400) {
      out.push({ id: 'home', state: 'fail', title: `Home page answers HTTP ${page.status}`, detail: `${via}Search engines drop pages that do not answer.` });
    } else if (headerNoindex(header)) {
      out.push({ id: 'noindex', state: 'fail', title: 'Home page says noindex', detail: `${via}Its X-Robots-Tag header says "${header.replaceAll('\n', ', ')}": search engines leave it out.` });
    } else if (metaNoindex(tags)) {
      out.push({
        id: 'noindex',
        state: 'fail',
        title: 'Home page says noindex',
        detail: `${via}${
          site.app === 'wordpress'
            ? "Its robots meta tag says noindex. In WordPress, untick Settings → Reading → Discourage search engines (or the SEO plugin's setting)."
            : 'Its robots meta tag says noindex: search engines leave it out.'
        }`,
      });
    } else {
      out.push({ id: 'home', state: 'ok', title: 'Home page can be indexed', detail: via.trim() || null });
      const canonical = canonicalOf(tags);
      if (canonical) {
        try {
          const target = new URL(canonical, url);
          if (!hosts.includes(target.hostname.toLowerCase())) {
            out.push({ id: 'canonical', state: 'warn', title: 'Home page names another site as its canonical address', detail: `${target.href}: search engines index that one instead.` });
          }
        } catch {
          /* not an address: nothing to say */
        }
      }
    }
  } catch (err) {
    out.push({ id: 'home', state: 'fail', title: 'Home page did not answer', detail: err instanceof Error ? err.message : String(err) });
  }

  // Sitemaps (read just before by the caller, or earlier by the sitemaps task).
  const fresh = m.row(site.id);
  const sitemaps = fresh?.sitemaps ? (JSON.parse(fresh.sitemaps) as string[]) : [];
  if (sitemaps.length === 0) {
    out.push({ id: 'sitemap', state: 'warn', title: 'No sitemap found', detail: fresh?.sitemapError ?? 'Search engines find pages more slowly without one.' });
  } else {
    const listed = (urls?: string) =>
      m.core.db
        .select({ n: count() })
        .from(mktPages)
        .where(and(eq(mktPages.siteId, site.id), urls ? like(mktPages.url, urls) : undefined))
        .get()?.n ?? 0;
    const pages = listed();
    const https = origin.startsWith('https:');
    const wrongScheme = https ? listed('http://%') : 0;
    // The pages kept are the site's own: the read noted the ones on other addresses.
    const otherHosts = fresh?.sitemapOffsite ? (JSON.parse(fresh.sitemapOffsite) as { host: string; count: number }[]) : [];
    if (fresh?.sitemapError) {
      out.push({ id: 'sitemap', state: 'warn', title: 'A sitemap could not be read', detail: fresh.sitemapError });
    } else if (otherHosts.length > 0) {
      const [first] = otherHosts;
      out.push({
        id: 'sitemap',
        state: 'warn',
        title: `${otherHosts.reduce((a, h) => a + h.count, 0).toLocaleString('en-US')} pages in the sitemap are on another address`,
        detail: `${first!.host}${otherHosts.length > 1 ? ` and ${otherHosts.length - 1} more` : ''}. In WordPress, check Settings → General → Site Address.`,
      });
    } else if (wrongScheme > 0) {
      out.push({ id: 'sitemap', state: 'warn', title: `${wrongScheme.toLocaleString('en-US')} pages in the sitemap use http`, detail: 'Their addresses should start with https.' });
    } else if (pages === 0) {
      out.push({ id: 'sitemap', state: 'warn', title: 'The sitemap lists no pages', detail: 'Search engines find pages more slowly without them.' });
    } else {
      out.push({ id: 'sitemap', state: 'ok', title: `Sitemap lists ${pages.toLocaleString('en-US')} ${pages === 1 ? 'page' : 'pages'}`, detail: null });
    }
  }

  // IndexNow's key file. Without one no page is sent.
  const key = fresh?.indexNowKey;
  const byHand = m.byHand(site);
  if (!key && fresh?.setUpAt && m.settings.get().indexNow) {
    out.push({
      id: 'indexnow',
      state: 'warn',
      title: 'No IndexNow key file yet',
      detail: byHand
        ? `Set up again: the job names the file to add to the ${isContainerApp(site) ? 'app' : 'site'}.`
        : 'The panel writes it when it next sends pages. Set up again to write it now.',
    });
  } else if (key && m.settings.get().indexNow) {
    const url = `${home}${key}.txt`;
    const write = byHand ? `Add a file ${key}.txt holding ${key} at ${byHand}.` : 'Set up again to write it.';
    try {
      const page = await m.pageFetch(url, { maxBytes: 1024, timeoutMs: 10_000, accept: 'text/plain' });
      const ok = page.status === 200 && page.body.toString('utf8').trim() === key;
      out.push(
        ok
          ? { id: 'indexnow', state: 'ok', title: 'IndexNow can read its key file', detail: null }
          : { id: 'indexnow', state: 'warn', title: 'IndexNow cannot read its key file', detail: `${url} answers HTTP ${page.status}. ${write}` },
      );
    } catch (err) {
      out.push({ id: 'indexnow', state: 'warn', title: 'IndexNow cannot read its key file', detail: err instanceof Error ? err.message : String(err) });
    }
  }

  // Bing and Google, where the site is to be there. A property linked by hand is checked too.
  if (m.settings.key('bing') && m.uses('bing', site, fresh)) {
    out.push(
      m.atBing(site, fresh)?.verified
        ? { id: 'bing', state: 'ok', title: 'In Bing Webmaster Tools', detail: null }
        : { id: 'bing', state: 'warn', title: 'Not verified in Bing Webmaster Tools', detail: 'Set up again to add it.' },
    );
  }
  const sc = marketingOf(m.core).searchConsole;
  const link = sc.linkRow(site.id);
  if (sc.connected() && (link || m.uses('google', site, fresh))) {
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

  // Google's lists of unsafe sites (Web Risk): needs the Google API key, with the API and billing on.
  const googleKey = m.settings.key('google');
  if (googleKey) out.push(await safeBrowsing(m, googleKey, home));

  // Switched off or stopped meanwhile: what was refused says nothing of the site.
  m.assertOn();
  const { setUpAt } = m.update(site.id, { checks: JSON.stringify(out), checkedAt: Date.now() });
  if (setUpAt) await checksAlerts(m, site, out).catch((err: unknown) => m.log.warn(`Marketing: alert for ${site.slug} not sent: ${err instanceof Error ? err.message : String(err)}`));
  return out;
}

async function safeBrowsing(m: MarketingService, key: string, home: string): Promise<MarketingCheckDto> {
  try {
    const { threats } = await searchWebRisk(m.fetch, key, home);
    return threats.length > 0
      ? {
          id: 'safe-browsing',
          state: 'fail',
          title: `Google lists the site as unsafe: ${threats.map(threatLabel).join(', ')}`,
          detail: 'Browsers warn visitors away. Clean the site, then ask Google to review it in Search Console → Security issues.',
        }
      : { id: 'safe-browsing', state: 'ok', title: "Not on Google's lists of unsafe sites", detail: null };
  } catch (err) {
    // Off in the key's project, or no billing: said, not failed - the rest of the key's uses still work.
    const off = err instanceof GoogleApiError && (err.reason === 'SERVICE_DISABLED' || err.reason === 'BILLING_DISABLED');
    return {
      id: 'safe-browsing',
      state: 'info',
      title: off ? "Not checked against Google's lists of unsafe sites" : "Google's lists of unsafe sites could not be checked",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}
