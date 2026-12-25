// @docs marketing/sites
import { Link } from 'react-router';
import { useMeta } from '../../../api/hooks';
import { Card, EmptyState, ErrorNote, Spinner } from '../../../components/ui';
import { timeAgo } from '../../../lib/format';
import { moduleOn } from '../../index';
import { useMarketingSites } from '../api/marketing';

/** Sites → Marketing: every site's search engines at a glance. */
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
  return (
    <div className="space-y-6">
      <h1 className="page-title">Marketing</h1>
      {q.isError && !q.data ? (
        <ErrorNote error={q.error} />
      ) : !q.data ? (
        <Spinner />
      ) : q.data.length === 0 ? (
        <EmptyState>No sites yet.</EmptyState>
      ) : (
        <Card>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wide text-neutral-400">
                <th className="pb-2">Site</th>
                <th className="pb-2">Search engines</th>
                <th className="pb-2">Last sent</th>
                <th className="pb-2">Checks</th>
                <th className="pb-2 text-right" title="Google Search Console, last 28 days">
                  Clicks
                </th>
                <th className="pb-2 text-right" title="Google Search Console, last 28 days">
                  Shown
                </th>
              </tr>
            </thead>
            <tbody>
              {q.data.map((row) => (
                <tr key={row.slug} className="border-t border-neutral-100">
                  <td className="py-2 pr-3">
                    <Link to={`/sites/${row.slug}?tab=marketing`} className="font-medium text-neutral-800 hover:underline">
                      {row.title}
                    </Link>
                    {row.url && <span className="block truncate text-xs text-neutral-400">{row.url.replace(/^https?:\/\//, '').replace(/\/$/, '')}</span>}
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
        </Card>
      )}
    </div>
  );
}
