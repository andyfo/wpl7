// @docs marketing/sites
import { Link } from 'react-router';
import type { MarketingFleetRowDto } from '../../../../../shared/marketing/types';
import { useMeta } from '../../../api/hooks';
import { Icon } from '../../../components/Icon';
import { Card, EmptyState, ErrorNote, Spinner } from '../../../components/ui';
import { timeAgo } from '../../../lib/format';
import { moduleOn } from '../../index';
import { useMarketingSites } from '../api/marketing';

/** Sites → Marketing: the sites that use Marketing at a glance, and the way to the others. */
export function MarketingSites() {
  const meta = useMeta();
  if (!meta.data) return <Spinner />;
  if (!moduleOn(meta.data, 'marketing')) {
    return (
      <EmptyState>
        Marketing is off. Turn it on in <Link to="/settings?tab=marketing" className="underline">Settings → Marketing</Link>.
      </EmptyState>
    );
  }
  return <FleetTable />;
}

function FleetTable() {
  const q = useMarketingSites();
  const rows = q.data ?? [];
  // Marketing is for the sites someone wants it for: the others do not stand between them.
  const used = rows.filter((r) => r.setUpAt !== null || r.clicks !== null);
  const others = rows.filter((r) => !used.includes(r));
  return (
    <div className="space-y-6">
      <h1 className="page-title">Marketing</h1>
      {q.isError && !q.data ? (
        <ErrorNote error={q.error} />
      ) : !q.data ? (
        <Spinner />
      ) : rows.length === 0 ? (
        <EmptyState>No sites yet.</EmptyState>
      ) : (
        <>
          {used.length > 0 ? <UsedTable rows={used} /> : <EmptyState>No site is set up yet. Choose one below, then Set up.</EmptyState>}
          {others.length > 0 && <OtherSites rows={others} open={used.length === 0} />}
        </>
      )}
    </div>
  );
}

const addressOf = (row: MarketingFleetRowDto) => row.url?.replace(/^https?:\/\//, '').replace(/\/$/, '');

function UsedTable({ rows }: { rows: MarketingFleetRowDto[] }) {
  return (
    <Card>
      <div className="overflow-x-auto">
        <table className="w-full min-w-xl text-sm">
          <thead>
            <tr className="text-left text-xs uppercase tracking-wide text-neutral-400">
              <th className="pb-2 pr-3">Site</th>
              <th className="pb-2 pr-3">Search engines</th>
              <th className="pb-2 pr-3">Last sent</th>
              <th className="pb-2 pr-3">Checks</th>
              <th className="pb-2 pr-3 text-right" title="Google Search Console, last 28 days">
                Clicks
              </th>
              <th className="pb-2 text-right" title="Google Search Console, last 28 days">
                Shown
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.slug} className="border-t border-neutral-100">
                <td className="py-2 pr-3">
                  <Link to={`/sites/${row.slug}?tab=marketing`} className="font-medium text-neutral-800 hover:underline">
                    {row.title}
                  </Link>
                  {row.url && <span className="block truncate text-xs text-neutral-400">{addressOf(row)}</span>}
                </td>
                <td className="py-2 pr-3 text-neutral-600">
                  {/* Set up or not, nothing is sent for a site that has only its dev address. */}
                  {row.isLive && row.setUpAt ? (row.notify ? 'Set up' : 'Set up, not sending') : <span className="text-neutral-400">{row.isLive ? 'Not set up' : 'Not live'}</span>}
                </td>
                <td className={`py-2 pr-3 text-xs ${row.lastSendOk === false ? 'text-red-700' : 'text-neutral-500'}`}>
                  {row.lastSentAt ? `${timeAgo(row.lastSentAt)}${row.lastSendOk === false ? ', failed' : ''}` : '–'}
                </td>
                <td className="py-2 pr-3 text-xs">
                  {row.problems > 0 ? (
                    <span className="text-red-700">{row.problems === 1 ? '1 problem' : `${row.problems} problems`}</span>
                  ) : row.warnings > 0 ? (
                    <span className="text-amber-700">{row.warnings === 1 ? '1 warning' : `${row.warnings} warnings`}</span>
                  ) : row.setUpAt ? (
                    <span className="text-emerald-700">Fine</span>
                  ) : (
                    <span className="text-neutral-400">–</span>
                  )}
                </td>
                <td className="py-2 pr-3 text-right tabular-nums">{row.clicks === null ? <span className="text-neutral-300">–</span> : row.clicks.toLocaleString()}</td>
                <td className="py-2 text-right tabular-nums">{row.impressions === null ? <span className="text-neutral-300">–</span> : row.impressions.toLocaleString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

/** The sites that use none of it: folded, and each a click from its Set up. */
function OtherSites({ rows, open }: { rows: MarketingFleetRowDto[]; open: boolean }) {
  return (
    <details className="group/others text-sm" open={open}>
      <summary className="flex cursor-pointer list-none items-center gap-1 text-neutral-600 hover:text-neutral-800 [&::-webkit-details-marker]:hidden">
        {rows.length === 1 ? '1 site not set up' : `${rows.length} sites not set up`}
        <span className="transition-transform group-open/others:rotate-180">
          <Icon name="chevron" size={12} />
        </span>
      </summary>
      <ul className="mt-3 grid gap-x-6 gap-y-2 sm:grid-cols-2 lg:grid-cols-3">
        {rows.map((row) => (
          <li key={row.slug} className="min-w-0">
            <Link to={`/sites/${row.slug}?tab=marketing`} className="text-neutral-800 hover:underline">
              {row.title}
            </Link>
            <span className="block truncate text-xs text-neutral-400">{row.isLive ? addressOf(row) : 'Not live'}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}
