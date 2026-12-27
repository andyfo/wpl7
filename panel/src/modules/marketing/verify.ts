// @docs marketing/verify
/**
 * Proof for other services (Yandex, Seznam, Naver, Pinterest, Ahrefs...) that a site is yours: the
 * meta tag, file or TXT record each gives you, put in place by the panel and kept on its list
 * until you remove it. A meta tag goes into the site's pages through the panel's WordPress plugin
 * (services/siteHooks.ts, filter `site.headTags`); a file into the web root; a TXT record into the
 * DNS account in Settings -> DNS. Turning Marketing off takes the tags and files away
 * (siteFiles.ts), and turning it on again puts them back. TXT records stay in DNS. The list itself
 * is kept until the Marketing data is deleted.
 */
import { and, asc, eq } from 'drizzle-orm';
import type { z } from 'zod';
import type { verificationBody } from '../../../shared/marketing/schemas.js';
import type { SiteVerificationsDto, VerificationDto, VerificationMethod } from '../../../shared/marketing/types.js';
import { AppError, conflict, isContainerApp, isExternal, PullCanceledError, type CoreServices, type SiteRow } from '../api.js';
import { filesOf } from './google/addJob.js';
import { fileElsewhere, ownHostNeeded, ownHostOf } from './google/searchConsole.js';
import { refusedBy } from './runtime.js';
import { mktVerifications } from './schema.js';
import type { MarketingService } from './service.js';
import { inWebRoot, removeOwnFile } from './siteFiles.js';

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * The domain a TXT record goes under: the site's first, without its www. Never the dev hostname,
 * which answers by a wildcard record: DNS stops answering for a name by the wildcard once the name
 * has any record of its own, and the site would be gone.
 */
function domainOf(site: SiteRow): string | null {
  return ownHostOf(site)?.replace(/^www\./, '') ?? null;
}

const fqdnOf = (name: string, domain: string) => (name ? `${name}.${domain}` : domain);

/** Names a site serves itself, or WordPress makes: never a verification file's. */
const RESERVED_FILE = /^(robots\.txt|index\.html?|(wp-)?sitemap[\w.-]*\.xml|ads\.txt|app-ads\.txt|llms(-full)?\.txt|security\.txt|humans\.txt)$/i;

/** Why a site cannot use each way; null where it can. */
export async function methodsOf(m: MarketingService, site: SiteRow): Promise<SiteVerificationsDto['methods']> {
  const hostedWordPress = !isExternal(site) && site.app === 'wordpress';
  let txt: string | null = null;
  const domain = isExternal(site) ? null : domainOf(site);
  if (!domain) txt = isExternal(site) ? 'Only for sites hosted here.' : ownHostNeeded(site);
  else if (!(await m.core.dns.canManage(domain))) txt = `${domain} is not in the DNS account in Settings → DNS.`;
  let file: string | null = null;
  if (isContainerApp(site)) file = 'Not for container apps: add the file to the app.';
  else if (isExternal(site)) {
    const home = m.home(site);
    file = site.status !== 'connected' ? 'The site is disconnected. Reconnect it first.' : home && fileElsewhere(m.core.connections, site, home);
  }
  return { meta: hostedWordPress ? null : 'Only for WordPress sites hosted here. Add the tag in the site itself.', file, txt };
}

function dto(r: typeof mktVerifications.$inferSelect): VerificationDto {
  return {
    id: r.id,
    method: r.method as VerificationMethod,
    name: r.name,
    value: r.value,
    label: r.label,
    fqdn: r.fqdn,
    createdAt: r.createdAt,
    placedAt: r.placedAt,
    error: r.error,
  };
}

export async function verificationsView(m: MarketingService, site: SiteRow): Promise<SiteVerificationsDto> {
  const list = m.core.db.select().from(mktVerifications).where(eq(mktVerifications.siteId, site.id)).orderBy(asc(mktVerifications.createdAt)).all();
  return { list: list.map(dto), methods: await methodsOf(m, site) };
}

/** The meta tags the site's pages get (filter `site.headTags`). */
export function headTagsOf(m: MarketingService, siteId: number): { name: string; content: string }[] {
  return m.core.db
    .select()
    .from(mktVerifications)
    .where(and(eq(mktVerifications.siteId, siteId), eq(mktVerifications.method, 'meta')))
    .all()
    .map((r) => ({ name: r.name, content: r.value }));
}

/** One of the site's proofs. */
export function verificationOf(m: MarketingService, siteId: number, id: number): typeof mktVerifications.$inferSelect | undefined {
  return m.core.db.select().from(mktVerifications).where(and(eq(mktVerifications.siteId, siteId), eq(mktVerifications.id, id))).get();
}

/** Put a proof in place and keep it on the list. A file or record that cannot be written is refused, not listed. */
export async function addVerification(m: MarketingService, s: CoreServices, site: SiteRow, v: z.infer<typeof verificationBody>): Promise<void> {
  const why = (await methodsOf(m, site))[v.method];
  if (why) throw conflict(why);
  m.assertOn();
  const refuseSecond = () => {
    const same = m.core.db
      .select()
      .from(mktVerifications)
      .where(and(eq(mktVerifications.siteId, site.id), eq(mktVerifications.method, v.method), eq(mktVerifications.name, v.name)))
      .get();
    if (same) throw conflict(`There is already a ${v.method === 'meta' ? 'meta tag' : 'file'} named ${v.name}. Remove it first.`);
  };
  const list = (fqdn: string | null = null) =>
    m.core.db
      .insert(mktVerifications)
      .values({ siteId: site.id, method: v.method, name: v.name, value: v.value, label: v.label ?? null, fqdn, createdAt: Date.now(), placedAt: Date.now() })
      .run();
  if (v.method === 'meta') {
    refuseSecond();
    list();
    // It goes into the pages with the plugin, within 5 minutes (the next WordPress cron run).
    s.siteHooks.forget(site.id);
  } else if (v.method === 'file') {
    if (RESERVED_FILE.test(v.name)) throw conflict(`${v.name} is one of the site's own files, not a verification file.`);
    // On the list before its turn is over: a switch-off that waits for it takes the file out again.
    await m.fileTurns.take(site.id, async () => {
      refuseSecond();
      try {
        const files = await filesOf(s, site, refusedBy(() => m.assertOn()));
        m.assertOn();
        // Only a new one: the site's own are never overwritten.
        await files.write(inWebRoot(site, v.name), Buffer.from(v.value), { createOnly: true });
      } catch (err) {
        // Switched off before the site said that it has the file, which it may all the same.
        if (err instanceof PullCanceledError) list();
        m.assertOn();
        const exists = err instanceof AppError && (err.statusCode === 412 || err.statusCode === 409);
        throw conflict(exists ? `The site already has a file named ${v.name}.` : `The file could not be written: ${errMsg(err)}`);
      }
      list();
    });
  } else {
    const fqdn = fqdnOf(v.name, domainOf(site)!);
    try {
      if ((await s.dns.putTxt(fqdn, v.value)) === 'unmanaged') throw new Error(`${fqdn} is not in the DNS account.`);
    } catch (err) {
      throw conflict(`The TXT record could not be written: ${errMsg(err)}`);
    }
    list(fqdn);
  }
}

/**
 * Take a proof off the list, and what the panel put in place for it: the file, while it is still the
 * one the panel wrote; the TXT record, at the domain it was written for; the tag, which leaves the
 * pages within 5 minutes. Null when there is no such proof, else what stayed behind, to be said.
 */
export function removeVerification(m: MarketingService, s: CoreServices, site: SiteRow, id: number): Promise<{ left: string | null } | null> {
  return m.fileTurns.take(site.id, async () => {
    // As it is now: another request may have removed it before its turn came.
    const row = verificationOf(m, site.id, id);
    return row ? { left: await takeOut(m, s, site, row) } : null;
  });
}

async function takeOut(m: MarketingService, s: CoreServices, site: SiteRow, row: typeof mktVerifications.$inferSelect): Promise<string | null> {
  let left: string | null = null;
  try {
    if (row.method === 'file' && (await removeOwnFile(await filesOf(s, site), inWebRoot(site, row.name), row.value)) === 'changed') {
      left = `The file stays: ${row.name} is not the one the panel wrote any more.`;
    }
    if (row.fqdn && (await s.dns.deleteTxt(row.fqdn, row.value)) === 'unmanaged') {
      left = `The TXT record at ${row.fqdn} stays: the domain is not in the DNS account any more. Delete it where its DNS is managed.`;
    }
  } catch (err) {
    left = `${row.fqdn ? `The TXT record at ${row.fqdn}` : `The file ${row.name}`} could not be removed: ${errMsg(err)}`;
  }
  // Off the list either way: a proof whose site or domain is gone could never be removed otherwise.
  m.core.db.delete(mktVerifications).where(eq(mktVerifications.id, row.id)).run();
  if (left) m.log.warn(`Marketing: a proof of ${site.slug} was removed from the list. ${left}`);
  if (row.method === 'meta') s.siteHooks.forget(site.id);
  return left;
}
