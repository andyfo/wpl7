// @docs get-started/quick-start, panel/settings, sites/ftp-sftp, sites/settings, sites/visitors
import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import { useMeta } from '../api/hooks';
import { Button, Card, ErrorNote, Field, inputClass, Tabs, Toggle, useTabParam } from '../components/ui';
import { KEEP_CHOICES, keepLabel } from '../components/SiteCaching';
import { CronField } from '../components/CronField';
import { LocaleSelect } from '../components/LocaleSelect';
import { UpdatesCard } from '../components/UpdatesCard';
import { DnsTab } from '../components/settings/DnsTab';
import { cronPatternError } from '../lib/cron';
import { describeCron } from '../../../shared/cron';
import { MalwareScanSettingsCard, TrustedProxiesCard, trustedProxiesProblem } from '../components/security/SettingsCards';
import type { ScanOnFinding, TrustedProxiesSetting } from '../../../shared/security';
import {
  backupBeforeUpdatesValues,
  MAX_BACKUP_KEEP_DAYS,
  MAX_BACKUP_RETENTION,
  MAX_REMOTE_BACKUP_RETENTION,
  MIN_PIDS_CAP,
  SITE_LIMIT_RANGES,
  siteLimitProblem,
  type BackupBeforeUpdates,
} from '../../../shared/schemas';
import { BACKUP_BEFORE_UPDATES_LABELS } from '../components/wp/BulkRunOptions';
import type { MetaDto, OwnBackupSettingsDto, SiteLimits } from '../../../shared/types';

interface PanelSettings {
  backupCron: string;
  /** Scheduled backups kept on the server per site, and the panel's; 0 = none, a backup leaves once copied. */
  backupRetention: number;
  /** Days the backups taken before an update or a restore, at a move or on import are kept; 0 = never deleted. */
  backupKeepDays: number;
  /** The remote copies' retention; null = as on the server. */
  remoteBackupRetention: number | null;
  remoteBackupKeepDays: number | null;
  backupBeforeUpdates: BackupBeforeUpdates;
  monitorUptimeIntervalSec: number;
  monitorStatsIntervalSec: number;
  monitorDuIntervalMin: number;
  defaultPhpVersion: string;
  defaultLocale: string;
  defaultAdminEmail: string;
  phpVersions: string[];
  defaultServerId: number;
  mailRetentionDays: number;
  trafficRetentionDays: number;
  trafficIpRetentionDays: number;
  trafficStoreIps: boolean;
  mailAlertPerSitePerHour: number;
  mailSuspendPerSitePerHour: number;
  alertEmail: string;
  alertsSiteDown: boolean;
  alertsVulnerabilities: boolean;
  alertsBackups: boolean;
  alertsConnector: boolean;
  alertsDeployFailed: boolean;
  domainLookups: boolean;
  siteCpuLimit: number;
  siteMemoryLimitMb: number;
  sitePidsLimit: number;
  sitePageCache: boolean;
  sitePageCacheSeconds: number;
  wpScanIntervalHours: number;
  vulnerabilityFeed: boolean;
  ftpEnabled: boolean;
  ftpSftpPort: number;
  ftpOfferFtps: boolean;
  ftpPort: number;
  ftpPassivePortStart: number;
  ftpPassivePortEnd: number;
  securityTrustedProxies: TrustedProxiesSetting;
  adminerEnabled: boolean;
  scanEnabled: boolean;
  scanSignatures: boolean;
  scanIntervalHours: number;
  scanOnFinding: ScanOnFinding;
  scanMemoryMb: number;
  scanTimeoutMin: number;
  scanQuarantineKeepDays: number;
}

const TABS = [
  { id: 'sites', label: 'Sites' },
  { id: 'backups', label: 'Backups' },
  { id: 'security', label: 'Security' },
  { id: 'mail', label: 'Mail' },
  { id: 'dns', label: 'DNS' },
  { id: 'monitoring', label: 'Monitoring' },
  { id: 'updates', label: 'Updates' },
] as const;
type TabId = (typeof TABS)[number]['id'];

/**
 * The tab each card is on. A link to a card - /settings#limits from the Schedules page, the
 * sidebar's /settings#updates - opens its tab, and lands on it.
 */
const CARD_TAB: Record<string, TabId> = {
  defaults: 'sites',
  limits: 'sites',
  ftp: 'sites',
  backups: 'backups',
  'before-updates': 'backups',
  wordpress: 'security',
  security: 'security',
  proxies: 'security',
  adminer: 'security',
  mail: 'mail',
  cloudflare: 'dns',
  wildcard: 'dns',
  monitoring: 'monitoring',
  alerts: 'monitoring',
  statistics: 'monitoring',
  updates: 'updates',
};

/** The tab each setting is changed on: what says which tabs hold changes not saved yet. */
const SETTING_TAB: Record<keyof PanelSettings, TabId> = {
  defaultPhpVersion: 'sites',
  defaultLocale: 'sites',
  defaultAdminEmail: 'sites',
  phpVersions: 'sites',
  defaultServerId: 'sites',
  siteCpuLimit: 'sites',
  siteMemoryLimitMb: 'sites',
  sitePidsLimit: 'sites',
  sitePageCache: 'sites',
  sitePageCacheSeconds: 'sites',
  ftpEnabled: 'sites',
  ftpSftpPort: 'sites',
  ftpOfferFtps: 'sites',
  ftpPort: 'sites',
  ftpPassivePortStart: 'sites',
  ftpPassivePortEnd: 'sites',
  backupCron: 'backups',
  backupRetention: 'backups',
  backupKeepDays: 'backups',
  remoteBackupRetention: 'backups',
  remoteBackupKeepDays: 'backups',
  backupBeforeUpdates: 'backups',
  wpScanIntervalHours: 'security',
  vulnerabilityFeed: 'security',
  securityTrustedProxies: 'security',
  scanEnabled: 'security',
  adminerEnabled: 'security',
  scanSignatures: 'security',
  scanIntervalHours: 'security',
  scanOnFinding: 'security',
  scanMemoryMb: 'security',
  scanTimeoutMin: 'security',
  scanQuarantineKeepDays: 'security',
  mailRetentionDays: 'mail',
  mailAlertPerSitePerHour: 'mail',
  mailSuspendPerSitePerHour: 'mail',
  alertEmail: 'monitoring',
  alertsSiteDown: 'monitoring',
  alertsVulnerabilities: 'monitoring',
  alertsBackups: 'monitoring',
  alertsConnector: 'monitoring',
  alertsDeployFailed: 'monitoring',
  domainLookups: 'monitoring',
  monitorUptimeIntervalSec: 'monitoring',
  monitorStatsIntervalSec: 'monitoring',
  monitorDuIntervalMin: 'monitoring',
  trafficRetentionDays: 'monitoring',
  trafficIpRetentionDays: 'monitoring',
  trafficStoreIps: 'monitoring',
};

type SetSetting = <K extends keyof PanelSettings>(key: K, value: PanelSettings[K]) => void;

interface TabProps {
  s: PanelSettings;
  set: SetSetting;
  meta: MetaDto | undefined;
  /** The sites that keep their backups for a time of their own. */
  ownBackupKeepDays: { slug: string; days: number }[];
  /** The sites with a backup schedule or counts of their own. */
  ownBackupSettings: OwnBackupSettings[];
  /** The sites that decide for themselves whether an update backs them up first. */
  ownBackupBeforeUpdates: { slug: string; value: BackupBeforeUpdates }[];
  /** The sites with container limits of their own: null where one follows Settings. */
  ownSiteLimits: OwnSiteLimits[];
  /**
   * Whether Settings -> Backups shows the remote copies' column: with a destination, while the saved
   * count keeps none on the server, and while a remote value typed in waits to be saved - one the
   * page cannot show would be saved unseen.
   */
  backupsRemoteColumn: boolean;
}

type OwnSiteLimits = { slug: string } & SiteLimits<number | null>;
type OwnBackupSettings = OwnBackupSettingsDto;

/** What GET /api/settings says beside the settings: the sites that differ from them. */
interface OwnSettings {
  ownBackupKeepDays: { slug: string; days: number }[];
  ownBackupSettings: OwnBackupSettings[];
  ownBackupBeforeUpdates: { slug: string; value: BackupBeforeUpdates }[];
  ownSiteLimits: OwnSiteLimits[];
}

export function Settings() {
  const qc = useQueryClient();
  const meta = useMeta();
  const settings = useQuery({
    queryKey: ['settings'],
    queryFn: () => api<{ settings: PanelSettings }>('/api/settings').then((r) => r.settings),
  });
  // Its own key: ['settings'] holds the settings alone wherever a page reads them.
  const own = useQuery({
    queryKey: ['settings', 'own'],
    queryFn: () => api<OwnSettings>('/api/settings'),
  });
  // The page's, not a tab's: a change not saved yet outlives a look at another tab, and the
  // one Save takes the changes on every tab.
  const [patch, setPatch] = useState<Partial<PanelSettings>>({});
  const [saveError, setSaveError] = useState<unknown>(null);
  // What the last save did; the save queued jobs that bring existing sites to new container limits.
  const [saved, setSaved] = useState<{ applying: boolean } | null>(null);
  const [saving, setSaving] = useState(false);

  const location = useLocation();
  const [tab, setTab] = useTabParam(TABS, CARD_TAB[location.hash.slice(1)]);

  // Links land on a card. The cards only exist once the settings have loaded, which is later
  // than the browser looks for the anchor.
  const scrolledTo = useRef<string | null>(null);
  const loaded = settings.data !== undefined;
  useEffect(() => {
    if (!loaded || !location.hash || scrolledTo.current === location.hash) return;
    let id = location.hash.slice(1);
    try {
      id = decodeURIComponent(id);
    } catch {
      // A malformed escape in a hand-typed URL: look for it as written.
    }
    const el = document.getElementById(id);
    if (!el) return;
    scrolledTo.current = location.hash;
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [loaded, location.hash, tab]);

  // "Saved." is a moment, not a state; the jobs link stays long enough to be followed.
  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(null), saved.applying ? 15_000 : 5_000);
    return () => clearTimeout(timer);
  }, [saved]);

  if (!settings.data) {
    return (
      <div className="space-y-6">
        <h1 className="page-title">Settings</h1>
        <ErrorNote error={settings.error} />
      </div>
    );
  }
  const stored = settings.data;
  const s = { ...stored, ...patch };
  // A value put back to what is saved is no change: the bar goes when nothing differs.
  const set: SetSetting = (key, value) => {
    setSaved(null);
    setPatch((p) => {
      const next = { ...p, [key]: value };
      if (JSON.stringify(value) === JSON.stringify(stored[key])) delete next[key];
      return next;
    });
  };
  // The panel would reject it anyway; refusing here keeps the rest of the form saveable.
  const cronProblem = cronPatternError(s.backupCron, meta.data?.timezone);
  const proxiesProblem = s.securityTrustedProxies ? trustedProxiesProblem(s.securityTrustedProxies) : null;
  const limitsProblem =
    siteLimitProblem('cpuLimit', 'CPU cores per site', s.siteCpuLimit) ??
    siteLimitProblem('memoryLimitMb', 'Memory per site (MB)', s.siteMemoryLimitMb) ??
    siteLimitProblem('pidsLimit', 'Processes per site', s.sitePidsLimit);
  const retentionProblem = backupRetentionProblem(s, patch, meta.data?.offsiteConfigured ?? false);
  const backupsRemoteColumn =
    (meta.data?.offsiteConfigured ?? false) || stored.backupRetention === 0 || 'remoteBackupRetention' in patch || 'remoteBackupKeepDays' in patch;
  const dirtyTabs = new Set(Object.keys(patch).map((key) => SETTING_TAB[key as keyof PanelSettings]));
  const dirty = dirtyTabs.size > 0;
  const canSave = dirty && cronProblem === null && proxiesProblem === null && limitsProblem === null && retentionProblem === null && !saving;

  const save = async () => {
    setSaveError(null);
    setSaved(null);
    setSaving(true);
    try {
      const res = await api<{ jobs: unknown[] }>('/api/settings', { method: 'PUT', body: patch });
      await qc.invalidateQueries({ queryKey: ['settings'] });
      // Other pages read the site defaults and the backup schedule from meta: the New Site
      // wizard opened next has to start from what was just saved.
      void qc.invalidateQueries({ queryKey: ['meta'] });
      setPatch({});
      setSaved({ applying: res.jobs.length > 0 });
    } catch (err) {
      setSaveError(err);
    } finally {
      setSaving(false);
    }
  };

  const props: TabProps = {
    s,
    set,
    meta: meta.data,
    ownBackupKeepDays: own.data?.ownBackupKeepDays ?? [],
    ownBackupSettings: own.data?.ownBackupSettings ?? [],
    ownBackupBeforeUpdates: own.data?.ownBackupBeforeUpdates ?? [],
    ownSiteLimits: own.data?.ownSiteLimits ?? [],
    backupsRemoteColumn,
  };
  const formTab = tab !== 'dns' && tab !== 'updates';

  return (
    <div className="space-y-6">
      <h1 className="page-title">Settings</h1>

      <Tabs
        tabs={TABS.map((t) => ({
          id: t.id,
          label: dirtyTabs.has(t.id) ? (
            <>
              {t.label}
              <span className="ml-1.5 inline-block h-1.5 w-1.5 rounded-full bg-amber-500 align-middle" title="Changes not saved yet" />
            </>
          ) : (
            t.label
          ),
        }))}
        active={tab}
        onChange={setTab}
      />

      {formTab && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (canSave) void save();
          }}
        >
          {/* Half-width cards that pair up on a wide screen and stack on a narrow one. */}
          <div className="grid gap-6 xl:grid-cols-2">
            {tab === 'sites' && <SitesTab {...props} />}
            {tab === 'backups' && <BackupsTab {...props} />}
            {tab === 'security' && <SecurityTab {...props} />}
            {tab === 'mail' && <MailTab {...props} />}
            {tab === 'monitoring' && <MonitoringTab {...props} />}
          </div>
        </form>
      )}
      {tab === 'dns' && <DnsTab />}
      {/* Update is an action, not a setting to save, and /settings#updates has to land on it. */}
      {tab === 'updates' && (
        <div id="updates">
          <UpdatesCard />
        </div>
      )}

      {(dirty || saved || saveError !== null) && (
        <div className="sticky bottom-4 z-10 flex flex-wrap items-center justify-end gap-3 rounded-xl border border-neutral-200 bg-surface p-3 shadow-lg">
          <span className="mr-auto text-sm text-neutral-600">
            {dirty ? (
              <>Changes not saved yet: {listOf([...dirtyTabs].map((id) => TABS.find((t) => t.id === id)!.label))}.</>
            ) : saved ? (
              <span className="text-emerald-700">
                Saved.
                {saved.applying && (
                  <>
                    {' '}
                    Applying the new limits —{' '}
                    <Link to="/jobs" className="underline">
                      see Jobs
                    </Link>
                    .
                  </>
                )}
              </span>
            ) : null}
          </span>
          {cronProblem && <span className="text-sm text-red-700">Fix the backup schedule first.</span>}
          {proxiesProblem && <span className="text-sm text-red-700">Fix the trusted proxies first.</span>}
          {limitsProblem && <span className="text-sm text-red-700">{limitsProblem}</span>}
          {retentionProblem && <span className="text-sm text-red-700">{retentionProblem}</span>}
          <ErrorNote error={saveError} />
          {dirty && (
            <>
              <Button
                variant="secondary"
                disabled={saving}
                onClick={() => {
                  setPatch({});
                  setSaveError(null);
                }}
              >
                Discard
              </Button>
              <Button disabled={!canSave} onClick={() => void save()}>
                {saving ? 'Saving…' : 'Save settings'}
              </Button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** "Sites", "Sites and Mail", "Sites, Mail and DNS". */
function listOf(items: string[]): string {
  return items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

// ---------------------------------------------------------------------------
// Sites: what a new site starts with, what any site may use, and FTP

function SitesTab({ s, set, meta, ownSiteLimits }: TabProps) {
  return (
    <>
      <Card title="Site defaults" id="defaults">
        <div className="space-y-4">
          <Field label="Default PHP version">
            <select
              className={inputClass}
              value={s.defaultPhpVersion}
              onChange={(e) => set('defaultPhpVersion', e.target.value)}
            >
              {s.phpVersions.map((v) => (
                <option key={v} value={v}>PHP {v}</option>
              ))}
            </select>
          </Field>
          <Field label="Default language" hint="Preselected in the new-site wizard.">
            <LocaleSelect value={s.defaultLocale} onChange={(code) => set('defaultLocale', code)} />
          </Field>
          <Field
            label="Default admin email"
            hint="Prefilled in the new-site wizard, and used when an API request leaves it out."
          >
            <input className={inputClass} type="email" placeholder="you@example.com" value={s.defaultAdminEmail ?? ''}
              onChange={(e) => set('defaultAdminEmail', e.target.value)} />
          </Field>
          <Field label="Page cache" hint="For sites that follow the default. A site can say otherwise on its Settings tab.">
            <Toggle checked={s.sitePageCache} label={s.sitePageCache ? 'On' : 'Off'} onChange={(on) => set('sitePageCache', on)} />
          </Field>
          <Field label="Keep pages for" width="sm" hint="A site can set a shorter time.">
            <select className={inputClass} value={s.sitePageCacheSeconds} onChange={(e) => set('sitePageCacheSeconds', Number(e.target.value))}>
              {[...new Set([...KEEP_CHOICES, s.sitePageCacheSeconds])].sort((a, b) => a - b).map((seconds) => (
                <option key={seconds} value={seconds}>{keepLabel(seconds)}</option>
              ))}
            </select>
          </Field>
          {(meta?.multiServer ?? false) && (
            <Field label="Default server" hint="Where new sites deploy unless picked explicitly.">
              <select
                className={inputClass}
                value={s.defaultServerId}
                onChange={(e) => set('defaultServerId', Number(e.target.value))}
              >
                {(meta?.servers ?? []).map((srv) => (
                  <option key={srv.id} value={srv.id}>
                    {srv.name}
                  </option>
                ))}
              </select>
            </Field>
          )}
        </div>
      </Card>

      <Card title="Site container limits" id="limits">
        <p className="mb-4 text-sm text-neutral-600">
          Saved changes reach every site right away, without a restart — except lifting the CPU cap (0),
          which restarts each site once. A site can set its own on its Settings tab.
        </p>
        <div className="grid max-w-2xl gap-4 sm:grid-cols-2">
          <Field label="CPU cores per site" hint="Fractions allowed (0.5 = half a core). 0 = uncapped.">
            <input className={inputClass} type="number" min={SITE_LIMIT_RANGES.cpuLimit.min} max={SITE_LIMIT_RANGES.cpuLimit.max}
              step={0.5} value={s.siteCpuLimit} onChange={(e) => set('siteCpuLimit', Number(e.target.value))} />
          </Field>
          <Field label="Memory per site (MB)" hint="The container is killed if it exceeds this.">
            <input className={inputClass} type="number" min={SITE_LIMIT_RANGES.memoryLimitMb.min}
              max={SITE_LIMIT_RANGES.memoryLimitMb.max} step={128} value={s.siteMemoryLimitMb}
              onChange={(e) => set('siteMemoryLimitMb', Number(e.target.value))} />
          </Field>
          <Field label="Processes per site" hint={`At least ${MIN_PIDS_CAP}: a site runs nginx, Apache and PHP. 0 = uncapped.`}>
            <input className={inputClass} type="number" min={SITE_LIMIT_RANGES.pidsLimit.min} max={SITE_LIMIT_RANGES.pidsLimit.max}
              step={64} value={s.sitePidsLimit} onChange={(e) => set('sitePidsLimit', Number(e.target.value))} />
          </Field>
        </div>
        {ownSiteLimits.length > 0 && (
          <div className="mt-4">
            <OwnSiteList
              tab="settings"
              sites={ownSiteLimits.map((site) => ({ slug: site.slug, label: ownLimitsLabel(site) }))}
            />
          </div>
        )}
      </Card>

      <Card title="FTP & SFTP" id="ftp">
        <Toggle
          checked={s.ftpEnabled}
          onChange={(v) => set('ftpEnabled', v)}
          label="Allow FTP and SFTP logins (each site's FTP tab)"
        />
        <p className="mt-1 text-xs text-neutral-500">
          Off takes FTP off every server: at once where the panel can reach it, and as soon as it can
          otherwise - each site&apos;s FTP tab says when. The logins are kept, and work again when this is back
          on.
        </p>
        <div className="mt-4 grid max-w-2xl gap-4 sm:grid-cols-2">
          <Field label="SFTP port" hint="Not 22: that is the server's own SSH, which the panel uses.">
            <input className={inputClass} type="number" min={1} max={65535} value={s.ftpSftpPort}
              onChange={(e) => set('ftpSftpPort', Number(e.target.value))} />
          </Field>
        </div>
        <div className="mt-4">
          <Toggle
            checked={s.ftpOfferFtps}
            onChange={(v) => set('ftpOfferFtps', v)}
            label="Also offer FTP (explicit TLS; plain FTP is always refused)"
          />
        </div>
        <div className="mt-4 grid max-w-2xl gap-4 sm:grid-cols-3">
          <Field label="FTP port">
            <input className={inputClass} type="number" min={1} max={65535} value={s.ftpPort}
              disabled={!s.ftpOfferFtps}
              onChange={(e) => set('ftpPort', Number(e.target.value))} />
          </Field>
          <Field label="Passive from">
            <input className={inputClass} type="number" min={1024} max={65535} value={s.ftpPassivePortStart}
              disabled={!s.ftpOfferFtps}
              onChange={(e) => set('ftpPassivePortStart', Number(e.target.value))} />
          </Field>
          <Field label="Passive to" hint="2 to 100 ports.">
            <input className={inputClass} type="number" min={1024} max={65535} value={s.ftpPassivePortEnd}
              disabled={!s.ftpOfferFtps}
              onChange={(e) => set('ftpPassivePortEnd', Number(e.target.value))} />
          </Field>
        </div>
        <p className="measure mt-3 text-xs text-neutral-500">
          These ports open on a server only once one of its sites has a login. Docker publishes them past the
          server&apos;s own firewall; a cloud provider&apos;s firewall in front of it has to allow them.
        </p>
      </Card>
    </>
  );
}

// ---------------------------------------------------------------------------
// Backups

function BackupsTab({ s, set, meta, ownBackupKeepDays, ownBackupSettings, ownBackupBeforeUpdates, backupsRemoteColumn: remoteColumn }: TabProps) {
  const remote = meta?.offsiteConfigured ?? false;
  const noneHere = s.backupRetention === 0;
  const remoteCount = s.remoteBackupRetention;
  // With none on the server, the remote count also keeps the backups that are not copied.
  const notCopied = remoteCount === null ? null : remoteCount > 0 ? `the newest ${remoteCount} of each site` : 'every one';
  return (
    <Card title="Backups" id="backups">
      {meta?.backupsPaused && (
        <div className="mb-4 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900">
          Scheduled backups are paused, so this schedule is not running.{' '}
          <Link className="font-medium underline" to="/jobs/schedules#schedule-backups">
            Resume them on the Schedules page
          </Link>
          .
        </div>
      )}
      <div className="space-y-4">
        <div className="space-y-2">
          <CronField
            label="Schedule (cron)"
            value={s.backupCron}
            onChange={(expr) => set('backupCron', expr)}
            timezone={meta?.timezone}
          />
          <OwnSiteList
            sites={ownBackupSettings.flatMap((site) =>
              site.schedule === null
                ? []
                : [{ slug: site.slug, label: site.schedule === 'off' ? 'off' : (describeCron(site.schedule) ?? site.schedule).replace(/\.$/, '').replace(/^./, (c) => c.toLowerCase()) }],
            )}
          />
        </div>
        <div className="space-y-2">
          {/* One row per kind of backup, each kept one way: scheduled ones by a count, the ones taken
              when something happens to a site by days, the ones a person asked for until deleted. */}
          <div className={`grid max-w-xl items-center gap-x-3 gap-y-3 ${remoteColumn ? 'grid-cols-[minmax(0,1fr)_6rem_6rem]' : 'grid-cols-[minmax(0,1fr)_6rem]'}`}>
            {remoteColumn && (
              <>
                <span />
                <span className="text-xs font-medium text-neutral-500">On the server</span>
                <span className="text-xs font-medium text-neutral-500">Remote copies</span>
              </>
            )}
            <KeepRow
              id="keep-last"
              kind="Scheduled, and the panel's own"
              rule="Keep the newest, per site"
              min={remote ? 0 : 1}
              max={MAX_BACKUP_RETENTION}
              value={s.backupRetention}
              onChange={(v) => set('backupRetention', v)}
              remoteMax={MAX_REMOTE_BACKUP_RETENTION}
              remote={remoteColumn ? remoteCount : undefined}
              onRemote={(v) => set('remoteBackupRetention', v)}
            />
            <KeepRow
              id="keep-days"
              kind="Before an update or a restore, at a move or an import"
              rule="Delete after this many days"
              min={0}
              max={MAX_BACKUP_KEEP_DAYS}
              value={s.backupKeepDays}
              onChange={(v) => set('backupKeepDays', v)}
              remoteMax={MAX_BACKUP_KEEP_DAYS}
              remote={remoteColumn ? s.remoteBackupKeepDays : undefined}
              onRemote={(v) => set('remoteBackupKeepDays', v)}
            />
            <div>
              <div className="text-sm font-medium text-neutral-700">Manual and final</div>
            </div>
            <div className={`text-sm text-neutral-500 ${remoteColumn ? 'col-span-2' : ''}`}>Until you delete them</div>
          </div>
          {noneHere && (
            <p className="measure text-xs text-neutral-700">
              {remote ? (
                <>
                  None on the server: each backup leaves it once copied, but the panel&apos;s newest.
                  {notCopied && ` Ones not copied stay: ${notCopied}.`}
                </>
              ) : (
                // The last destination went after 0 was saved: nothing is copied, so nothing leaves.
                <>No remote destination, so backups stay on the server{notCopied && `: ${notCopied}`}.</>
              )}
            </p>
          )}
          <p className="measure text-xs text-neutral-500">
            0 days: never.{remoteColumn ? ' A remote 0 keeps every one.' : ''} Each site&apos;s newest backup always stays. A
            site can set its own days on its Backups tab.
          </p>
          <OwnSiteList
            sites={ownBackupSettings.flatMap((site) => {
              const parts = [
                ...(site.onServer === null ? [] : [`${site.onServer === 0 ? 'none' : `newest ${site.onServer}`} on the server`]),
                ...(site.remoteCopies === null ? [] : [site.remoteCopies === 'none' ? 'not copied' : `${site.remoteCopies === 0 ? 'every one' : `newest ${site.remoteCopies}`} remotely`]),
              ];
              return parts.length === 0 ? [] : [{ slug: site.slug, label: parts.join(', ') }];
            })}
          />
          <OwnKeepDays sites={ownBackupKeepDays} />
        </div>
        <div id="before-updates" className="space-y-2 border-t border-neutral-100 pt-4">
          <Field
            label="Back up before updates"
            hint="A site can set its own on its Backups tab. Schedules use their own switch."
            width="sm"
          >
            <select
              className={inputClass}
              value={s.backupBeforeUpdates ?? 'ask'}
              onChange={(e) => set('backupBeforeUpdates', e.target.value as BackupBeforeUpdates)}
            >
              {backupBeforeUpdatesValues.map((v) => (
                <option key={v} value={v}>
                  {BACKUP_BEFORE_UPDATES_LABELS[v]}
                </option>
              ))}
            </select>
          </Field>
          <OwnSiteList
            sites={ownBackupBeforeUpdates.map((site) => ({
              slug: site.slug,
              label: BACKUP_BEFORE_UPDATES_LABELS[site.value].toLowerCase(),
            }))}
          />
        </div>
      </div>
      <div className="measure mt-4 border-t border-neutral-100 pt-3 text-xs text-neutral-500">
        Stored on each server's own disk. Locations and remote copies live under{' '}
        <Link className="underline" to="/backups/storage">Backups → Storage</Link>.
        <ul className="mt-1 space-y-0.5">
          {(meta?.backupRoots ?? []).map((row) => (
            <li key={row.serverId}>
              <span className="font-medium text-neutral-600">{row.serverName}</span>{' '}
              <code>{row.root}</code>
              {row.isDefault && <span className="text-neutral-400"> (default)</span>}
              <span className="text-neutral-400"> · {row.backups} backup(s)</span>
            </li>
          ))}
        </ul>
      </div>
    </Card>
  );
}

/**
 * One kind of backup, and how long it is kept: the server's value and, in the remote copies' column
 * (`remote` not undefined), the copies' own. Empty there is null: the same as on the server. An
 * empty server field is NaN, not 0: 0 keeps none, and a field cleared to type in is not that.
 */
function KeepRow({
  id,
  kind,
  rule,
  min,
  max,
  value,
  onChange,
  remoteMax,
  remote,
  onRemote,
}: {
  id: string;
  kind: string;
  rule: string;
  min: number;
  max: number;
  value: number;
  onChange: (value: number) => void;
  remoteMax: number;
  remote: number | null | undefined;
  onRemote: (value: number | null) => void;
}) {
  return (
    <>
      <label htmlFor={id}>
        <span className="block text-sm font-medium text-neutral-700">{kind}</span>
        <span className="block text-xs text-neutral-500">{rule}</span>
      </label>
      <input
        id={id}
        className={inputClass}
        type="number"
        min={min}
        max={max}
        value={Number.isNaN(value) ? '' : value}
        onChange={(e) => onChange(e.target.value.trim() === '' ? NaN : Number(e.target.value))}
      />
      {remote !== undefined && (
        // Digits only, or empty for Same: a number field reads a mistyped value as empty, and that
        // would be saved as "as on the server" while the field still showed the typo.
        <input
          aria-label={`${kind}, remote copies`}
          className={inputClass}
          inputMode="numeric"
          placeholder="Same"
          value={remote ?? ''}
          onChange={(e) => {
            const typed = e.target.value.trim();
            if (typed === '') onRemote(null);
            else if (/^\d+$/.test(typed)) onRemote(Math.min(Number(typed), remoteMax));
          }}
        />
      )}
    </>
  );
}

/**
 * What stops the backups' retention being saved, for the save bar; null when nothing does. Keeping
 * none on the server takes a destination and a remote count - "Same" would be none - but only
 * asked when a count changes, as the API does, so a destination removed later blocks no other save.
 */
function backupRetentionProblem(s: PanelSettings, patch: Partial<PanelSettings>, remote: boolean): string | null {
  // Only what was typed in: a value saved before, whatever it is, blocks no other save.
  const whole = (n: number | undefined, min: number, max: number) => n === undefined || (Number.isInteger(n) && n >= min && n <= max);
  if (!whole(patch.backupRetention, 0, MAX_BACKUP_RETENTION)) return `Enter how many scheduled backups to keep: 0 to ${MAX_BACKUP_RETENTION}.`;
  if (!whole(patch.backupKeepDays, 0, MAX_BACKUP_KEEP_DAYS)) return `Enter after how many days to delete: 0 to ${MAX_BACKUP_KEEP_DAYS}.`;
  if (s.backupRetention !== 0 || !('backupRetention' in patch || 'remoteBackupRetention' in patch)) return null;
  if (!remote) return 'Keeping no backups on the server needs a remote destination.';
  if (s.remoteBackupRetention === null) return 'With none on the server, enter how many to keep remotely.';
  return null;
}

/** The sites that keep their backups for a time of their own, each linked to where it is set. */
function OwnKeepDays({ sites }: { sites: { slug: string; days: number }[] }) {
  return (
    <OwnSiteList sites={sites.map((site) => ({ slug: site.slug, label: site.days === 0 ? 'never' : `${site.days} days` }))} />
  );
}

/** A site's own container limits, the ones it has: "1024 MB, no process cap". */
function ownLimitsLabel(site: SiteLimits<number | null>): string {
  const parts: string[] = [];
  if (site.cpuLimit !== null) parts.push(site.cpuLimit === 0 ? 'no CPU cap' : `${site.cpuLimit} ${site.cpuLimit === 1 ? 'core' : 'cores'}`);
  if (site.memoryLimitMb !== null) parts.push(`${site.memoryLimitMb} MB`);
  if (site.pidsLimit !== null) parts.push(site.pidsLimit === 0 ? 'no process cap' : `${site.pidsLimit} processes`);
  return parts.join(', ');
}

/** Sites with a setting of their own, each linked to the tab of its page where it is set. */
function OwnSiteList({ sites, tab = 'backups' }: { sites: { slug: string; label: string }[]; tab?: string }) {
  if (sites.length === 0) return null;
  return (
    <p className="text-xs text-neutral-500">
      Sites with their own:{' '}
      {sites.map((site, i) => (
        <span key={site.slug}>
          {i > 0 && ', '}
          <Link className="underline" to={`/sites/${site.slug}?tab=${tab}`}>
            {site.slug}
          </Link>{' '}
          ({site.label})
        </span>
      ))}
    </p>
  );
}

// ---------------------------------------------------------------------------
// Security: what the panel learns about the sites, scans them for, and believes about visitors

function SecurityTab({ s, set }: TabProps) {
  return (
    <>
      <Card title="WordPress updates & security" id="wordpress">
        <div>
          <Field
            label="Re-check every (hours)"
            hint="Between passes the panel shows the last result."
            width="sm"
          >
            <input
              className={inputClass}
              type="number"
              min={1}
              max={168}
              value={s.wpScanIntervalHours}
              onChange={(e) => set('wpScanIntervalHours', Number(e.target.value))}
            />
          </Field>
        </div>
        <div className="mt-4">
          <Toggle
            checked={s.vulnerabilityFeed}
            onChange={(v) => set('vulnerabilityFeed', v)}
            label="Rate installed plugins and themes against known vulnerabilities"
          />
          <p className="mt-1 text-xs text-neutral-500">
            Sends plugin and theme slugs and versions — nothing else — to{' '}
            <a
              href="https://www.wpvulnerability.net/"
              target="_blank"
              rel="noreferrer"
              className="underline hover:text-neutral-700"
            >
              wpvulnerability.net
            </a>
            , once per slug per day. Off clears the severities shown.
          </p>
        </div>
      </Card>

      <MalwareScanSettingsCard s={s} set={(key, value) => set(key, value as PanelSettings[typeof key])} />

      {s.securityTrustedProxies && (
        <TrustedProxiesCard value={s.securityTrustedProxies} onChange={(v) => set('securityTrustedProxies', v)} />
      )}

      <Card title="Adminer" id="adminer">
        <Toggle checked={s.adminerEnabled !== false} onChange={(v) => set('adminerEnabled', v)} label="Let admins open a site's database in Adminer" />
        <p className="mt-1 text-xs text-neutral-500">
          It runs on a server only while it is used, signed in as the site's own database user. Off, the button is gone.
        </p>
      </Card>
    </>
  );
}

// ---------------------------------------------------------------------------
// Mail

function MailTab({ s, set }: TabProps) {
  return (
    <Card title="Mail" id="mail">
      <div className="grid max-w-2xl gap-4 sm:grid-cols-2">
        <Field label="Keep traffic history for (days)" hint="Parsed from each server's mail relay log.">
          <input className={inputClass} type="number" min={1} max={365} value={s.mailRetentionDays}
            onChange={(e) => set('mailRetentionDays', Number(e.target.value))} />
        </Field>
        <Field label="Flag a site above (messages / hour)">
          <input className={inputClass} type="number" min={10} value={s.mailAlertPerSitePerHour}
            onChange={(e) => set('mailAlertPerSitePerHour', Number(e.target.value))} />
        </Field>
        <Field
          label="Suspend a site above (messages / hour)"
          hint="0 = never. A suspended site keeps serving pages."
        >
          <input className={inputClass} type="number" min={0} value={s.mailSuspendPerSitePerHour}
            onChange={(e) => set('mailSuspendPerSitePerHour', Number(e.target.value))} />
        </Field>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Monitoring: how often the panel looks, and what it keeps about visitors

function MonitoringTab({ s, set }: TabProps) {
  return (
    <>
      <Card title="Monitoring" id="monitoring">
        <div className="grid max-w-2xl gap-4 sm:grid-cols-2">
          <Field label="Uptime check (seconds)">
            <input className={inputClass} type="number" min={15} value={s.monitorUptimeIntervalSec}
              onChange={(e) => set('monitorUptimeIntervalSec', Number(e.target.value))} />
          </Field>
          <Field label="Container stats (seconds)">
            <input className={inputClass} type="number" min={15} value={s.monitorStatsIntervalSec}
              onChange={(e) => set('monitorStatsIntervalSec', Number(e.target.value))} />
          </Field>
          <Field label="Disk scan (minutes)">
            <input className={inputClass} type="number" min={5} value={s.monitorDuIntervalMin}
              onChange={(e) => set('monitorDuIntervalMin', Number(e.target.value))} />
          </Field>
        </div>
        <p className="mt-2 text-xs text-neutral-500">Interval changes apply after a panel restart.</p>
      </Card>

      <Card title="Reminders">
        <Toggle checked={s.domainLookups} onChange={(v) => set('domainLookups', v)} label="Look up domain expiry dates" />
        <p className="text-sm text-neutral-500 mt-2">Sends tracked domain names to their registries once a day.</p>
      </Card>
      <Card title="Alerts" id="alerts">
        <div className="space-y-4">
          <Field label="Send alerts to" hint="Empty = log only.">
            <input className={inputClass} type="email" placeholder="you@example.com" value={s.alertEmail ?? ''}
              onChange={(e) => set('alertEmail', e.target.value)} />
          </Field>
          <div className="space-y-2">
            <Toggle checked={s.alertsSiteDown} onChange={(v) => set('alertsSiteDown', v)} label="Site down, and back up" />
            <Toggle checked={s.alertsVulnerabilities} onChange={(v) => set('alertsVulnerabilities', v)} label="New vulnerabilities" />
            <Toggle checked={s.alertsBackups} onChange={(v) => set('alertsBackups', v)} label="Failed backups" />
            <Toggle
              checked={s.alertsConnector}
              onChange={(v) => set('alertsConnector', v)}
              label="External sites: WPL7 Connect not answering, certificate expiring"
            />
            <Toggle checked={s.alertsDeployFailed} onChange={(v) => set('alertsDeployFailed', v)} label="Container apps: a deploy that failed" />
          </div>
          <p className="text-xs text-neutral-500">
            Suspended mail, malware findings, failed offsite copies, a server low on disk, new releases and PHP security releases are always sent.
          </p>
        </div>
      </Card>

      <Card title="Visitor statistics" id="statistics">
        <div className="grid max-w-2xl gap-4 sm:grid-cols-2">
          <Field
            label="Keep visitor statistics for (days)"
            hint="Counters, not request logs, so a long window is cheap."
          >
            <input className={inputClass} type="number" min={1} max={730} value={s.trafficRetentionDays}
              onChange={(e) => set('trafficRetentionDays', Number(e.target.value))} />
          </Field>
          <Field
            label="Keep visitor addresses for (days)"
            hint="Kept separately from the anonymous counts, and deliberately short."
          >
            <input className={inputClass} type="number" min={1} max={90} value={s.trafficIpRetentionDays}
              disabled={!s.trafficStoreIps}
              onChange={(e) => set('trafficIpRetentionDays', Number(e.target.value))} />
          </Field>
        </div>
        <div className="mt-4">
          <Toggle
            checked={s.trafficStoreIps}
            onChange={(v) => set('trafficStoreIps', v)}
            label="Record visitor addresses (Busiest addresses, per-site)"
          />
          <p className="mt-1 text-xs text-neutral-500">
            Off deletes the addresses already stored. Counts, countries, pages and crawlers keep working.
          </p>
        </div>
      </Card>
    </>
  );
}
