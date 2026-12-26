import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../api/client';

/** The module's on switch (PUT /api/modules/marketing): the sidebar, the site tabs and the pages follow /api/meta. */
export function useMarketingSwitch() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (enabled: boolean) => api<{ items: { id: string; enabled: boolean }[] }>('/api/modules/marketing', { method: 'PUT', body: { enabled } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['meta'] }),
  });
}

/** Everything Marketing kept, deleted (DELETE /api/modules/marketing/data). Only while it is off. */
export function useDeleteMarketingData() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<void>('/api/modules/marketing/data', { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries(),
  });
}
