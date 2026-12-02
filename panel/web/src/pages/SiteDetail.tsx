// @docs backups/offsite, backups/overview, get-started/first-site, sites/container, sites/domains, sites/move, sites/overview, sites/php, sites/settings, sites/visitors, sites/wordpress
import { useEffect, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import {
  useBackups,
  useMeta,
  useRunJob,
  useSchedules,
  useServers,
  useSite,
  useSiteHistory,
  useSiteTraffic,
} from '../api/hooks';
import type { BackupDto, MetaDto, SiteDetail as SiteDetailDto } from '../../../shared/types';
import { EXPIRING_BACKUP_TYPES, type BackupType } from '../../../shared/schemas';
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
import {
  BackupActions,
  DeleteBackupDialog,
  FetchBackDialog,
  OffsiteBadges,
  RestoreBackupDialog,
} from '../components/backups/BackupParts';
import { describeCron } from '../../../shared/cron';
import { KeepDaysSetting } from '../components/backups/KeepDays';
import { BackupCountSetting, BackupScheduleSetting } from '../components/backups/SiteBackupSettings';
import { BackupBeforeUpdatesSetting } from '../components/backups/BackupBeforeUpdates';
import { WpAdminLoginButton } from '../components/WpAdminLoginButton';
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

/** A site hosted elsewhere has no container, files or traffic log here: what WPL7 Connect reaches. */
const EXTERNAL_TABS = SITE_TABS.filter((t) => ['overview', 'backups', 'wordpress', 'settings'].includes(t.id));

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

export function SiteDetail() {
  const { slug = '' } = useParams();
  const site = useSite(slug);
  const creation = useSiteCreation(slug, site.data);
  const tabs =
    site.data?.kind === 'external' ? EXTERNAL_TABS : site.data?.app === 'php' ? PHP_TABS : site.data?.app === 'container' ? CONTAINER_TABS : SITE_TABS;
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
  const finalize = useRunJob([['site', slug]]);
  const qc = useQueryClient();
  const [mailBusy, setMailBusy] = useState(false);
  const [mailError, setMailError] = useState<unknown>(null);
  const [goLiveOpen, setGoLiveOpen] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);
  const s = site.data;
  if (!s) return <Spinner />;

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
                onClick={() => run.mutate({ path: `/api/sites/${slug}/${health.action!.path}`, action: 'health' })}
              >
                {health.action.label}
              </Button>
            </div>
          )}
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
      {cleanup && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
          <div className="font-medium">Move cleanup pending</div>
          <p className="mt-1">
            A frozen copy from the last move is still on <b>{cleanup.sourceServerName}</b>
            {cleanup.hostsPending.length > 0 ? (
              <>
                {' '}— removed once {cleanup.hostsPending.join(', ')} point
                {cleanup.hostsPending.length === 1 ? 's' : ''} at <code>{cleanup.targetIp}</code> (checked daily).
              </>
            ) : (
              <> — finalize to remove it.</>
            )}
          </p>
          <div className="mt-2 flex items-center gap-3">
            <Button
              small
              busy={finalize.active}
              onClick={() => finalize.mutate({ path: `/api/sites/${slug}/move/finalize` })}
            >
              Finalize now
            </Button>
            <span className="text-xs">since {timeAgo(cleanup.since)}</span>
          </div>
          {finalize.error && (
            <div className="mt-2">
              <ErrorNote error={finalize.error} />
            </div>
          )}
        </div>
      )}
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
                <span className="block text-xs text-neutral-500">Unticks Discourage search engines in WordPress.</span>
              </span>
            }
          />
        )}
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
  const traffic = useSiteTraffic(slug, days);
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
          {t.topReferrers.length === 0 ? (
            <EmptyState>No referrals recorded.</EmptyState>
          ) : (
            <TrafficList rows={t.topReferrers.map((r) => ({ key: r.referrer, label: r.referrer, views: r.views }))} />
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
                }))}
              />
              <p className="mt-2 text-xs text-neutral-400">Requests, not visitors.</p>
            </>
          )}
        </Card>
      </div>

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
                    <td className="py-2 pl-2 text-right">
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

      <p className="text-xs text-neutral-500">
        Visitors are counted from a one-way hash of address and browser, under a key discarded every night. Addresses
        themselves are kept only as Settings → Monitoring → Visitor statistics says - and a blocked address for as long as it is
        blocked, and 30 days after.
      </p>
      {blocking && <BlockDialog address={blocking} siteSlug={slug} onClose={() => setBlocking(null)} />}
    </div>
  );
}

/**
 * The backup schedule as a lower-case clause that reads inside a sentence: "Runs at 03:00,
 * every day". Falls back to the raw expression for a pattern the describer cannot read,
 * which is still more use than a word that might be wrong.
 */
function cronSentence(expr: string | undefined): string {
  if (!expr) return 'on the configured schedule';
  const described = describeCron(expr);
  if (!described) return `on the schedule \`${expr}\``;
  return described.replace(/\.$/, '').replace(/^./, (c) => c.toLowerCase());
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

/** Shared "label + count + share" list, with the bar carrying the proportion. */
function TrafficList({
  rows,
}: {
  rows: { key: string; label: string; views: number; hint?: string; href?: string }[];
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
            <span className="relative truncate text-neutral-800" title={r.hint ?? r.label}>
              {r.label}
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
  const backups = useBackups(slug);
  const site = useSite(slug);
  const meta = useMeta();
  const run = useRunJob([['backups', slug]]);
  const qc = useQueryClient();
  const serverNameById = new Map((meta.data?.servers ?? []).map((s) => [s.id, s.name]));
  const [restoreId, setRestoreId] = useState<number | null>(null);
  const [deleteId, setDeleteId] = useState<number | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [fetchFor, setFetchFor] = useState<BackupDto | null>(null);
  const scheduled = site.data?.backupsEnabled ?? true;
  const offsite = site.data?.offsiteEnabled ?? true;
  const offsiteConfigured = meta.data?.offsiteConfigured ?? false;
  // Scheduled backups come from the periodic run, and from backup schedules of the operator's own.
  // With this site out of the run, only a schedule that names it takes it (resolveSites in
  // jobs/actions.ts): the copied kinds name scheduled ones only then.
  const schedules = useSchedules({ live: false });
  const takesScheduled =
    scheduled ||
    (schedules.data ?? []).some((s) => s.kind === 'custom' && s.action === 'backup' && s.enabled && s.target?.kind === 'sites' && s.target.slugs.includes(slug));
  // Resolved from the list rather than held in state: a refetch that drops the row (it was
  // pruned, or deleted in another tab) closes the dialog instead of rendering half of one.
  const deleteTarget = (backups.data ?? []).find((b) => b.id === deleteId);
  /** Roots that are simply "where backups go"; anything else is worth pointing out. */
  const defaultRoots = new Set((meta.data?.backupRoots ?? []).filter((r) => r.isDefault).map((r) => r.root));
  // Described, not assumed: the schedule is an operator-editable cron expression, so this
  // page has no business calling it "nightly" - it may well be hourly or once a week.
  const schedule = cronSentence(site.data?.backupCron ?? meta.data?.backupCron);
  // This site's count on the server, its own or Settings': 0 = its backups leave once copied. And
  // the copies' count, its own, Settings', or the server's where neither says (services/backupPolicy.ts).
  const serverCount = site.data?.backupRetention ?? meta.data?.backupRetention ?? 10;
  const remoteCount = site.data?.remoteBackupRetention ?? meta.data?.remoteBackupRetention ?? serverCount;
  const savedSite = (detail: SiteDetailDto) => {
    qc.setQueryData(['site', slug], detail);
    void qc.invalidateQueries({ queryKey: ['sites'] });
  };

  return (
    <div className="space-y-4">
      <Card title="Backup settings">
        <div className="space-y-3">
          {site.data && (
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <BackupScheduleSetting site={site.data} meta={meta.data} onSaved={savedSite} onError={setActionError} />
              </div>
              <span className="max-w-xl text-xs text-neutral-500">
                {scheduled && meta.data?.backupsPaused ? (
                  // Paused for the whole panel on the Schedules page: this site's schedule is on,
                  // but saying "Runs at 03:00" would promise a backup that is not coming.
                  <span className="text-amber-800">
                    Scheduled backups are <b>paused</b> for every site.{' '}
                    <Link className="underline" to="/jobs/schedules#schedule-backups">
                      Resume them on the Schedules page
                    </Link>
                    .
                  </span>
                ) : scheduled && site.data.backupCron ? (
                  <>
                    Runs <b>{schedule}</b>.
                  </>
                ) : scheduled ? (
                  <>
                    Runs <b>{schedule}</b>, as{' '}
                    <Link className="underline" to="/settings?tab=backups">
                      Settings
                    </Link>{' '}
                    says.
                  </>
                ) : takesScheduled ? (
                  // Off, but a backup schedule of the operator's own names it (resolveSites takes a
                  // named list as written): those runs still come.
                  <>
                    Off here. A{' '}
                    <Link className="underline" to="/jobs/schedules">
                      backup schedule
                    </Link>{' '}
                    that names this site still backs it up.
                  </>
                ) : (
                  <>
                    No scheduled backups. <b>Back up now</b> and the safety copies taken before a restore, move or
                    deletion still work.
                  </>
                )}
              </span>
            </div>
          )}
          {site.data && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-neutral-100 pt-3">
              <BackupCountSetting site={site.data} meta={meta.data} where="server" onSaved={savedSite} onError={setActionError} />
              <span className="max-w-xl text-xs text-neutral-500">
                {serverCount === 0 ? 'Its backups leave this server once copied.' : 'Older scheduled backups are removed from this server.'}
              </span>
            </div>
          )}
          {site.data && offsiteConfigured && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-neutral-100 pt-3">
              <BackupCountSetting site={site.data} meta={meta.data} where="remote" onSaved={savedSite} onError={setActionError} />
              <span className="max-w-xl text-xs text-neutral-500">
                {offsite ? (
                  <CopiedKinds meta={meta.data} takesScheduled={takesScheduled} leaves={serverCount === 0} />
                ) : (
                  <>
                    Not copied: its backups stay on this server. Copies made before are kept:{' '}
                    {remoteCount === 0 ? 'every one' : `the newest ${remoteCount}`}.
                  </>
                )}
              </span>
            </div>
          )}
          {site.data && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-neutral-100 pt-3">
              <KeepDaysSetting
                slug={slug}
                value={site.data.backupKeepDays}
                fallback={meta.data?.backupKeepDays ?? 0}
                onSaved={(detail) => {
                  qc.setQueryData(['site', slug], detail);
                  void qc.invalidateQueries({ queryKey: ['sites'] });
                }}
                onError={setActionError}
              />
              <span className="max-w-xl text-xs text-neutral-500">
                Also the ones taken at a move or an import, but never the site&apos;s newest backup.
                {/* Not copied by default: their copies are only worth a word where a destination makes them. */}
                {offsiteConfigured && offsite && (meta.data?.offsiteCopyTypes ?? []).some((t) => DAY_KEPT_KINDS.has(t)) && (
                  <>
                    {' '}
                    {/* Settings' remote days left empty: the copies go with their backups, by this row's days. */}
                    {meta.data?.remoteBackupKeepDays === null && meta.data.offsiteRetention === 'panel' ? (
                      'Their remote copies go with them.'
                    ) : (
                      <>
                        Their remote copies are kept <KeptAs meta={meta.data} />.
                      </>
                    )}
                  </>
                )}
              </span>
            </div>
          )}
          {site.data && site.data.app !== 'php' && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-neutral-100 pt-3">
              <BackupBeforeUpdatesSetting
                slug={slug}
                value={site.data.backupBeforeUpdates}
                fallback={meta.data?.backupBeforeUpdates ?? 'ask'}
                onSaved={(detail) => {
                  qc.setQueryData(['site', slug], detail);
                  void qc.invalidateQueries({ queryKey: ['sites'] });
                }}
                onError={setActionError}
              />
              <span className="max-w-xl text-xs text-neutral-500">
                {site.data.app === 'container' ? 'Before a deploy.' : 'Before a plugin, theme or WordPress update. Schedules use their own switch.'}
              </span>
            </div>
          )}
        </div>
      </Card>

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
            <Button
              small
              busy={run.busy('backup')}
              onClick={() => run.mutate({ path: `/api/sites/${slug}/backups`, body: {}, action: 'backup' })}
            >
              Back up now
            </Button>
          </span>
        }
      >
        {!!(run.error || actionError) && (
          <div className="mb-3">
            <ErrorNote error={run.error} />
            <ErrorNote error={actionError} />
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
  // A PHP site's own cards come in its order: PHP version, Web root, Cron, Container limits, Redis,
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

/** The words a sentence names backup kinds with. The panel's own snapshots are no site's. */
const KIND_WORDS: Partial<Record<BackupType, string>> = {
  scheduled: 'scheduled',
  manual: 'manual',
  final: 'final',
  pre_update: 'pre-update',
  pre_restore: 'pre-restore',
  move: 'move',
  import: 'import',
};

/** The kinds the days on a site's Backups tab delete. */
const DAY_KEPT_KINDS: ReadonlySet<BackupType> = new Set(EXPIRING_BACKUP_TYPES);

/** Who says how long the remote copies stay: Settings, the providers that manage their own, or both. */
function KeptAs({ meta }: { meta: MetaDto | undefined }) {
  const settings = (
    <Link className="underline" to="/settings?tab=backups">
      Settings
    </Link>
  );
  if (meta?.offsiteRetention === 'provider') return <>as each provider&apos;s rules decide</>;
  if (meta?.offsiteRetention === 'mixed') return <>as {settings} says, or a provider&apos;s rules where it manages retention</>;
  return <>as {settings} says</>;
}

/**
 * Which of a site's backups the remote destinations copy, and what becomes of them here: they stay,
 * or - the site keeps none on the server - leave once copied (`leaves`). The other kinds are not
 * copied, and stay either way. `takesScheduled`: the site gets scheduled backups, on its schedule or
 * a backup schedule that names it; without them, they go unnamed.
 */
function CopiedKinds({ meta, takesScheduled, leaves }: { meta: MetaDto | undefined; takesScheduled: boolean; leaves: boolean }) {
  const copiedKinds = meta?.offsiteCopyTypes ?? [];
  if (copiedKinds.length === 0) return <>No remote destination is copying backups now.</>;
  const words = copiedKinds.filter((t) => takesScheduled || t !== 'scheduled').flatMap((t) => (KIND_WORDS[t] ? [KIND_WORDS[t]!] : []));
  if (words.length === 0) return <>This site takes none of the kinds of backup the remote destinations copy.</>;
  const list = words.length === 1 ? words[0]! : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
  const kinds = list.charAt(0).toUpperCase() + list.slice(1);
  const destinations = (
    <Link className="underline" to="/backups/storage">
      remote destinations
    </Link>
  );
  const provider = meta?.offsiteRetention === 'provider';
  const kept = provider
    ? " Each provider's rules decide how long they stay there."
    : meta?.offsiteRetention === 'mixed'
      ? ' Where a provider manages retention, its rules decide how long they stay there.'
      : '';
  if (!leaves) {
    return (
      <>
        {kinds} backups are copied to the {destinations}.{kept}
      </>
    );
  }
  // A site's newest leaves only once a destination the panel prunes holds it (OffsiteService.mayLeaveServer).
  return (
    <>
      {kinds} backups are copied to the {destinations}, then leave this server{provider ? ', all but the newest' : ''}.
      {meta?.offsiteRetention === 'mixed' && ' The newest stays while only provider-managed destinations hold it.'}
      {kept}
    </>
  );
}
