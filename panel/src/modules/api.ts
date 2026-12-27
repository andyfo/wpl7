// @docs reference/modules
/**
 * What a module may use of the panel. A module (src/modules/<name>/) imports from here, from
 * tables.ts (the core's tables, for its schema), from shared/ and from npm and node - and from
 * nothing else of the panel's: test/unit/moduleBoundary.test.ts holds every module file to that.
 * Whatever a module needs from the core is named here, so what the core owes its modules is one
 * list, and a module can be switched off or taken out without the core noticing.
 */
import { eq } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { sites, type SiteRow } from '../db/schema.js';
import { notFound } from '../lib/errors.js';
import { assertApp, assertKind, type SiteApps, type SiteKinds } from '../lib/siteKind.js';

// ------------------------------------------------------------ errors
// First: lib/dto.js below reaches the module's own files again (jobs/summaries -> modules/installed),
// and a module's error classes extend AppError as those files load.
export { AppError, badGateway, badRequest, conflict, JobCanceledError, ModuleOffError, notFound, timedOut, tooManyRequests } from '../lib/errors.js';

// ------------------------------------------------------------ modules themselves
export type { PanelModule, ModuleRuntime, ModuleTask, ModuleContext } from './host.js';
export type { Hooks, PanelEvents, PanelFilters } from './hooks.js';
export type { RegistryEntry } from '../jobs/registry.js';
export type { TaskResult, RunHow } from '../jobs/schedulers.js';
export type { JobContext } from '../jobs/context.js';

// ------------------------------------------------------------ the core's services and data
export type { CoreServices, Logger } from '../services/index.js';
export type { Config } from '../config.js';
export type { Db } from '../db/index.js';
export type { SettingsService } from '../services/settings.js';
export type { DnsService } from '../services/dns.js';
export type { ConnectionsService } from '../services/connections.js';
export type { SiteHooks } from '../services/siteHooks.js';
export type { AlertService } from '../services/alerts.js';
export { sites, jobs, type SiteRow } from '../db/schema.js';
export { loadSite, siteDomains } from '../jobs/handlers/shared.js';

/** A site by its slug, as a route finds it: 404 when there is none, refused when it is the wrong kind. */
export function siteBySlug(db: Db, slug: string, opts: { kinds?: SiteKinds; app?: SiteApps } = {}): SiteRow {
  const site = db.select().from(sites).where(eq(sites.slug, slug)).get();
  if (!site) throw notFound(`Site "${slug}" not found`);
  return assertApp(assertKind(site, opts.kinds), opts.app);
}

// ------------------------------------------------------------ sites
export { isContainerApp, isExternal, isPhpSite } from '../lib/siteKind.js';
export { siteScheme } from '../services/labels.js';
export { panelUrl } from '../lib/panelUrl.js';
export { ConnectFiles } from '../services/connectFiles.js';
export { HostedFiles, type FilesBackend } from '../services/filesBackend.js';
export { PullCanceledError } from '../services/pluginClient.js';

// ------------------------------------------------------------ work in turns
export { Turns } from '../lib/turns.js';

// ------------------------------------------------------------ requests to the internet
export type { FetchedPage, PageFetch, PageFetchOptions } from '../lib/guardedFetch.js';
export type { LookupFn } from '../lib/outboundGuard.js';

/** `fetch`, or a stand-in for it in tests: every call a module makes to a service goes through one. */
export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

// ------------------------------------------------------------ routes
export { actorName, actorOf, audit } from '../lib/audit.js';
export { jobToDto, viewerOf } from '../lib/dto.js';
export { requireAccess } from '../plugins/auth.js';
