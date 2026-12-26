// @docs marketing/bing, marketing/overview, marketing/site
import { and, eq, ne } from 'drizzle-orm';
import { z } from 'zod';
import { AppError, conflict, isContainerApp, loadSite, type CoreServices, type JobContext, type SiteRow } from '../api.js';
import { BingClient, BingError, sameSite } from './bing/client.js';
import { runChecks } from './checks.js';
import { addToSearchConsole, filesOf } from './google/addJob.js';
import { MAX_URLS as INDEXNOW_MAX_URLS } from './indexnow.js';
import { readSitePages, sendsOf } from './pages.js';
import { checkpoint, marketingOf } from './runtime.js';
import { mktPages } from './schema.js';
import type { MarketingService } from './service.js';
import { inWebRoot, placeKey } from './siteFiles.js';

export const marketingSetupPayload = z.object({
  siteId: z.number().int(),
  /** Who asked, or null when the panel started it: the site went live, or moved. */
  by: z.string().nullable().optional(),
});

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Before each step that tells someone of the site: whether the set-up goes on. One a person asked for
 * does. One the panel started looks again, as it may have waited, and the steps take minutes: WordPress
 * may keep search engines out by now, or setting the site up be left to people. One whose WordPress
 * does not say starts over once it does (MarketingService.startSetups).
 */
async function goesOn(ctx: JobContext<z.infer<typeof marketingSetupPayload>>, m: MarketingService, site: SiteRow): Promise<boolean> {
  checkpoint(ctx, m);
  if (ctx.payload.by) return true;
  if (!m.setsUpAlone(site.id)) {
    ctx.info('Ended here: setting it up when it goes live was turned off meanwhile.');
    return false;
  }
  const allowed = await m.letsEnginesIn(site);
  checkpoint(ctx, m);
  if (allowed === false) ctx.info("Ended here: the site's WordPress discourages search engines. To set it up all the same, choose Set up on its Marketing tab.");
  if (allowed === null) {
    m.setupDue.add(site.id);
    ctx.info("Ended here: the site's WordPress did not answer. The setup starts over once it does.");
  }
  return allowed === true;
}

/**
 * Set a site up: put its IndexNow key file in place, read its sitemaps, add it to Bing (with a
 * Bing key) and Google (with a connected account) where it is to be there (MarketingService.uses),
 * and tell the search engines about its pages. From then on its changes are sent as they happen. A
 * step that fails is said and skipped: the others still help. One canceled, or cut off by switching
 * Marketing off, ends before its next step.
 */
export async function marketingSetup(ctx: JobContext<z.infer<typeof marketingSetupPayload>>, s: CoreServices): Promise<void> {
  const m = marketingOf(s).marketing;
  const site = loadSite(s.db, ctx.payload.siteId, { kinds: 'any' });
  const can = m.canSetUp(site);
  if (!can.ok) throw new Error(can.reason);
  if (!(await goesOn(ctx, m, site))) return;

  // 1. IndexNow's key file: it shows IndexNow the site is ours.
  if (m.settings.get().indexNow) {
    try {
      const key = await placeKey(m, site, () => checkpoint(ctx, m));
      const byHand = m.byHand(site);
      if (byHand) {
        const why = isContainerApp(site) ? 'A container app has no folder the panel writes to.' : "WPL7 Connect writes only in WordPress's folder.";
        ctx.warn(`${why} Add a file ${key}.txt holding ${key} at ${byHand}, so IndexNow takes the pages.`);
      } else {
        ctx.info(`Wrote the IndexNow key file ${inWebRoot(site, `${key}.txt`)}. Keep it: the engines read it again from time to time.`);
      }
    } catch (err) {
      checkpoint(ctx, m);
      ctx.warn(`Could not write the IndexNow key file: ${errMsg(err)}`);
    }
  }
  checkpoint(ctx, m);

  // 2. The sitemaps, and the pages they list. On a site set up before, what changed since the last read
  // waits to be sent from here on: this may end before step 5, and the next read finds it no more.
  ctx.info('Reading the sitemaps…');
  const send = m.row(site.id)?.setUpAt ? sendsOf(m, site) : 'none';
  const read = await readSitePages(m, site, { send }).catch((err: unknown) => {
    checkpoint(ctx, m);
    ctx.warn(`Could not read the sitemaps: ${errMsg(err)}`);
    return null;
  });
  if (read?.error) ctx.warn(read.error);
  else if (read) ctx.info(`Found ${read.sitemaps.length === 1 ? 'a sitemap' : `${read.sitemaps.length} sitemaps`} with ${read.pages.toLocaleString('en-US')} pages.`);
  if (!(await goesOn(ctx, m, site))) return;

  // 3. Bing, with a key.
  await setUpBing(ctx, s, m, site, read?.sitemaps ?? []);
  if (!(await goesOn(ctx, m, site))) return;

  // 4. Google, with a connected account.
  await setUpGoogle(ctx, s, site, read?.sitemaps ?? [], ctx.payload.by ?? null);
  if (!(await goesOn(ctx, m, site))) return;

  // 5. Tell the engines about its pages: the home page first, then those that changed or are gone and wait, then
  // the others the sitemaps list, as Bing's quota may end before the last of them. A first set-up turns sending
  // on. A later one keeps the site's choice, and one the panel started (a new domain) keeps who set the site up
  // and when. Both as they are now: the steps before take minutes.
  const first = m.ensureRow(site.id).setUpAt === null;
  const by = ctx.payload.by ?? null;
  if (first || by) m.update(site.id, { setUpAt: Date.now(), setUpBy: by, ...(first ? { notify: true } : {}) });
  await noteChanges(ctx, s, m, site);
  const row = m.ensureRow(site.id);
  if (!row.notify) {
    ctx.info('Send changed pages is off for this site, so no pages were sent.');
  } else {
    const home = m.home(site)!;
    const picked = Date.now();
    const listed = m.core.db
      .select({ url: mktPages.url })
      .from(mktPages)
      .where(and(eq(mktPages.siteId, site.id), ne(mktPages.url, home)))
      .limit(INDEXNOW_MAX_URLS - 1)
      .all();
    // A page of the address the site moved from may still wait: it is not told of, nor counted below.
    const all = [home, ...m.waiting(site.id), ...listed.map((p) => p.url)].filter(m.sendable(site));
    const pages = [...new Set(all)].slice(0, INDEXNOW_MAX_URLS);
    const sent = await m.deliver(site, row, pages, 'setup');
    if (sent) m.dequeue(site.id, sent.done, picked);
    if (sent === null) ctx.info(m.nowhere(site));
    else if (sent.ok) ctx.info(`Told the search engines about ${pages.length === 1 ? 'the home page' : `${pages.length.toLocaleString('en-US')} pages`}.`);
    else if (sent.sent > 0) ctx.info(`Bing took ${sent.sent.toLocaleString('en-US')} of ${pages.length.toLocaleString('en-US')} pages: ${sent.why} It finds the others in the sitemap.`);
    else ctx.warn('Sending the pages failed: see Sent on the Marketing tab. Changes are sent as they happen all the same.');
    checkpoint(ctx, m);
    await m.pingFeeds(site, 'setup');
  }
  checkpoint(ctx, m);

  // 6. What stands in the way.
  ctx.info('Checking the site…');
  const checks = await runChecks(m, site);
  const fails = checks.filter((c) => c.state === 'fail');
  for (const c of fails) ctx.warn(`${c.title}${c.detail ? `: ${c.detail}` : ''}`);
  ctx.info(fails.length === 0 ? 'Set up.' : 'Set up, with problems to look at on the Marketing tab.');
}

/**
 * Have WordPress note its changed pages from here on, before the pages to send are picked: one that
 * changes in between is sent as well. The cron sweep puts it right otherwise, within 5 minutes.
 */
async function noteChanges(ctx: JobContext<unknown>, s: CoreServices, m: MarketingService, site: SiteRow): Promise<void> {
  if (m.changesFrom(site) !== 'wordpress') return;
  try {
    await s.siteHooks.ensure(s.servers.handleFor(site.serverId), site);
  } catch (err) {
    ctx.warn(`WordPress does not say yet which pages change: ${errMsg(err)}. The panel tries again within the hour.`);
  }
  checkpoint(ctx, m);
}

/** Add the site to Bing Webmaster Tools, verify it with Bing's file, and submit its sitemaps. */
export async function setUpBing(ctx: JobContext<unknown>, s: CoreServices, m: MarketingService, site: SiteRow, sitemaps: string[]): Promise<void> {
  const key = m.keyInUse('bing');
  if (!key) return;
  if (!m.uses('bing', site)) return ctx.info('Bing Webmaster Tools is off for this site.');
  const siteUrl = m.home(site)!;
  const bing = new BingClient(key.key, key.fetch);
  try {
    let listed = (await bing.getUserSites()).find((x) => sameSite(x.url, siteUrl));
    if (!listed) {
      checkpoint(ctx, m);
      ctx.info(`Adding ${siteUrl} to Bing Webmaster Tools…`);
      await bing.addSite(siteUrl);
      listed = (await bing.getUserSites()).find((x) => sameSite(x.url, siteUrl));
    }
    if (!listed) throw new Error('Bing did not list the site after adding it.');
    let verified = listed.verified;
    const byHand = m.byHand(site);
    if (!verified && listed.authenticationCode && byHand) {
      // Bing finds it once it is there.
      const code = listed.authenticationCode.replace(/[^A-Za-z0-9]/g, '');
      verified = await bing.verifySite(listed.url);
      if (!verified) ctx.warn(`Add a file BingSiteAuth.xml at ${byHand} holding <users><user>${code}</user></users>, then set up again.`);
    } else if (!verified && listed.authenticationCode) {
      const code = listed.authenticationCode.replace(/[^A-Za-z0-9]/g, '');
      const files = await filesOf(s, site);
      const path = inWebRoot(site, 'BingSiteAuth.xml');
      checkpoint(ctx, m);
      // The code is the account's, so it is no use to the next key (said below).
      if (!key.stands()) throw conflict('The Bing key was changed or removed.');
      // Only a new file. One the site has already, for another Bing account, is never overwritten:
      // it takes a second <user> line, which the job names rather than writing into the site's file.
      const wrote = await files
        .write(path, Buffer.from(`<?xml version="1.0"?>\n<users>\n\t<user>${code}</user>\n</users>\n`), { createOnly: true })
        .then(() => true)
        .catch((err: unknown) => {
          if (err instanceof AppError && (err.statusCode === 409 || err.statusCode === 412)) return false;
          throw err;
        });
      if (wrote) {
        ctx.info(`Wrote ${path} for Bing. Keep it: Bing checks it again from time to time.`);
        verified = await bing.verifySite(listed.url);
      } else {
        const existing = await files
          .read(path)
          .then((r) => r.bytes.toString('utf8'))
          .catch(() => '');
        if (existing.includes(code)) verified = await bing.verifySite(listed.url);
        else ctx.warn(`The site already has a ${path}. Add <user>${code}</user> to it next to the one there, then set up again.`);
      }
    }
    // Said of the account of a key that is gone by now, it is not kept (said below).
    if (!key.stands()) throw conflict('The Bing key was changed or removed.');
    m.keepBing(site.id, listed.url, verified);
    key.note(null);
    if (!verified) {
      ctx.warn('Bing has not verified the site yet. Set up again later.');
      return;
    }
    ctx.info('Bing verified the site.');
    for (const sitemap of sitemaps) {
      checkpoint(ctx, m);
      try {
        await bing.submitSitemap(listed.url, sitemap);
        m.record(site.id, 'bing-sitemap', 1, true, 200, null, sitemap);
      } catch (err) {
        checkpoint(ctx, m);
        if (!key.stands()) throw err;
        m.record(site.id, 'bing-sitemap', 1, false, null, errMsg(err), sitemap);
        ctx.warn(`Bing did not take the sitemap ${sitemap}: ${errMsg(err)}`);
      }
    }
  } catch (err) {
    checkpoint(ctx, m);
    if (!key.stands()) return ctx.info('The Bing key was changed or removed, so the rest of Bing was left out.');
    ctx.warn(`Bing: ${errMsg(err)}`);
    if (err instanceof BingError && err.keyRefused) key.note(err.message);
  }
}

/**
 * Link the site to Search Console (adding it there when the account can), and submit its sitemaps.
 * A site that moved from the address it is linked at is added at its new one.
 */
async function setUpGoogle(ctx: JobContext<unknown>, s: CoreServices, site: SiteRow, sitemaps: string[], by: string | null): Promise<void> {
  const { searchConsole: sc, marketing: m } = marketingOf(s);
  if (!sc.connected()) return;
  if (!m.uses('google', site)) return ctx.info('Google Search Console is off for this site.');
  const account = sc.accountInUse();
  /** After an error: whether the account is gone, which is no news of the site. Said once, for all that is left. */
  const over = (err: unknown): boolean => {
    checkpoint(ctx, m);
    if (account.stands()) return false;
    ctx.warn(`Google: ${errMsg(err)} The rest of Google was left out.`);
    return true;
  };
  const link = sc.linkRow(site.id);
  if (!link || !sc.covers(site, link.property)) {
    const left = link ? ` The site stays linked to ${link.property}, which is not its address any more: link its new one on the Google tab.` : '';
    try {
      // By a file on the site: a record in the DNS account takes Full access, which setting a site up does not.
      const { problem } = (await sc.addOptions(site)).file;
      if (problem) {
        ctx[link ? 'warn' : 'info'](`Google: ${problem}${left}`);
        return;
      }
      ctx.info('Google: adding the site to Search Console, verified by a file on the site…');
      await addToSearchConsole(ctx, s, site, 'file', by, account);
    } catch (err) {
      if (!over(err)) ctx.warn(`Google: ${errMsg(err)}${left}`);
      return;
    }
  }
  for (const sitemap of sitemaps) {
    checkpoint(ctx, m);
    try {
      await sc.submitSitemap(site, sitemap, account);
      m.record(site.id, 'google-sitemap', 1, true, 200, null, sitemap);
    } catch (err) {
      if (over(err)) return;
      m.record(site.id, 'google-sitemap', 1, false, null, errMsg(err), sitemap);
      ctx.warn(`Google did not take the sitemap ${sitemap}: ${errMsg(err)}`);
    }
  }
}
