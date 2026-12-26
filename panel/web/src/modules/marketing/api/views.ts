import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { SearchPeriod } from '../../../../../shared/marketing/schemas';
import type {
  NearPageOneDto,
  PageIndexState,
  SiteAiDto,
  SiteBingDto,
  SiteGoogleExtrasDto,
  SiteIndexDto,
  SiteSpeedDto,
  SiteVerificationsDto,
  SiteWatchDto,
  VerificationMethod,
} from '../../../../../shared/marketing/types';
import { api } from '../../../api/client';

const base = (slug: string) => `/api/sites/${slug}/marketing`;

/** A change whose answer is the view itself: put it where the view's query keeps it. */
function useViewChange<TVars, TData>(key: unknown[], request: (vars: TVars) => Promise<TData>, also: unknown[][] = []) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: request,
    onSuccess: (data) => {
      if (data !== undefined) qc.setQueryData(key, data);
      for (const k of also) void qc.invalidateQueries({ queryKey: k });
    },
  });
}

// ------------------------------------------------------------ Google

export const useGoogleExtras = (slug: string, period: SearchPeriod, enabled: boolean) =>
  useQuery({
    queryKey: ['marketing-google', slug, period],
    queryFn: () => api<SiteGoogleExtrasDto>(`${base(slug)}/google?period=${period}`),
    enabled,
    placeholderData: keepPreviousData,
  });

export const useNearPageOne = (slug: string, enabled: boolean) =>
  useQuery({ queryKey: ['marketing-near', slug], queryFn: () => api<NearPageOneDto>(`${base(slug)}/google/near`), enabled, staleTime: 10 * 60_000 });

export function useTrackSearch(slug: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (query: string) => api<{ query: string }>(`${base(slug)}/google/tracked`, { method: 'POST', body: { query } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['marketing-google', slug] }),
  });
}

export function useUntrackSearch(slug: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (query: string) => api<void>(`${base(slug)}/google/tracked?query=${encodeURIComponent(query)}`, { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['marketing-google', slug] }),
  });
}

export type IndexFilter = 'all' | PageIndexState | 'unchecked';

export const usePagesInGoogle = (slug: string, state: IndexFilter, q: string, enabled: boolean) =>
  useQuery({
    queryKey: ['marketing-pages', slug, state, q],
    queryFn: () => api<SiteIndexDto>(`${base(slug)}/google/pages?state=${state}${q ? `&q=${encodeURIComponent(q)}` : ''}`),
    enabled,
    placeholderData: keepPreviousData,
  });

// ------------------------------------------------------------ Bing

export const useSiteBing = (slug: string) => useQuery({ queryKey: ['marketing-bing', slug], queryFn: () => api<SiteBingDto>(`${base(slug)}/bing`) });

export const useSyncBing = (slug: string) =>
  useViewChange(['marketing-bing', slug], () => api<SiteBingDto>(`${base(slug)}/bing/sync`, { method: 'POST' }));

// ------------------------------------------------------------ AI

export const useSiteAi = (slug: string) => useQuery({ queryKey: ['marketing-ai', slug], queryFn: () => api<SiteAiDto>(`${base(slug)}/ai`) });

export const useSetBrand = (slug: string) =>
  useViewChange(['marketing-ai', slug], (brand: string | null) => api<SiteAiDto>(`${base(slug)}/ai`, { method: 'PUT', body: { brand } }));

export const useAddPrompt = (slug: string) =>
  useViewChange(['marketing-ai', slug], (prompt: string) => api<SiteAiDto>(`${base(slug)}/ai/prompts`, { method: 'POST', body: { prompt } }));

export function useRemovePrompt(slug: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api<void>(`${base(slug)}/ai/prompts/${id}`, { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['marketing-ai', slug] }),
  });
}

// ------------------------------------------------------------ verification for other services

export const useVerifications = (slug: string) =>
  useQuery({ queryKey: ['marketing-verifications', slug], queryFn: () => api<SiteVerificationsDto>(`${base(slug)}/verifications`) });

export const useAddVerification = (slug: string) =>
  useViewChange(['marketing-verifications', slug], (body: { method: VerificationMethod; name: string; value: string; label?: string | null }) =>
    api<SiteVerificationsDto>(`${base(slug)}/verifications`, { method: 'POST', body }),
  );

export function useRemoveVerification(slug: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api<void>(`${base(slug)}/verifications/${id}`, { method: 'DELETE' }),
    // A removal that half failed still took it off the list.
    onSettled: () => qc.invalidateQueries({ queryKey: ['marketing-verifications', slug] }),
  });
}

// ------------------------------------------------------------ speed

export const useSiteSpeed = (slug: string) => useQuery({ queryKey: ['marketing-speed', slug], queryFn: () => api<SiteSpeedDto>(`${base(slug)}/speed`) });

export const useFetchSpeed = (slug: string) =>
  useViewChange(['marketing-speed', slug], () => api<SiteSpeedDto>(`${base(slug)}/speed/fetch`, { method: 'POST' }));

// ------------------------------------------------------------ top pages

export const useWatch = (slug: string) => useQuery({ queryKey: ['marketing-watch', slug], queryFn: () => api<SiteWatchDto>(`${base(slug)}/watch`) });

export const useCheckWatch = (slug: string) =>
  useViewChange(['marketing-watch', slug], () => api<SiteWatchDto>(`${base(slug)}/watch/check`, { method: 'POST' }));
