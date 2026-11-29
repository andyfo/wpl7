// @docs sites/groups
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './client';
import type { SiteGroupsDto } from '../../../shared/siteGroups';

const KEY = ['site-groups'] as const;
const CHANGE = ['site-groups', 'change'] as const;

export const useSiteGroups = () =>
  useQuery({
    queryKey: KEY,
    queryFn: () => api<SiteGroupsDto>('/api/site-groups'),
    // As often as the site list: another admin's groups show up as their sites would.
    refetchInterval: 15_000,
  });

export interface SiteGroupRequest {
  method: 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  path: string;
  body?: unknown;
  /** The groups as the change leaves them, shown until the panel answers. */
  optimistic?: (groups: SiteGroupsDto) => SiteGroupsDto;
}

/**
 * Every change to the groups. One dragged into place shows there at once: waiting for the answer
 * would put the row back where it came from for a moment. The list is read again once the last of
 * several quick changes is answered, which also takes back one the panel refused: a copy kept from
 * before it would undo the changes made after it. `onError` hears of every refusal, the ones a
 * later change overlapped too, which the mutation's own `error` does not.
 *
 * The changes go out one at a time, in the order they were made (`scope`): A–Z then Z–A must end
 * Z–A however the network orders two requests. Each still shows at once: a change waiting its turn
 * runs `onMutate` first.
 */
export function useSiteGroupChange(opts: { onError?: (err: unknown) => void } = {}) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: CHANGE,
    scope: { id: 'site-groups' },
    mutationFn: (req: SiteGroupRequest) => api<unknown>(req.path, { method: req.method, body: req.body }),
    onMutate: async (req) => {
      await qc.cancelQueries({ queryKey: KEY, exact: true });
      const now = qc.getQueryData<SiteGroupsDto>(KEY);
      if (now && req.optimistic) qc.setQueryData(KEY, req.optimistic(now));
    },
    onError: (err) => opts.onError?.(err),
    onSettled: () => {
      if (qc.isMutating({ mutationKey: CHANGE }) <= 1) void qc.invalidateQueries({ queryKey: KEY, exact: true });
    },
  });
}
