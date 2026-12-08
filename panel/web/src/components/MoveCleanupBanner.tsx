// @docs sites/move, sites/overview
import { useState } from 'react';
import type { MoveCheckDto, SiteDetail } from '../../../shared/types';
import { api } from '../api/client';
import { useRunJob } from '../api/hooks';
import { formatClock, timeAgo } from '../lib/format';
import { Icon } from './Icon';
import { useFollowJob, useJobSnapshots } from './jobConsole/context';
import { Button, ErrorNote } from './ui';

type Cleanup = NonNullable<SiteDetail['pendingMoveCleanup']>;

const dayAndTime = (ts: number) => new Date(ts).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/**
 * After a move, while its old copy waits on the old server: the hostnames it waits for, the daily
 * check of them run now, and Finalize now to remove it whatever DNS says.
 */
export function MoveCleanupBanner({ slug, cleanup }: { slug: string; cleanup: Cleanup }) {
  const finalize = useRunJob([['site', slug]]);
  const follow = useFollowJob();
  const snapshots = useJobSnapshots();
  const [checking, setChecking] = useState(false);
  const [check, setCheck] = useState<{ result: MoveCheckDto; at: number } | null>(null);
  const [checkError, setCheckError] = useState<unknown>(null);

  const runCheck = async () => {
    setChecking(true);
    setCheckError(null);
    try {
      const result = await api<MoveCheckDto>(`/api/sites/${slug}/move/check`, { method: 'POST' });
      // The site reads again once the removal ends, which takes this banner away.
      if (result.job) follow(result.job, { refresh: [['site', slug]] });
      setCheck({ result, at: Date.now() });
    } catch (err) {
      setCheckError(err);
    } finally {
      setChecking(false);
    }
  };

  // The removal the check queued: until it ends, either button would only be refused.
  const removalId = check?.result.job?.id ?? null;
  const removing = removalId !== null && snapshots.get(removalId)?.refreshed !== true;
  const working = checking || removing || finalize.active;
  const hosts = cleanup.hostsPending;

  return (
    <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
      <div className="font-medium">Move cleanup pending</div>
      <p className="mt-1">
        A frozen copy from the last move is still on <b>{cleanup.sourceServerName}</b>
        {hosts.length > 0 ? (
          <>
            {' '}— removed once {hosts.join(', ')} point
            {hosts.length === 1 ? 's' : ''} at <code>{cleanup.targetIp}</code> (checked daily).
          </>
        ) : (
          <> — finalize to remove it.</>
        )}
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {hosts.length > 0 && (
          <Button small variant="secondary" busy={checking || removing} disabled={working} onClick={() => void runCheck()}>
            Check now
          </Button>
        )}
        <Button
          small
          busy={finalize.active}
          disabled={working}
          onClick={() => finalize.mutate({ path: `/api/sites/${slug}/move/finalize` })}
        >
          Finalize now
        </Button>
        <span className="ml-1 text-xs">since {timeAgo(cleanup.since)}</span>
      </div>
      {check && <CheckResult result={check.result} at={check.at} removing={removing} />}
      {(checkError || finalize.error) && (
        <div className="mt-2">
          <ErrorNote error={checkError ?? finalize.error} />
        </div>
      )}
    </div>
  );
}

/** Where each hostname pointed at the last Check now, and what comes of it. */
function CheckResult({ result, at, removing }: { result: MoveCheckDto; at: number; removing: boolean }) {
  const passed = result.hosts.every((h) => h.ok);
  const outcome = removing
    ? 'Removing the old copy.'
    : passed && !result.job
      ? `Removed by the daily check after ${dayAndTime(result.dueAt)}, a day after the move.`
      : result.hosts.some((h) => h.ipv6.length > 0)
        ? "IPv6 addresses aren't checked: use Finalize now once they're right."
        : '';
  return (
    <div className="mt-3">
      <ul className="space-y-1">
        {result.hosts.map((h) => {
          const addresses = [...h.ipv4, ...h.ipv6];
          return (
            <li key={h.host} className="flex flex-wrap items-center gap-x-2">
              <span className={h.ok ? 'text-emerald-700' : 'text-red-700'}>
                <Icon name={h.ok ? 'check' : 'close'} size={14} />
              </span>
              <span className="sr-only">{h.ok ? 'Points at the new server:' : 'Not yet:'}</span>
              <span className="font-medium">{h.host}</span>
              {addresses.length > 0 ? <code>{addresses.join(', ')}</code> : <span>no address</span>}
            </li>
          );
        })}
      </ul>
      <p className="mt-2 text-xs">
        Checked at {formatClock(at)}. {outcome}
      </p>
    </div>
  );
}
