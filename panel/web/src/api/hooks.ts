import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  ServerRecoveryDto,
  SiteRecoveryDto,
  ApiActivityDto,
  ApiKeyDto,
  BackupDestinationDto,
  BackupDto,
  BackupListDto,
  BatchDto,
  CatalogStateDto,
  ConnectionDto,
  ConnectionSummaryDto,
  FtpServerStatusDto,
  ImportDto,
  ImportSummaryDto,
  JobDto,
  JobListDto,
  JobLogLine,
  MailDomainDto,
  MailMessageDto,
  MailOverviewDto,
  MailQueueDto,
  MailSetupDto,
  MailStatsDto,
  McpPageDto,
  MeDto,
  MetaDto,
  OffsiteOverviewDto,
  PanelUserDto,
  PluginDto,
  RecipeDto,
  ScheduleDto,
  ServerDto,
  ServerHistoryDto,
  ServerMonitorDto,
  ServerStatsDto,
  ServerStorageDto,
  ServerSystemInfoDto,
  SiteDetail,
  SiteFtpDto,
  SiteLicenseDto,
  SiteMonitorDto,
  SiteSummary,
  SiteTrafficDto,
  TrafficExclusionDto,
  SiteWpStatusDto,
  SystemAboutDto,
  SystemVersionDto,
  PhpUpdatesDto,
  WpInventoryDto,
  WporgPluginDto,
} from '../../../shared/types';
import type { SiteKind, WpComponentKind, WpInventoryFilter } from '../../../shared/schemas';
import { backupListParams, type BackupFilters } from '../lib/backupFilters';
import { siteFtpSettling } from '../lib/ftpStatus';
import { jobListParams, type JobListQuery } from '../lib/jobFilters';
import { api, ApiError } from './client';
import { listFolder } from './files';
import { useFollowJob, useJobSnapshots } from '../components/jobConsole/context';

const TERMINAL = new Set(['succeeded', 'failed', 'canceled']);
export const isTerminal = (status?: string | null) => !!status && TERMINAL.has(status);

export const useMeta = () =>
  useQuery({ queryKey: ['meta'], queryFn: () => api<MetaDto>('/api/meta'), staleTime: 5 * 60_000 });

/**
 * This build, and the newest release the hourly check found. Answered from the panel's own
 * cache rather than from GitHub, so the Settings card and the About page share one query
 * and "Check now" refreshes both.
 */
export const useSystemVersion = () =>
  useQuery({ queryKey: ['system-version'], queryFn: () => api<SystemVersionDto>('/api/system/version') });

/**
 * PHP's releases as php.net said at the panel's last read, and how far each branch's sites got:
 * the Overview's card and the mark beside a site's PHP. One query for every page that shows it.
 */
export const usePhpUpdates = () =>
  useQuery({ queryKey: ['php'], queryFn: () => api<PhpUpdatesDto>('/api/php'), refetchInterval: 60_000, staleTime: 30_000 });

/**
 * Where this install came from and what it runs on, for the About page. Both halves are
 * cached on the server - a minute for the host reading, ten for the reverse lookup - so
 * this is fetched on mount and then left alone.
 */
export const useAbout = () =>
  useQuery({ queryKey: ['about'], queryFn: () => api<SystemAboutDto>('/api/system/about'), staleTime: 60_000 });

export const useMe = () =>
  useQuery({ queryKey: ['me'], queryFn: () => api<MeDto>('/api/auth/me'), retry: false });

/**
 * The admin accounts. Not polled: they change when someone here changes them, and every
 * write on the Users pages invalidates both this and the one-account query below.
 */
export const useUsers = () =>
  useQuery({
    queryKey: ['users'],
    queryFn: () => api<{ items: PanelUserDto[] }>('/api/users').then((r) => r.items),
  });

export const useUser = (id: number) =>
  useQuery({
    queryKey: ['user', id],
    queryFn: () => api<PanelUserDto>(`/api/users/${id}`),
    // A URL can name any number, and a 404 is an answer rather than a hiccup to retry.
    enabled: Number.isFinite(id),
    retry: false,
  });

export const useSites = () =>
  useQuery({
    queryKey: ['sites'],
    queryFn: () => api<{ items: SiteSummary[] }>('/api/sites').then((r) => r.items),
    refetchInterval: 15_000,
  });

/** Imports that something is still happening to: the list and the page poll while one is. */
const LIVE_IMPORTS = new Set(['pending', 'connected', 'queued', 'pulling', 'pulled', 'finishing']);

export const useImports = () =>
  useQuery({
    queryKey: ['imports'],
    queryFn: () => api<{ items: ImportSummaryDto[] }>('/api/imports').then((r) => r.items),
    refetchInterval: (q) => (q.state.data?.some((i) => LIVE_IMPORTS.has(i.status)) ? 5000 : false),
  });

/**
 * One import. Polled fast while it waits for the old site or runs; a little slower on Confirm,
 * where only a re-sent report changes anything.
 */
export const useImport = (id: number | null) =>
  useQuery({
    queryKey: ['import', id],
    queryFn: () => api<ImportDto>(`/api/imports/${id}`),
    enabled: id !== null,
    retry: false,
    refetchInterval: (q) => {
      const status = q.state.data?.status;
      if (!status || !LIVE_IMPORTS.has(status)) return false;
      return status === 'connected' ? 5000 : 2000;
    },
  });

/** Connections that wait for a site's plugin, or for the Confirm step. */
const LIVE_CONNECTIONS = new Set(['pending', 'enrolled']);

export const useConnections = () =>
  useQuery({
    queryKey: ['connections'],
    queryFn: () => api<{ items: ConnectionSummaryDto[] }>('/api/connections').then((r) => r.items),
    refetchInterval: (q) => (q.state.data?.some((c) => c.status === 'pending') ? 5000 : false),
  });

/** One connection: polled fast while it waits for the site's plugin, slower on Confirm. */
export const useConnection = (id: number | null) =>
  useQuery({
    queryKey: ['connection', id],
    queryFn: () => api<ConnectionDto>(`/api/connections/${id}`),
    enabled: id !== null,
    retry: false,
    refetchInterval: (q) => {
      const status = q.state.data?.status;
      if (!status || !LIVE_CONNECTIONS.has(status)) return false;
      return status === 'pending' ? 2000 : 10_000;
    },
  });

export const useSite = (slug: string) =>
  useQuery({
    queryKey: ['site', slug],
    queryFn: () => api<SiteDetail>(`/api/sites/${slug}`),
    refetchInterval: 15_000,
  });

/**
 * One folder of a site, for the Files tab. No retry: a 409 (the site is stopped) or a 404 (the
 * folder is gone) is the answer, not a blip - and the tab shows it as such.
 */
export const useSiteFiles = (slug: string, path: string) =>
  useQuery({
    queryKey: ['site-files', slug, path],
    queryFn: () => listFolder(slug, path),
    retry: false,
    staleTime: 2000,
  });

export const useMonitor = () =>
  useQuery({
    queryKey: ['monitor'],
    queryFn: () =>
      api<{ server: ServerStatsDto | null; servers: ServerMonitorDto[]; sites: SiteMonitorDto[] }>(
        '/api/monitor/overview',
      ),
    refetchInterval: 15_000,
  });

export const useServerHistory = (serverId: number, hours: number) =>
  useQuery({
    queryKey: ['server-history', serverId, hours],
    queryFn: () => api<ServerHistoryDto>(`/api/monitor/servers/${serverId}/history?hours=${hours}`),
    refetchInterval: 15_000,
  });

export const useServers = () =>
  useQuery({
    queryKey: ['servers'],
    queryFn: () => api<{ items: ServerDto[] }>('/api/servers').then((r) => r.items),
    refetchInterval: 30_000,
  });

/**
 * What the machine is: OS, kernel, CPU, uptime. One round trip to the server, cached for a
 * minute behind the API, so this is fetched on mount and left alone rather than polled.
 */
export const useServerInfo = (serverId: number) =>
  useQuery({
    queryKey: ['server-info', serverId],
    queryFn: () => api<ServerSystemInfoDto>(`/api/servers/${serverId}/info`),
    enabled: Number.isFinite(serverId),
    staleTime: 60_000,
    retry: false,
  });

/**
 * What a server's sites can come back from (services/recovery.ts). It asks the server whether it
 * answers, which takes up to 20 seconds when it does not, so it is read only while a dialog is open.
 */
export const useServerRecovery = (serverId: number, enabled: boolean) =>
  useQuery({
    queryKey: ['server-recovery', serverId],
    queryFn: () => api<ServerRecoveryDto>(`/api/servers/${serverId}/recovery`),
    enabled,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });

/** One site's recovery: its state, the backups it can come back from, and onto which servers. */
export const useSiteRecovery = (slug: string, enabled: boolean) =>
  useQuery({
    queryKey: ['site-recovery', slug],
    queryFn: () => api<SiteRecoveryDto>(`/api/sites/${slug}/recovery`),
    enabled,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });

export const useSshPublicKey = () =>
  useQuery({
    queryKey: ['ssh-public-key'],
    queryFn: () => api<{ publicKey: string | null }>('/api/servers/ssh-public-key'),
    staleTime: Infinity,
  });

export const useSiteHistory = (slug: string, hours = 24) =>
  useQuery({
    queryKey: ['history', slug, hours],
    queryFn: () =>
      api<{ samples: { ts: number; up: boolean | null; httpMs: number | null; cpuPct: number | null; memBytes: number | null }[] }>(
        `/api/monitor/sites/${slug}/history?hours=${hours}`,
      ).then((r) => r.samples),
    refetchInterval: 60_000,
  });

/**
 * Visitor statistics. The ingest runs on a one-minute tick, so polling faster than that
 * would only re-render identical numbers.
 */
export const useSiteTraffic = (slug: string, days: number) =>
  useQuery({
    queryKey: ['traffic', slug, days],
    queryFn: () => api<SiteTrafficDto>(`/api/sites/${slug}/traffic?days=${days}`),
    refetchInterval: 60_000,
  });

/** The addresses a site's visitor statistics do not count: its own, and those for all sites. */
export const useTrafficExclusions = (slug: string) =>
  useQuery({
    queryKey: ['traffic-exclusions', slug],
    queryFn: () => api<{ items: TrafficExclusionDto[] }>(`/api/traffic/exclusions?siteSlug=${slug}`).then((r) => r.items),
  });

export function useAddTrafficExclusion() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { address: string; siteSlug?: string; note?: string }) =>
      api<TrafficExclusionDto>('/api/traffic/exclusions', { method: 'POST', body }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['traffic-exclusions'] }),
  });
}

export function useRemoveTrafficExclusion() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api<void>(`/api/traffic/exclusions/${id}`, { method: 'DELETE' }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['traffic-exclusions'] }),
  });
}

/**
 * A site's FTP logins and how to connect. Polled fast while a change is on its way to the
 * server - the gateway takes a few seconds to set up the first time, and "Applying…" should
 * turn into "Ready" without a reload - and slowly otherwise.
 */
export const useSiteFtp = (slug: string) =>
  useQuery({
    queryKey: ['site-ftp', slug],
    queryFn: () => api<SiteFtpDto>(`/api/sites/${slug}/ftp`),
    refetchInterval: (q) => (q.state.data && siteFtpSettling(q.state.data) ? 3000 : 30_000),
  });

/** One server's FTP gateway, for the server page. */
export const useServerFtp = (serverId: number) =>
  useQuery({
    queryKey: ['server-ftp', serverId],
    queryFn: () => api<FtpServerStatusDto>(`/api/servers/${serverId}/ftp`),
    refetchInterval: 30_000,
  });

/**
 * A site's backups. `backupJob`: the site's backup under way, as its page last read it
 * (SiteDetail.backupJob; undefined until read). When it starts, changes or ends, the list is read
 * again: a backup a schedule or another tab started shows up, and turns into its outcome, while the
 * list stays open. Its row may be written long after its job started, and only once it is there is
 * it polled.
 */
export function useBackups(slug: string, backupJob?: SiteDetail['backupJob']) {
  const qc = useQueryClient();
  const jobKey = backupJob === undefined ? undefined : backupJob === null ? null : `${backupJob.id}:${backupJob.status}`;
  const seen = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (jobKey === undefined) return;
    const before = seen.current;
    seen.current = jobKey;
    if (before !== undefined && before !== jobKey) void qc.invalidateQueries({ queryKey: ['backups', slug] });
  }, [jobKey, qc, slug]);
  return useQuery({
    queryKey: ['backups', slug],
    queryFn: () => api<{ items: BackupDto[] }>(`/api/sites/${slug}/backups`).then((r) => r.items),
    // While a deletion job works through them, so they leave the list as they go, and while one is
    // being written, which a job started elsewhere ends: it turns into its outcome, or goes if stopped.
    refetchInterval: (q) => ((q.state.data ?? []).some((b) => b.deletingJobId !== null || b.status === 'creating') ? 5000 : false),
  });
}

/**
 * Every backup on every server, a page at a time. Quick to poll while one on screen is being
 * written, uploaded or deleted, so it turns into its outcome without a reload; slow otherwise.
 */
export const useAllBackups = (filters: BackupFilters) =>
  useQuery({
    queryKey: ['all-backups', filters],
    queryFn: () => api<BackupListDto>(`/api/backups?${new URLSearchParams(backupListParams(filters))}`),
    refetchInterval: (q) =>
      (q.state.data?.items ?? []).some(
        (b) => b.status === 'creating' || b.deletingJobId !== null || b.copies.some((c) => c.status === 'uploading'),
      )
        ? 5000
        : 30_000,
    placeholderData: (prev) => prev,
  });

/**
 * Where a server keeps its backups. `path` asks the server to validate a candidate instead
 * of describing the current location, which is what makes the form's live check live -
 * debounced, because it costs a `findmnt` on the far end.
 *
 * `probedPath` is which path the result is about. The debounce means it lags the field for
 * up to 400ms, and an answer - or a failure - about a directory other than the one in the
 * box must never be shown as that box's verdict.
 */
export const useServerStorage = (serverId: number | null, path?: string) => {
  const probedPath = useDebounced(path ?? '', 400);
  const query = useQuery({
    queryKey: ['server-storage', serverId, probedPath],
    queryFn: () =>
      api<ServerStorageDto>(
        `/api/servers/${serverId}/storage${probedPath ? `?path=${encodeURIComponent(probedPath)}` : ''}`,
      ),
    enabled: serverId !== null,
    retry: false,
  });
  return { ...query, probedPath };
};

export const useBackupDestinations = () =>
  useQuery({
    queryKey: ['backup-destinations'],
    queryFn: () => api<{ items: BackupDestinationDto[] }>('/api/backup-destinations').then((r) => r.items),
    refetchInterval: 30_000,
  });

/**
 * Destination health plus the recent failures. Polled on the same cadence as the
 * reconciler tick - anything faster would re-render identical numbers.
 */
export const useOffsiteOverview = (enabled = true) =>
  useQuery({
    queryKey: ['offsite-overview'],
    queryFn: () => api<OffsiteOverviewDto>('/api/backups/overview'),
    enabled,
    refetchInterval: 60_000,
  });

/**
 * The site's WordPress snapshot. A database read on the server, so polling it is cheap -
 * and it keeps up with the job that is currently changing the site, which is what makes
 * the tab feel live without re-execing wp-cli on every render.
 */
export const useWpStatus = (slug: string) =>
  useQuery({
    queryKey: ['wp-status', slug],
    queryFn: () => api<SiteWpStatusDto>(`/api/sites/${slug}/wp/status`),
    refetchInterval: 60_000,
  });

export interface WpInventoryFilters {
  kind: WpComponentKind;
  filter: WpInventoryFilter[];
  q?: string;
  serverId?: number;
  siteSlug?: string;
  siteKind?: SiteKind;
  includeStopped?: boolean;
}

/** The fleet table. Polled slowly: it only changes when a scan or a bulk run finishes. */
export const useWpInventory = (filters: WpInventoryFilters) =>
  useQuery({
    queryKey: ['wp-inventory', filters],
    queryFn: () => {
      const params = new URLSearchParams({ kind: filters.kind });
      if (filters.filter.length > 0) params.set('filter', filters.filter.join(','));
      if (filters.q) params.set('q', filters.q);
      if (filters.serverId !== undefined) params.set('serverId', String(filters.serverId));
      if (filters.siteSlug) params.set('siteSlug', filters.siteSlug);
      if (filters.siteKind) params.set('siteKind', filters.siteKind);
      if (filters.includeStopped) params.set('includeStopped', 'true');
      return api<WpInventoryDto>(`/api/wp/inventory?${params}`);
    },
    refetchInterval: 30_000,
    placeholderData: (prev) => prev,
  });

export interface BatchRes {
  batch: BatchDto;
  jobs: JobDto[];
}

/** One bulk run and its per-site jobs; stops polling once every job is terminal. */
export function useBatch(batchId: number | null) {
  return useQuery({
    queryKey: ['wp-batch', batchId],
    enabled: batchId !== null,
    queryFn: () => api<BatchRes>(`/api/wp/batches/${batchId}`),
    refetchInterval: (q) => {
      const jobs = q.state.data?.jobs ?? [];
      if (jobs.length === 0) return 2000;
      return jobs.every((job) => isTerminal(job.status)) ? false : 2000;
    },
  });
}

export const useBatches = () =>
  useQuery({
    queryKey: ['wp-batches'],
    queryFn: () => api<{ items: BatchDto[] }>('/api/wp/batches?limit=10').then((r) => r.items),
    refetchInterval: 15_000,
  });

export const useWpMaintenance = (slug: string, enabled: boolean) =>
  useQuery({
    queryKey: ['wp-maintenance', slug],
    queryFn: () => api<{ enabled: boolean }>(`/api/sites/${slug}/wp/maintenance`).then((r) => r.enabled),
    enabled,
    retry: false,
  });

/** The plugin catalog. `refetchOnWindowFocus` is for a page that has to see what another tab changed. */
export const usePluginCatalog = ({ refetchOnWindowFocus = false } = {}) =>
  useQuery({
    queryKey: ['plugin-catalog'],
    queryFn: () => api<{ items: PluginDto[] }>('/api/plugins').then((r) => r.items),
    // A zip's malware check takes a minute or two: follow it while one runs.
    refetchInterval: (q) => (q.state.data?.some((p) => p.check?.checking) ? 4000 : false),
    refetchOnWindowFocus,
  });

/**
 * Plugin recipes with what is entered for their inputs (never a secret itself).
 * `refetchOnWindowFocus` is for a page that sends the operator to another tab to set one up.
 */
export const useRecipes = ({ refetchOnWindowFocus = false } = {}) =>
  useQuery({
    queryKey: ['recipes'],
    queryFn: () => api<{ items: RecipeDto[] }>('/api/recipes').then((r) => r.items),
    refetchOnWindowFocus,
  });

/** The public catalog's state: what was fetched when, and whether the last fetch worked. */
export const useCatalogState = () =>
  useQuery({
    queryKey: ['catalog'],
    queryFn: () => api<CatalogStateDto>('/api/catalog'),
    refetchInterval: 60_000,
  });

/** Where each recipe stands on one site; a database read, so polling it is cheap. */
export const useSiteRecipes = (slug: string) =>
  useQuery({
    queryKey: ['wp-recipes', slug],
    queryFn: () => api<{ items: SiteLicenseDto[] }>(`/api/sites/${slug}/wp/recipes`).then((r) => r.items),
    refetchInterval: 60_000,
  });

/** Trailing debounce: the value settles `ms` after the last change. */
export function useDebounced<T>(value: T, ms = 300): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return settled;
}

export interface WporgSearchRes {
  items: WporgPluginDto[];
  page: number;
  pages: number;
  total: number;
}

/**
 * Typeahead against the wordpress.org directory. Debounced so a burst of keystrokes is one
 * request, and cached for the session - retyping a search term costs nothing.
 */
export function useWporgSearch(query: string, page = 1) {
  const q = useDebounced(query.trim(), 300);
  return useQuery({
    queryKey: ['wporg-search', q, page],
    queryFn: () => api<WporgSearchRes>(`/api/plugins/search?q=${encodeURIComponent(q)}&page=${page}`),
    enabled: q.length >= 2,
    staleTime: 5 * 60_000,
    // A typo is a 400 from the query schema; retrying it just delays the "no matches" message.
    retry: false,
    placeholderData: (prev) => prev,
  });
}

/**
 * Mail traffic is reconstructed from each relay's log on a one-minute scheduler tick, so
 * polling faster than that would only re-render the same rows.
 */
export const useMailStatus = () =>
  useQuery({
    queryKey: ['mail-status'],
    queryFn: () => api<MailOverviewDto>('/api/mail/status'),
    refetchInterval: 60_000,
  });

export interface MailMessageFilters {
  siteSlug?: string;
  status?: string;
  search?: string;
  hours?: number;
  limit?: number;
  offset?: number;
}

export const useMailMessages = (filters: MailMessageFilters) =>
  useQuery({
    queryKey: ['mail-messages', filters],
    queryFn: () => {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(filters)) if (v !== undefined && v !== '') params.set(k, String(v));
      return api<{ items: MailMessageDto[]; total: number }>(`/api/mail/messages?${params}`);
    },
    refetchInterval: 30_000,
  });

export const useMailStats = (hours: number) =>
  useQuery({
    queryKey: ['mail-stats', hours],
    queryFn: () => api<MailStatsDto>(`/api/mail/stats?hours=${hours}`),
    refetchInterval: 60_000,
  });

export const useMailQueue = () =>
  useQuery({
    queryKey: ['mail-queue'],
    queryFn: () => api<{ items: MailQueueDto[] }>('/api/mail/queue').then((r) => r.items),
    refetchInterval: 30_000,
  });

/**
 * The setup guide: relay status, per-server records and the per-domain plan in one call.
 * Every domain costs several live DNS lookups, so it is fetched on demand and not polled -
 * the guide has its own "check again" buttons.
 */
export const useMailSetup = (enabled: boolean) =>
  useQuery({
    queryKey: ['mail-setup'],
    queryFn: () => api<MailSetupDto>('/api/mail/setup'),
    enabled,
    staleTime: 60_000,
  });

/** Every entry costs several live DNS lookups, so this one is fetched on demand only. */
export const useMailDomains = (enabled: boolean) =>
  useQuery({
    queryKey: ['mail-domains'],
    queryFn: () => api<{ items: MailDomainDto[] }>('/api/mail/domains').then((r) => r.items),
    enabled,
    staleTime: 60_000,
  });

export const useApiKeys = () =>
  useQuery({
    queryKey: ['api-keys'],
    queryFn: () => api<{ items: ApiKeyDto[] }>('/api/api-keys').then((r) => r.items),
  });

/**
 * The MCP page. Polled every few seconds while a connection window is open, so an app that
 * registers shows up without a reload - and slowly otherwise, for "last used".
 */
export const useMcp = () =>
  useQuery({
    queryKey: ['mcp'],
    queryFn: () => api<McpPageDto>('/api/mcp'),
    refetchInterval: (query) => (query.state.data?.window ? 3000 : 30_000),
  });

export interface ApiActivityFilters {
  keyId?: number | '';
  outcome?: string;
  method?: string;
  search?: string;
  /** 0 = everything still stored. */
  hours: number;
  limit: number;
  offset: number;
}

export const useApiActivity = (filters: ApiActivityFilters) =>
  useQuery({
    queryKey: ['api-activity', filters],
    queryFn: () => {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(filters)) if (v !== undefined && v !== '') params.set(k, String(v));
      return api<ApiActivityDto>(`/api/api-keys/activity?${params}`);
    },
    refetchInterval: 20_000,
  });

/**
 * A page of the Jobs list. The key holds the filters as the page has them - a window like
 * "24h", not a timestamp - and `since` is worked out on every fetch, so each poll asks about
 * the last 24 hours as of now. The previous page stays on screen while the next one loads.
 */
export const useJobs = (filters: JobListQuery, { poll = true }: { poll?: boolean } = {}) =>
  useQuery({
    queryKey: ['jobs', filters],
    queryFn: () => api<JobListDto>(`/api/jobs?${new URLSearchParams(jobListParams(filters, Date.now()))}`),
    refetchInterval: poll ? 5000 : false,
    placeholderData: (prev) => prev,
  });

/**
 * Every schedule: the built-in tasks and the custom ones. Polled fast while a run is under way,
 * so "Running now" turns into its outcome without a reload. `live: false` is for a page that
 * only wants the names (the Jobs list).
 */
export const useSchedules = ({ live = true }: { live?: boolean } = {}) =>
  useQuery({
    queryKey: ['schedules'],
    queryFn: () => api<{ items: ScheduleDto[] }>('/api/schedules').then((r) => r.items),
    refetchInterval: (q) => (!live ? false : (q.state.data ?? []).some((s) => s.running) ? 2000 : 15_000),
  });

/**
 * The time, re-read every `ms` - for "running for 12s" and "in 3m" that have to move between
 * two fetches. Off while `enabled` is false, so a page with nothing live does not re-render.
 */
export function useNow(ms = 1000, enabled = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms, enabled]);
  return now;
}

export interface JobDetailRes {
  job: JobDto;
  logs: JobLogLine[];
  lastSeq: number;
}

/** The API returns at most this many log lines per request (see routes/jobs.ts). */
const LOG_PAGE_SIZE = 500;

/**
 * A failed read of a job that asking again will not change: the job is gone (pruned, deleted)
 * or never was. A network error, a 5xx while the panel restarts, a timeout, a rate limit or an
 * expired session (signed in again in another tab) can all pass.
 */
export const jobUnreadable = (err: unknown): err is ApiError =>
  err instanceof ApiError && err.status >= 400 && err.status < 500 && ![401, 408, 429].includes(err.status);

/** When to read a job again after a read failed: not at all once it is gone for good. */
export const afterFailedRead = (err: unknown) => (jobUnreadable(err) ? false : 5000);

const NO_LINES: JobLogLine[] = [];

/**
 * Poll a job until terminal, accumulating log lines via the seq cursor. `scope` gives one reader
 * a query of its own: two readers of one key share its fetches, and each keeps its log and its
 * cursor in its own closure, so one of them would skip reads (the job console beside the job's
 * own page).
 */
export function useJob(jobId: number | null, scope?: string) {
  const [logs, setLogs] = useState<JobLogLine[]>([]);
  const lastSeq = useRef(0);
  /** The job the accumulated `logs` belong to; guards responses from a previous one. */
  const logsFor = useRef<number | null>(jobId);

  useEffect(() => {
    setLogs([]);
    lastSeq.current = 0;
    logsFor.current = jobId;
  }, [jobId]);

  const query = useQuery({
    queryKey: scope === undefined ? ['job', jobId] : ['job', scope, jobId],
    enabled: jobId !== null,
    // Log lines arrive incrementally (logAfter cursor) and accumulate in component state,
    // so a cache hit that skips queryFn would leave the log view empty forever - hence
    // staleTime 0 / gcTime 0: every mount re-reads the job from cursor 0.
    staleTime: 0,
    gcTime: 0,
    retry: false,
    queryFn: async () => {
      const forJob = jobId;
      const res = await api<JobDetailRes>(`/api/jobs/${forJob}?logAfter=${lastSeq.current}`);
      // A request for the previous job can land after the id changed; appending its lines
      // would mix two jobs' logs together and push the cursor past the new job's range.
      if (forJob !== logsFor.current) return res;
      if (res.logs.length > 0) {
        lastSeq.current = res.lastSeq;
        setLogs((prev) => [...prev, ...res.logs]);
      }
      return res;
    },
    // Keep polling while the job runs; stop when it cannot be read at all (deleted/pruned
    // job, bad id), which would otherwise poll a 404 forever. A read that failed for now is
    // tried again: stopping at the first one froze the log, and the button waiting on the job.
    // On a terminal job, keep draining as long as the last page came back full - stopping at
    // the first terminal response truncated any job with more than one page of logs at
    // exactly 500 lines.
    refetchInterval: (q) => {
      if (q.state.status === 'error') return afterFailedRead(q.state.error);
      if (!isTerminal(q.state.data?.job.status)) return 1200;
      return (q.state.data?.logs.length ?? 0) >= LOG_PAGE_SIZE ? 200 : false;
    },
  });

  const data = query.data;
  return {
    job: data?.job ?? null,
    // Until the effect above has emptied them, the lines are still the previous job's.
    logs: logsFor.current === jobId ? logs : NO_LINES,
    error: query.error,
    isLoading: jobId !== null && query.isPending,
    /** The job is over but more of its log is still being fetched. */
    draining: !!data && isTerminal(data.job.status) && data.logs.length >= LOG_PAGE_SIZE,
  };
}

/**
 * Fire a mutation that returns 202 {job}, and show the job in the job console (Layout), which
 * follows it on every page and reads `invalidateKeys` again when it ends.
 *
 * `job` is the newest job sent through here. A request sent with an `action` is tracked on its
 * own as well, so `busy(action)` holds the button that sent it for as long as its job lasts,
 * whatever is started after it - the way WordPress's own Update buttons queue up. A job counts
 * until the page shows what it did: until it is over and the queries it changed have been read
 * again. Without that wait, an Update button came back for a moment before its row said the
 * plugin was up to date. `active` is the same for everything sent through here, for a section
 * with a single button.
 */
export function useRunJob(invalidateKeys: unknown[][] = []) {
  const follow = useFollowJob();
  const snapshots = useJobSnapshots();
  const [jobId, setJobId] = useState<number | null>(null);
  /** The job each action started; null while its request is out. */
  const [started, setStarted] = useState<ReadonlyMap<string, number | null>>(new Map());
  const newest = jobId === null ? undefined : snapshots.get(jobId);

  const mutation = useMutation({
    mutationFn: async (req: { path: string; method?: string; body?: unknown; action?: string }) => {
      const { action } = req;
      /** The action's job, null while the request is out; undefined forgets the action. */
      const mark = (id: number | null | undefined) => {
        if (action === undefined) return;
        setStarted((prev) => {
          const next = new Map(prev);
          if (id === undefined) next.delete(action);
          else next.set(action, id);
          return next;
        });
      };
      mark(null);
      try {
        const res = await api<{ job: JobDto }>(req.path, { method: req.method ?? 'POST', body: req.body });
        // Here rather than in an onSuccess: a dialog closed before the answer came still has its
        // job followed, and the queries it changed read again.
        follow(res.job, { refresh: invalidateKeys });
        // Ids only grow: an earlier click whose answer comes in late does not take the job back.
        setJobId((current) => (current !== null && current > res.job.id ? current : res.job.id));
        mark(res.job.id);
        return res.job;
      } catch (err) {
        mark(undefined);
        throw err;
      }
    },
  });

  const unfinished = (id: number | null) => id === null || snapshots.get(id)?.refreshed !== true;
  return {
    ...mutation,
    // Shown where a refused request is: the newest job can no longer be read, and why.
    error: mutation.error ?? (newest?.lost ? newest.error : null),
    jobId,
    job: newest?.job ?? null,
    reset: () => setJobId(null),
    active: mutation.isPending || (jobId !== null && unfinished(jobId)) || [...started.values()].some(unfinished),
    busy: (action: string) => started.has(action) && unfinished(started.get(action) ?? null),
  };
}
