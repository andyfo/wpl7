// @docs integrations/search-console
import { z } from 'zod';
import { ConnectFiles, HostedFiles, isExternal, loadSite, type CoreServices, type FilesBackend, type JobContext, type SiteRow } from '../../api.js';
import { checkpoint, marketingOf, refusedBy } from '../runtime.js';
import { GoogleError, type AccountInUse, type VerifyTarget } from './searchConsole.js';

export const siteSearchConsoleAddPayload = z.object({
  siteId: z.number().int(),
  method: z.enum(['dns', 'file']),
  /** Who asked: the link's "linked by". */
  by: z.string().nullable().optional(),
});

/**
 * Google is asked for about six minutes about a new TXT record: its resolvers may hold the domain's
 * TXT records from before, an SPF lookup's say, for five minutes on Cloudflare's automatic TTL.
 */
const DNS_ATTEMPTS = 19;
const FILE_ATTEMPTS = 3;

const unquote = (s: string) => s.replace(/^"|"$/g, '');

/**
 * Add a site to Google Search Console (google/searchConsole.ts): a Domain property verified by a
 * TXT record in Cloudflare, or a URL-prefix one verified by a file in the site's web root. Google
 * checks the record or the file again from time to time, so both stay. Then the property is put in
 * the account's Search Console and linked to the site, unless the site has a link that still covers it.
 */
export async function siteSearchConsoleAdd(ctx: JobContext<z.infer<typeof siteSearchConsoleAddPayload>>, s: CoreServices): Promise<void> {
  const site = loadSite(s.db, ctx.payload.siteId, { kinds: 'any' });
  await addToSearchConsole(ctx, s, site, ctx.payload.method, ctx.payload.by ?? null);
}

/**
 * The add itself, for this job and for Marketing's setup (setupJob.ts), which runs it in its own. All of it
 * is for one account: another that signs in meanwhile gets nothing of it.
 */
export async function addToSearchConsole(
  ctx: JobContext<unknown>,
  s: CoreServices,
  site: SiteRow,
  method: 'dns' | 'file',
  by: string | null,
  account = marketingOf(s).searchConsole.accountInUse(),
): Promise<void> {
  const { searchConsole: sc, marketing: m } = marketingOf(s);
  /** Before each step: what can be added, its proof on the site or in DNS, and the property. */
  const goOn = () => {
    checkpoint(ctx, m);
    account.assertStands();
  };
  goOn();
  const problem = (await sc.addOptions(site))[method].problem;
  if (problem) throw new Error(problem);
  const target = sc.addTarget(site, method);

  ctx.info(`Asking Google how to verify ${target.property}…`);
  const token = await sc.verificationToken(target, account);
  if (method === 'dns') await placeRecord(ctx, s, target.identifier, token, goOn);
  else await placeFile(ctx, s, site, token, goOn);

  await verify(ctx, s, target, account, goOn);
  goOn();
  ctx.info('Adding it to Search Console…');
  await sc.addProperty(target.property, account);
  goOn();

  const linked = sc.linkRow(site.id);
  if (linked && sc.covers(site, linked.property)) {
    ctx.info(`Done. The site stays linked to ${linked.property}.`);
    return;
  }
  const link = await sc.linkTo(site, target.property, by);
  checkpoint(ctx, m);
  if (linked) ctx.info(`The site was linked to ${linked.property}, which is not its address any more. The numbers from it stay.`);
  ctx.info(link.syncError ? `Linked to the site. Its numbers were not fetched yet: ${link.syncError}` : 'Linked to the site, with its numbers.');
}

async function placeRecord(ctx: JobContext<unknown>, s: CoreServices, domain: string, token: string, goOn: () => void): Promise<void> {
  goOn();
  const records = await s.dns.listTxt(domain);
  if (records === null) throw new Error(`${domain} is not in your Cloudflare account.`);
  goOn();
  if (records.some((r) => unquote(r.content) === token)) {
    ctx.info(`The TXT record is in place at ${domain}.`);
    return;
  }
  await s.dns.putTxt(domain, token);
  ctx.info(`Added a TXT record at ${domain}: ${token}. Keep it: Google checks it again from time to time.`);
}

async function placeFile(ctx: JobContext<unknown>, s: CoreServices, site: SiteRow, token: string, goOn: () => void): Promise<void> {
  // Google's file names are google<hex>.html: anything else is not one to write into a site.
  if (!/^google[0-9a-f]+\.html$/.test(token)) throw new Error(`Google asked for an unexpected file name: ${token}`);
  const files = await filesOf(s, site, refusedBy(goOn));
  goOn();
  const path = site.webRoot ? `${site.webRoot}/${token}` : token;
  await files.write(path, Buffer.from(`google-site-verification: ${token}`)).catch((err: unknown) => {
    // What ended it says why, rather than the client that was stopped.
    goOn();
    throw err;
  });
  ctx.info(`Wrote ${path} on the site. Keep it: Google checks it again from time to time.`);
}

/**
 * The site's files: in its container, which has to run, as whoever wants a file fetches it from the site, or
 * through WPL7 Connect, which `canceled` stops before its next request (`refusedBy`).
 */
export async function filesOf(s: CoreServices, site: SiteRow, canceled?: () => boolean): Promise<FilesBackend> {
  if (isExternal(site)) {
    if (site.status !== 'connected') throw new Error(`"${site.slug}" is disconnected. Reconnect it from its Settings tab.`);
    return new ConnectFiles(s.connections, site, { canceled });
  }
  const server = s.servers.handleFor(site.serverId);
  const state = await server.docker.containerState(site.containerName);
  if (state !== 'running') throw new Error(`The site is ${state}. Start it first.`);
  return new HostedFiles(server.siteFiles, site.containerName);
}

/** Ask Google to verify until it finds the token, or the attempts run out. */
async function verify(ctx: JobContext<unknown>, s: CoreServices, target: VerifyTarget, account: AccountInUse, goOn: () => void): Promise<void> {
  const sc = marketingOf(s).searchConsole;
  const attempts = target.method === 'DNS_TXT' ? DNS_ATTEMPTS : FILE_ATTEMPTS;
  for (let attempt = 1; ; attempt++) {
    goOn();
    try {
      await sc.verify(target, account);
      ctx.info('Google verified it.');
      return;
    } catch (err) {
      // 400 is Google not finding the token; anything else will not change by waiting.
      if (!(err instanceof GoogleError) || err.googleStatus !== 400 || attempt >= attempts) throw err;
      ctx.info(`${err.message} Trying again in ${Math.round(sc.verifyWaitMs / 1000)} seconds…`);
      await new Promise((resolve) => setTimeout(resolve, sc.verifyWaitMs));
    }
  }
}
