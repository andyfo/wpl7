import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { SearchPeriod } from '../../../../../shared/marketing/schemas';
import type {
  SearchConsolePropertyDto,
  SearchConsoleStatusDto,
  SiteSearchConsoleDto,
  SiteSearchConsoleLinkDto,
  SiteSearchReportDto,
  SiteSearchSitemapsDto,
} from '../../../../../shared/marketing/types';
import { api } from '../../../api/client';

/** Settings -> Search Console: the Google client and the account. */
export const useSearchConsole = () =>
  useQuery({ queryKey: ['search-console'], queryFn: () => api<SearchConsoleStatusDto>('/api/search-console') });

function useStatusChange<TVars>(request: (vars: TVars) => Promise<SearchConsoleStatusDto>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: request,
    onSuccess: (data) => {
      qc.setQueryData(['search-console'], data);
      // Every site's tab follows the account.
      void qc.invalidateQueries({ queryKey: ['site-search-console'] });
    },
  });
}

export const useSaveSearchConsoleClient = () =>
  useStatusChange((body: { clientId: string; clientSecret?: string }) =>
    api<SearchConsoleStatusDto>('/api/search-console/client', { method: 'PUT', body }),
  );

export const useDisconnectSearchConsole = () =>
  useStatusChange(() => api<SearchConsoleStatusDto>('/api/search-console/connection', { method: 'DELETE' }));

/** Off to Google's sign-in; it sends the browser back to Settings. */
export const useConnectSearchConsole = () =>
  useMutation({
    mutationFn: () => api<{ url: string }>('/api/search-console/connect', { method: 'POST' }),
    onSuccess: ({ url }) => window.location.assign(url),
  });

/** Every website property of the account: the "Another property" list. */
export const useSearchConsoleProperties = (enabled: boolean) =>
  useQuery({
    queryKey: ['search-console-properties'],
    queryFn: () => api<{ items: SearchConsolePropertyDto[] }>('/api/search-console/properties').then((r) => r.items),
    enabled,
    staleTime: 60_000,
  });

/** What the Google view shows from the linked property: all of it changes with the link. */
const propertyKeys = (slug: string) => ['search-report', 'search-sitemaps', 'marketing-google', 'marketing-near', 'marketing-pages'].map((key) => [key, slug]);

/** The link, and what is shown from its property. */
export const linkKeys = (slug: string) => [['site-search-console', slug], ...propertyKeys(slug)];

export const useSiteSearchConsole = (slug: string) =>
  useQuery({
    queryKey: ['site-search-console', slug],
    queryFn: () => api<SiteSearchConsoleDto>(`/api/sites/${slug}/search-console`),
  });

export function useLinkSearchConsole(slug: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (property: string) => api<SiteSearchConsoleLinkDto>(`/api/sites/${slug}/search-console`, { method: 'PUT', body: { property } }),
    onSettled: () => {
      for (const queryKey of linkKeys(slug)) void qc.invalidateQueries({ queryKey });
    },
  });
}

export function useUnlinkSearchConsole(slug: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<void>(`/api/sites/${slug}/search-console`, { method: 'DELETE' }),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['site-search-console', slug] });
      for (const queryKey of propertyKeys(slug)) qc.removeQueries({ queryKey });
    },
  });
}

export const useSearchReport = (slug: string, period: SearchPeriod, enabled: boolean) =>
  useQuery({
    queryKey: ['search-report', slug, period],
    queryFn: () => api<SiteSearchReportDto>(`/api/sites/${slug}/search-console/report?period=${period}`),
    enabled,
    // Google's numbers are days behind; the panel fetches them every few hours.
    staleTime: 5 * 60_000,
  });

export const useSearchSitemaps = (slug: string, enabled: boolean) =>
  useQuery({
    queryKey: ['search-sitemaps', slug],
    queryFn: () => api<SiteSearchSitemapsDto>(`/api/sites/${slug}/search-console/sitemaps`),
    enabled,
  });

export function useSubmitSitemap(slug: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (url: string) => api<SiteSearchSitemapsDto>(`/api/sites/${slug}/search-console/sitemaps`, { method: 'POST', body: { url } }),
    onSuccess: (data) => qc.setQueryData(['search-sitemaps', slug], data),
  });
}
