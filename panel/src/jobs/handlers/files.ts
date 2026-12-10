import { z } from 'zod';
import type { SiteRow } from '../../db/schema.js';
import { isExternal } from '../../lib/siteKind.js';
import { conflict } from '../../lib/errors.js';
import { ConnectFiles } from '../../services/connectFiles.js';
import { HostedFiles, type FilesBackend } from '../../services/filesBackend.js';
import type { CoreServices } from '../../services/index.js';
import type { JobContext } from '../context.js';
import { loadSite } from './shared.js';
import { requireRunning } from './wp.js';

/**
 * Zip archives in the Files tab. Jobs rather than requests because an archive can take
 * minutes, and because the job log is where its progress - and, when it is refused, the
 * entries that were in the way - end up. The work itself runs inside the site's container
 * as www-data, like every other file operation (services/siteFiles.ts), or, for a site hosted
 * elsewhere, through WPL7 Connect on it (services/connectFiles.ts).
 */

/** The site's files, ready for the job: its container running, or its connection there. */
async function filesFor(ctx: JobContext<unknown>, s: CoreServices, site: SiteRow): Promise<{ files: FilesBackend; restore: () => Promise<void> }> {
  if (isExternal(site)) {
    if (site.status !== 'connected') throw conflict(`"${site.slug}" is disconnected. Reconnect it from its Settings tab.`);
    return { files: new ConnectFiles(s.connections, site), restore: async () => undefined };
  }
  const server = s.servers.handleFor(site.serverId);
  const restore = await requireRunning(ctx, server, s, site);
  return { files: new HostedFiles(server.siteFiles, site.containerName), restore };
}

export const filesExtractPayload = z.object({
  siteId: z.number().int(),
  path: z.string(),
  to: z.string(),
  overwrite: z.boolean(),
});

export async function filesExtract(ctx: JobContext<z.infer<typeof filesExtractPayload>>, s: CoreServices): Promise<void> {
  const site = loadSite(s.db, ctx.payload.siteId, { app: 'siteImage', kinds: 'any' });
  const { path, to, overwrite } = ctx.payload;
  const { files, restore: restoreState } = await filesFor(ctx, s, site);
  try {
    ctx.info(`Extracting ${path} into ${to === '' ? 'the site folder' : to}${overwrite ? ', replacing existing files' : ''}…`);
    const result = await files.extractZip({ path, to, overwrite }, ctx.info);
    ctx.info(
      `Extracted ${result.files} files and ${result.folders} folders (${result.bytes} bytes)` +
        (result.skipped ? `; skipped ${result.skipped} symlinks or reserved names` : ''),
    );
    ctx.setResult({ ...result });
  } finally {
    await restoreState();
  }
}

export const filesCompressPayload = z.object({
  siteId: z.number().int(),
  paths: z.array(z.string()).min(1),
  to: z.string(),
  overwrite: z.boolean(),
});

export async function filesCompress(ctx: JobContext<z.infer<typeof filesCompressPayload>>, s: CoreServices): Promise<void> {
  const site = loadSite(s.db, ctx.payload.siteId, { app: 'siteImage', kinds: 'any' });
  const { paths, to, overwrite } = ctx.payload;
  const { files, restore: restoreState } = await filesFor(ctx, s, site);
  try {
    ctx.info(`Compressing ${paths.length === 1 ? paths[0] : `${paths.length} entries`} into ${to}…`);
    const result = await files.compressZip({ paths, to, overwrite }, ctx.info);
    ctx.info(
      `Wrote ${to}: ${result.files} files, ${result.folders} folders (${result.bytes} bytes before compression)` +
        (result.skipped ? `; left out ${result.skipped} symlinks or unreadable entries` : ''),
    );
    ctx.setResult({ ...result, archive: to });
  } finally {
    await restoreState();
  }
}
