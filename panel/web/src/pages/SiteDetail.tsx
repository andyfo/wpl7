// @docs backups/offsite, backups/overview, get-started/first-site, sites/container, sites/domains, sites/move, sites/overview, sites/php, sites/settings, sites/visitors, sites/wordpress
import { useEffect, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import {
  useBackups,
  useMeta,
  useRunJob,
  useServers,
  useSite,
  useSiteHistory,
  useSiteTraffic,
  useTrafficExclusions,
} from '../api/hooks';
import type { BackupDto, SiteDetail as SiteDetailDto, SiteTrafficDto } from '../../../shared/types';
import { REFERRER_SOURCE_LABELS, REFERRER_SOURCES, referrerSource, type ReferrerSource } from '../../../shared/referrerSources';
import { ApiError, api } from '../api/client';
import {
  Button,
  Card,
  ConfirmDialog,
  CopyField,
  EmptyState,
  ErrorNote,
  ExternalLinkIcon,
  Field,
  inputClass,
  Modal,
  SiteHealthBadge,
  Spinner,
  StatTile,
  StatusBadge,
  Tabs,
  Toggle,
  useTabParam,
} from '../components/ui';
import { BarChart } from '../components/BarChart';
import { DontCountDialog, NotCountedCard, exclusionFor } from '../components/visitors/NotCounted';
import { MODULE_UI, moduleOn, withModuleTabs } from '../modules';
import { CidrSet } from '../../../shared/cidr';
import {
  BackupActions,
  DeleteBackupDialog,
  FetchBackDialog,
  OffsiteBadges,
  RestoreBackupDialog,
} from '../components/backups/BackupParts';
import { shutOut } from '../../../shared/servers';
import { BackupSettingsSummary, SiteBackupSettings } from '../components/backups/SiteBackupSettings';
import { useStopBackup } from '../components/backups/StopBackup';
import { WpAdminLoginButton } from '../components/WpAdminLoginButton';
import { MoveCleanupBanner } from '../components/MoveCleanupBanner';
import { SiteLimitsCard } from '../components/SiteLimits';
import { ClearCacheButton, SiteCachingCard } from '../components/SiteCaching';
import { ExternalOverview } from '../components/external/ExternalOverview';
import { ExternalSettings } from '../components/external/ExternalSettings';
import { Sparkline } from '../components/Sparkline';
import { WordPressTab } from '../components/wp/WordPressTab';
import { FilesTab } from '../components/files/FilesTab';
import { FtpTab } from '../components/ftp/FtpTab';
import { DatabaseTab } from '../components/database/DatabaseTab';
import { CronCard } from '../components/php/CronCard';
import { PhpLabel } from '../components/php/PhpLabel';
import { RunCommandCard } from '../components/php/RunCommandCard';
import { WebRootCard, webRootMissingText } from '../components/php/WebRootCard';
import { SiteSecurityTab } from '../components/security/SiteSecurityTab';
import { AppDeploysTab, AppImageCard, AppLabel, AppLogsTab } from '../components/app/AppParts';
import { AppImageSettings, DeployHookCard, EnvCard, HealthCard, MountsCard, RoutesCard, RunsCard } from '../components/app/AppSettings';
import { BlockDialog } from '../components/security/BlockDialog';
import { RecoverSiteDialog } from '../components/RecoveryDialogs';
import {
  SiteCreatedNote,
  SiteCreationCard,
  SiteImportingCard,
  createFailed,
  useSiteCreation,
} from '../components/SiteCreation';
import { countryName, flagOf, formatBytes, formatDate, localeName, timeAgo } from '../lib/format';
import { PhpRelease } from '../components/PhpRelease';
import { siteHealth } from '../lib/siteHealth';
import { moveBody, moveFreeze, type MoveQuiesce } from './siteMove';

const SITE_TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'visitors', label: 'Visitors' },
  { id: 'backups', label: 'Backups' },
  { id: 'wordpress', label: 'WordPress' },
  { id: 'files', label: 'Files' },
  { id: 'ftp', label: 'FTP' },
  { id: 'database', label: 'Database' },
  { id: 'security', label: 'Security' },
  { id: 'settings', label: 'Settings' },
];

/** A site hosted elsewhere has no container, FTP logins or traffic log here: what WPL7 Connect reaches. */
const EXTERNAL_TABS = SITE_TABS.filter((t) => ['overview', 'backups', 'wordpress', 'files', 'database', 'settings'].includes(t.id));

/** A PHP site has everything but WordPress. */
const PHP_TABS = SITE_TABS.filter((t) => t.id !== 'wordpress');

/** A container app: its deploys and its log, and none of the site image's tabs. */
const CONTAINER_TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'visitors', label: 'Visitors' },
  { id: 'deploys', label: 'Deploys' },
  { id: 'logs', label: 'Logs' },
  { id: 'database', label: 'Database' },
  { id: 'backups', label: 'Backups' },
  { id: 'settings', label: 'Settings' },
];

const moduleTab = (id: string) => MODULE_UI.flatMap((ui) => ui.siteTabs ?? []).find((t) => t.id === id);

export function SiteDetail() {
  const { slug = '' } = useParams();
  const site = useSite(slug);
  const meta = useMeta();
  const creation = useSiteCreation(slug, site.data);
  const coreTabs =
    site.data?.kind === 'external' ? EXTERNAL_TABS : site.data?.app === 'php' ? PHP_TABS : site.data?.app === 'container' ? CONTAINER_TABS : SITE_TABS;
  const tabs = withModuleTabs(coreTabs, site.data, meta.data);
  const [tab, setTab] = useTabParam(tabs);

  // A create that failed removes the site it was making, unless its clean-up failed too. The site
  // being gone is then how the create ended, not an error of this page.
  const gone = isNotFound(site.failureReason ?? site.error);
  if (createFailed(creation.job) && (gone || site.data?.status === 'provisioning')) {
    return (
      <div className="space-y-6">
        <SiteHeading title={site.data?.title ?? slug} />
        <SiteCreationCard creation={creation} left={gone ? 'gone' : undefined} />
      </div>
    );
  }

  // Only a site that never loaded is an error page. A refresh that fails - the 15-second
  // poll, a network blip, an expired session - keeps the page as it was, with the error above
  // it: unmounting the tabs would throw away an upload under way, or the editor's unsaved text.
  if (site.isError && !site.data) {
    return (
      <div className="space-y-4">
        <ErrorNote error={site.error} />
        <Link className="text-sm underline" to="/sites">← back to sites</Link>
      </div>
    );
  }
  if (!site.data) return <Spinner />;
  const s = site.data;
  const external = s.kind === 'external';

  // Still being made, by a create or an import: how that goes, and what the site will be. The
  // tabs come once it runs; nothing in them works before.
  if (s.status === 'provisioning' && !external) {
    return (
      <div className="space-y-6">
        <SiteHeading title={s.title} site={s} />
        {site.isError && <ErrorNote error={site.error} />}
        {s.importSource ? <SiteImportingCard source={s.importSource} /> : <SiteCreationCard creation={creation} />}
        <div className="grid gap-4 lg:grid-cols-2">
          <SiteFacts site={s} creating />
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <SiteHeading title={s.title} site={s} />

      {site.isError && <ErrorNote error={site.error} />}

      {createFailed(creation.job) && s.status === 'error' && <SiteCreationCard creation={creation} left="kept" />}
      <SiteCreatedNote creation={creation} adminUser={s.adminUser} />
      <Tabs tabs={tabs} active={tab} onChange={setTab} />

      {tab === 'overview' && (external ? <ExternalOverview slug={slug} /> : <OverviewTab slug={slug} />)}
      {tab === 'visitors' && <VisitorsTab slug={slug} />}
      {(() => {
        // A module's tab: present in `tabs` only while its module is on.
        const ModuleTab = tabs.some((t) => t.id === tab) ? moduleTab(tab)?.Component : undefined;
        return ModuleTab ? <ModuleTab key={slug} slug={slug} site={s} /> : null;
      })()}
      {tab === 'security' && <SiteSecurityTab slug={slug} />}
      {tab === 'backups' && <BackupsTab slug={slug} />}
      {tab === 'wordpress' && <WordPressTab slug={slug} />}
      {/* Keyed: another site's page is a fresh tab, never this one's selection or dialogs. */}
      {tab === 'files' && <FilesTab key={slug} slug={slug} />}
      {tab === 'ftp' && <FtpTab key={slug} slug={slug} />}
      {tab === 'database' && <DatabaseTab key={slug} slug={slug} />}
      {tab === 'deploys' && <AppDeploysTab key={slug} site={s} />}
      {tab === 'logs' && <AppLogsTab key={slug} slug={slug} />}
      {tab === 'settings' && (external ? <ExternalSettings slug={slug} /> : <SettingsTab slug={slug} />)}
    </div>
  );
}

const isNotFound = (error: unknown): boolean => error instanceof ApiError && error.status === 404;

/** The site's name, how it stands and its address; only the name for a site that is gone. */
function SiteHeading({ title, site }: { title: string; site?: SiteDetailDto }) {
  return (
    <div className="flex items-start justify-between">
      <div>
        <div className="flex items-center gap-3">
          <h1 className="page-title">{title}</h1>
          {site && <SiteHealthBadge health={siteHealth(site)} />}
          {site && <StatusBadge status={site.kind === 'external' ? 'external' : site.isLive ? 'live' : 'dev'} />}
          {site?.app === 'php' && <PhpLabel />}
          {site?.app === 'container' && <AppLabel />}
        </div>
        {site && (
          <a
            href={site.url}
            target="_blank"
            rel="noreferrer"
            title={`Open ${site.url} in a new tab`}
            className="inline-flex items-center gap-1 text-sm text-neutral-500 hover:text-neutral-700 hover:underline"
          >
            {site.url}
            <ExternalLinkIcon />
          </a>
        )}
      </div>
      <Link to="/sites" className="text-sm text-neutral-500 hover:underline">← sites</Link>
    </div>
  );
}

/** What the site is. `creating`: without its container and disk use, which it has none of yet. */
function SiteFacts({ site: s, creating = false }: { site: SiteDetailDto; creating?: boolean }) {
  const meta = useMeta();
  const multiServer = meta.data?.multiServer ?? false;
  const php = s.app === 'php';
  const app = s.app === 'container';
  const database = s.hasDatabase ? s.dbName : 'None';
  return (
    <Card title="Facts">
      <dl className="space-y-2 text-sm">
        <FactRow label={app ? 'Hosts' : 'Domains'} value={s.domains.join(', ')} />
        {s.devHostname && <FactRow label="Dev hostname" value={s.devHostname} />}
        {multiServer && <FactRow label="Server" value={s.serverName} />}
        {!app && <FactRow label="PHP" value={<PhpRelease site={s} />} />}
        {php ? (
          <FactRow label="Web root" value={s.webRoot || "The site's folder"} />
        ) : app ? null : (
          <FactRow label="Language" value={localeName(meta.data?.locales, s.locale)} />
        )}
        {!creating && <FactRow label="Container" value={s.containerState} />}
        {creating ? (
          <FactRow label="Database" value={database} />
        ) : (
          <div className="flex gap-3">
            <dt className="w-28 shrink-0 text-neutral-500">Database</dt>
            <dd className="break-all font-medium">
              <Link to={`/sites/${s.slug}?tab=database`} className="hover:underline">
                {database}
              </Link>
            </dd>
          </div>
        )}
        {s.app === 'wordpress' && s.tablePrefix !== 'wp_' && <FactRow label="Table prefix" value={s.tablePrefix} />}
        {s.app === 'wordpress' && <FactRow label="WP admin" value={`${s.adminUser ?? '–'} <${s.adminEmail ?? '–'}>`} />}
        {!creating && <FactRow label="Disk" value={formatBytes(s.diskBytes)} />}
        <FactRow label="Created" value={formatDate(s.createdAt)} />
      </dl>
    </Card>
  );
}

// --------------------------------------------------------------- Overview

function OverviewTab({ slug }: { slug: string }) {
  const site = useSite(slug);
  const history = useSiteHistory(slug);
  const meta = useMeta();
  const run = useRunJob([['site', slug]]);
  const qc = useQueryClient();
  const [mailBusy, setMailBusy] = useState(false);
  const [mailError, setMailError] = useState<unknown>(null);
  const [goLiveOpen, setGoLiveOpen] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);
  const [recoverOpen, setRecoverOpen] = useState(false);
  const servers = useServers();
  const s = site.data;
  if (!s) return <Spinner />;
  // Its server does not answer: the site may have to come back from a backup elsewhere. One that
  // refuses the panel's SSH key answers, and the site most likely still runs there.
  const siteServer = servers.data?.find((srv) => srv.id === s.serverId);
  const serverDown = s.containerState === 'unknown' && siteServer?.status === 'unreachable';
  const out = serverDown ? shutOut(siteServer?.lastError) : null;

  const samples = history.data ?? [];
  const multiServer = meta.data?.multiServer ?? false;
  const cleanup = s.pendingMoveCleanup;
  const mailSuspended = s.mailSuspended;
  const health = siteHealth(s);
  /** A button that runs `POST /api/sites/:slug/<action>`, spinning while its job runs. */
  const containerAction = (action: 'start' | 'stop' | 'restart' | 'reconcile') => ({
    busy: run.busy(action),
    onClick: () => run.mutate({ path: `/api/sites/${slug}/${action}`, action }),
  });

  return (
    <div className="space-y-4">
      {health.tone === 'bad' && (
        <div className="rounded-xl border border-red-300 bg-red-50 p-4 text-sm text-red-800">
          <div className="font-medium">{health.label}</div>
          <p className="mt-1">{health.detail}</p>
          {health.fix && <p className="mt-1">{health.fix}</p>}
          {health.action && (
            <div className="mt-2">
              <Button
                small
                disabled={run.isPending}
                busy={run.busy('health')}
                onClick={() =>
                  health.action!.path === 'recover'
                    ? setRecoverOpen(true)
                    : run.mutate({ path: `/api/sites/${slug}/${health.action!.path}`, action: 'health' })
                }
              >
                {health.action.label}
              </Button>
            </div>
          )}
        </div>
      )}
      {serverDown && out && (
        <div className="rounded-xl border border-red-300 bg-red-50 p-4 text-sm text-red-800">
          <div className="font-medium">{out === 'key' ? "Its server refuses the panel's SSH key" : "Its server's SSH host key changed"}</div>
          <p className="mt-1">
            {out === 'key' ? (
              <>The site most likely still runs on {s.serverName}. Add the panel's key there, as </>
            ) : (
              <>The site may still run on {s.serverName}. Check it is the same machine, reinstalled, as </>
            )}
            <Link to={`/servers/${s.serverId}`} className="underline">
              its page
            </Link>{' '}
            shows.
          </p>
        </div>
      )}
      {serverDown && !out && (
        <div className="rounded-xl border border-red-300 bg-red-50 p-4 text-sm text-red-800">
          <div className="font-medium">Its server does not answer</div>
          <p className="mt-1">If {s.serverName} is gone, the site can come back from a backup on another server.</p>
          <div className="mt-2">
            <Button small onClick={() => setRecoverOpen(true)}>
              Recover
            </Button>
          </div>
        </div>
      )}
      {mailSuspended && (
        <div className="rounded-xl border border-rose-300 bg-rose-50 p-4 text-sm text-rose-900">
          <div className="font-medium">Outbound mail suspended</div>
          <p className="mt-1">
            The relay is refusing this site's mail: <b>{mailSuspended.reason}</b>. The site keeps serving
            pages. Check Mail → Volume by site before resuming.
          </p>
          <div className="mt-2 flex items-center gap-3">
            <Button
              small
              disabled={mailBusy}
              onClick={() => {
                setMailBusy(true);
                setMailError(null);
                void api(`/api/sites/${slug}/mail-suspension`, { method: 'PUT', body: { suspended: false } })
                  .then(() => qc.invalidateQueries({ queryKey: ['site', slug] }))
                  .catch(setMailError)
                  .finally(() => setMailBusy(false));
              }}
            >
              Resume mail
            </Button>
            <span className="text-xs">since {timeAgo(mailSuspended.since)}</span>
          </div>
          <div className="mt-2">
            <ErrorNote error={mailError} />
          </div>
        </div>
      )}
      {cleanup?.handoverPending && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
          <div className="font-medium">Old copy on {cleanup.sourceServerName}</div>
          <p className="mt-1">
            {cleanup.sourceServerName} does not answer. If it answers again, the panel stops that copy and removes it a day later. Until
            then the site can't change server, unless {cleanup.sourceServerName} is removed.
          </p>
        </div>
      )}
      {cleanup && !cleanup.handoverPending && <MoveCleanupBanner slug={slug} cleanup={cleanup} />}
      {s.importSource?.connected && s.importSource.status === 'done' && <ImportedBanner slug={slug} source={s.importSource} />}
      {s.webRootMissing && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
          <p className="font-medium">{webRootMissingText(s.webRoot)}</p>
          <p className="mt-1">
            Make the folder in the Files tab or over FTP, or change the web root under <Link className="underline" to={`/sites/${slug}?tab=settings`}>Settings</Link>.
          </p>
        </div>
      )}
      {s.stackSwitchError && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
          <p className="font-medium">This site still runs the old PHP setup.</p>
          <p className="mt-1">{s.stackSwitchError[0]!.toUpperCase() + s.stackSwitchError.slice(1)}.</p>
          <div className="mt-2">
            <Button small {...containerAction('reconcile')}>
              Retry
            </Button>
          </div>
        </div>
      )}
      <Card>
        <div className="flex flex-wrap items-center gap-2">
          <Button small variant="secondary" {...containerAction('start')}>Start</Button>
          <Button small variant="secondary" {...containerAction('stop')}>Stop</Button>
          <Button small variant="secondary" {...containerAction('restart')}>Restart</Button>
          {/* Rebuilds the container from the current spec. Next to Restart because that is
              where you look for it, and because it is the heavier version of the same idea. */}
          <Button small variant="secondary" {...containerAction('reconcile')}>
            Recreate container
          </Button>
          {s.app === 'wordpress' && <ClearCacheButton site={s} />}
          {s.app === 'wordpress' && <WpAdminLoginButton slug={slug} running={s.containerState === 'running'} />}
          {/* A container app's hosts are its routes': it goes live by having one of its own. */}
          {!s.isLive && s.app !== 'container' && (
            <Button small onClick={() => setGoLiveOpen(true)}>
              Go live →
            </Button>
          )}
          {multiServer && (
            <Button small variant="secondary" onClick={() => setMoveOpen(true)}>
              Change server
            </Button>
          )}
        </div>
        {run.error && (
          <div className="mt-3">
            <ErrorNote error={run.error} />
          </div>
        )}
      </Card>

      {s.container && <AppImageCard site={s} />}

      <div className="grid gap-4 lg:grid-cols-2">
        <SiteFacts site={s} />
        <Card title="Last 24h">
          <div className="space-y-4 text-sm">
            <div>
              <div className="mb-1 text-xs text-neutral-500">Response time</div>
              <Sparkline values={samples.map((x) => x.httpMs)} formatValue={(v) => `${Math.round(v)} ms`} />
            </div>
            <div>
              <div className="mb-1 text-xs text-neutral-500">
                CPU <span className="text-neutral-400">— % of one core</span>
              </div>
              <Sparkline values={samples.map((x) => x.cpuPct)} formatValue={(v) => `${v.toFixed(1)} %`} />
            </div>
            <div>
              <div className="mb-1 text-xs text-neutral-500">Memory</div>
              <Sparkline values={samples.map((x) => x.memBytes)} formatValue={(v) => formatBytes(v)} />
            </div>
          </div>
        </Card>
      </div>

      {goLiveOpen && <GoLiveModal slug={slug} php={s.app === 'php'} onClose={() => setGoLiveOpen(false)} />}
      {moveOpen && <MoveModal slug={slug} onClose={() => setMoveOpen(false)} />}
      {recoverOpen && <RecoverSiteDialog slug={slug} serverName={s.serverName} onClose={() => setRecoverOpen(false)} />}
    </div>
  );
}

function MoveModal({ slug, onClose }: { slug: string; onClose: () => void }) {
  const site = useSite(slug);
  const meta = useMeta();
  const servers = useServers();
  const run = useRunJob([['site', slug], ['servers']]);
  const [targetId, setTargetId] = useState<number | null>(null);
  const [quiesce, setQuiesce] = useState<MoveQuiesce | null>(null);
  const s = site.data;
  if (!s) return null;
  // Maintenance mode is WordPress's: a PHP site is stopped while it is copied, a container app always.
  const freeze = moveFreeze(s);
  const effQuiesce = quiesce ?? freeze;

  const candidates = (servers.data ?? []).filter((srv) => srv.id !== s.serverId && srv.status === 'ok');
  const target = candidates.find((srv) => srv.id === targetId) ?? candidates[0] ?? null;
  const customHosts = s.domains.filter((d) => d !== s.devHostname);
  const dnsManaged = meta.data?.dnsManaged ?? false;

  return (
    // Closes once the move is queued: the job console follows it from there.
    <Modal title="Move to another server" onClose={onClose}>
      <div className="space-y-4 text-sm">
        {candidates.length === 0 ? (
          <p className="text-neutral-600">No other healthy server available.</p>
        ) : (
          <>
            <Field label="Target server">
              <select
                className={inputClass}
                value={target?.id ?? ''}
                onChange={(e) => setTargetId(Number(e.target.value))}
              >
                {candidates.map((srv) => (
                  <option key={srv.id} value={srv.id}>
                    {srv.name} ({srv.publicIp || srv.sshHost})
                  </option>
                ))}
              </select>
            </Field>
            <div className="rounded-lg bg-neutral-50 p-3 text-xs text-neutral-600">
              {s.hasDatabase ? 'Files and database are' : 'Files are'} copied over, the site starts on the new server, then traffic switches:
              {s.devHostname && (
                <div className="mt-1">
                  • <code>{s.devHostname}</code>{' '}
                  {dnsManaged ? 'flips automatically via the DNS API.' : 'needs its DNS record updated manually.'}
                </div>
              )}
              {customHosts.length > 0 && (
                <div className="mt-1">
                  • The old server forwards visitors until your DNS change propagates.
                </div>
              )}
            </div>
            {customHosts.length > 0 && target && (
              <div className="rounded-lg bg-amber-50 p-3 text-xs text-amber-800">
                <div className="mb-1 font-medium">Update these A records to the new server:</div>
                {customHosts.map((h) => (
                  <div key={h}>
                    <code>{h}</code> → <code>{target.publicIp || '(target IP)'}</code>
                  </div>
                ))}
                {target.publicIp && <div className="mt-2"><CopyField value={target.publicIp} tone="plain" /></div>}
                <div className="mt-1">
                  Tip: lower the records&apos; TTL to 300 beforehand.
                  {meta.data?.mailMode === 'direct' && ' Also add the new IP to the domains’ SPF records (docs/dns.md).'}
                </div>
              </div>
            )}
            {s.app === 'container' ? (
              <p className="text-neutral-600">The app is stopped while it moves: nothing gets lost.</p>
            ) : (
              freeze && (
                <div className="space-y-1.5">
                  <div className="font-medium">While copying:</div>
                  <label className="flex items-center gap-2">
                    <input type="radio" checked={effQuiesce === freeze} onChange={() => setQuiesce(freeze)} />
                    {freeze === 'stop' ? 'Stop the site while it moves: nothing gets lost' : 'Freeze the site (maintenance page) — nothing gets lost'}
                  </label>
                  <label className="flex items-center gap-2">
                    <input type="radio" checked={effQuiesce === 'none'} onChange={() => setQuiesce('none')} />
                    {freeze === 'stop' ? 'Keep serving: changes made during the copy are lost' : 'Keep serving — changes made during the copy are lost'}
                  </label>
                </div>
              )
            )}
            <ErrorNote error={run.error} />
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={onClose}>Cancel</Button>
              <Button
                disabled={!target}
                busy={run.active}
                onClick={() =>
                  target &&
                  run.mutate({ path: `/api/sites/${slug}/move`, body: moveBody(s, target.id, quiesce) }, { onSuccess: onClose })
                }
              >
                Move site
              </Button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

/**
 * A site that came through an import, while the plugin on its old site still answers the panel:
 * where it came from, and the way to cut that tie.
 */
function ImportedBanner({ slug, source }: { slug: string; source: NonNullable<SiteDetailDto['importSource']> }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [confirmRefresh, setConfirmRefresh] = useState(false);
  const refresh = useRunJob([['site', slug], ['backups', slug]]);
  // One started in another tab, or before this page was opened.
  const elsewhere = source.refreshJobId !== null && source.refreshJobId !== refresh.jobId;
  const refreshing = refresh.active || elsewhere;
  const host = (() => {
    try {
      return source.url ? new URL(source.url).hostname : 'the old site';
    } catch {
      return 'the old site';
    }
  })();
  const disconnect = () => {
    setBusy(true);
    setError(null);
    void api(`/api/imports/${source.importId}/disconnect`, { method: 'POST' })
      .then(() => qc.invalidateQueries({ queryKey: ['site', slug] }))
      .catch(setError)
      .finally(() => setBusy(false));
  };
  return (
    <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
      <div className="font-medium">Imported from {host}</div>
      <p className="mt-1">The migration plugin on the old site is still connected.</p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <span title={refreshing ? 'A refresh is running.' : undefined}>
          <Button small variant="secondary" busy={refreshing} onClick={() => setConfirmRefresh(true)}>
            Refresh from source
          </Button>
        </span>
        <span title={refreshing ? 'A refresh is running.' : undefined}>
          <Button small disabled={busy || refreshing} onClick={disconnect}>
            Disconnect
          </Button>
        </span>
      </div>
      <div className="mt-2 space-y-2">
        {elsewhere && (
          <p>
            A refresh is running.{' '}
            <Link className="underline" to={`/jobs/${source.refreshJobId}`}>
              Open its job
            </Link>
          </p>
        )}
        <ErrorNote error={error ?? refresh.error} />
      </div>
      {confirmRefresh && (
        <ConfirmDialog
          title="Refresh from source"
          message={`This site's database is replaced with ${host}'s, and the file changes made there since the last pull are copied. ${host} shows a maintenance page meanwhile.`}
          confirmWord={slug}
          confirmLabel="Refresh"
          onConfirm={() => refresh.mutate({ path: `/api/imports/${source.importId}/refresh` })}
          onClose={() => setConfirmRefresh(false)}
        />
      )}
    </div>
  );
}

function FactRow({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex gap-3">
      <dt className="w-28 shrink-0 text-neutral-500">{label}</dt>
      <dd className="break-all font-medium">{value}</dd>
    </div>
  );
}

function GoLiveModal({ slug, php, onClose }: { slug: string; php: boolean; onClose: () => void }) {
  const meta = useMeta();
  const run = useRunJob([['site', slug]]);
  const [domainsText, setDomainsText] = useState('');
  const [keepDevAlias, setKeepDevAlias] = useState(true);
  const [manageDns, setManageDns] = useState(false);
  const [allowSearchEngines, setAllowSearchEngines] = useState(true);
  const domains = domainsText.split(/[\s,]+/).map((d) => d.trim().toLowerCase()).filter(Boolean);

  return (
    // Closes once going live is queued: the job console follows it from there.
    <Modal title="Go live" onClose={onClose}>
      <div className="space-y-4 text-sm">
        <p className="text-neutral-600">
          The site keeps serving while the certificate is issued, then the canonical URL flips. Zero downtime.
        </p>
        <Field label="Production domains (first = primary)" hint="e.g. customer.com www.customer.com">
          <input className={inputClass} value={domainsText} onChange={(e) => setDomainsText(e.target.value)} autoFocus />
        </Field>
        <Toggle checked={keepDevAlias} onChange={setKeepDevAlias} label="Keep the dev hostname as a 301 redirect" />
        {php ? (
          <p className="text-xs text-neutral-500">If the site's own config names its address, change it there too.</p>
        ) : (
          <Toggle
            checked={allowSearchEngines}
            onChange={setAllowSearchEngines}
            label={
              <span>
                Allow search engines
                <span className="block text-xs text-neutral-500">Unticks Discourage search engines in WordPress. Turn off for staging.</span>
              </span>
            }
          />
        )}
        {!php &&
          MODULE_UI.map((ui) => ui.goLive && moduleOn(meta.data, ui.id) && <ui.goLive key={ui.id} slug={slug} searchEngines={allowSearchEngines} />)}
        {meta.data?.dnsManaged && (
          <Toggle
            checked={manageDns}
            onChange={setManageDns}
            label={
              <span>
                Point them at this server through Cloudflare
                <span className="block text-xs text-neutral-500">
                  Creates or replaces their <code>A</code> records, where the token in Settings → DNS reaches the zone.
                </span>
              </span>
            }
          />
        )}
        <div className="rounded-lg bg-amber-50 p-3 text-xs text-amber-800">
          {manageDns
            ? 'A domain whose zone the token does not reach still needs its A record pointed at this server by hand.'
            : <>Before continuing, point DNS at this server: an <code>A</code> record for the apex and for <code>www</code>.</>}
          {meta.data?.mailMode === 'smarthost' && ' For email deliverability also add your SMTP provider’s SPF/DKIM records.'}
        </div>
        <ErrorNote error={run.error} />
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button
            disabled={domains.length === 0}
            busy={run.active}
            onClick={() =>
              run.mutate(
                {
                  path: `/api/sites/${slug}/go-live`,
                  body: { domains, keepDevAlias, ...(php ? {} : { allowSearchEngines }), ...(manageDns ? { manageDns: true } : {}) },
                },
                { onSuccess: onClose },
              )
            }
          >
            Go live
          </Button>
        </div>
      </div>
    </Modal>
  );
}

// --------------------------------------------------------------- Visitors

const RANGES = [
  { days: 1, label: '24 hours' },
  { days: 7, label: '7 days' },
  { days: 30, label: '30 days' },
  { days: 90, label: '90 days' },
];

function VisitorsTab({ slug }: { slug: string }) {
  const [days, setDays] = useState(30);
  const [blocking, setBlocking] = useState<string | null>(null);
  /** The address the Don't count dialog opens with; '' = empty, for one typed in. */
  const [excluding, setExcluding] = useState<string | null>(null);
  const traffic = useSiteTraffic(slug, days);
  const exclusions = useTrafficExclusions(slug);
  // Already in the cache from the page around this tab, and the source of the origin the
  // recorded paths hang off - the log only ever gives us the path.
  const site = useSite(slug);
  const t = traffic.data;

  if (traffic.isError) return <ErrorNote error={traffic.error} />;
  if (!t) return <Spinner />;

  const hourly = t.bucket === 'hour';
  const label = (ts: number) =>
    new Date(ts).toLocaleString(undefined, hourly ? { hour: '2-digit', minute: '2-digit' } : { month: 'short', day: 'numeric' });
  const perDay = Math.max(1, Math.round(t.days));
  const notCounted = new CidrSet((exclusions.data ?? []).map((x) => x.address));
  const notCountedCount = exclusions.data?.length ?? 0;

  return (
    <div className="space-y-4">
      {!t.collecting && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
          <div className="font-medium">Not collecting yet</div>
          <p className="mt-1">
            Traefik is not writing an access log on this server. Redeploy the stack
            (<code>./provision/deploy.sh</code>) to switch it on. Nothing is backfilled.
          </p>
        </div>
      )}

      <div className="flex items-center justify-between">
        <div className="flex gap-1.5">
          {RANGES.map((r) => (
            <Button key={r.days} small variant={r.days === days ? 'primary' : 'secondary'} onClick={() => setDays(r.days)}>
              {r.label}
            </Button>
          ))}
        </div>
        <span className="text-xs text-neutral-500">
          updates every minute · crawlers excluded
          {notCountedCount > 0 && ` · ${notCountedCount} ${notCountedCount === 1 ? 'address' : 'addresses'} not counted`}
        </span>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatTile
          label="Visitors"
          value={t.totals.visitors.toLocaleString()}
          sub={days > 1 ? `${Math.round(t.totals.visitors / perDay).toLocaleString()} a day · daily uniques added up` : 'unique in the last 24h'}
        />
        <StatTile
          label="Page views"
          value={t.totals.pageViews.toLocaleString()}
          sub={`${t.totals.requests.toLocaleString()} requests in total`}
        />
        <StatTile
          label="Traffic"
          value={formatBytes(t.totals.bytes)}
          sub={t.totals.avgMs === null ? 'no requests yet' : `${t.totals.avgMs} ms average response`}
        />
        <StatTile
          label="Crawlers"
          value={t.totals.botRequests.toLocaleString()}
          sub={t.totals.errors > 0 ? `${t.totals.errors.toLocaleString()} server errors (5xx)` : 'no server errors'}
        />
      </div>

      <Card title={hourly ? 'Visitors per hour' : 'Visitors per day'}>
        <BarChart
          data={t.series.map((p) => ({
            ts: p.ts,
            value: p.visitors,
            detail: [`${p.pageViews.toLocaleString()} page views`],
          }))}
          formatValue={(v) => `${v.toLocaleString()} ${v === 1 ? 'visitor' : 'visitors'}`}
          formatLabel={label}
          emptyLabel={t.collecting ? 'No visits recorded in this period.' : 'Nothing collected yet.'}
        />
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Top pages">
          {t.topPages.length === 0 ? (
            <EmptyState>No page views recorded yet.</EmptyState>
          ) : (
            <TrafficList
              rows={t.topPages.map((p) => ({
                key: p.path,
                label: p.path,
                views: p.views,
                href: pageHref(site.data?.url, p.path),
              }))}
            />
          )}
        </Card>
        <Card title="Where visitors came from">
          <SourceShares sources={t.sources} />
          {t.topReferrers.length === 0 ? (
            <EmptyState>No referrals recorded.</EmptyState>
          ) : (
            <TrafficList
              rows={t.topReferrers.map((r) => ({
                key: r.referrer,
                label: r.referrer,
                views: r.views,
                note: SOURCE_NOTE[referrerSource(r.referrer)],
              }))}
            />
          )}
        </Card>
        <Card title="Countries">
          {!t.countryData ? (
            <EmptyState>The country table has not been downloaded yet.</EmptyState>
          ) : t.topCountries.length === 0 ? (
            <EmptyState>No countries resolved in this period.</EmptyState>
          ) : (
            <>
              <TrafficList
                rows={t.topCountries.map((c) => ({
                  key: c.country,
                  label: `${flagOf(c.country)} ${countryName(c.country)}`,
                  views: c.visitors,
                }))}
              />
              <p className="mt-2 text-xs text-neutral-400">
                Distinct visitors, by the address block's registered country.
              </p>
            </>
          )}
        </Card>
        <Card title="Crawlers">
          {t.topCrawlers.length === 0 ? (
            <EmptyState>No crawler traffic recorded yet.</EmptyState>
          ) : (
            <>
              <TrafficList
                rows={t.topCrawlers.map((c) => ({
                  key: c.crawler,
                  label: c.crawler,
                  views: c.requests,
                  hint: `last seen ${timeAgo(c.lastSeenAt)}`,
                  note: crawlerTrouble(c),
                  noteTone: 'warn',
                }))}
              />
              <p className="mt-2 text-xs text-neutral-400">Requests, not visitors. Not found: 404. Refused: 401, 403 or 429. Failed: 5xx.</p>
            </>
          )}
        </Card>
      </div>

      <MissingPagesCard rows={t.missingPages} siteUrl={site.data?.url} />

      <Card title="Busiest addresses">
        {!t.ipsCollected ? (
          <EmptyState>Address collection is off (Settings → Monitoring → Visitor statistics).</EmptyState>
        ) : t.topIps.length === 0 ? (
          <EmptyState>No requests recorded yet.</EmptyState>
        ) : (
          <>
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs uppercase tracking-wide text-neutral-400">
                  <th className="pb-2">Address</th>
                  <th className="pb-2">Country</th>
                  <th className="pb-2 text-right">Requests</th>
                  <th className="pb-2 text-right">Pages</th>
                  <th className="pb-2 text-right">Crawler</th>
                  <th className="pb-2 text-right">5xx</th>
                  <th className="pb-2 text-right">Last seen</th>
                  <th className="pb-2" />
                </tr>
              </thead>
              <tbody>
                {t.topIps.map((row) => (
                  <tr key={row.ip} className="border-t border-neutral-100">
                    <td className="py-2 pr-3 font-mono text-xs">{row.ip}</td>
                    <td className="py-2 pr-3 text-neutral-600">
                      {row.country ? `${flagOf(row.country)} ${row.country}` : '–'}
                    </td>
                    <td className="py-2 pr-3 text-right tabular-nums">{row.requests.toLocaleString()}</td>
                    <td className="py-2 pr-3 text-right tabular-nums text-neutral-500">
                      {row.pageViews.toLocaleString()}
                    </td>
                    <td className="py-2 pr-3 text-right tabular-nums text-neutral-500">
                      {row.botRequests > 0 ? row.botRequests.toLocaleString() : '–'}
                    </td>
                    <td className={`py-2 pr-3 text-right tabular-nums ${row.errors > 0 ? 'text-red-600' : 'text-neutral-500'}`}>
                      {row.errors > 0 ? row.errors.toLocaleString() : '–'}
                    </td>
                    <td className="py-2 text-right text-xs text-neutral-500">{timeAgo(row.lastSeenAt)}</td>
                    <td className="whitespace-nowrap py-2 pl-2 text-right">
                      {notCounted.has(row.ip) ? (
                        <span className="px-2.5 text-xs text-neutral-400" title="On the Not counted list below">
                          Not counted
                        </span>
                      ) : (
                        <Button small variant="ghost" onClick={() => setExcluding(exclusionFor(row.ip))}>
                          Don't count
                        </Button>
                      )}
                      <Button small variant="ghost" onClick={() => setBlocking(row.ip)}>
                        Block
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="mt-2 text-xs text-neutral-400">
              Includes crawlers. Addresses are kept {t.ipRetentionDays}{' '}
              {t.ipRetentionDays === 1 ? 'day' : 'days'}.
            </p>
          </>
        )}
      </Card>

      <NotCountedCard items={exclusions.data} error={exclusions.error} onAdd={() => setExcluding('')} />

      <p className="text-xs text-neutral-500">
        Visitors are counted from a one-way hash of address and browser, under a key discarded every night. Addresses
        themselves are kept only as Settings → Monitoring → Visitor statistics says - and a blocked address for as long as it is
        blocked, and 30 days after. One on Not counted stays until it is counted again.
      </p>
      {blocking && <BlockDialog address={blocking} siteSlug={slug} onClose={() => setBlocking(null)} />}
      {excluding !== null && <DontCountDialog address={excluding || undefined} siteSlug={slug} onClose={() => setExcluding(null)} />}
    </div>
  );
}

/**
 * The page itself, for a path the access log recorded. The host is pinned to the site's own
 * origin rather than resolved from the path: a request line is whatever the client sent, and
 * a logged "//elsewhere.example/" must not turn into a link to elsewhere. Paths the ingest
 * truncated (it caps them at 200 characters) would only 404, so those stay plain text.
 */
function pageHref(siteUrl: string | undefined, path: string): string | undefined {
  if (!siteUrl || path.endsWith('…')) return undefined;
  try {
    const url = new URL(siteUrl);
    url.pathname = path.startsWith('/') ? path : `/${path}`;
    return url.href;
  } catch {
    return undefined;
  }
}

/** A referrer's kind, beside it in the list; other sites need no word. */
const SOURCE_NOTE: Record<ReferrerSource, string | undefined> = {
  search: 'search',
  ai: 'AI',
  social: 'social',
  other: undefined,
  direct: undefined,
};

/** Page views by the kind of site that sent them, as one bar with its parts. */
function SourceShares({ sources }: { sources: Record<ReferrerSource, number> }) {
  const total = REFERRER_SOURCES.reduce((a, k) => a + sources[k], 0);
  if (total === 0) return null;
  const tone: Record<ReferrerSource, string> = {
    search: 'bg-sky-500',
    ai: 'bg-violet-500',
    social: 'bg-amber-500',
    other: 'bg-emerald-500',
    direct: 'bg-neutral-300',
  };
  const shown = REFERRER_SOURCES.filter((k) => sources[k] > 0);
  return (
    <div className="mb-4 space-y-2">
      <div className="flex h-2 overflow-hidden rounded-full bg-neutral-100" aria-hidden>
        {shown.map((k) => (
          <span key={k} className={tone[k]} style={{ width: `${(sources[k] / total) * 100}%` }} />
        ))}
      </div>
      <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-neutral-600">
        {shown.map((k) => (
          <li key={k} className="flex items-center gap-1.5">
            <span className={`inline-block h-2 w-2 rounded-full ${tone[k]}`} aria-hidden />
            {REFERRER_SOURCE_LABELS[k]}
            <span className="tabular-nums text-neutral-400">{Math.round((sources[k] / total) * 100)}%</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** What went wrong for a crawler, in a few words; nothing when nothing did. */
function crawlerTrouble(c: { missing: number; refused: number; failed: number }): string | undefined {
  const parts = [
    c.missing > 0 && `${c.missing.toLocaleString()} not found`,
    c.refused > 0 && `${c.refused.toLocaleString()} refused`,
    c.failed > 0 && `${c.failed.toLocaleString()} failed`,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

/** Pages that answered 404: links to fix, or old addresses worth a redirect. */
function MissingPagesCard({ rows, siteUrl }: { rows: SiteTrafficDto['missingPages']; siteUrl: string | undefined }) {
  return (
    <Card title="Missing pages">
      {rows.length === 0 ? (
        <EmptyState>No page answered "not found" in this period.</EmptyState>
      ) : (
        <>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wide text-neutral-400">
                <th className="pb-2">Page</th>
                <th className="pb-2 text-right">Asked</th>
                <th className="pb-2 text-right">By crawlers</th>
                <th className="pb-2">Linked from</th>
                <th className="pb-2 text-right">Last asked</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const href = pageHref(siteUrl, row.path);
                return (
                  <tr key={row.path} className="border-t border-neutral-100">
                    <td className="max-w-0 py-2 pr-3">
                      {href ? (
                        <a href={href} target="_blank" rel="noreferrer" className="block truncate font-mono text-xs text-neutral-800 hover:underline" title={href}>
                          {row.path}
                        </a>
                      ) : (
                        <span className="block truncate font-mono text-xs" title={row.path}>
                          {row.path}
                        </span>
                      )}
                    </td>
                    <td className="py-2 pr-3 text-right tabular-nums">{row.requests.toLocaleString()}</td>
                    <td className="py-2 pr-3 text-right tabular-nums text-neutral-500">
                      {row.crawlerRequests > 0 ? row.crawlerRequests.toLocaleString() : '–'}
                    </td>
                    <td className="max-w-[12rem] truncate py-2 pr-3 text-neutral-600">{row.referrer ?? '–'}</td>
                    <td className="py-2 text-right text-xs text-neutral-500">{timeAgo(row.lastSeenAt)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p className="mt-2 text-xs text-neutral-400">
            Fix the link where it is, or add a redirect to the page that replaced it.
          </p>
        </>
      )}
    </Card>
  );
}

/** Shared "label + count + share" list, with the bar carrying the proportion. */
function TrafficList({
  rows,
}: {
  rows: { key: string; label: string; views: number; hint?: string; href?: string; note?: string; noteTone?: 'muted' | 'warn' }[];
}) {
  const max = Math.max(...rows.map((r) => r.views), 1);
  return (
    <ul className="space-y-1.5 text-sm">
      {rows.map((r) => (
        <li key={r.key} className="relative flex items-center justify-between gap-3 rounded px-2 py-1">
          <span
            className="absolute inset-y-0 left-0 rounded bg-sky-50"
            style={{ width: `${(r.views / max) * 100}%` }}
            aria-hidden
          />
          {r.href ? (
            <a
              href={r.href}
              target="_blank"
              rel="noreferrer"
              title={`Open ${r.href} in a new tab`}
              className="relative flex min-w-0 items-center gap-1 overflow-hidden text-neutral-800 hover:underline"
            >
              <span className="truncate">{r.label}</span>
              <ExternalLinkIcon />
            </a>
          ) : (
            <span className="relative flex min-w-0 items-baseline gap-2" title={r.hint ?? r.label}>
              <span className="truncate text-neutral-800">{r.label}</span>
              {r.note && <span className={`shrink-0 text-xs ${r.noteTone === 'warn' ? 'text-amber-700' : 'text-neutral-400'}`}>{r.note}</span>}
            </span>
          )}
          <span className="relative shrink-0 tabular-nums text-neutral-500">{r.views.toLocaleString()}</span>
        </li>
      ))}
    </ul>
  );
}

// --------------------------------------------------------------- Backups

function BackupsTab({ slug }: { slug: string }) {
  const site = useSite(slug);
  const backups = useBackups(slug, site.data?.backupJob);
  const meta = useMeta();
  // The site too: its backup that is running, which Stop backup stops, is read off it.
  const run = useRunJob([['backups', slug], ['site', slug]]);
  const stop = useStopBackup(slug, site.data?.backupJob);
  const qc = useQueryClient();
  const serverNameById = new Map((meta.data?.servers ?? []).map((s) => [s.id, s.name]));
  const [restoreId, setRestoreId] = useState<number | null>(null);
  const [deleteId, setDeleteId] = useState<number | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [fetchFor, setFetchFor] = useState<BackupDto | null>(null);
  const offsiteConfigured = meta.data?.offsiteConfigured ?? false;
  const [editing, setEditing] = useState(false);
  // Resolved from the list rather than held in state: a refetch that drops the row (it was
  // pruned, or deleted in another tab) closes the dialog instead of rendering half of one.
  const deleteTarget = (backups.data ?? []).find((b) => b.id === deleteId);
  /** Roots that are simply "where backups go"; anything else is worth pointing out. */
  const defaultRoots = new Set((meta.data?.backupRoots ?? []).filter((r) => r.isDefault).map((r) => r.root));
  return (
    <div className="space-y-4">
      {site.data && <BackupSettingsSummary site={site.data} meta={meta.data} onEdit={() => setEditing(true)} />}

      <Card
        title="Backups"
        action={
          <span className="flex items-center gap-3">
            {(backups.data ?? []).length > 1 && (
              // Ticking several and deleting them at once is the Backups list's, filtered to this site.
              <Link
                to={`/backups?siteSlug=${encodeURIComponent(slug)}`}
                className="text-xs text-neutral-500 transition-colors hover:text-neutral-900 hover:underline"
              >
                Bulk delete
              </Link>
            )}
            {stop.button}
            <Button
              small
              busy={run.busy('backup')}
              onClick={() =>
                run.mutate(
                  { path: `/api/sites/${slug}/backups`, body: {}, action: 'backup' },
                  { onSuccess: () => void qc.invalidateQueries({ queryKey: ['site', slug] }) },
                )
              }
            >
              Back up now
            </Button>
          </span>
        }
      >
        {!!(run.error || actionError || stop.error) && (
          <div className="mb-3">
            <ErrorNote error={run.error} />
            <ErrorNote error={actionError} />
            <ErrorNote error={stop.error} />
          </div>
        )}
        {site.data?.external && (
          <p className="mb-3 text-xs text-neutral-500">
            {meta.data?.multiServer ? `Kept on ${site.data.external.storageServerName}. ` : ''}
            To restore, download the files and the database, and put them back on the site&apos;s host.
          </p>
        )}
        {(backups.data ?? []).length === 0 ? (
          <EmptyState>No backups yet.</EmptyState>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wide text-neutral-400">
                <th className="pb-2">When</th>
                <th className="pb-2">Type</th>
                <th className="pb-2">Status</th>
                {offsiteConfigured && <th className="pb-2">Remote</th>}
                {site.data?.app === 'wordpress' && <th className="pb-2">WP</th>}
                <th className="pb-2 text-right">Size</th>
                <th className="pb-2" />
              </tr>
            </thead>
            <tbody>
              {(backups.data ?? []).map((b) => (
                <tr key={b.id} className="border-t border-neutral-100">
                  <td className="py-2 pr-3">
                    <span title={formatDate(b.createdAt)}>{timeAgo(b.createdAt)}</span>
                    {b.note && <div className="text-xs text-neutral-500">{b.note}</div>}
                  </td>
                  <td className="py-2 pr-3">
                    <StatusBadge status={b.type} />
                    {site.data && b.serverId !== site.data.serverId && (
                      <div
                        className="mt-0.5 text-[10px] text-neutral-400"
                        // The path, because on a fleet with per-server locations "on s2" is
                        // no longer enough to find the files by hand.
                        title={b.rootPath ? `${b.rootPath}/${b.siteSlug}/…` : undefined}
                      >
                        on {serverNameById.get(b.serverId) ?? `server #${b.serverId}`}
                      </div>
                    )}
                    {b.rootPath && !defaultRoots.has(b.rootPath) && b.serverId === site.data?.serverId && (
                      <div className="mt-0.5 text-[10px] text-neutral-400" title={`${b.rootPath}/${b.siteSlug}/…`}>
                        on a custom location
                      </div>
                    )}
                  </td>
                  <td className="py-2 pr-3">
                    <StatusBadge status={b.status} />
                    {!b.filesPresent && (
                      <div className="mt-0.5 text-[10px] text-neutral-400">remote only</div>
                    )}
                  </td>
                  {offsiteConfigured && (
                    <td className="py-2 pr-3">
                      <OffsiteBadges copies={b.copies} />
                    </td>
                  )}
                  {site.data?.app === 'wordpress' && <td className="py-2 pr-3 text-neutral-600">{b.wpVersion ?? '–'}</td>}
                  <td className="py-2 pr-3 text-right text-neutral-500">{formatBytes(b.sizeBytes)}</td>
                  <td className="py-2 text-right">
                    <BackupActions
                      backup={b}
                      canRestore={site.data?.kind !== 'external'}
                      busy={(action) => run.busy(`${action}:${b.id}`)}
                      onRestore={() => setRestoreId(b.id)}
                      onFetch={() => setFetchFor(b)}
                      onDelete={() => setDeleteId(b.id)}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      {restoreId !== null && (
        <RestoreBackupDialog
          hasDatabase={(backups.data ?? []).find((b) => b.id === restoreId)?.hasDatabase ?? true}
          onConfirm={() => run.mutate({ path: `/api/backups/${restoreId}/restore`, body: {}, action: `restore:${restoreId}` })}
          onClose={() => setRestoreId(null)}
        />
      )}
      {deleteTarget && (
        <DeleteBackupDialog
          backup={deleteTarget}
          onClose={() => setDeleteId(null)}
          onDone={() => qc.invalidateQueries({ queryKey: ['backups', slug] })}
          onError={setActionError}
        />
      )}
      {fetchFor && (
        <FetchBackDialog
          backup={fetchFor}
          onClose={() => setFetchFor(null)}
          onConfirm={(destinationId) => {
            setActionError(null);
            run.mutate({ path: `/api/backups/${fetchFor.id}/fetch`, body: { destinationId }, action: `fetch:${fetchFor.id}` });
            setFetchFor(null);
          }}
        />
      )}
      {editing && site.data && <SiteBackupSettings slug={slug} title={site.data.title} onClose={() => setEditing(false)} />}
    </div>
  );
}

// --------------------------------------------------------------- Settings

function SettingsTab({ slug }: { slug: string }) {
  const site = useSite(slug);
  const meta = useMeta();
  const run = useRunJob([['site', slug]]);
  const navigate = useNavigate();
  const [phpVersion, setPhpVersion] = useState<string | null>(null);
  const [domainsText, setDomainsText] = useState<string | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [finalBackup, setFinalBackup] = useState(true);
  const [deleteBackups, setDeleteBackups] = useState(false);
  const deleted = run.job?.type === 'site.delete' && run.job.status === 'succeeded';
  useEffect(() => {
    if (deleted) void navigate('/sites');
  }, [deleted, navigate]);
  const s = site.data;
  if (!s) return <Spinner />;

  const effPhp = phpVersion ?? s.phpVersion;
  const effDomains = domainsText ?? s.domains.filter((d) => d !== s.devHostname).join(' ');
  // A PHP site's own cards come in its order: PHP version, Web root, Cron, Limits, Redis,
  // Domains, Run a command, Danger zone.
  const php = s.app === 'php';
  const dangerZone = (
    <>
      <Card title="Danger zone">
        <div className="flex items-center justify-between">
          <div className="text-sm text-neutral-600">
            Deleting removes the container{s.hasDatabase ? ', database' : ''} and files{finalBackup ? ' (after a final backup)' : ''}
            {deleteBackups ? (finalBackup ? ', and every other backup' : ', and every backup') : ''}.
          </div>
          <Button variant="danger" busy={run.busy('delete')} onClick={() => setDeleteOpen(true)}>
            Delete site
          </Button>
        </div>
      </Card>

      {deleteOpen && (
        <ConfirmDialog
          title={`Delete ${s.slug}`}
          message={
            <>
              This permanently deletes the site <b>{s.title}</b> — container{s.hasDatabase ? ', database' : ''} and files.
            </>
          }
          confirmWord={s.slug}
          confirmLabel="Delete site"
          onConfirm={() =>
            run.mutate({
              path: `/api/sites/${slug}?finalBackup=${finalBackup}&deleteBackups=${deleteBackups}`,
              method: 'DELETE',
              action: 'delete',
            })
          }
          onClose={() => setDeleteOpen(false)}
        >
          <div className="space-y-3">
            <Toggle checked={finalBackup} onChange={setFinalBackup} label="Take a final backup first (kept until you delete it)" />
            <DeleteBackupsToggle
              slug={slug}
              checked={deleteBackups}
              onChange={setDeleteBackups}
              finalBackup={finalBackup}
            />
          </div>
        </ConfirmDialog>
      )}
    </>
  );

  // A container app's own cards: its image, routes, environment, mounts and how it runs.
  if (s.container) {
    return (
      <div className="space-y-4">
        <AppImageSettings site={s} />
        <DeployHookCard site={s} />
        <RoutesCard site={s} />
        <EnvCard site={s} />
        <MountsCard site={s} />
        <HealthCard site={s} />
        <RunsCard site={s} />
        <SiteLimitsCard site={s} />
        <RunCommandCard slug={slug} running={s.containerState === 'running'} placeholder="ls -la /data" hint="Runs in the app's container as its user. The output is in the job console." />
        {dangerZone}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <Card title="PHP version">
        <div className="flex items-end gap-2">
          <Field label="Version" width="sm">
            <select className={inputClass} value={effPhp} onChange={(e) => setPhpVersion(e.target.value)}>
              {(meta.data?.phpVersions ?? [s.phpVersion]).map((v) => (
                <option key={v} value={v}>PHP {v}</option>
              ))}
            </select>
          </Field>
          <Button
            disabled={effPhp === s.phpVersion || run.isPending}
            busy={run.busy('php')}
            onClick={() =>
              run.mutate({ path: `/api/sites/${slug}/php`, method: 'PUT', body: { phpVersion: effPhp }, action: 'php' })
            }
          >
            Switch
          </Button>
        </div>
        <p className="mt-2 text-xs text-neutral-500">
          The container is recreated with the new PHP image. Rolls back if the site stops responding.
        </p>
        {run.variables?.action === 'php' && <ErrorNote error={run.error} />}
      </Card>

      {php && <WebRootCard site={s} />}
      {php && <CronCard slug={slug} />}
      {php && <SiteLimitsCard site={s} />}
      {php && <SiteCachingCard site={s} />}

      <Card title="Domains">
        <Field label="Domains (first = primary)" hint="The dev hostname is managed automatically." width="lg">
          <input className={inputClass} value={effDomains} onChange={(e) => setDomainsText(e.target.value)} />
        </Field>
        <div className="mt-3 flex items-center gap-3">
          <Button
            disabled={run.isPending || effDomains.trim().length === 0}
            busy={run.busy('domains')}
            onClick={() =>
              run.mutate({
                path: `/api/sites/${slug}/domains`,
                method: 'PUT',
                body: { domains: effDomains.split(/[\s,]+/).map((d) => d.trim()).filter(Boolean) },
                action: 'domains',
              })
            }
          >
            Update domains
          </Button>
          {!php && (
            <span className="measure text-xs text-amber-700">
              Changing the primary domain rewrites URLs in the database. Take a backup first.
            </span>
          )}
        </div>
      </Card>

      {run.variables?.action !== 'php' && <ErrorNote error={run.error} />}

      {php ? <RunCommandCard slug={slug} running={s.containerState === 'running'} /> : <SiteCachingCard site={s} />}
      {!php && <SiteLimitsCard site={s} />}

      {dangerZone}
    </div>
  );
}

/**
 * The delete dialog's second switch: the backups the site already has go too. Off by default -
 * a site's backups outliving it is the safe way round. With a final backup, that one stays, and
 * is the one backup the site leaves behind. Counted from the site's Backups tab, which lists up
 * to 200; not offered at all to a site that has none.
 */
function DeleteBackupsToggle({
  slug,
  checked,
  onChange,
  finalBackup,
}: {
  slug: string;
  checked: boolean;
  onChange: (on: boolean) => void;
  finalBackup: boolean;
}) {
  const backups = useBackups(slug);
  const items = backups.data ?? [];
  if (backups.data && items.length === 0) return null;
  const n = items.length;
  const remote = items.filter((b) => b.copies.some((c) => c.status === 'complete')).length;
  const label =
    n === 0
      ? 'Delete its existing backups too'
      : `Delete its ${n}${n >= 200 ? '+' : ''} existing backup${n === 1 ? '' : 's'} too${remote > 0 ? ', remote copies included' : ''}`;
  return (
    <div className="space-y-1.5">
      <Toggle checked={checked} onChange={onChange} label={label} />
      {checked && (
        <p className={`ml-11 text-xs ${finalBackup ? 'text-neutral-500' : 'font-medium text-red-700'}`}>
          {finalBackup
            ? 'The final backup is kept: it is the one backup the site leaves behind.'
            : 'Nothing of the site is left afterwards — no files, no database, no backup.'}
        </p>
      )}
    </div>
  );
}

