/**
 * The core's tables a module may read and point its own at (a site's rows go with the site). Apart
 * from api.ts so a module's schema file - which drizzle-kit loads on its own - pulls in nothing else.
 */
// @docs reference/modules
export { jobs, sites, siteTraffic, siteTrafficCrawlers, siteTrafficPaths, siteTrafficReferrers, type SiteRow } from '../db/schema.js';
