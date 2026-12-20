// @docs integrations/search-console
import { z } from 'zod';
import type { SiteRow } from '../../db/schema.js';
import { isExternal } from '../../lib/siteKind.js';
import { ConnectFiles } from '../../services/connectFiles.js';
import { HostedFiles, type FilesBackend } from '../../services/filesBackend.js';
import type { CoreServices } from '../../services/index.js';
import { GoogleError, type VerifyTarget } from '../../services/searchConsole.js';
import type { JobContext } from '../context.js';
import { loadSite } from './shared.js';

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
 * Add a site to Google Search Console (services/searchConsole.ts): a Domain property verified by a
 * TXT record in Cloudflare, or a URL-prefix one verified by a file in the site's web root. Google
 * checks the record or the file again from time to time, so both stay. Then the property is put in
 * the account's Search Console and, unless the site is linked already, linked to it.
 */
export async function siteSearchConsoleAdd(ctx: JobContext<z.infer<typeof siteSearchConsoleAddPayload>>, s: CoreServices): Promise<void> {
  const { method } = ctx.payload;
  const site = loadSite(s.db, ctx.payload.siteId, { kinds: 'any' });
  const problem = (await s.searchConsole.addOptions(site))[method].problem;
  if (problem) throw new Error(problem);
  const target = s.searchConsole.addTarget(site, method);

  ctx.info(`Asking Google how to verify ${target.property}…`);
  const token = await s.searchConsole.verificationToken(target);
  if (method === 'dns') await placeRecord(ctx, s, target.identifier, token);
  else await placeFile(ctx, s, site, token);
  ctx.checkCanceled();

  await verify(ctx, s, target);
  ctx.info('Adding it to Search Console…');
  await s.searchConsole.addProperty(target.property);

  const linked = s.searchConsole.linkRow(site.id);
  if (linked) {
    ctx.info(`Done. The site stays linked to ${linked.property}.`);
    return;
  }
  const link = await s.searchConsole.linkTo(site, target.property, ctx.payload.by ?? null);
  ctx.info(link.syncError ? `Linked to the site. Its numbers were not fetched yet: ${link.syncError}` : 'Linked to the site, with its numbers.');
}

async function placeRecord(ctx: JobContext<unknown>, s: CoreServices, domain: string, token: string): Promise<void> {
  const records = await s.dns.listTxt(domain);
  if (records === null) throw new Error(`${domain} is not in your Cloudflare account.`);
  if (records.some((r) => unquote(r.content) === token)) {
    ctx.info(`The TXT record is in place at ${domain}.`);
    return;
  }
  await s.dns.putTxt(domain, token);
  ctx.info(`Added a TXT record at ${domain}: ${token}. Keep it: Google checks it again from time to time.`);
}

async function placeFile(ctx: JobContext<unknown>, s: CoreServices, site: SiteRow, token: string): Promise<void> {
  // Google's file names are google<hex>.html: anything else is not one to write into a site.
  if (!/^google[0-9a-f]+\.html$/.test(token)) throw new Error(`Google asked for an unexpected file name: ${token}`);
  const files = await filesOf(s, site);
  const path = site.webRoot ? `${site.webRoot}/${token}` : token;
  await files.write(path, Buffer.from(`google-site-verification: ${token}`));
  ctx.info(`Wrote ${path} on the site. Keep it: Google checks it again from time to time.`);
}

/** The site's files: in its container, which has to run - Google fetches the file from the site - or through WPL7 Connect. */
async function filesOf(s: CoreServices, site: SiteRow): Promise<FilesBackend> {
  if (isExternal(site)) {
    if (site.status !== 'connected') throw new Error(`"${site.slug}" is disconnected. Reconnect it from its Settings tab.`);
    return new ConnectFiles(s.connections, site);
  }
  const server = s.servers.handleFor(site.serverId);
  const state = await server.docker.containerState(site.containerName);
  if (state !== 'running') throw new Error(`The site is ${state}. Start it: Google fetches the file from the site.`);
  return new HostedFiles(server.siteFiles, site.containerName);
}

/** Ask Google to verify until it finds the token, or the attempts run out. */
async function verify(ctx: JobContext<unknown>, s: CoreServices, target: VerifyTarget): Promise<void> {
  const attempts = target.method === 'DNS_TXT' ? DNS_ATTEMPTS : FILE_ATTEMPTS;
  for (let attempt = 1; ; attempt++) {
    try {
      await s.searchConsole.verify(target);
      ctx.info('Google verified it.');
      return;
    } catch (err) {
      // 400 is Google not finding the token; anything else will not change by waiting.
      if (!(err instanceof GoogleError) || err.googleStatus !== 400 || attempt >= attempts) throw err;
      ctx.info(`${err.message} Trying again in ${Math.round(s.searchConsole.verifyWaitMs / 1000)} seconds…`);
      await new Promise((resolve) => setTimeout(resolve, s.searchConsole.verifyWaitMs));
      ctx.checkCanceled();
    }
  }
}
