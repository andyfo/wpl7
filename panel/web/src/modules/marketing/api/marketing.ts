import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  AiTraining,
  MarketingFleetRowDto,
  MarketingKeyName,
  MarketingSettingsDto,
  SiteMarketingDto,
} from '../../../../../shared/marketing/types';
import { api } from '../../../api/client';

/**
 * A site's Marketing tab, Overview. Polls while a set-up runs or is about to: the server queues one (on
 * going live, on a domain change) that this browser did not start.
 */
export const useSiteMarketing = (slug: string) =>
  useQuery({
    queryKey: ['site-marketing', slug],
    queryFn: () => api<SiteMarketingDto>(`/api/sites/${slug}/marketing`),
    refetchInterval: ({ state: { data: d } }) => (d?.setupJob || (d?.setupWaits && d.canSetUp.ok) ? 3000 : false),
  });

function useSiteChange<TVars>(slug: string, request: (vars: TVars) => Promise<SiteMarketingDto>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: request,
    onSuccess: (data) => {
      qc.setQueryData(['site-marketing', slug], data);
      void qc.invalidateQueries({ queryKey: ['marketing-sites'] });
    },
  });
}

export const useUpdateSiteMarketing = (slug: string) =>
  useSiteChange(slug, (body: { notify?: boolean; aiTraining?: AiTraining | null; onLive?: boolean }) =>
    api<SiteMarketingDto>(`/api/sites/${slug}/marketing`, { method: 'PUT', body }),
  );

export const useStopMarketing = (slug: string) =>
  useSiteChange(slug, () => api<SiteMarketingDto>(`/api/sites/${slug}/marketing/setup`, { method: 'DELETE' }));

export const useCheckMarketing = (slug: string) =>
  useSiteChange(slug, () => api<SiteMarketingDto>(`/api/sites/${slug}/marketing/check`, { method: 'POST' }));

export const useSubmitNow = (slug: string) =>
  useSiteChange(slug, (urls?: string[]) => api<SiteMarketingDto>(`/api/sites/${slug}/marketing/submit`, { method: 'POST', body: urls ? { urls } : {} }));

/** Settings → Marketing. */
export const useMarketingSettings = () =>
  useQuery({ queryKey: ['marketing-settings'], queryFn: () => api<MarketingSettingsDto>('/api/marketing/settings') });

function useSettingsChange<TVars>(request: (vars: TVars) => Promise<MarketingSettingsDto>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: request,
    onSuccess: (data) => {
      qc.setQueryData(['marketing-settings'], data);
      void qc.invalidateQueries({ queryKey: ['site-marketing'] });
    },
  });
}

export const useUpdateMarketingSettings = () =>
  useSettingsChange((body: Partial<Omit<MarketingSettingsDto, 'keys'>>) => api<MarketingSettingsDto>('/api/marketing/settings', { method: 'PUT', body }));

export const useMarketingKey = (name: MarketingKeyName) =>
  useSettingsChange((key: string | null) => api<MarketingSettingsDto>(`/api/marketing/keys/${name}`, { method: 'PUT', body: { key } }));

/** Sites → Marketing. */
export const useMarketingSites = () =>
  useQuery({ queryKey: ['marketing-sites'], queryFn: () => api<{ items: MarketingFleetRowDto[] }>('/api/marketing/sites').then((r) => r.items) });
