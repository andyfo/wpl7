// @docs sites/visitors
import { useState } from 'react';
import { cidrInputProblem, parseIp, visitorKey } from '../../../../shared/cidr';
import type { TrafficExclusionDto } from '../../../../shared/types';
import { useAddTrafficExclusion, useRemoveTrafficExclusion } from '../../api/hooks';
import { timeAgo } from '../../lib/format';
import { Button, Card, EmptyState, ErrorNote, Field, Modal, Segmented, Spinner, inputClass } from '../ui';

const SCOPES = [
  { id: 'site', label: 'This site' },
  { id: 'all', label: 'All sites' },
] as const;

/**
 * What "Don't count" in Busiest addresses fills in: the address, or an IPv6 visitor's /64. A
 * home or office hands its devices new addresses within the /64 all the time, so the single
 * address would soon count again.
 */
export function exclusionFor(ip: string): string {
  const parsed = parseIp(ip);
  return parsed?.family === 6 ? (visitorKey(parsed)?.text ?? ip) : ip;
}

/** Leave an address or range out of this site's visitor statistics, or out of every site's. */
export function DontCountDialog({ address: initial, siteSlug, onClose }: { address?: string; siteSlug: string; onClose: () => void }) {
  const [address, setAddress] = useState(initial ?? '');
  const [scope, setScope] = useState<(typeof SCOPES)[number]['id']>('site');
  const [note, setNote] = useState('');
  const add = useAddTrafficExclusion();
  const problem = address.trim() ? cidrInputProblem(address) : null;

  return (
    <Modal title="Don't count an address" onClose={onClose}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          add.mutate(
            { address: address.trim(), ...(scope === 'site' ? { siteSlug } : {}), ...(note.trim() ? { note: note.trim() } : {}) },
            { onSuccess: onClose },
          );
        }}
      >
        <Field label="Address or range" hint={address.includes(':') ? 'For IPv6, the /64 covers every address one home or office uses.' : undefined}>
          <input
            className={`${inputClass} font-mono`}
            autoFocus={!initial}
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder="203.0.113.7"
          />
        </Field>
        {problem && <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">{problem}</p>}
        <div>
          <div className="mb-1 text-sm font-medium text-neutral-700">Applies to</div>
          <Segmented small options={SCOPES} value={scope} onChange={setScope} label="Applies to" />
        </div>
        <Field label="Note" width="lg">
          <input className={inputClass} maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} placeholder="The office" />
        </Field>
        <p className="text-xs text-neutral-500">Not counted from now on. Visits already counted stay.</p>
        <ErrorNote error={add.error} />
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={!address.trim() || problem !== null || add.isPending}>
            Don't count
          </Button>
        </div>
      </form>
    </Modal>
  );
}

/** The addresses this site's statistics leave out - its own and those for all sites - each with a way back. */
export function NotCountedCard({ items, error, onAdd }: { items: TrafficExclusionDto[] | undefined; error: unknown; onAdd: () => void }) {
  const remove = useRemoveTrafficExclusion();
  return (
    <Card
      title="Not counted"
      action={
        <Button small variant="secondary" onClick={onAdd}>
          Add an address
        </Button>
      }
    >
      {!items ? (
        error ? <ErrorNote error={error} /> : <Spinner />
      ) : items.length === 0 ? (
        <EmptyState>Every address is counted.</EmptyState>
      ) : (
        <table className="w-full text-sm">
          <tbody>
            {items.map((x) => (
              <tr key={x.id} className="border-t border-neutral-100 first:border-t-0">
                <td className="py-2 pr-3 font-mono text-xs">{x.address}</td>
                <td className="py-2 pr-3 text-xs text-neutral-600">{x.note}</td>
                <td className="py-2 pr-3 text-xs text-neutral-600">{x.siteSlug === null ? 'All sites' : 'This site'}</td>
                <td className="py-2 pr-3 text-xs text-neutral-400">
                  {x.createdBy && `by ${x.createdBy} `}
                  {timeAgo(x.createdAt)}
                </td>
                <td className="py-2 text-right">
                  <Button
                    small
                    variant="ghost"
                    disabled={remove.isPending}
                    title={x.siteSlug === null ? 'Counts it again on all sites' : undefined}
                    onClick={() => remove.mutate(x.id)}
                  >
                    Count again
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <ErrorNote error={remove.error} />
      <p className="mt-2 text-xs text-neutral-400">Left out while listed. Nothing is filled in later.</p>
    </Card>
  );
}
