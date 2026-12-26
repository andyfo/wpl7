// @docs marketing/overview, marketing/verify, reference/modules
/**
 * The files Marketing keeps in sites: their IndexNow key files, and the verification files added
 * for other services. Switching Marketing off takes them out of the sites; switching it on puts back
 * the ones in use. One site after another; a site that is stopped or disconnected is skipped. Whatever
 * writes or removes one does so in the site's turn (MarketingService.fileTurns).
 */
import { and, eq, isNotNull } from 'drizzle-orm';
import { AppError, conflict, isContainerApp, type FilesBackend, type SiteRow } from '../api.js';
import { filesOf } from './google/addJob.js';
import { newIndexNowKey } from './indexnow.js';
import { refusedBy } from './runtime.js';
import { mktSites, mktVerifications } from './schema.js';
import type { MarketingService } from './service.js';

/** A file of Marketing's in a site: its name in the web root, and what it holds. */
interface OwnFile {
  name: string;
  body: string;
}

/** Where a file of that name is in the site's web root. */
export const inWebRoot = (site: SiteRow, name: string): string => (site.webRoot ? `${site.webRoot}/${name}` : name);

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Give a site its IndexNow key: the one it has, or a new one, in a file `<key>.txt` in its web root.
 * Where the panel cannot write one (MarketingService.byHand) the file is a person's to add. `ready` is asked
 * right before the write, and throws to stop it. So does IndexNow turned off by then.
 */
export function placeKey(m: MarketingService, site: SiteRow, ready: () => void = () => m.assertOn()): Promise<string> {
  const goOn = () => {
    ready();
    if (!m.settings.get().indexNow) throw conflict('Send changed pages to IndexNow was turned off in Settings.');
  };
  return m.fileTurns.take(site.id, async () => {
    const key = m.row(site.id)?.indexNowKey ?? m.triedKeys.get(site.id) ?? newIndexNowKey();
    if (!m.byHand(site)) {
      const files = await filesOf(m.core, site, refusedBy(goOn));
      goOn();
      m.triedKeys.set(site.id, key);
      await files.write(inWebRoot(site, `${key}.txt`), Buffer.from(key)).catch((err: unknown) => {
        goOn();
        throw err;
      });
    }
    m.update(site.id, { indexNowKey: key });
    m.triedKeys.delete(site.id);
    return key;
  });
}

/**
 * Take a file out of a site, only while it holds exactly what the panel wrote there. `changed`: the
 * site has put something else under that name since, which is its own and stays.
 */
export async function removeOwnFile(files: FilesBackend, path: string, body: string): Promise<'removed' | 'gone' | 'changed'> {
  const wrote = Buffer.from(body);
  try {
    const entry = await files.stat(path);
    if (entry.type !== 'file' || entry.size !== wrote.length) return 'changed';
    if (!(await files.read(path)).bytes.equals(wrote)) return 'changed';
    await files.remove([path]);
    return 'removed';
  } catch (err) {
    if (err instanceof AppError && err.statusCode === 404) return 'gone';
    throw err;
  }
}

/** The sites Marketing has files in, or may have, and those whose first one is being written now. */
function sitesWithFiles(m: MarketingService): Set<number> {
  const db = m.core.db;
  const keys = db.select({ siteId: mktSites.siteId }).from(mktSites).where(isNotNull(mktSites.indexNowKey)).all();
  const proofs = db.select({ siteId: mktVerifications.siteId }).from(mktVerifications).where(eq(mktVerifications.method, 'file')).all();
  return new Set([...[...keys, ...proofs].map((r) => r.siteId), ...m.triedKeys.keys(), ...m.fileTurns.busy()]);
}

/** A site's files: to put back, the ones in use; to take out, every one the panel wrote, or may have. */
function filesIn(m: MarketingService, siteId: number, on: boolean): OwnFile[] {
  const row = m.row(siteId);
  const key = row?.indexNowKey ?? (on ? null : m.triedKeys.get(siteId));
  const proofs = m.core.db.select().from(mktVerifications).where(and(eq(mktVerifications.siteId, siteId), eq(mktVerifications.method, 'file'))).all();
  return [
    // A site whose set-up was stopped still has its key file. While IndexNow alone is off every site
    // does, so it is put back then too: turned on again, IndexNow finds the files.
    ...(key && (!on || row?.setUpAt) ? [{ name: `${key}.txt`, body: key }] : []),
    ...proofs.map((v) => ({ name: v.name, body: v.value })),
  ];
}

/**
 * Put one site's files in (`on`) or take them out, each on its own: one that fails is logged, and the
 * others are still done. Returns whether all were, null when there was nothing to do.
 */
async function placeFilesOf(m: MarketingService, siteId: number, on: boolean): Promise<boolean | null> {
  const site = m.site(siteId);
  // A container app has no web root: its key file is the app's own, never written by the panel. One WPL7
  // Connect wrote is taken out also when WordPress's folder is not the site's home by now.
  if (!site || site.status === 'deleting' || isContainerApp(site) || (on && m.byHand(site))) return null;
  const list = filesIn(m, siteId, on);
  if (list.length === 0) return null;
  let ok = true;
  /** Switched once more since: the run for that one comes after this, and puts all of it right. */
  const over = () => m.isOn !== on;
  /** Not to be put back any more: Stop came meanwhile. */
  const dropped = (f: OwnFile) => !filesIn(m, siteId, on).some((x) => x.name === f.name);
  let current = list[0]!;
  const failed = (what: string, err: unknown) => {
    ok = false;
    if (!over()) m.log.warn(`Marketing: ${what} of ${site.slug} ${on ? 'not put back' : 'not taken out'}: ${errMsg(err)}`);
  };
  let files: FilesBackend;
  try {
    files = await filesOf(m.core, site, () => over() || dropped(current));
  } catch (err) {
    failed('the files', err);
    return false;
  }
  for (const f of list) {
    if (over()) return false;
    current = f;
    const path = inWebRoot(site, f.name);
    try {
      if (!on) {
        if ((await removeOwnFile(files, path, f.body)) === 'changed') m.log.info(`Marketing: ${path} of ${site.slug} was left: it is not the file the panel wrote any more`);
        continue;
      }
      // A file of that name there already is the site's own now: left as it is.
      await files.write(path, Buffer.from(f.body), { createOnly: true }).catch((err: unknown) => {
        if (!(err instanceof AppError && (err.statusCode === 409 || err.statusCode === 412))) throw err;
      });
    } catch (err) {
      if (!dropped(f)) failed(path, err);
    }
  }
  return ok;
}

/** Marketing was switched on or off: its files follow. Returns how many sites were done, and how many skipped or left with some. */
export async function placeSiteFiles(m: MarketingService, on: boolean): Promise<{ done: number; skipped: number }> {
  let done = 0;
  let skipped = 0;
  for (const siteId of sitesWithFiles(m)) {
    // Switched once more since: the run for that one comes after this.
    if (m.isOn !== on) break;
    const ok = await m.fileTurns.take(siteId, () => placeFilesOf(m, siteId, on));
    if (ok) done++;
    else if (ok === false) skipped++;
  }
  return { done, skipped };
}
