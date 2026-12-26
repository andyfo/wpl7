/**
 * Zod schemas shared between the API (validation) and the React app (types/forms).
 * These are the source of truth for every request body and the core DTO shapes.
 */
// @docs integrations/connect-commands, sites/create, sites/domains, sites/move
import { z } from 'zod';
import { accessLevels } from './access.js';
import { cronError } from './cron.js';
import { MAX_KEEP_SECONDS, ownCacheRulesSchema } from './cacheRules.js';
import {
  FILE_LIMITS,
  RESERVED_FILE_PREFIX,
  UPLOAD_ID_RE,
  newFileNameProblem,
  parseSiteFilePath,
  siteFileBase,
  utf8Bytes,
} from './siteFilePath.js';
import { APP_LIMITS, MAX_APP_ROUTE_PATH } from './apps.js';
import {
  autoBlockModes,
  customRulesSchema,
  detectionRulesSchema,
  findingStatuses,
  scanOnFindingModes,
  securityLevels,
  securityOverridesSchema,
  trustedProxiesSchema,
} from './security.js';

// ---------------------------------------------------------------------------
// Primitives

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
export const RESERVED_SLUGS = [
  'panel',
  'mail',
  'mariadb',
  'traefik',
  'www',
  'backups',
  'plugins',
  'tmp',
  'srv',
  'api',
  'admin',
  // All collide with a static page under /sites: /sites/new is the creation wizard,
  // /sites/bulk is fleet-wide WordPress management and /sites/security the fleet's protection,
  // so a site by any of them would be unreachable in the browser while looking perfectly fine
  // in the API.
  'new',
  'bulk',
  'security',
  // /sites/import is the import wizard; `imports` is held back with it for the API's own name.
  'import',
  'imports',
  // /sites/connect is the wizard that connects a site hosted elsewhere; `connections` is the
  // API's name for those, and `external` the name of their group.
  'connect',
  'connections',
  'external',
] as const;

export const DOMAIN_RE =
  /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * A slug being CHOSEN: the character rules plus the reserved-name check.
 *
 * Only for new sites. Addressing an existing one goes through `siteSlugParam` below,
 * because the reserved list grows over time and a site created before a name was reserved
 * must not become unreachable the day it is added - there is no rename, so that would
 * strand it with no way out.
 */
export const slugSchema = z
  .string()
  .regex(SLUG_RE, 'slug must be 3-32 chars of a-z, 0-9 and dashes')
  .refine((s) => !(RESERVED_SLUGS as readonly string[]).includes(s), 'slug is reserved');

/** A slug being USED to address a site that already exists: character rules only. */
export const siteSlugParam = z.string().regex(SLUG_RE, 'slug must be 3-32 chars of a-z, 0-9 and dashes');

// An empty (or blank) query value is "not given". Coerced as it comes it would be a number, since
// Number('') is 0: `?until=` became a bound no job passes, and a required `?offset=` was taken as 0.
const emptyAsUnset = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);

/**
 * A number in a query string: `queryNumber(z.coerce.number().int().min(0).optional())`. Left empty
 * it is not given - so it is optional, takes its default, or is refused when it is required.
 */
const queryNumber = <T extends z.ZodType>(schema: T) => z.preprocess(emptyAsUnset, schema);

export const domainSchema = z
  .string()
  .max(253)
  .transform((s) => s.trim().toLowerCase().replace(/\.$/, ''))
  .pipe(z.string().regex(DOMAIN_RE, 'not a valid hostname'));

// Covers every shape wp.org ships: `de_DE`, bare `el`, UN-region `es_419`, and the
// variant suffixes `de_DE_formal` / `pt_PT_ao90` (digits included - `[a-z]+` rejected
// pt_PT_ao90, a locale the picker offers).
export const localeSchema = z
  .string()
  .regex(
    /^[a-z]{2,3}(_([A-Z]{2}|[0-9]{3}))?(_[a-z0-9]+)?$/,
    'not a valid WordPress locale (e.g. en_US, de_DE, cs_CZ)',
  );

export const phpVersionSchema = z.string().regex(/^8\.\d{1,2}$/, 'not a valid PHP version');

/** One folder of a web root: letters, digits, `.`, `_` and `-`, and never `.` or `..` alone. */
const WEB_ROOT_FOLDER = String.raw`(?!\.\.?(?:/|$))[A-Za-z0-9._-]+`;

/**
 * A PHP site's web root: the folder visitors reach, inside the site's own, such as `public`.
 * Folders separated by `/`; '' is the site's folder itself. It goes into Apache's DocumentRoot as
 * it is (services/siteHardening.ts), which is why nothing else may be in it.
 */
export const webRootSchema = z
  .string()
  .max(100)
  .regex(
    new RegExp(`^(?:${WEB_ROOT_FOLDER}(?:/${WEB_ROOT_FOLDER})*)?$`),
    'A folder in the site, such as public: letters, digits, ".", "_" and "-", with "/" between folders.',
  );

/**
 * A WordPress table prefix as the panel keeps one: what `$table_prefix` in wp-config.php may hold
 * (WordPress itself allows letters, digits and underscores), kept short enough for MariaDB's
 * 64-character table names to fit the longest core table behind it.
 */
export const TABLE_PREFIX_RE = /^[A-Za-z0-9_]{1,32}$/;
export const tablePrefixSchema = z.string().regex(TABLE_PREFIX_RE, 'not a valid table prefix (letters, digits and _)');

// WP plugin directory slug / installed plugin name (path segment, no traversal).
export const wpPluginNameSchema = z.string().regex(/^[a-zA-Z0-9._-]{1,100}$/, 'not a valid plugin name');

/**
 * A query value that may name several of `values`, comma-separated: `?status=failed,canceled`.
 * A single value is still a list of one, which keeps `?status=failed` working as it always has.
 */
/** Values separated by commas, each as `item` says, at most `max` of them, duplicates dropped. */
const commaListOf = <T extends z.ZodType<unknown, string>>(item: T, max: number, rawMax = 2000) =>
  z
    .string()
    .max(rawMax)
    .optional()
    .transform((raw) => (raw ? [...new Set(raw.split(',').map((v) => v.trim()).filter(Boolean))] : []))
    .pipe(z.array(item).max(max));

const commaList = <const T extends readonly [string, ...string[]]>(values: T) => commaListOf(z.enum(values), values.length);

// ---------------------------------------------------------------------------
// Enums

/**
 * A hosted site is provisioning, running, stopped, in error or deleting. An external one (hosted
 * elsewhere, reached through WPL7 Connect) is connected, disconnected or deleting: never running,
 * so a loop over running sites never meets one.
 */
export const siteStatuses = ['provisioning', 'running', 'stopped', 'error', 'deleting', 'connected', 'disconnected'] as const;
export type SiteStatus = (typeof siteStatuses)[number];

/** Where a site runs: on one of the panel's servers, or elsewhere, through WPL7 Connect. */
export const siteKinds = ['hosted', 'external'] as const;
export type SiteKind = (typeof siteKinds)[number];

/**
 * What a hosted site runs: WordPress, or the site's own PHP and files, with no WordPress in it, both
 * on the site image; or a container app, one container from an image of its own. An external site
 * is always WordPress.
 */
export const siteApps = ['wordpress', 'php', 'container'] as const;
export type SiteApp = (typeof siteApps)[number];

/** Where a container app's image comes from: a registry the panel pulls from, or an archive uploaded to it. */
export const appImageSources = ['registry', 'upload'] as const;
export type AppImageSource = (typeof appImageSources)[number];

/** What part of a request's path a route takes: any (the host alone), a start, or one path exactly. */
export const appRouteMatches = ['none', 'prefix', 'exact'] as const;
export type AppRouteMatch = (typeof appRouteMatches)[number];

/** Which scheme a route answers on. */
export const appRouteSchemes = ['https', 'http', 'both'] as const;
export type AppRouteScheme = (typeof appRouteSchemes)[number];

/** What the panel does with a new image under the watched tag: deploys it, asks first, or nothing. */
export const appUpdateModes = ['auto', 'ask', 'pinned'] as const;
export type AppUpdateMode = (typeof appUpdateModes)[number];

/** How a deploy ended; `running` while it runs. */
export const appDeployResults = ['running', 'ok', 'failed'] as const;
export type AppDeployResult = (typeof appDeployResults)[number];

/** What started a deploy. `restore`: a restore that put the image of its backup back in. */
export const appDeployOrigins = ['create', 'auto', 'hook', 'user', 'rollback', 'upload', 'restore'] as const;
export type AppDeployOrigin = (typeof appDeployOrigins)[number];

export const jobStatuses = ['queued', 'running', 'succeeded', 'failed', 'canceled'] as const;
export type JobStatus = (typeof jobStatuses)[number];

export const jobTypes = [
  'demo',
  'site.create',
  'site.delete',
  'site.start',
  'site.stop',
  'site.restart',
  'site.changePhp',
  'site.reconcile',
  'site.objectCache',
  'site.updateDomains',
  'site.move',
  'site.moveFinalize',
  // A site back from a backup on another server, or on its own once it is gone from it; and
  // what the old server is owed when it answers again (jobs/handlers/recover.ts).
  'site.recover',
  'site.recoverHandover',
  // An import of an existing site: the pull from the old host, then the set-up from what it pulled.
  'site.import',
  'site.importFinish',
  'site.importRefresh',
  'backup.create',
  'backup.restore',
  'backup.offsite',
  'backup.fetch',
  'backup.offsitePurge',
  // Several backups at once, everywhere: the Backups list's bulk delete, and what a site's
  // deletion leaves of its old backups when asked to take them along.
  'backup.delete',
  'panel.snapshot',
  'wp.coreUpdate',
  'wp.pluginTask',
  'wp.themeTask',
  'wp.bulkTask',
  'wp.scanAll',
  'wp.recipes',
  'files.extract',
  'files.compress',
  // A site's databases: another one made or dropped, its password changed, a dump loaded in.
  'database.create',
  'database.delete',
  'database.password',
  'database.import',
  // A table made, changed, emptied or dropped from the Structure view.
  'database.alter',
  // A database on a server that no site uses, dropped (the Databases page).
  'database.deleteUnused',
  'server.provision',
  'server.syncPlugins',
  'server.relocateBackups',
  'server.applySiteLimits',
  'server.refreshSiteImages',
  // Not a site or a server operation: the work the panel does for itself after an update.
  'system.postUpdate',
  // Commands run inside a site's container, on demand or from a schedule.
  'wp.cli',
  'site.shell',
  'wp.rest',
  // The nightly pruning run. Not "maintenance": that word already names the read-only flag
  // an update sets (`system.maintenance`), and the two have nothing to do with each other.
  'system.housekeeping',
  // One site's malware scan, in its server's `scan:<id>` lane beside that site's other jobs.
  'site.malwareScan',
  'plugin.zipCheck',
  // "Reinstall original": a package a scan found changed, downloaded again at its version.
  'wp.reinstall',
  // A container app's new image, behind its health check (jobs/handlers/apps.ts).
  'app.deploy',
  // One of a container app's mounts, filled from an uploaded archive.
  'app.mountUpload',
  // A site added to Google Search Console and verified there: a DNS record or a file on the site.
  'site.searchConsoleAdd',
] as const;
export type JobType = (typeof jobTypes)[number];

/**
 * How a job came to be queued: an admin in the panel, a request carrying an API key, an AI
 * client's tool call over MCP, a schedule, or the panel itself (a handler's follow-up, a boot
 * sweep). Stored per job, so the list can say "Nightly backups" or 'Claude via MCP (approved
 * by andy)' instead of leaving the reader to guess.
 */
export const jobOrigins = ['user', 'api', 'mcp', 'schedule', 'system'] as const;
export type JobOrigin = (typeof jobOrigins)[number];

/** How the Jobs page groups job types; see shared/jobTypes.ts. */
export const jobCategories = ['sites', 'backups', 'wordpress', 'files', 'databases', 'security', 'servers', 'system'] as const;
export type JobCategory = (typeof jobCategories)[number];

/** `import`: the first backup of an imported site, taken once it is up. */
export const backupTypes = ['manual', 'scheduled', 'pre_restore', 'pre_update', 'final', 'move', 'panel', 'import'] as const;

/**
 * Backup kinds deleted once they are older than their keep period: `backupKeepDays`, unless their
 * site sets its own. They come when something happens to a site, any number a day or none for
 * months, so a number of days is how long they stay. Manual and final backups are not among them:
 * a person asked for each of those, and keeps it until they delete it.
 */
export const EXPIRING_BACKUP_TYPES = ['pre_update', 'pre_restore', 'move', 'import'] as const;
export type BackupType = (typeof backupTypes)[number];

/** Which kinds of backup a destination copies. The transient ones are excluded by default. */
export const offsiteCopyTypes = [
  'scheduled',
  'manual',
  'final',
  'panel',
  'pre_restore',
  'pre_update',
  'move',
  'import',
] as const;
export const DEFAULT_COPY_TYPES = ['scheduled', 'manual', 'final', 'panel'] as const;

export const copyStatuses = ['pending', 'uploading', 'complete', 'failed'] as const;
export type CopyStatus = (typeof copyStatuses)[number];

/**
 * Delivery outcome of one recipient, as reconstructed from the postfix log. `deleted` = taken
 * out of the queue (Queue → Delete or Empty, or `postsuper -d`) before it was delivered.
 */
export const mailStatuses = ['queued', 'sent', 'deferred', 'bounced', 'expired', 'rejected', 'deleted'] as const;
export type MailStatusName = (typeof mailStatuses)[number];

export const serverKinds = ['local', 'ssh'] as const;
export type ServerKind = (typeof serverKinds)[number];

export const serverStatuses = ['ok', 'unreachable', 'provisioning', 'error'] as const;
export type ServerStatus = (typeof serverStatuses)[number];

export const errorCodes = [
  'validation_error',
  'unauthorized',
  'forbidden',
  'not_found',
  'conflict',
  'rate_limited',
  'job_conflict',
  // A conditional file write whose condition failed: the file changed since it was read,
  // or already exists when it was to be created (RFC 9110 412).
  'precondition_failed',
  // A PHP file that does not parse, refused before it replaced the working one.
  'syntax_error',
  'bad_gateway',
  // A command ran past its time limit and was stopped (HTTP 504).
  'timeout',
  // The panel is mid-update and refusing writes until the new one takes over.
  'maintenance',
  'internal',
] as const;
export type ErrorCode = (typeof errorCodes)[number];

// ---------------------------------------------------------------------------
// Auth

export const loginBody = z.object({
  username: z.string().min(1).max(100),
  password: z.string().min(1).max(200),
}).strict();

/**
 * The name the panel login box is answered with. No spaces and no empty edges on purpose:
 * it is compared exactly, so a trailing space would become an invisible reason the password
 * "stopped working". Only new names are held to this - whatever PANEL_ADMIN_USER seeded on
 * first boot keeps working untouched.
 */
export const panelUsernameSchema = z
  .string()
  .regex(/^[A-Za-z0-9._@-]{3,60}$/, 'username must be 3-60 chars of a-z, 0-9 and . _ @ -');

/** A password a person will type to sign in. The rule is the same for every account. */
const newPanelPasswordSchema = z.string().min(10).max(200);

/**
 * The caller's own password, re-proved in front of a change to a login - their own or a
 * colleague's. On a colleague's account it is still the caller's: a password gets reset
 * precisely because nobody knows the old one any more.
 */
const callerPasswordSchema = z.string().min(1).max(200);

export const userCreateBody = z.object({
  username: panelUsernameSchema,
  /** The new admin's first password; they can change it on their own page. */
  password: newPanelPasswordSchema,
}).strict();

export const userRenameBody = z.object({
  password: callerPasswordSchema,
  username: panelUsernameSchema,
}).strict();

export const userPasswordBody = z.object({
  password: callerPasswordSchema,
  newPassword: newPanelPasswordSchema,
}).strict();

/**
 * A recovery address. It is not the recovery address yet: that takes following the link the
 * panel sends to it, so the address a reset link goes to is always one somebody reads.
 */
export const userEmailBody = z.object({
  password: callerPasswordSchema,
  email: z.email().max(254),
}).strict();

/** "Forgot your password?" - the username, or the account's confirmed recovery address. */
export const forgotPasswordBody = z.object({
  login: z.string().trim().min(1).max(254),
}).strict();

/** The token from an emailed link, as the page read it out of the part after the `#`. */
const emailedTokenSchema = z.string().min(20).max(200);

export const resetPasswordBody = z.object({
  token: emailedTokenSchema,
  newPassword: newPanelPasswordSchema,
}).strict();

export const confirmEmailBody = z.object({
  token: emailedTokenSchema,
}).strict();

/** Either a six-digit TOTP code or a recovery code; the server tells them apart. */
export const twoFactorCodeSchema = z.string().min(6).max(64);

export const twoFactorCodeBody = z.object({
  code: twoFactorCodeSchema,
}).strict();

/** Re-proving the caller's password guards every change to a second factor. */
export const passwordConfirmBody = z.object({
  password: callerPasswordSchema,
}).strict();

// ---------------------------------------------------------------------------
// Sites

export const sitePluginSelection = z.object({
  /**
   * Left out, the catalog's default plugins - the ones the New Site wizard starts with ticked -
   * so a site made through the API gets the stack a site made in the panel does. `[]` installs
   * none of the catalog.
   */
  catalogIds: z.array(z.number().int().positive()).max(100).optional(),
  extraWporgSlugs: z.array(z.string().regex(/^[a-z0-9-]{1,100}$/)).max(50).default([]),
}).strict();


// ---------------------------------------------------------------------------
// Container apps (services/apps.ts)

/**
 * An image reference as Docker takes one: `[registry[:port]/]path[:tag][@sha256:…]`, lowercase but
 * for the tag. A reference with a digest never moves, so its app is never deployed anew.
 */
export const IMAGE_REFERENCE_RE =
  /^(?:[a-z0-9]+(?:[.-][a-z0-9]+)*(?::\d{1,5})?\/)?[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[0-9a-f]{64})?$/;
export const imageReferenceSchema = z.string().trim().max(255).regex(IMAGE_REFERENCE_RE, 'not an image reference, such as ghcr.io/example/app:stable');

/** A path a route takes: from the root, nothing Traefik's rules or a URL would read twice. */
const APP_URL_PATH_RE = /^\/[A-Za-z0-9._~\-/%@:+]*$/;
export const appUrlPathSchema = z
  .string()
  .max(MAX_APP_ROUTE_PATH)
  .regex(APP_URL_PATH_RE, 'a path from / with letters, digits and . _ ~ - / % @ : + only');

/**
 * A path a health check asks: a route's, and a query after it, such as `/health?deep=1`. No
 * fragment, space or quote: the probe hands it to wget as one argument (services/appProbe.ts).
 */
const APP_HEALTH_PATH_RE = /^\/[A-Za-z0-9._~\-/%@:+]*(?:\?[A-Za-z0-9._~\-/%@:+=&,;!*$]*)?$/;
export const appHealthPathSchema = z
  .string()
  .max(MAX_APP_ROUTE_PATH)
  .regex(APP_HEALTH_PATH_RE, 'a path from / with letters, digits and . _ ~ - / % @ : + only, and after a ? also = & , ; ! * $');

export const appRouteInput = z
  .object({
    /** Keeps a route's id, which names its routers (and its visitors), when the list is saved again. */
    id: z.number().int().positive().optional(),
    host: domainSchema,
    match: z.enum(appRouteMatches).default('none'),
    /** '' with match "none"; a path from / otherwise. */
    path: z.string().max(MAX_APP_ROUTE_PATH).default(''),
    scheme: z.enum(appRouteSchemes).default('https'),
    enabled: z.boolean().default(true),
  })
  .strict()
  .superRefine((r, ctx) => {
    if (r.match === 'none') {
      if (r.path !== '') ctx.addIssue({ code: 'custom', message: 'a route without a path match has no path', path: ['path'] });
    } else if (!APP_URL_PATH_RE.test(r.path)) {
      ctx.addIssue({ code: 'custom', message: 'a path from / with letters, digits and . _ ~ - / % @ : + only', path: ['path'] });
    }
  });
export type AppRouteInput = z.infer<typeof appRouteInput>;

export const APP_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
export const appEnvInput = z
  .object({
    name: z.string().regex(APP_ENV_NAME_RE, 'letters, digits and _, not starting with a digit'),
    /** Left out for a secret that has a value: it keeps that value. */
    value: z.string().max(APP_LIMITS.envValueBytes).optional(),
    secret: z.boolean().default(false),
  })
  .strict();
export type AppEnvInput = z.infer<typeof appEnvInput>;

export const APP_MOUNT_NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const appMountInput = z
  .object({
    name: z.string().regex(APP_MOUNT_NAME_RE, '1-32 of a-z, 0-9 and -'),
    /** Where the container sees it. */
    path: z.string().min(2).max(200),
    writable: z.boolean().default(false),
    inBackups: z.boolean().default(true),
  })
  .strict();
export type AppMountInput = z.infer<typeof appMountInput>;

export const appExtraHostInput = z
  .object({
    host: z.string().max(253).regex(/^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/, 'not a hostname'),
    address: z.union([z.ipv4(), z.ipv6()]),
  })
  .strict();

export const appImageInput = z.union([
  z
    .object({
      reference: imageReferenceSchema,
      registryUser: z.string().max(200).optional(),
      /** Write-only: never in an answer. */
      registryToken: z.string().max(4096).optional(),
    })
    .strict(),
  z.object({ uploadId: z.string().regex(UPLOAD_ID_RE, 'an upload id is 16-64 characters of A-Z, a-z, 0-9, _ and -') }).strict(),
]);

export const appHardeningInput = z
  .object({
    dropAllCaps: z.boolean(),
    readOnlyRoot: z.boolean(),
    /** '' = the image's own user. */
    runAs: z.string().regex(/^(\d{1,10}:\d{1,10})?$/, 'uid:gid in numbers, or empty for the image\'s user'),
    stopGraceSec: z.number().int().min(0).max(300),
  })
  .strict()
  .partial();

export const appHealthInput = z
  .object({
    path: appHealthPathSchema,
    /** '' = the app's primary host. */
    host: z.union([domainSchema, z.literal('')]),
    /** Asked once after the health path answers, at a deploy; '' = none. */
    deployCheckPath: z.union([appHealthPathSchema, z.literal('')]),
    timeoutSec: z.number().int().min(5).max(600),
  })
  .strict()
  .partial();

export const appUpdatesInput = z
  .object({
    mode: z.enum(appUpdateModes),
    checkMinutes: z.number().int().min(5).max(1440),
  })
  .strict()
  .partial();

/** What a container app is created with, beside a site's own fields; for no other site. */
const APP_CREATE_SHAPE = {
  image: appImageInput.optional(),
  /** Left out, the one port the image exposes; refused at the deploy when it exposes none or several. */
  port: z.number().int().min(1).max(65535).optional(),
  env: z.array(appEnvInput).max(APP_LIMITS.env).optional(),
  /** Left out, one route: the app's dev hostname, over https. */
  routes: z.array(appRouteInput).max(APP_LIMITS.routes).optional(),
  mounts: z.array(appMountInput).max(APP_LIMITS.mounts).optional(),
  /** Writable paths kept under data/, beside the image's VOLUMEs. */
  dataPaths: z.array(z.string().min(2).max(200)).max(APP_LIMITS.dataPaths).optional(),
  extraHosts: z.array(appExtraHostInput).max(APP_LIMITS.extraHosts).optional(),
  hardening: appHardeningInput.optional(),
  health: appHealthInput.optional(),
  updates: appUpdatesInput.optional(),
};
const APP_CREATE_FIELDS = Object.keys(APP_CREATE_SHAPE) as (keyof typeof APP_CREATE_SHAPE)[];

/** PATCH /api/sites/:slug/app: what is left out stays as it is. */
export const appPatchBody = z
  .object({
    /** A registry app's watched reference. */
    reference: imageReferenceSchema.optional(),
    port: z.number().int().min(1).max(65535).optional(),
    env: z.array(appEnvInput).max(APP_LIMITS.env).optional(),
    mounts: z.array(appMountInput).max(APP_LIMITS.mounts).optional(),
    dataPaths: z.array(z.string().min(2).max(200)).max(APP_LIMITS.dataPaths).optional(),
    extraHosts: z.array(appExtraHostInput).max(APP_LIMITS.extraHosts).optional(),
    hardening: appHardeningInput.optional(),
    health: appHealthInput.optional(),
    updates: appUpdatesInput.optional(),
  })
  .strict();
export type AppPatchBody = z.infer<typeof appPatchBody>;

export const appRoutesBody = z.object({ routes: z.array(appRouteInput).min(1).max(APP_LIMITS.routes) }).strict();

/** Both empty: no login. */
export const appRegistryAuthBody = z.object({ username: z.string().max(200), token: z.string().max(4096) }).strict();

export const appDeployBody = z
  .object({
    /** Roll back: the image of this deploy again. Left out, what the reference names now. */
    deployId: z.number().int().positive().optional(),
    /** Left out, the app's Back up before updates setting decides; "ask" reads as yes here. */
    backupFirst: z.boolean().optional(),
  })
  .strict();

export const appImageBody = z
  .object({
    uploadId: z.string().regex(UPLOAD_ID_RE, 'an upload id is 16-64 characters of A-Z, a-z, 0-9, _ and -'),
    backupFirst: z.boolean().optional(),
  })
  .strict();

/** What a new WordPress site is given, and a PHP site is not. */
const WORDPRESS_CREATE_FIELDS = ['locale', 'adminUser', 'adminEmail', 'adminPassword', 'plugins', 'discourageSearchEngines'] as const;
/** What a new PHP site may be given, and a WordPress site may not. */
const PHP_CREATE_FIELDS = ['database', 'webRoot'] as const;
/** What a site made from a Duplicator package takes from the package, not from the form. */
const PACKAGE_GIVES = ['adminUser', 'adminEmail', 'adminPassword', 'locale', 'plugins'] as const;

export const siteCreateBody = z.object({
  title: z.string().min(1).max(200),
  slug: slugSchema.optional(),
  /** Target server; defaults to the `site.defaultServerId` setting (server 1). */
  serverId: z.number().int().positive().optional(),
  domainMode: z.enum(['dev', 'custom']).default('dev'),
  domains: z.array(domainSchema).min(1).max(10).optional(),
  phpVersion: phpVersionSchema.optional(),
  /** What the site runs: WordPress, the site's own PHP and files with no WordPress in it, or a container app. */
  app: z.enum(siteApps).default('wordpress'),
  locale: localeSchema.optional(),
  /** WordPress only, and required there. */
  adminUser: z.string().regex(/^[a-zA-Z0-9._@ -]{1,60}$/).optional(),
  /** Left out, the `defaultAdminEmail` setting; refused when that is empty too. WordPress only. */
  adminEmail: z.email().optional(),
  adminPassword: z.string().min(10).max(200).optional(),
  plugins: sitePluginSelection.optional(),
  /**
   * WordPress's "Discourage search engines from indexing this site" (Settings -> Reading).
   * Left out, on: a new site is reachable on its dev hostname from the first minute, and an
   * indexed dev copy competing with the customer's real site is far more expensive to undo
   * than a checkbox. Going live flips it back, unless the Go live dialog says otherwise
   * (`goLiveBody.allowSearchEngines`). WordPress only: SitesService.create applies the default,
   * so that a PHP site's body never carries it.
   */
  discourageSearchEngines: z.boolean().optional(),
  /** PHP sites and container apps: a database of the site's own, made with it. Left out, none; one can be made later. */
  database: z.boolean().optional(),
  /** PHP only: the folder visitors reach (webRootSchema). Left out, the site's folder. */
  webRoot: webRootSchema.optional(),
  /**
   * WordPress only: the site is made from an uploaded Duplicator package (PUT /api/package-uploads)
   * instead of a new install. Its users, language and plugins come from the package.
   */
  package: z.lazy(() => sitePackageInput).optional(),
  ...APP_CREATE_SHAPE,
}).strict()
  .superRefine((v, ctx) => {
    // Each refusal names its field, so the wizard and an API client see which one.
    const refuse = (fields: readonly (keyof typeof v)[], sites: string) => {
      for (const field of fields) {
        if (v[field] !== undefined) ctx.addIssue({ code: 'custom', message: `${field} is for ${sites} only`, path: [field] });
      }
    };
    if (v.package !== undefined && v.app === 'wordpress') {
      for (const field of PACKAGE_GIVES) {
        if (v[field] !== undefined) ctx.addIssue({ code: 'custom', message: `${field} comes from the package: leave it out`, path: [field] });
      }
      refuse(APP_CREATE_FIELDS, 'container apps');
      refuse(PHP_CREATE_FIELDS, 'PHP sites');
      return;
    }
    // Any other app is told so, and then what its own create needs.
    if (v.package !== undefined) ctx.addIssue({ code: 'custom', message: 'package is for WordPress sites only', path: ['package'] });
    if (v.app === 'container') {
      refuse(WORDPRESS_CREATE_FIELDS, 'WordPress sites');
      refuse(['webRoot', 'phpVersion'], 'sites on the site image');
      // Its hosts are the ones its routes name (services/apps.ts).
      if (v.domains !== undefined) ctx.addIssue({ code: 'custom', message: 'a container app takes its hosts from its routes: leave domains out', path: ['domains'] });
      if (v.domainMode === 'custom') ctx.addIssue({ code: 'custom', message: 'a container app takes its hosts from its routes: leave domainMode out', path: ['domainMode'] });
      if (v.image === undefined) ctx.addIssue({ code: 'custom', message: 'image is required for a container app', path: ['image'] });
      return;
    }
    refuse(APP_CREATE_FIELDS, 'container apps');
    if (v.app === 'php') {
      refuse(WORDPRESS_CREATE_FIELDS, 'WordPress sites');
    } else {
      refuse(PHP_CREATE_FIELDS, 'PHP sites');
      if (v.adminUser === undefined) ctx.addIssue({ code: 'custom', message: 'adminUser is required for a WordPress site', path: ['adminUser'] });
    }
  })
  .refine((v) => v.domainMode === 'dev' || (v.domains && v.domains.length > 0), {
    message: 'domains required when domainMode is "custom"',
    path: ['domains'],
  });

export const goLiveBody = z.object({
  domains: z.array(domainSchema).min(1).max(10),
  keepDevAlias: z.boolean().default(true),
  /** Create/point the A records via the DNS provider API when the zone is in the account. */
  manageDns: z.boolean().default(false),
  /** Untick WordPress's "Discourage search engines" once the site answers on its real domains. */
  allowSearchEngines: z.boolean().default(true),
}).strict();

export const domainsUpdateBody = z.object({
  domains: z.array(domainSchema).min(1).max(10),
}).strict();

/** A PHP site's web root (sites.web_root): '' is the site's folder. */
export const siteWebRootBody = z.object({ webRoot: webRootSchema }).strict();

/** One test message from a site, to this address. */
export const siteMailTestBody = z.object({ to: z.email() }).strict();

export const phpUpdateBody = z.object({
  phpVersion: phpVersionSchema,
}).strict();

export const siteDeleteQuery = z.object({
  // stringbool, not coerce.boolean: z.coerce.boolean() is Boolean(input), so "false" would be true.
  finalBackup: z.stringbool().default(true),
  /**
   * Also delete the backups the site already has, offsite copies included. With a final backup,
   * that one is kept: the site is left with exactly one backup. Off by default - a site's old
   * backups outliving it is the safe way round.
   */
  deleteBackups: z.stringbool().default(false),
}).strict();

export const siteMoveBody = z.object({
  targetServerId: z.number().int().positive(),
  /** Source freeze while copying. Defaults: live site → 'maintenance', dev site → 'none'. */
  quiesce: z.enum(['maintenance', 'stop', 'none']).optional(),
}).strict();

/** Bring a site whose server is gone, or that is gone from its server, back from a backup (services/recovery.ts). */
export const siteRecoverBody = z.object({
  targetServerId: z.number().int().positive(),
  backupId: z.number().int().positive(),
  /**
   * Where the backup comes from: a destination holding a complete copy, or null for its own files
   * on the target. Left out: its files on the target when they are there, else its first copy.
   */
  destinationId: z.number().int().positive().nullable().optional(),
}).strict();

/** Every site of a server, each from its newest backup that can reach the target. */
export const serverRecoverBody = z.object({
  targetServerId: z.number().int().positive(),
  /** Only these of the server's sites; left out, all that can be recovered. */
  slugs: z.array(siteSlugParam).min(1).max(1000).optional(),
}).strict();

/** Make a deleted site again from one of its backups, under its own name. */
export const backupRestoreSiteBody = z.object({
  targetServerId: z.number().int().positive(),
}).strict();

// ---------------------------------------------------------------------------
// Site imports (services/imports.ts)

/**
 * pending: waiting for the old site to connect · connected: it has, and reported itself ·
 * queued, pulling: the pull job's · pulled: files and database are on the server · finishing:
 * the site is being set up from them · done · failed: stopped or broken, Continue resumes it ·
 * expired: waited too long, or failed and was cleared away.
 */
export const importStatuses = [
  'pending',
  'connected',
  'queued',
  'pulling',
  'pulled',
  'finishing',
  'done',
  'failed',
  'expired',
] as const;
export type ImportStatus = (typeof importStatuses)[number];

export const importIdParams = z.object({ id: z.coerce.number().int().positive() });

export const importCreateBody = z
  .object({
    /** Where the admin says the old site is. Shown until it connects; its own `home` counts after that. */
    sourceUrl: z.url({ protocol: /^https?$/ }).max(2000).optional(),
    /** Let the panel reach the old site over plain http. Refused otherwise. */
    allowHttp: z.boolean().default(false),
  })
  .strict();
export type ImportCreateBody = z.infer<typeof importCreateBody>;

/** A constant from the old site's wp-config.php, as the panel carries one over. */
export const CONSTANT_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** The WordPress drop-ins an import can be asked to leave behind: files in wp-content. */
export const WORDPRESS_DROPINS = [
  'advanced-cache.php',
  'object-cache.php',
  'db.php',
  'db-error.php',
  'install.php',
  'maintenance.php',
  'php-error.php',
  'fatal-error-handler.php',
  'sunrise.php',
  'blog-deleted.php',
  'blog-inactive.php',
  'blog-suspended.php',
] as const;

/** A must-use plugin: a PHP file at the top of wp-content/mu-plugins. */
export const MU_PLUGIN_FILE_RE = /^[A-Za-z0-9_][A-Za-z0-9._ -]{0,199}\.php$/;

/** What the admin chose on the Confirm step. */
export const importRunBody = z
  .object({
    title: z.string().trim().min(1).max(200),
    slug: slugSchema,
    /** Left out, the `site.defaultServerId` setting, as for a new site. */
    serverId: z.number().int().positive().optional(),
    /** Left out, the offered version nearest to the old site's. */
    phpVersion: phpVersionSchema.optional(),
    /** Constants from the old site's wp-config.php to define in the new one. */
    carryConstants: z.array(z.string().regex(CONSTANT_NAME_RE)).max(500).default([]),
    /** Plugins to deactivate once the site is up. */
    deactivatePlugins: z.array(wpPluginNameSchema).max(2000).default([]),
    removeDropins: z.array(z.enum(WORDPRESS_DROPINS)).max(WORDPRESS_DROPINS.length).default([]),
    removeMuPlugins: z.array(z.string().regex(MU_PLUGIN_FILE_RE)).max(500).default([]),
    /** Replace the old site's folder with the new one's (/var/www/html) in the database. */
    rewritePaths: z.boolean().default(true),
  })
  .strict();
export type ImportRunBody = z.infer<typeof importRunBody>;

/**
 * A new site from a Duplicator package (POST /api/sites `package`, services/duplicator.ts): the
 * upload, and what of the old host to leave behind, as an import's Confirm step chooses it.
 */
export const sitePackageInput = importRunBody
  .pick({ carryConstants: true, deactivatePlugins: true, removeDropins: true, removeMuPlugins: true, rewritePaths: true })
  .extend({ uploadId: z.string().regex(UPLOAD_ID_RE, 'an upload id is 16-64 characters of A-Z, a-z, 0-9, _ and -') })
  .strict();
export type SitePackageInput = z.infer<typeof sitePackageInput>;

// ---------------------------------------------------------------------------
// Connections: sites hosted elsewhere, through WPL7 Connect (docs/internal/connect-protocol.md)

/**
 * pending: the plugin is not heard from yet · enrolled: it reported the site · active: the
 * connection belongs to a site · disconnected: the panel let go, or the site did · expired: it
 * waited too long.
 */
export const connectionStatuses = ['pending', 'enrolled', 'active', 'disconnected', 'expired'] as const;
export type ConnectionStatus = (typeof connectionStatuses)[number];

export const connectionIdParams = z.object({ id: z.coerce.number().int().positive() });

export const connectionCreateBody = z
  .object({
    /** Where the admin says the site is. Shown until its plugin enrolls; its own `home` counts after that. */
    sourceUrl: z.url({ protocol: /^https?$/ }).max(2000).optional(),
    /** Let the panel reach the site over plain http. Refused otherwise. */
    allowHttp: z.boolean().default(false),
  })
  .strict();
export type ConnectionCreateBody = z.infer<typeof connectionCreateBody>;

/** What the admin chose on the Confirm step. */
export const connectionAddBody = z
  .object({
    /** Left out, made from the site's address. */
    slug: slugSchema.optional(),
    /** Left out, the site's own title. */
    title: z.string().trim().min(1).max(200).optional(),
    /** The server that keeps the site's backups. Left out, the default server. */
    storageServerId: z.number().int().positive().optional(),
    /** The administrator (user id on the site) updates and logins run as. Left out, the first one. */
    actAs: z.number().int().positive().optional(),
    /** Back the site up on the backup schedule. */
    backups: z.boolean().default(true),
    /** Take the first backup as soon as the site is added. Left out, as `backups` says. */
    backupNow: z.boolean().optional(),
  })
  .strict();
export type ConnectionAddBody = z.infer<typeof connectionAddBody>;

/** An external site's connection settings. */
export const siteConnectionPatchBody = z
  .object({
    actAs: z.number().int().positive().optional(),
    storageServerId: z.number().int().positive().optional(),
    /** Bind the connection to the address the site answers with now (after a check). */
    useNewHome: z.literal(true).optional(),
  })
  .strict()
  .refine((b) => b.actAs !== undefined || b.storageServerId !== undefined || b.useNewHome !== undefined, {
    message: 'Nothing to change',
  });
export type SiteConnectionPatchBody = z.infer<typeof siteConnectionPatchBody>;

// ---------------------------------------------------------------------------
// Servers

export const serverNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]$/, 'name must be 2-40 chars of a-z, 0-9 and dashes');

const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;

export const serverCreateBody = z.object({
  name: serverNameSchema,
  sshHost: z.string().min(1).max(253),
  sshPort: z.number().int().min(1).max(65535).default(22),
  sshUser: z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/).default('wpl7-panel'),
  /** Auto-detected during verify/provision when omitted. */
  publicIp: z.string().regex(IPV4_RE, 'not a valid IPv4 address').optional(),
  devDomain: domainSchema,
  dnsProvider: z.string().max(40).default(''),
  /** true = blank VPS: connect as rootUser and run the provisioner (202 job). */
  provision: z.boolean().default(false),
  rootUser: z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/).default('root'),
  acmeEmail: z.email().optional(),
}).strict();

export const serverUpdateBody = z.object({
  name: serverNameSchema.optional(),
  sshHost: z.string().min(1).max(253).optional(),
  sshPort: z.number().int().min(1).max(65535).optional(),
  sshUser: z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/).optional(),
  publicIp: z.string().regex(IPV4_RE, 'not a valid IPv4 address').optional(),
  devDomain: domainSchema.optional(),
  dnsProvider: z.string().max(40).optional(),
  /** Clear the pinned host key (after a legitimate server reinstall). */
  retrustHostKey: z.boolean().optional(),
  /** Where this server keeps its backups; null goes back to `<SRV_ROOT>/backups`. */
  backupRoot: z.union([z.string().max(4096), z.null()]).optional(),
}).strict();

/** `?refresh=true` bypasses the minute-long cache behind the system-info reading. */
export const serverInfoQuery = z.object({
  refresh: z.stringbool().default(false),
}).strict();

/** `?path=` asks the storage endpoint to describe a candidate instead of the current one. */
export const serverStorageQuery = z.object({
  path: z.string().max(4096).optional(),
}).strict();

export const backupRelocateBody = z.object({
  /** Absolute path to move this server's existing backups to; also becomes its location. */
  to: z.string().min(1).max(4096),
}).strict();

export const serverDeleteQuery = z.object({
  /** Allow deletion even when backup rows still point at this server. */
  force: z.stringbool().default(false),
}).strict();

// ---------------------------------------------------------------------------
// Backups

/** `files` or `database`: one half of a site's backup, for a restore by hand. Left out: the whole backup as one .tar. */
export const backupDownloadQuery = z.object({ part: z.enum(['files', 'database']).optional() }).strict();

export const backupCreateBody = z.object({
  note: z.string().max(500).optional(),
}).strict();

export const backupRestoreBody = z.object({
  skipPreRestoreBackup: z.boolean().default(false),
}).strict();

export const backupDeleteQuery = z.object({
  /**
   * Default false: "delete" means gone, including from the bucket. Keeping the offsite
   * copies is the deliberate, opt-in variant.
   */
  keepOffsite: z.stringbool().default(false),
}).strict();

export const backupOffsiteBody = z.object({
  /** Omitted = every enabled destination that has not got this backup yet. */
  destinationId: z.number().int().positive().optional(),
}).strict();

export const backupFetchBody = z.object({
  destinationId: z.number().int().positive(),
}).strict();

/** The most sites one `siteSlugs` names. */
export const MAX_BACKUP_FILTER_SITES = 200;

/** The longest a backup can be set to be kept for, in days: ten years. */
export const MAX_BACKUP_KEEP_DAYS = 3650;
/** The most scheduled backups per site the remote copies can be set to keep. */
export const MAX_REMOTE_BACKUP_RETENTION = 10_000;
/** The most scheduled backups a site keeps on its server (Settings -> Backups). */
export const MAX_BACKUP_RETENTION = 365;

/**
 * Whether an update takes a backup first: always, never, or whoever starts it decides each time.
 * Settings holds the one for every site, and a site can hold its own (`sites.backup_before_updates`).
 */
export const backupBeforeUpdatesValues = ['always', 'ask', 'never'] as const;
export type BackupBeforeUpdates = (typeof backupBeforeUpdatesValues)[number];

/**
 * Site slugs, comma-separated: `a,b,c`. `panel` is one too. Unlike the other filters, one given
 * empty is refused rather than read as no filter at all: these filters choose what a bulk delete
 * takes, and a list of chosen sites that came out empty must not mean every site.
 */
const siteSlugList = z
  .string()
  .optional()
  .refine((raw) => raw === undefined || raw.split(',').some((v) => v.trim() !== ''), 'siteSlugs names no site')
  .pipe(commaListOf(siteSlugParam, MAX_BACKUP_FILTER_SITES, MAX_BACKUP_FILTER_SITES * 40));

/** The filters of `GET /api/backups`, shared with `GET /api/backups/ids`. */
const backupFilterShape = {
  /** One site's backups - a deleted site's too. `panel` is the panel's own snapshots. */
  siteSlug: z.string().max(64).optional(),
  /** Several sites' backups, as `siteSlug` takes one: deleted sites and `panel` included. */
  siteSlugs: siteSlugList,
  /**
   * true = only the backups of sites that no longer exist; false = everything else (the sites
   * there are, and the panel's own snapshots).
   */
  deleted: z.stringbool().optional(),
  type: commaList(backupTypes),
  /** Backups whose files are on this server - or were, for one that is only offsite now. */
  serverId: queryNumber(z.coerce.number().int().positive().optional()),
  /**
   * Taken before this time (ms since the epoch), or more than this many days ago by the panel's
   * clock. Given empty, they match nothing rather than everything, for the reason siteSlugs does.
   */
  until: z.coerce.number().int().min(0).optional(),
  olderThanDays: z.coerce.number().int().min(1).max(MAX_BACKUP_KEEP_DAYS).optional(),
};

/** GET /api/backups: every backup the panel knows of, newest first. */
export const backupsListQuery = z.object({
  ...backupFilterShape,
  limit: queryNumber(z.coerce.number().int().min(1).max(200).default(50)),
  offset: queryNumber(z.coerce.number().int().min(0).default(0)),
}).strict();

/** The most backups one bulk delete takes. */
export const MAX_BULK_BACKUP_DELETE = 5000;

/**
 * GET /api/backups/ids: the backups those filters match that a bulk delete could take, in one
 * answer - what "Select all" ticks across every page of the list, and what Delete old backups
 * deletes.
 */
export const backupIdsQuery = z.object({
  ...backupFilterShape,
  /**
   * true = leave out the newest complete backup of each site, and of the panel, whatever the
   * filters say: deleting what is left never leaves one with none.
   */
  keepNewest: z.stringbool().default(false),
}).strict();

/**
 * POST /api/backups/bulk-delete: exactly these backups. Always named one by one, never by a
 * filter resolved when the request arrives: which site counts as deleted, or which server a
 * backup is on, can change between reading a list and confirming it, and a filter would then
 * take backups nobody was shown. `GET /api/backups/ids` turns filters into ids first.
 */
export const backupBulkDeleteBody = z.object({
  ids: z.array(z.number().int().positive()).min(1).max(MAX_BULK_BACKUP_DELETE),
  /**
   * true = whichever of them is its site's newest complete backup when the deletion reaches it is
   * kept: the one `keepNewest` left out when the ids were read may have been deleted since.
   */
  keepNewest: z.boolean().optional(),
}).strict();
export type BackupBulkDeleteBody = z.infer<typeof backupBulkDeleteBody>;

export const offsiteEnabledBody = z.object({
  /** false = this site's backups are never copied offsite. */
  enabled: z.boolean(),
}).strict();

// ---------------------------------------------------------------------------
// Offsite destinations

export const retentionModes = ['panel', 'external'] as const;
export type RetentionMode = (typeof retentionModes)[number];

/** 'crypt' = encrypt every byte and file name before it leaves the server. */
export const encryptionModes = ['none', 'crypt'] as const;
export type EncryptionMode = (typeof encryptionModes)[number];

/** What to do about backups that already exist when a destination is added. */
export const backfillModes = ['none', 'latest', 'all'] as const;

const destinationPolicy = {
  name: z.string().min(1).max(100),
  enabled: z.boolean().optional(),
  copyTypes: z.array(z.enum(offsiteCopyTypes)).min(1).max(offsiteCopyTypes.length).optional(),
  /**
   * 'external' = the panel never deletes anything here. Otherwise the remote retention in Settings
   * (remoteBackupRetention and remoteBackupKeepDays) says how long copies stay.
   */
  retentionMode: z.enum(retentionModes).optional(),
  /** rclone --bwlimit syntax, timetables included. Empty clears it. */
  bwlimit: z.string().max(200).optional(),
  encryption: z.enum(encryptionModes).optional(),
  /**
   * Adopt an existing passphrase instead of generating one - how a destination is re-added
   * after losing `panel.db`, so its backups stay readable. Both halves or neither.
   */
  cryptPassword: z.string().max(512).optional(),
  cryptSalt: z.string().max(512).optional(),
};

export const destinationCreateBody = z
  .object({ ...destinationPolicy, backfill: z.enum(backfillModes).default('none') })
  .loose();

export const destinationUpdateBody = z
  .object({ ...destinationPolicy, name: destinationPolicy.name.optional() })
  .loose();

export const destinationDeleteQuery = z.object({
  /** true = purge the objects this panel wrote as well (never the whole prefix). */
  deleteRemote: z.stringbool().default(false),
}).strict();

export const destinationCopiesQuery = z.object({
  status: z.enum(copyStatuses).optional(),
  limit: queryNumber(z.coerce.number().int().min(1).max(200).default(50)),
  offset: queryNumber(z.coerce.number().int().min(0).default(0)),
}).strict();

// ---------------------------------------------------------------------------
// WordPress management

export const wpPluginInstallBody = z.object({
  source: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('wporg'), slug: z.string().regex(/^[a-z0-9-]{1,100}$/) }).strict(),
    z.object({ kind: z.literal('catalog'), id: z.number().int().positive() }).strict(),
  ]),
  activate: z.boolean().default(true),
}).strict();

export const wpResetPasswordBody = z.object({
  user: z.string().min(1).max(100),
}).strict();

export const wpMaintenanceBody = z.object({
  enabled: z.boolean(),
}).strict();

export const wpTestEmailBody = z.object({
  to: z.email(),
}).strict();

/** How long a queued command may run before the container's `timeout` stops it. */
export const execTimeoutMin = z.number().int().min(1).max(60).default(10);

export const wpCliArgs = z.array(z.string().max(500)).min(1).max(50);

/** The most a WP-CLI command may be handed on its stdin, in UTF-8 bytes - what the command reads. */
const WP_CLI_MAX_STDIN = 64 * 1024;

/**
 * Text for a WP-CLI command's stdin, followed by end-of-file: what `-` stands for in
 * `wp godmode chat send <id> --message=-`, or the values `--prompt=user_pass` asks for, one per
 * line. It is how wp-cli is handed a value too long for an argument, or one that should not be in
 * one: a command line is written into the job's summary and log, and stdin never is.
 */
export const wpCliStdin = z
  .string()
  .refine(
    (s) => utf8Bytes(s) <= WP_CLI_MAX_STDIN,
    `stdin may be at most ${WP_CLI_MAX_STDIN / 1024} KB, counted in UTF-8 bytes`,
  );

/**
 * Does this `wp` command wait on a WP Godmode chat? `godmode chat wait`, or a `godmode` command
 * given a `--wait` above 0 (`chat send`, `chat answer`, `agent create`) or one it may be handed on
 * stdin through `--prompt`. As a job, such a command holds its server's exec lane - every other
 * site's commands there - for as long as it waits, which is why `POST /wp/cli {async: true}` and
 * custom schedules refuse it: the Godmode endpoints wait without holding anything. It keeps the
 * easy mistake out of the lane, and is not a fence - a `wp eval` that runs one is not caught.
 */
export function waitsOnGodmode(args: readonly string[]): boolean {
  const words = args.filter((a) => !a.startsWith('-'));
  if (words[0] !== 'godmode') return false;
  if (words[1] === 'chat' && words[2] === 'wait') return true;
  return args.some((arg) => {
    const flag = /^--(wait|prompt)(?:=([\s\S]*))?$/.exec(arg);
    if (!flag) return false;
    const [, name, value] = flag;
    // A bare --prompt asks for every argument, --wait among them.
    if (name === 'prompt') return value === undefined || value.split(',').some((key) => key.trim() === 'wait');
    // WP-CLI hands a bare `--wait` over as true and `--wait=` as '': WP Godmode waits on neither.
    // It reads a number with PHP's `$`, which lets a trailing newline through, hence the trim.
    const seconds = value === undefined || value.trim() === '' ? 0 : Number(value.trim());
    return Number.isFinite(seconds) && seconds > 0;
  });
}

/** Why a WP Godmode wait is refused as a job, in the words the API and the schedules both use. */
export const GODMODE_WAIT_REFUSAL =
  'A WP Godmode wait cannot run as a job: it would hold the command lane of every site on its server while it ' +
  'waits. Wait on the chat with GET /api/sites/<slug>/godmode/chats/<chatId>?wait=40 instead, or run the command ' +
  'without "async", within the request.';

export const wpCliBody = z.object({
  args: wpCliArgs,
  stdin: wpCliStdin.optional(),
  /** Queue a `wp.cli` job (202) instead of answering within the request's ~55 s. */
  async: z.boolean().default(false),
  /** Async runs only; a synchronous run is bounded by the request. */
  timeoutMin: execTimeoutMin,
}).strict();

/** A shell command for a site's container: `sh -c <command>` as www-data, always queued. */
export const siteShellCommand = z
  .string()
  .max(4000)
  .refine((c) => c.trim().length > 0, 'the command is empty');

export const siteShellBody = z.object({
  command: siteShellCommand,
  timeoutMin: execTimeoutMin,
}).strict();

// ---------------------------------------------------------------------------
// A PHP site's cron lines (services/siteCron.ts)

/** How many lines a site may have. */
export const MAX_SITE_CRON_LINES = 10;

/** One cron line as it is saved: an id keeps a line's last run, a line without one is new. */
export const siteCronLineInput = z
  .object({
    id: z.number().int().positive().optional(),
    /** Five fields, on the panel's clock; every minute is allowed (shared/cron.ts). */
    expr: z.string().trim().max(200).superRefine((expr, ctx) => {
      const problem = cronError(expr);
      if (problem) ctx.addIssue({ code: 'custom', message: problem });
    }),
    command: siteShellCommand,
    enabled: z.boolean().default(true),
    /** Minutes it may run before it is stopped. */
    timeoutMin: z.number().int().min(1).max(60).default(5),
  })
  .strict();
export type SiteCronLineInput = z.infer<typeof siteCronLineInput>;

/** Every line of the site, as it is to be: a saved line left out is deleted. */
export const siteCronBody = z
  .object({ lines: z.array(siteCronLineInput).max(MAX_SITE_CRON_LINES) })
  .strict()
  .refine((b) => new Set(b.lines.flatMap((l) => (l.id === undefined ? [] : [l.id]))).size === b.lines.filter((l) => l.id !== undefined).length, {
    message: 'a line is named twice',
    path: ['lines'],
  });


export const wpRestMethods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type WpRestMethod = (typeof wpRestMethods)[number];

/**
 * A REST route as typed - `wp/v2/posts?per_page=5`, or pasted as `/wp-json/wp/v2/posts` - split
 * into the route WordPress matches (`/wp/v2/posts`) and the query string after it.
 */
export function splitRestRoute(input: string): { route: string; query: string } {
  const text = input.trim();
  const q = text.indexOf('?');
  let path = (q === -1 ? text : text.slice(0, q)).replace(/^\/+/, '');
  if (path === 'wp-json' || path.startsWith('wp-json/')) path = path.slice('wp-json'.length).replace(/^\/+/, '');
  return { route: `/${path}`, query: q === -1 ? '' : text.slice(q + 1) };
}

/** `/wp-json/wp/v2/posts?per_page=5` - how the route is written wherever a person reads it. */
export function restRouteText(input: string): string {
  const { route, query } = splitRestRoute(input);
  return `/wp-json${route}${query ? `?${query}` : ''}`;
}

/** The part of the address after /wp-json/. Always this site's own: never a whole URL. */
export const wpRestRoute = z
  .string()
  .trim()
  .min(1, 'the route is empty')
  .max(2000)
  .refine((r) => !/^[a-z][a-z0-9+.-]*:/i.test(r), 'give the route after /wp-json/ (wp/v2/posts), not a whole address')
  .refine((r) => !/[\s#\u0000-\u001f\u007f]/.test(r), 'a route has no spaces, "#" or control characters; percent-encode them');

/** The largest JSON body a request may carry, serialized. */
export const WP_REST_MAX_BODY = 64 * 1024;

/**
 * Signed in the way WordPress takes from outside: a user and one of their application
 * passwords (Users → Profile → Application Passwords), never the login password. Stored with
 * the schedule and never shown again; see docs/jobs.md.
 */
export const wpRestAuth = z
  .object({
    /** The user's login, or their email address. */
    username: z
      .string()
      .trim()
      .min(1, 'the username is empty')
      .max(100)
      .refine((u) => !/[:\u0000-\u001f\u007f]/.test(u), 'a username for HTTP Basic sign-in has no ":" or control characters'),
    /** As WordPress shows it, spaces and all - it ignores them. */
    applicationPassword: z
      .string()
      .min(1, 'the application password is empty')
      .max(200)
      .refine((p) => !/[\u0000-\u001f\u007f]/.test(p), 'the application password has control characters in it'),
  })
  .strict();

/** One definition, so the JSON Schema a client reads has it once rather than per use. */
const jsonValue = z.json();

const wpRestFields = {
  method: z.enum(wpRestMethods).default('GET'),
  route: wpRestRoute,
  /** Sent as `application/json`. An object, or a list for the endpoints that take one. */
  body: z
    .union([z.record(z.string(), jsonValue), z.array(jsonValue)])
    .refine((b) => JSON.stringify(b).length <= WP_REST_MAX_BODY, `the body may be at most ${WP_REST_MAX_BODY / 1024} KB of JSON`)
    .optional(),
  auth: wpRestAuth.optional(),
};

const noBodyOnGet = (r: { method: WpRestMethod; body?: unknown }) => r.method !== 'GET' || r.body === undefined;
const noBodyOnGetIssue = { message: 'A GET request has no body; put its parameters in the query string', path: ['body'] };

/**
 * A request to one of a site's WordPress REST API routes, made from inside its own container
 * (src/services/wpRest.ts) - what a schedule's `wp.rest` action and a `wp.rest` job carry.
 */
export const wpRestRequest = z
  .object({ ...wpRestFields, timeoutMin: execTimeoutMin })
  .strict()
  .refine(noBodyOnGet, noBodyOnGetIssue);
export type WpRestRequest = z.infer<typeof wpRestRequest>;

export const wpRestBody = z
  .object({
    ...wpRestFields,
    /** Queue a `wp.rest` job (202) instead of answering with the response. */
    async: z.boolean().default(false),
    /** Async runs only; a synchronous request is bounded by this one (~50 s). */
    timeoutMin: execTimeoutMin,
  })
  .strict()
  .refine(noBodyOnGet, noBodyOnGetIssue);

/**
 * Whether `GET /wp/rest` takes this route: `wp/v2`, where a site's content is, without its
 * `block-renderer`, which draws any block with any attributes, so it fetches whatever address it is
 * given (an RSS block's feed). WordPress matches a route whatever its case. What keeps the read from
 * changing anything, also where a plugin put a route of its own into `wp/v2`, is how it is run
 * (src/services/wpRest.ts).
 */
export function isWpReadRoute(input: string): boolean {
  const { route } = splitRestRoute(input);
  return /^\/wp\/v2(\/|$)/.test(route) && !/^\/wp\/v2\/block-renderer(\/|$)/i.test(route);
}

export const wpRestReadQuery = z
  .object(
    {
      route: wpRestRoute
        .refine(
          isWpReadRoute,
          'only wp/v2 routes are read here, block-renderer aside; send any other request with POST /api/sites/{slug}/wp/rest',
        )
        // A slash after the route, which WordPress takes off itself only when it is asked over HTTP.
        .transform((r) => r.replace(/^([^?]*?)\/+(?=\?|$)/, '$1')),
    },
    // `?route=wp/v2/pages&per_page=50`: WordPress would never see the second one.
    { error: (issue) => (issue.code === 'unrecognized_keys' ? "WordPress's own parameters go inside route: wp/v2/pages?per_page=50, percent-encoded in a URL" : undefined) },
  )
  .strict();

/**
 * A WP Godmode chat's id: a UUID, which the plugin writes in lower case - so one pasted in upper
 * case is taken, and lowered before it reaches `wp godmode`.
 */
export const godmodeChatId = z.guid('a chat id is a UUID').transform((id) => id.toLowerCase());

/** The longest `wait`: the answer is back well inside the ~55 s a request is given. */
export const GODMODE_MAX_WAIT_S = 40;

/**
 * Reading a WP Godmode chat. `wait` above 0 is `wp godmode chat wait` for up to that many seconds,
 * which answers early once nothing in the chat is working or something in it asks a question; 0,
 * the default, is `chat read`, at once. `after` is the turn cursor an earlier answer gave (-1: from
 * the start), and `last` how many turns a read shows when it has no `after` - the plugin ignores
 * it beside one, and a wait answers with its own digest. `pending` reads only the cards waiting for
 * an answer, in full: wait and read cut long plans (`plan_cut: true`) and texts
 * ("…[N characters cut]…"), and a card is shown to the user whole before it is answered.
 */
export const godmodeChatQuery = z
  .object({
    wait: queryNumber(z.coerce.number().int().min(0).max(GODMODE_MAX_WAIT_S).default(0)),
    // Blank is "not given" rather than 0, which would skip the chat's first turn.
    after: queryNumber(z.coerce.number().int().min(-1).optional()),
    last: queryNumber(z.coerce.number().int().min(1).max(50).optional()),
    pending: z.preprocess(emptyAsUnset, z.stringbool().optional()),
  })
  .strict()
  .superRefine((q, ctx) => {
    if (q.last !== undefined && q.wait > 0) {
      ctx.addIssue({ code: 'custom', path: ['last'], message: '`last` is for reading a chat (wait=0); a wait answers with its own digest' });
    }
    if (q.last !== undefined && q.after !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['last'], message: '`last` counts back from the end; with `after` the read starts at the cursor instead' });
    }
    if (q.pending && (q.wait > 0 || q.after !== undefined || q.last !== undefined)) {
      ctx.addIssue({ code: 'custom', path: ['pending'], message: '`pending` reads the waiting cards alone: no `wait`, `after` or `last` beside it' });
    }
  });

/** `GET …/godmode/chats`: the chats WP Godmode's sidebar shows, or one chat's or agent's sub-chats. */
export const godmodeChatListQuery = z.object({ parent: godmodeChatId.optional() }).strict();

/**
 * A WP-CLI command to explain, as `wp help` takes it: its words, space-separated - `godmode`,
 * `godmode chat send`, `plugin list`. Words only, never a flag, so nothing but help can run.
 */
export const wpCliHelpQuery = z
  .object({
    command: z.preprocess(
      (v) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : v),
      z
        .string()
        .max(200)
        .regex(/^([a-z0-9][a-z0-9_-]*( [a-z0-9][a-z0-9_-]*){0,5})?$/, 'a WP-CLI command: up to six words of a-z, 0-9, - and _, e.g. "godmode chat send"')
        .optional(),
    ),
  })
  .strict();

// ---------------------------------------------------------------------------
// Files (Web FTP). Paths follow shared/siteFilePath.ts: relative to the site's WordPress
// folder, '' being the folder itself.

/** A path inside the site, normalised (`/wp-content/` -> `wp-content`); `''` is the site folder. */
export const sitePathSchema = z
  .string()
  .max(4096)
  .superRefine((s, ctx) => {
    const parsed = parseSiteFilePath(s);
    if (!parsed.ok) ctx.addIssue({ code: 'custom', message: parsed.problem });
  })
  .transform((s) => {
    const parsed = parseSiteFilePath(s);
    return parsed.ok ? parsed.path : '';
  });

/** Something inside the site - never the site folder itself, which nothing may move or delete. */
export const siteEntryPathSchema = sitePathSchema.refine((p) => p !== '', 'Name something inside the site folder');

/**
 * An entry the request may create or overwrite. The panel's own temporary files are off
 * limits: a save or an upload in progress must not be clobbered through the API.
 */
export const siteWritablePathSchema = siteEntryPathSchema.refine(
  (p) => !siteFileBase(p).startsWith(RESERVED_FILE_PREFIX),
  `Names starting with "${RESERVED_FILE_PREFIX}" are reserved for the panel`,
);

/** A path whose last name is a NEW one: the stricter rules of newFileNameProblem. */
export const siteNewPathSchema = siteEntryPathSchema.superRefine((p, ctx) => {
  const problem = newFileNameProblem(siteFileBase(p));
  if (problem) ctx.addIssue({ code: 'custom', message: problem });
});

export const siteFilesQuery = z.object({
  path: sitePathSchema.default(''),
}).strict();

export const siteFileQuery = z.object({
  path: siteEntryPathSchema,
}).strict();

export const siteFileWriteQuery = z.object({
  path: siteWritablePathSchema,
  /** Refuse to save PHP that does not parse (`php -l` inside the container), with 422. */
  lint: z.enum(['php']).optional(),
}).strict();

export const siteUploadParams = z.object({
  slug: siteSlugParam,
  id: z.string().regex(UPLOAD_ID_RE, 'an upload id is 16-64 characters of A-Z, a-z, 0-9, _ and -'),
});

export const siteUploadQuery = z.object({
  path: siteNewPathSchema,
  /** Where this chunk goes: the number of bytes already received. */
  offset: queryNumber(z.coerce.number().int().min(0)),
  /** The size of the whole file; the chunk that completes it puts the file in place. */
  size: queryNumber(z.coerce.number().int().min(0).max(FILE_LIMITS.uploadBytes)),
  overwrite: z.stringbool().default(false),
}).strict();

export const siteUploadAbortQuery = z.object({
  path: siteNewPathSchema,
}).strict();

/** A SHA-256 as `sha256sum` prints it. */
export const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/, 'a SHA-256: 64 lowercase hex digits, as sha256sum prints it');

/**
 * An upload link names its one file up front: where it goes, its size and its SHA-256
 * (services/uploadLinks.ts). Nothing else can be sent with it.
 */
export const siteUploadLinkBody = z.object({
  path: siteNewPathSchema,
  size: z.number().int().min(0).max(FILE_LIMITS.uploadBytes),
  sha256: sha256HexSchema,
  overwrite: z.boolean().default(false),
}).strict();

export const fileUploadQuery = z.object({
  /**
   * Where this piece goes: the bytes sent before it. Left out, the request is the whole file -
   * `curl -T file <url>` - and is refused unless it has the link's size. An empty value is
   * refused rather than taken as 0, which would start the file over.
   */
  offset: z
    .string()
    .regex(/^(0|[1-9][0-9]{0,11})$/, 'the number of bytes sent before this piece')
    .transform(Number)
    .optional(),
}).strict();

export const siteFileMkdirBody = z.object({
  path: siteNewPathSchema,
}).strict();

export const siteFileMoveBody = z.object({
  from: siteEntryPathSchema,
  to: siteNewPathSchema,
  overwrite: z.boolean().default(false),
}).strict();

export const siteFileCopyBody = z.object({
  from: siteEntryPathSchema,
  to: siteNewPathSchema,
}).strict();

export const siteFileDeleteBody = z.object({
  paths: z.array(siteEntryPathSchema).min(1).max(FILE_LIMITS.batchPaths),
}).strict();

export const siteFileChmodBody = z.object({
  path: siteEntryPathSchema,
  mode: z.string().regex(/^[0-7]{3}$/, 'mode is three octal digits, like 644'),
}).strict();

export const siteFileFixOwnershipBody = z.object({
  path: sitePathSchema.default(''),
}).strict();

const searchGlob = z.string().regex(/^[A-Za-z0-9_.*?\-]{1,50}$/, 'a file pattern is letters, digits, "." "_" "-" "*" and "?"');

export const siteFileSearchQuery = z.object({
  path: sitePathSchema.default(''),
  q: z
    .string()
    .min(1)
    .max(200)
    .refine((q) => !q.includes('\0') && !q.includes('\n'), 'the search text cannot contain NUL or a line break'),
  /** `name`: file and folder names. `content`: the text inside files (binary files are skipped). */
  mode: z.enum(['name', 'content']).default('name'),
  /** Match case exactly (default: ignore case). */
  case: z.stringbool().default(false),
  /** Content search only: `q` is an extended regular expression rather than plain text. */
  regex: z.stringbool().default(false),
  /** Content search only: comma-separated file patterns, e.g. `*.php,*.js`. */
  include: z
    .string()
    .max(500)
    .optional()
    .transform((raw) => (raw ? raw.split(',').map((g) => g.trim()).filter(Boolean) : []))
    .pipe(z.array(searchGlob).max(10)),
}).strict();

export const siteFileExtractBody = z.object({
  path: siteEntryPathSchema.refine((p) => /\.zip$/i.test(p), 'only .zip archives can be extracted'),
  /** The folder to extract into; it must exist. Default: the site folder. */
  to: sitePathSchema.default(''),
  overwrite: z.boolean().default(false),
}).strict();

export const siteFileCompressBody = z.object({
  /** Entries of ONE folder, compressed together. */
  paths: z.array(siteEntryPathSchema).min(1).max(FILE_LIMITS.batchPaths),
  /** The archive to write, in that same folder. */
  to: siteNewPathSchema.refine((p) => /\.zip$/i.test(p), 'the archive name must end in .zip'),
  overwrite: z.boolean().default(false),
}).strict();

// ---------------------------------------------------------------------------
// Plugin recipes and license keys (shared/recipes.ts)

export const recipeIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{1,60}$/, 'not a recipe id');

/** A value for one of a recipe's inputs - a license key, an account email. */
export const recipeInputBody = z.object({
  value: z.string().trim().min(1).max(500),
}).strict();

/** Which recipe hook to run from the site page; `afterInstall` is what "Activate" means. */
export const licenseApplyBody = z.object({
  recipeId: recipeIdSchema.optional(),
  hook: z.enum(['afterInstall', 'verify']).default('afterInstall'),
}).strict();

export const recipeEnabledBody = z.object({
  enabled: z.boolean(),
}).strict();

/** A recipe of the operator's own, in the catalog's format; validated against it on arrival. */
export const localRecipeBody = z.object({
  recipe: z.record(z.string(), z.unknown()),
}).strict();

// ---------------------------------------------------------------------------
// WordPress inventory, bulk management and vulnerabilities

/** What the snapshot holds per site. `core` is one row per site, not one per slug. */
export const wpComponentKinds = ['plugin', 'theme', 'core'] as const;
export type WpComponentKind = (typeof wpComponentKinds)[number];

/**
 * What a bulk run does to its targets. `core-update` is its own action rather than
 * `update` on kind `core` because the fleet page picks one action for a whole selection,
 * and "update these plugins" must not be able to drag a core upgrade along with it.
 */
export const wpBulkActions = ['update', 'activate', 'deactivate', 'delete', 'core-update'] as const;
export type WpBulkAction = (typeof wpBulkActions)[number];

/** Per-component operations, in the order the job runs them. */
export const wpComponentActions = ['update', 'activate', 'deactivate', 'delete'] as const;
export type WpComponentAction = (typeof wpComponentActions)[number];

export const wpBulkOp = z
  .object({
    kind: z.enum(wpComponentKinds),
    /** Directory slug as wp-cli names it; omitted (and ignored) for `core`. */
    slug: wpPluginNameSchema.optional(),
    action: z.enum(wpComponentActions),
  })
  .strict()
  .refine((op) => (op.kind === 'core' ? op.action === 'update' : !!op.slug), {
    message: 'plugin and theme operations need a slug; core only supports "update"',
  });

/**
 * Whether to take a `pre_update` backup before touching anything. A run with an update follows the
 * site's setting (backupBeforeUpdatesValues): this answers it for a site set to ask, which needs
 * it, and is ignored for one set to always or never. Any other run backs up only when it says so.
 */
const backupFirstAnswer = z.boolean().optional();

/** Single-site bulk run: the site page's "Update all" and "Fix vulnerable" buttons. */
export const wpBulkOpsBody = z
  .object({
    ops: z.array(wpBulkOp).min(1).max(300),
    backupFirst: backupFirstAnswer,
    /** Ask the site for its home page afterwards and fail the job when it stops answering. */
    healthCheck: z.boolean().default(true),
  })
  .strict();

/** Fleet-wide run: one action, many (site, component) targets, one batch. */
export const wpFleetBulkBody = z
  .object({
    action: z.enum(wpBulkActions),
    targets: z
      .array(
        z
          .object({
            siteSlug: siteSlugParam,
            kind: z.enum(wpComponentKinds),
            slug: wpPluginNameSchema.optional(),
          })
          .strict(),
      )
      .min(1)
      .max(2000),
    backupFirst: backupFirstAnswer,
    healthCheck: z.boolean().default(true),
  })
  .strict();

/** Updating one plugin, one theme or WordPress on its own: the answer for a site set to ask. */
export const wpUpdateOneBody = z.object({ backupFirst: backupFirstAnswer }).strict();

export const wpInventoryFilters = ['updates', 'vulnerable', 'inactive', 'closed'] as const;
export type WpInventoryFilter = (typeof wpInventoryFilters)[number];

export const wpInventoryQuery = z
  .object({
    kind: z.enum(wpComponentKinds).default('plugin'),
    /**
     * Comma-separated and AND-ed, because the filter chips combine: "Vulnerable" plus
     * "Has update" is exactly the set that one click of *Update* can fix.
     */
    filter: z
      .string()
      .max(100)
      .optional()
      .transform((raw) => (raw ? raw.split(',').map((f) => f.trim()).filter(Boolean) : []))
      .pipe(z.array(z.enum(wpInventoryFilters)).max(4)),
    /** Substring match on slug and title. */
    q: z.string().max(100).optional(),
    serverId: queryNumber(z.coerce.number().int().positive().optional()),
    siteSlug: z.string().max(64).optional(),
    /** Sites the panel hosts, sites hosted elsewhere, or (left out) both. */
    siteKind: z.enum(siteKinds).optional(),
    /**
     * Stopped sites are hidden by default: nothing can be installed or updated in a
     * container that is not running, so offering their components invites jobs that spend
     * their time starting and stopping a site nobody asked to wake.
     */
    includeStopped: z.stringbool().default(false),
  })
  .strict();

export const wpBatchesQuery = z
  .object({
    limit: queryNumber(z.coerce.number().int().min(1).max(50).default(10)),
  })
  .strict();

// ---------------------------------------------------------------------------
// Plugin catalog

export const pluginCreateBody = z.object({
  kind: z.literal('wporg'),
  slug: z.string().regex(/^[a-z0-9-]{1,100}$/),
  name: z.string().min(1).max(200).optional(),
  isDefault: z.boolean().default(false),
  /**
   * Skip the wordpress.org existence check. Only for installs whose panel has no outbound
   * internet access - a slug that is not in the directory cannot be installed by `wp`.
   */
  force: z.boolean().default(false),
}).strict();

export const pluginSearchQuery = z.object({
  q: z.string().min(2, 'Type at least 2 characters to search').max(100),
  page: queryNumber(z.coerce.number().int().min(1).max(50).default(1)),
}).strict();

export const pluginUpdateBody = z
  .object({
    name: z.string().min(1).max(200).optional(),
    isDefault: z.boolean().optional(),
  })
  .strict()
  // Both fields optional means `{}` validates, and drizzle then throws "No values to set"
  // as a 500. Require at least one so it is a plain 400.
  .refine((patch) => Object.keys(patch).length > 0, {
    message: 'Provide at least one of "name" or "isDefault"',
  });

// ---------------------------------------------------------------------------
// Jobs

export const jobsListQuery = z.object({
  status: commaList(jobStatuses),
  type: commaList(jobTypes),
  category: commaList(jobCategories),
  origin: commaList(jobOrigins),
  /**
   * `#123` (or a bare number) is that job. Anything else is a case-insensitive substring of
   * the summary, type, site, error or who started it - or of a job type's label.
   */
  q: z.string().trim().max(200).optional(),
  siteSlug: z.string().max(64).optional(),
  /** Jobs on this server, including the ones in its named lanes (offsite:<id>, exec:<id>). */
  serverId: queryNumber(z.coerce.number().int().positive().optional()),
  /** Every job one schedule created (see GET /schedules). */
  scheduleId: queryNumber(z.coerce.number().int().positive().optional()),
  /** All the jobs of one bulk run (see POST /wp/bulk). */
  batchId: queryNumber(z.coerce.number().int().positive().optional()),
  /** Queued at or after / before this time (ms since the epoch). */
  since: queryNumber(z.coerce.number().int().min(0).optional()),
  until: queryNumber(z.coerce.number().int().min(0).optional()),
  limit: queryNumber(z.coerce.number().int().min(1).max(200).default(50)),
  offset: queryNumber(z.coerce.number().int().min(0).default(0)),
}).strict();

export const jobDetailQuery = z.object({
  logAfter: queryNumber(z.coerce.number().int().min(0).default(0)),
}).strict();

// ---------------------------------------------------------------------------
// API keys / settings / monitor

/**
 * A question or an idea, on its way to the project's community. Bugs and feature requests
 * never come here - the browser opens those as GitHub issues under the sender's own account.
 */
export const apiKeyCreateBody = z.object({
  name: z.string().min(1).max(100),
  /** Full unless asked otherwise, so a script that creates keys gets what it always got. */
  access: z.enum(accessLevels).default('full'),
}).strict();

// ---------------------------------------------------------------------------
// MCP and its OAuth sign-in (docs/mcp.md)

/** The approval page sends its own query string as it is: what it shows is what is used. */
export const oauthCheckBody = z.object({
  query: z.string().max(8192),
}).strict();

export const oauthDecisionBody = z.object({
  query: z.string().max(8192),
  approve: z.boolean(),
  /** The admin's choice, whatever the app asked for. Read only unless they picked more. */
  access: z.enum(accessLevels).default('read'),
}).strict();

export const mcpConnectionUpdateBody = z.object({
  access: z.enum(accessLevels),
}).strict();

/** The API activity log's filters. `hours: 0` means "everything still stored". */
export const apiActivityQuery = z.object({
  keyId: queryNumber(z.coerce.number().int().positive().optional()),
  outcome: z.enum(['ok', 'error', 'denied']).optional(),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).optional(),
  /** Substring of the request path. */
  search: z.string().max(200).optional(),
  hours: queryNumber(z.coerce.number().int().min(0).max(24 * 365).default(24)),
  limit: queryNumber(z.coerce.number().int().min(1).max(200).default(50)),
  offset: queryNumber(z.coerce.number().int().min(0).default(0)),
}).strict();

export const backupsEnabledBody = z
  .object({
    /** false = the scheduled run skips this site; every other backup still runs. */
    enabled: z.boolean(),
  })
  .strict();

/**
 * A site's own backup settings, the ones Settings -> Backups has, any of them: what its backup
 * settings sheet saves in one go. Each null puts it back on Settings; left out, it stays as it is.
 * What cannot be kept is refused: none on the server needs its copies, and a number of them.
 */
export const siteBackupSettingsBody = z
  .object({
    /** When its scheduled backups run: a cron expression, 'off' for never, null = Settings' schedule. */
    schedule: z.union([z.literal('off'), z.string().min(9).max(100)]).nullable().optional(),
    /** Scheduled backups kept on its server, the newest; 0 = none, each leaves once copied. */
    onServer: z.number().int().min(0).max(MAX_BACKUP_RETENTION).nullable().optional(),
    /** Their copies kept at each remote destination; 0 = every one; 'none' = its backups are not copied. */
    remoteCopies: z.union([z.literal('none'), z.number().int().min(0).max(MAX_REMOTE_BACKUP_RETENTION)]).nullable().optional(),
    /** After how many days its backups taken before an update or a restore, at a move or on import are deleted; 0 = never. */
    keepDays: z.number().int().min(0).max(MAX_BACKUP_KEEP_DAYS).nullable().optional(),
    /** After how many days their remote copies go; 0 = never. Settings' null is with their backups. */
    remoteKeepDays: z.number().int().min(0).max(MAX_BACKUP_KEEP_DAYS).nullable().optional(),
    /** Whether an update of it backs it up first. */
    beforeUpdates: z.enum(backupBeforeUpdatesValues).nullable().optional(),
  })
  .strict();
export type SiteBackupSettingsBody = z.infer<typeof siteBackupSettingsBody>;

export const backupKeepDaysBody = z
  .object({
    /**
     * After how many days this site's backups taken before an update or a restore, at a server
     * move or on import are deleted. null = as Settings -> Backups says for every site; 0 = never.
     */
    days: z.number().int().min(0).max(MAX_BACKUP_KEEP_DAYS).nullable(),
  })
  .strict();

export const backupBeforeUpdatesBody = z
  .object({
    /** Whether an update of this site backs it up first. null = as Settings -> Backups says for every site. */
    value: z.enum(backupBeforeUpdatesValues).nullable(),
  })
  .strict();

/**
 * A site's limits: its container's CPU, memory and processes, and the largest upload its PHP
 * takes. The ranges Settings (`siteCpuLimit`, `siteMemoryLimitMb`, `sitePidsLimit`,
 * `siteUploadMaxMb`) and a site's own take. CPU is in cores, fractions allowed. 0 = uncapped, for
 * CPU and processes.
 */
export const SITE_LIMIT_RANGES = {
  cpuLimit: { min: 0, max: 64 },
  memoryLimitMb: { min: 128, max: 65536 },
  pidsLimit: { min: 0, max: 100000 },
  // Against a typing slip more than a ceiling. An upload waits on the server's disk while nginx and
  // then PHP hold it, so the operator's disk is the real limit.
  uploadMaxMb: { min: 1, max: 10240 },
} as const;

/**
 * The smallest CPU cap a container can start with. Docker takes a smaller one, but the kernel
 * refuses a quota under a millisecond per 100 ms period, so the container then fails to start.
 */
export const MIN_CPU_CAP = 0.01;

/** A CPU limit as Docker can run it: 0 for none, or a cap of at least MIN_CPU_CAP. */
export const cpuLimitAllowed = (cores: number): boolean => cores === 0 || cores >= MIN_CPU_CAP;

/**
 * The smallest process limit a site can run on. nginx, Apache's threads and PHP-FPM's workers all
 * count, and at 25 Apache cannot make its threads, exits, and takes the container with it, over and
 * over. 64 kept a site up under 30 pages at once; 40 only just.
 */
export const MIN_PIDS_CAP = 64;

/** A process limit a site can run on: 0 for none, or a cap of at least MIN_PIDS_CAP. */
export const pidsLimitAllowed = (pids: number): boolean => pids === 0 || pids >= MIN_PIDS_CAP;

/** Why a container limit cannot be saved, or null. `label` names the field as its form does. */
export function siteLimitProblem(key: keyof typeof SITE_LIMIT_RANGES, label: string, n: number): string | null {
  const { min, max } = SITE_LIMIT_RANGES[key];
  const inRange = Number.isFinite(n) && n >= min && n <= max;
  if (key === 'cpuLimit') return inRange && cpuLimitAllowed(n) ? null : `${label}: 0, or a number from ${MIN_CPU_CAP} to ${max}.`;
  if (key === 'pidsLimit') return inRange && Number.isInteger(n) && pidsLimitAllowed(n) ? null : `${label}: 0, or a whole number from ${MIN_PIDS_CAP} to ${max}.`;
  return inRange && Number.isInteger(n) ? null : `${label}: a whole number from ${min} to ${max}.`;
}

export const cpuLimitSchema = z
  .number()
  .min(SITE_LIMIT_RANGES.cpuLimit.min)
  .max(SITE_LIMIT_RANGES.cpuLimit.max)
  .refine(cpuLimitAllowed, `A CPU limit is 0 for none, or at least ${MIN_CPU_CAP} cores`);
export const memoryLimitMbSchema = z
  .number()
  .int()
  .min(SITE_LIMIT_RANGES.memoryLimitMb.min)
  .max(SITE_LIMIT_RANGES.memoryLimitMb.max);
export const pidsLimitSchema = z
  .number()
  .int()
  .min(SITE_LIMIT_RANGES.pidsLimit.min)
  .max(SITE_LIMIT_RANGES.pidsLimit.max)
  .refine(pidsLimitAllowed, `A process limit is 0 for none, or at least ${MIN_PIDS_CAP}`);
/** The max upload size: PHP's upload_max_filesize, in MB. Its post_max_size is 1 MB more. */
export const uploadMaxMbSchema = z
  .number()
  .int()
  .min(SITE_LIMIT_RANGES.uploadMaxMb.min)
  .max(SITE_LIMIT_RANGES.uploadMaxMb.max);

/** A site's own limits. Each one left out is kept as it is; null puts it back on Settings. */
export const siteLimitsBody = z
  .object({
    cpuLimit: cpuLimitSchema.nullable().optional(),
    memoryLimitMb: memoryLimitMbSchema.nullable().optional(),
    pidsLimit: pidsLimitSchema.nullable().optional(),
    /** Not for a container app, whose PHP, if it has any, is its image's. */
    uploadMaxMb: uploadMaxMbSchema.nullable().optional(),
  })
  .strict()
  .refine(
    (b) => b.cpuLimit !== undefined || b.memoryLimitMb !== undefined || b.pidsLimit !== undefined || b.uploadMaxMb !== undefined,
    'Send cpuLimit, memoryLimitMb, pidsLimit or uploadMaxMb to change',
  );

/**
 * A site's caches: each left out stays as it is. `off` and `own` replace the whole list, and `object`
 * queues a job. A keep time of null follows Settings.
 */
export const siteCacheBody = z
  .object({
    page: z.enum(['default', 'on', 'off']).optional(),
    object: z.boolean().optional(),
    keepSeconds: z.number().int().min(1).max(MAX_KEEP_SECONDS).nullable().optional(),
    off: z.array(z.string().max(64)).max(100).optional(),
    own: ownCacheRulesSchema.optional(),
  })
  .strict()
  .refine((b) => Object.values(b).some((v) => v !== undefined), 'Send page, object, keepSeconds, off or own to change');
export type SiteCacheBody = z.infer<typeof siteCacheBody>;

/** An address on the site, as a visitor would ask for it. The panel asks it from inside the container. */
export const siteCacheCheckBody = z
  .object({
    path: z
      .string()
      .min(1)
      .max(2000)
      .regex(/^\/[^\s\u0000-\u001f\u007f]*$/u, 'A path on the site, starting with /, with no spaces'),
  })
  .strict();

export const mailSuspensionBody = z
  .object({
    suspended: z.boolean(),
    reason: z.string().max(200).optional(),
  })
  .strict();

/**
 * How long the uptime check waits for a site's home page. A site that answers later is slow, not
 * offline: one that runs WordPress for every visit can take seconds under load.
 */
export const UPTIME_TIMEOUT_SECONDS = 15;

export const settingsUpdateBody = z.object({
  backupCron: z.string().min(9).max(100).optional(),
  /**
   * Scheduled backups kept on the server per site, and the panel's own: the newest this many. 0 =
   * none: a backup leaves its server once copied, the panel's newest excepted. 0 takes a remote
   * destination, and a number in remoteBackupRetention.
   */
  backupRetention: z.number().int().min(0).max(MAX_BACKUP_RETENTION).optional(),
  /**
   * The backups taken before an update or a restore, at a server move or on import are deleted
   * after this many days; a site can say otherwise. 0 = never.
   */
  backupKeepDays: z.number().int().min(0).max(MAX_BACKUP_KEEP_DAYS).optional(),
  /**
   * The remote copies' retention, at every destination the panel prunes. null = as on the server.
   * Scheduled backups and panel snapshots kept per site, 0 = every one.
   */
  remoteBackupRetention: z.number().int().min(0).max(MAX_REMOTE_BACKUP_RETENTION).nullable().optional(),
  /** Days the copies of the backups backupKeepDays deletes are kept; 0 = not by age, null = as on the server. */
  remoteBackupKeepDays: z.number().int().min(0).max(MAX_BACKUP_KEEP_DAYS).nullable().optional(),
  /** Whether an update backs the site up first; a site can say otherwise. */
  backupBeforeUpdates: z.enum(backupBeforeUpdatesValues).optional(),
  monitorUptimeIntervalSec: z.number().int().min(15).max(3600).optional(),
  monitorStatsIntervalSec: z.number().int().min(15).max(3600).optional(),
  monitorDuIntervalMin: z.number().int().min(5).max(1440).optional(),
  monitorRetentionDays: z.number().int().min(1).max(90).optional(),
  jobsRetentionDays: z.number().int().min(7).max(365).optional(),
  mailRetentionDays: z.number().int().min(1).max(365).optional(),
  /** How long the API request log is kept (API keys -> Activity). */
  apiActivityRetentionDays: z.number().int().min(1).max(365).optional(),
  trafficRetentionDays: z.number().int().min(1).max(730).optional(),
  trafficIpRetentionDays: z.number().int().min(1).max(90).optional(),
  trafficStoreIps: z.boolean().optional(),
  mailAlertPerSitePerHour: z.number().int().min(10).max(100000).optional(),
  /** 0 = never suspend a site's mail automatically. */
  mailSuspendPerSitePerHour: z.number().int().min(0).max(1000000).optional(),
  alertEmail: z.union([z.email(), z.literal('')]).optional(),
  /** Which alerts go to that address: a site down and back up, a new vulnerability, a failed backup, an external site's plugin or certificate. */
  alertsSiteDown: z.boolean().optional(),
  alertsVulnerabilities: z.boolean().optional(),
  alertsBackups: z.boolean().optional(),
  alertsConnector: z.boolean().optional(),
  alertsDeployFailed: z.boolean().optional(),
  domainLookups: z.boolean().optional(),
  /** What every site's container gets, unless the site has its own (siteLimitsBody). */
  siteCpuLimit: cpuLimitSchema.optional(),
  siteMemoryLimitMb: memoryLimitMbSchema.optional(),
  sitePidsLimit: pidsLimitSchema.optional(),
  /** The largest upload a WordPress or PHP site takes, unless the site has its own (siteLimitsBody). */
  siteUploadMaxMb: uploadMaxMbSchema.optional(),
  /** Whether a site keeps a page cache, and for how long, unless it says otherwise. */
  sitePageCache: z.boolean().optional(),
  sitePageCacheSeconds: z.number().int().min(1).max(MAX_KEEP_SECONDS).optional(),
  defaultPhpVersion: phpVersionSchema.optional(),
  defaultLocale: localeSchema.optional(),
  /** Prefilled in the New Site wizard and used by a create that leaves it out. '' = none. */
  defaultAdminEmail: z.union([z.email(), z.literal('')]).optional(),
  phpVersions: z.array(phpVersionSchema).min(1).max(10).optional(),
  defaultServerId: z.number().int().positive().optional(),
  /** How often the panel re-reads every site's plugin/theme/core state. */
  wpScanIntervalHours: z.number().int().min(1).max(168).optional(),
  /** false = stop asking wpvulnerability.net about installed slugs (nothing leaves the box). */
  vulnerabilityFeed: z.boolean().optional(),
  /** FTP/SFTP logins: the fleet-wide switch, and the host ports every server's gateway uses. */
  ftpEnabled: z.boolean().optional(),
  ftpSftpPort: z.number().int().min(1).max(65535).optional(),
  ftpOfferFtps: z.boolean().optional(),
  ftpPort: z.number().int().min(1).max(65535).optional(),
  ftpPassivePortStart: z.number().int().min(1024).max(65535).optional(),
  ftpPassivePortEnd: z.number().int().min(1024).max(65535).optional(),
  /** Cloudflare on or off, and the operator's own proxies (docs/security.md). */
  securityTrustedProxies: trustedProxiesSchema.optional(),
  /** The default protection level, and what the default changes on top of it. */
  securityLevel: z.enum(securityLevels).optional(),
  securityOverrides: securityOverridesSchema.optional(),
  securityBypassPrivate: z.boolean().optional(),
  /** Automatic blocking: on, observe (record only) or off. */
  securityAutoBlock: z.enum(autoBlockModes).optional(),
  /** false = blocks stay on the list but reach no server. */
  securityEnforcement: z.boolean().optional(),
  securityRules: detectionRulesSchema.optional(),
  securityBlockMinutes: z.number().int().min(5).max(7 * 24 * 60).optional(),
  securityBlockMultiplier: z.number().int().min(1).max(10).optional(),
  securityBlockMaxDays: z.number().int().min(1).max(365).optional(),
  securityMaxActiveBlocks: z.number().int().min(100).max(50_000).optional(),
  securityHistoryDays: z.number().int().min(1).max(365).optional(),
  scanEnabled: z.boolean().optional(),
  scanSignatures: z.boolean().optional(),
  scanIntervalHours: z.number().int().min(1).max(24 * 30).optional(),
  scanOnFinding: z.enum(scanOnFindingModes).optional(),
  scanMemoryMb: z.number().int().min(256).max(4096).optional(),
  scanTimeoutMin: z.number().int().min(5).max(240).optional(),
  /** 0 = quarantined files are kept until deleted by hand. */
  scanQuarantineKeepDays: z.number().int().min(0).max(3650).optional(),
  /** The MCP server for AI apps (docs/mcp.md); needs PANEL_DOMAIN and TLS in production. */
  mcpEnabled: z.boolean().optional(),
  /** "Open in Adminer" on a site's Database tab. */
  adminerEnabled: z.boolean().optional(),
}).strict();

/**
 * A Cloudflare API token (Settings -> DNS): 40 characters, or since 2026 a `cfut_` / `cfat_`
 * prefix, 40 characters and a checksum. A Global API Key (`cfk_`) is refused by name: the
 * panel authenticates with a token, and Cloudflare would only say "invalid".
 */
const cloudflareTokenSchema = z
  .string()
  .trim()
  .min(30, 'That is too short to be a Cloudflare API token')
  .max(200)
  .regex(/^[A-Za-z0-9_-]+$/, 'A Cloudflare API token is one word: letters, digits, "-" and "_"')
  .refine((t) => !t.startsWith('cfk_'), 'That is a Global API Key. Create an API token instead (My Profile → API Tokens)');

export const dnsTokenBody = z.object({ token: cloudflareTokenSchema }).strict();

/** Left out: the stored token. */
export const dnsCheckBody = z.object({ token: cloudflareTokenSchema.optional() }).strict();

/** A server's wildcard certificate, from Cloudflare (on) or none (off). */
export const dnsWildcardBody = z.object({ on: z.boolean() }).strict();

export const historyQuery = z.object({
  hours: queryNumber(z.coerce.number().int().min(1).max(168).default(24)),
}).strict();

export const siteTrafficQuery = z.object({
  /** <= 2 gives hourly buckets, more gives daily ones (services/traffic.ts). */
  days: queryNumber(z.coerce.number().int().min(1).max(365).default(30)),
}).strict();

/** The addresses visitor statistics leave out; `siteSlug` = the ones that apply to that site. */
export const trafficExclusionsQuery = z.object({ siteSlug: siteSlugParam.optional() }).strict();

export const trafficExclusionCreateBody = z
  .object({
    address: z.string().trim().min(2).max(64),
    /** The one site it applies to; left out = every site. */
    siteSlug: siteSlugParam.optional(),
    note: z.string().trim().max(200).optional(),
  })
  .strict();

/**
 * The Google client Settings -> Search Console signs in with (services/searchConsole.ts). The secret
 * may be left out to keep the one saved; a new client ID without one is refused there.
 */
export const searchConsoleClientBody = z
  .object({
    clientId: z
      .string()
      .trim()
      .max(200)
      .regex(/^[\w.-]+\.apps\.googleusercontent\.com$/, 'A client ID ends in .apps.googleusercontent.com'),
    clientSecret: z.string().trim().min(8).max(200).optional(),
  })
  .strict();

/** Where Google sends the browser back to. Google adds parameters of its own: no `.strict()`. */
export const searchConsoleCallbackQuery = z.object({
  state: z.string().max(200).optional(),
  code: z.string().max(2000).optional(),
  error: z.string().max(200).optional(),
});

export const searchConsoleLinkBody = z.object({ property: z.string().trim().min(3).max(300) }).strict();

/** `dns`: a Domain property, verified by a TXT record in Cloudflare. `file`: a URL-prefix one, by a file on the site. */
export const searchConsoleAddBody = z.object({ method: z.enum(['dns', 'file']) }).strict();
export type SearchConsoleAddMethod = z.infer<typeof searchConsoleAddBody>['method'];

export const SEARCH_PERIODS = ['7d', '28d', '3m', '12m', '16m', 'all'] as const;
export type SearchPeriod = (typeof SEARCH_PERIODS)[number];
export const searchConsoleReportQuery = z.object({ period: z.enum(SEARCH_PERIODS).default('28d') }).strict();

export const searchConsoleSitemapBody = z.object({ url: z.string().trim().url().max(500) }).strict();

// ---------------------------------------------------------------------------
// Mail

export const mailMessagesQuery = z.object({
  siteSlug: z.string().max(64).optional(),
  status: z.enum(mailStatuses).optional(),
  serverId: queryNumber(z.coerce.number().int().positive().optional()),
  /** Substring match on sender and recipient. */
  search: z.string().max(200).optional(),
  hours: queryNumber(z.coerce.number().int().min(1).max(24 * 90).optional()),
  limit: queryNumber(z.coerce.number().int().min(1).max(500).default(100)),
  offset: queryNumber(z.coerce.number().int().min(0).default(0)),
}).strict();

/** POST /api/mail/messages/delete: rows of the traffic history, by id - a page of the list at most. */
export const mailMessagesDeleteBody = z.object({
  ids: z.array(z.number().int().positive()).min(1).max(500),
}).strict();

export const mailStatsQuery = z.object({
  hours: queryNumber(z.coerce.number().int().min(1).max(24 * 30).default(24)),
}).strict();

export const mailQueueQuery = z.object({
  serverId: queryNumber(z.coerce.number().int().positive().optional()),
}).strict();

export const mailTestBody = z.object({
  serverId: z.number().int().positive().optional(),
  /** Envelope sender; pick a domain that has a DKIM key to exercise signing too. */
  from: z.email(),
  to: z.email(),
  subject: z.string().min(1).max(200).optional(),
}).strict();

export const mailHostnameBody = z.object({
  /** The name postfix announces in HELO; needs its own A record and a matching PTR. */
  hostname: domainSchema,
}).strict();

export const mailDkimCreateBody = z.object({
  domain: domainSchema,
  /** Replace the key of a domain that already has one (same selector). */
  rotate: z.boolean().default(false),
}).strict();

export const mailDomainsQuery = z.object({
  domain: z.string().max(253).optional(),
}).strict();

export const mailQueueActionParams = z.object({
  serverId: z.coerce.number().int().positive(),
  queueId: z.string().regex(/^(ALL|[A-Za-z0-9]{6,20})$/, 'not a valid postfix queue id'),
});

// ---------------------------------------------------------------------------
// FTP & SFTP logins (services/ftp.ts)

/**
 * 3-32 characters of a-z, 0-9 and . _ -, starting and ending with a letter or digit, so a
 * site's own slug always fits. What a client sends is lowercased and trimmed the same way
 * by the gateway, so "Alice " is "alice" at both ends.
 */
export const FTP_USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,30}[a-z0-9]$/;

export const ftpUsernameSchema = z
  .string()
  .max(64)
  .transform((s) => s.trim().toLowerCase())
  .pipe(z.string().regex(FTP_USERNAME_RE, 'username must be 3-32 chars of a-z, 0-9 and . _ -, starting and ending with a letter or digit'));

/** A password typed in rather than generated. Long, because FTP logins are what gets brute-forced. */
export const ftpPasswordSchema = z
  .string()
  .min(12, 'password must be at least 12 characters')
  .max(128)
  .refine((s) => !/[\x00-\x1f\x7f]/.test(s), 'password cannot contain control characters');

export const ftpUserCreateBody = z.object({
  username: ftpUsernameSchema,
  /** Leave out to have one generated; it is returned once, in the answer. */
  password: ftpPasswordSchema.optional(),
  /** Keep the login inside this folder of the site; '' (the default) = the whole site. */
  folder: sitePathSchema.default(''),
  /** Unix ms after which the login stops working; null = never. */
  expiresAt: z.number().int().positive().nullable().default(null),
}).strict();

export const ftpUserUpdateBody = z
  .object({
    folder: sitePathSchema.optional(),
    expiresAt: z.number().int().positive().nullable().optional(),
  })
  .strict()
  .refine((b) => b.folder !== undefined || b.expiresAt !== undefined, 'Send a folder or an expiry to change');

export const ftpPasswordBody = z
  .object({
    /** Leave out to have one generated; it is returned once, in the answer. */
    password: ftpPasswordSchema.optional(),
  })
  .strict();

export const ftpUserParams = z.object({
  slug: siteSlugParam,
  id: z.coerce.number().int().positive(),
});

// ---------------------------------------------------------------------------
// Inferred request types

export type LoginBody = z.infer<typeof loginBody>;
export type SiteCreateBody = z.infer<typeof siteCreateBody>;
export type GoLiveBody = z.infer<typeof goLiveBody>;
export type SettingsUpdateBody = z.infer<typeof settingsUpdateBody>;
export type MailSuspensionBody = z.infer<typeof mailSuspensionBody>;
export type BackupsEnabledBody = z.infer<typeof backupsEnabledBody>;
export type BackupKeepDaysBody = z.infer<typeof backupKeepDaysBody>;
export type BackupBeforeUpdatesBody = z.infer<typeof backupBeforeUpdatesBody>;
export type SiteLimitsBody = z.infer<typeof siteLimitsBody>;
export type WpPluginInstallBody = z.infer<typeof wpPluginInstallBody>;
export type SiteMoveBody = z.infer<typeof siteMoveBody>;
export type ServerCreateBody = z.infer<typeof serverCreateBody>;
export type ServerUpdateBody = z.infer<typeof serverUpdateBody>;
export type MailTestBody = z.infer<typeof mailTestBody>;
export type MailHostnameBody = z.infer<typeof mailHostnameBody>;
export type MailMessagesQuery = z.infer<typeof mailMessagesQuery>;
export type ApiActivityQuery = z.infer<typeof apiActivityQuery>;
export type WpBulkOpsBody = z.infer<typeof wpBulkOpsBody>;
export type WpFleetBulkBody = z.infer<typeof wpFleetBulkBody>;
export type WpInventoryQuery = z.infer<typeof wpInventoryQuery>;
export type WpBulkOp = z.infer<typeof wpBulkOp>;
export type FtpUserCreateBody = z.input<typeof ftpUserCreateBody>;
export type FtpUserUpdateBody = z.input<typeof ftpUserUpdateBody>;

// ---------------------------------------------------------------------------
// Security (docs/security.md)

/** A site's own protection. Each part left out is kept as it is; `level: null` follows the default. */
export const siteSecurityUpdateBody = z
  .object({
    level: z.enum(securityLevels).nullable().optional(),
    overrides: securityOverridesSchema.optional(),
    customRules: customRulesSchema.optional(),
  })
  .strict();

/** A site's own scan settings; null follows the fleet's. */
export const scanSettingsBody = z
  .object({
    enabled: z.boolean().nullable().optional(),
    onFinding: z.enum(scanOnFindingModes).nullable().optional(),
  })
  .strict();

export const findingsQuery = z.object({
  status: z.enum([...findingStatuses, 'all']).default('open'),
});

export const scansRequestBody = z
  .object({
    /** Left out: every site that scans are on for. */
    slugs: z.array(siteSlugParam).min(1).max(1000).optional(),
  })
  .strict();

export const blockedRequestsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
  rule: z.string().trim().max(80).optional(),
});

export const blockCreateBody = z
  .object({
    address: z.string().trim().min(2).max(64),
    /** How long; left out or null = until lifted. */
    minutes: z.number().int().min(1).max(365 * 24 * 60).nullable().optional(),
    note: z.string().trim().max(200).optional(),
    /** The site it was seen on, for the record. */
    siteSlug: siteSlugParam.optional(),
  })
  .strict();

export const blocksQuery = z.object({
  state: z.enum(['active', 'history']).default('active'),
  q: z.string().trim().max(64).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});

export const neverBlockCreateBody = z
  .object({
    address: z.string().trim().min(2).max(64),
    note: z.string().trim().max(200).optional(),
  })
  .strict();

export const securityCheckQuery = z.object({ address: z.string().trim().min(2).max(64) });
