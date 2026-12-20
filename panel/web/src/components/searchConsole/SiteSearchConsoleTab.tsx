// @docs integrations/search-console
import { useState } from 'react';
import { Link } from 'react-router';
import type { SearchConsoleAddMethod, SearchPeriod } from '../../../../shared/schemas';
import type { SearchConsolePropertyDto, SearchRowDto, SiteSearchConsoleDto, SiteSearchReportDto } from '../../../../shared/types';
import { useRunJob } from '../../api/hooks';
import {
  useLinkSearchConsole,
  useSearchConsoleProperties,
  useSearchReport,
  useSearchSitemaps,
  useSiteSearchConsole,
  useSubmitSitemap,
  useUnlinkSearchConsole,
} from '../../api/searchConsole';
import { timeAgo } from '../../lib/format';
import { BarChart } from '../BarChart';
import { Button, Card, ConfirmDialog, EmptyState, ErrorNote, Segmented, Spinner, StatTile, inputClass } from '../ui';

const PERIODS: { id: SearchPeriod; label: string }[] = [
  { id: '7d', label: '7 days' },
  { id: '28d', label: '28 days' },
  { id: '3m', label: '3 months' },
  { id: '12m', label: '12 months' },
  { id: '16m', label: '16 months' },
  { id: 'all', label: 'All' },
];

const PERMISSION: Record<SearchConsolePropertyDto['permission'], string> = {
  owner: 'Owner',
  full: 'Full user',
  restricted: 'Restricted user',
  unverified: 'Not verified',
};

const kindLabel = (kind: SearchConsolePropertyDto['kind']) => (kind === 'domain' ? 'Domain' : 'URL prefix');
const dayTs = (day: string) => Date.parse(`${day}T00:00:00Z`);
const dayLabel = (ts: number) => new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
const fullDay = (day: string) => new Date(dayTs(day)).toLocaleDateString(undefined, { dateStyle: 'medium', timeZone: 'UTC' });
const percent = (v: number | null) => (v === null ? '–' : `${(v * 100).toFixed(1)}%`);
const position = (v: number | null) => (v === null ? '–' : v.toFixed(1));

/** A site's Search Console tab: its numbers once linked, else the properties to link it to and Add. */
export function SiteSearchConsoleTab({ slug }: { slug: string }) {
  const view = useSiteSearchConsole(slug);
  if (view.isError && !view.data) return <ErrorNote error={view.error} />;
  if (!view.data) return <Spinner />;
  const v = view.data;
  if (v.link) return <Linked slug={slug} view={v} />;
  if (!v.connected) {
    return (
      <Card title="Search Console">
        <p className="text-sm text-neutral-600">
          Connect a Google account first, under{' '}
          <Link className="underline" to="/settings?tab=search-console">
            Settings → Search Console
          </Link>
          .
        </p>
      </Card>
    );
  }
  return (
    <div className="space-y-4">
      <LinkCard slug={slug} view={v} />
      <AddCard slug={slug} view={v} />
    </div>
  );
}

function LinkCard({ slug, view }: { slug: string; view: SiteSearchConsoleDto }) {
  const link = useLinkSearchConsole(slug);
  const [other, setOther] = useState(false);
  const all = useSearchConsoleProperties(other);
  const [picked, setPicked] = useState('');
  const matched = new Set(view.matches.map((m) => m.property));
  const others = (all.data ?? []).filter((p) => !matched.has(p.property) && p.permission !== 'unverified');

  return (
    <Card title="Link to Search Console">
      <div className="space-y-3">
        {view.matchesError ? (
          <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{view.matchesError}</p>
        ) : view.matches.length === 0 ? (
          <p className="text-sm text-neutral-600">None of your Search Console properties covers this site.</p>
        ) : (
          <table className="w-full text-sm">
            <tbody>
              {view.matches.map((m) => (
                <tr key={m.property} className="border-t border-neutral-100 first:border-t-0">
                  <td className="py-2 pr-3 font-mono text-xs">{m.property}</td>
                  <td className="py-2 pr-3 text-xs text-neutral-600">{kindLabel(m.kind)}</td>
                  <td className="py-2 pr-3 text-xs text-neutral-600">{PERMISSION[m.permission]}</td>
                  <td className="py-2 text-right">
                    {m.permission === 'unverified' ? (
                      <span className="text-xs text-neutral-500">
                        {m.property === view.add.dns.property || m.property === view.add.file.property
                          ? 'Verify it with Add below'
                          : 'Verify it in Search Console'}
                      </span>
                    ) : (
                      <Button small variant="secondary" disabled={link.isPending} onClick={() => link.mutate(m.property)}>
                        Link
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {!other ? (
          <button type="button" className="text-xs text-neutral-500 underline" onClick={() => setOther(true)}>
            Link another property
          </button>
        ) : all.isError ? (
          <ErrorNote error={all.error} />
        ) : !all.data ? (
          <Spinner />
        ) : others.length === 0 ? (
          <p className="text-xs text-neutral-500">The account has no other verified property.</p>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <select className={`${inputClass} w-auto font-mono text-xs`} value={picked} onChange={(e) => setPicked(e.target.value)}>
              <option value="">Choose a property…</option>
              {/* A Domain property not among the matches covers none of the site's addresses: it would count nothing. */}
              {others.map((p) => (
                <option key={p.property} value={p.property} disabled={p.kind === 'domain'}>
                  {p.kind === 'domain' ? `${p.property} (none of this site's addresses)` : p.property}
                </option>
              ))}
            </select>
            <Button small variant="secondary" disabled={!picked || link.isPending} onClick={() => link.mutate(picked)}>
              Link
            </Button>
          </div>
        )}
        <ErrorNote error={link.error} />
      </div>
    </Card>
  );
}

const METHODS: { id: SearchConsoleAddMethod; label: string }[] = [
  { id: 'dns', label: 'Domain, by a DNS record' },
  { id: 'file', label: 'URL prefix, by a file' },
];

function AddCard({ slug, view }: { slug: string; view: SiteSearchConsoleDto }) {
  const run = useRunJob([['site-search-console', slug]]);
  const [method, setMethod] = useState<SearchConsoleAddMethod>(view.add.dns.problem && !view.add.file.problem ? 'file' : 'dns');
  const option = view.add[method];
  const busy = run.busy('add') || run.isPending;

  return (
    <Card title="Add to Search Console">
      <div className="space-y-3">
        <p className="measure text-sm text-neutral-600">Adds the site as a new property, verifies it, and links it here.</p>
        <Segmented small options={METHODS} value={method} onChange={setMethod} label="Property" />
        <p className="text-sm">
          <span className="text-neutral-500">Property: </span>
          <code className="text-xs">{option.property}</code>
        </p>
        <p className="measure text-xs text-neutral-500">
          {method === 'dns'
            ? 'Covers every address of the domain. The panel adds a TXT record in Cloudflare.'
            : "Covers this address only. The panel puts a small file in the site's web root."}{' '}
          It stays: Google checks it again from time to time.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <span title={option.problem ?? undefined}>
            <Button
              disabled={option.problem !== null || busy}
              onClick={() => run.mutate({ path: `/api/sites/${slug}/search-console/add`, body: { method }, action: 'add' })}
            >
              {busy ? 'Adding…' : 'Add to Search Console'}
            </Button>
          </span>
          {option.problem && <span className="text-xs text-neutral-500">{option.problem}</span>}
        </div>
        <ErrorNote error={run.error} />
      </div>
    </Card>
  );
}

function Linked({ slug, view }: { slug: string; view: SiteSearchConsoleDto }) {
  const link = view.link!;
  const [period, setPeriod] = useState<SearchPeriod>('28d');
  const [unlinking, setUnlinking] = useState(false);
  const unlink = useUnlinkSearchConsole(slug);
  const report = useSearchReport(slug, period, true);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="text-sm">
            <code className="text-xs">{link.property}</code>
            <span className="text-neutral-500">
              {' '}
              · linked {link.linkedBy ? `by ${link.linkedBy} ` : ''}
              {timeAgo(link.linkedAt)}
            </span>
          </div>
          {link.onlyHosts && link.onlyHosts.length > 0 && <p className="text-xs text-neutral-500">Only pages on {link.onlyHosts.join(', ')}.</p>}
        </div>
        <Button small variant="ghost" onClick={() => setUnlinking(true)}>
          Unlink
        </Button>
      </div>

      {!view.connected ? (
        <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
          Not updating: no Google account is connected.{' '}
          <Link className="underline" to="/settings?tab=search-console">
            Connect one
          </Link>
        </p>
      ) : link.onlyHosts?.length === 0 ? (
        <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
          Not updating: none of the site's addresses is in this property any more. Unlink it to link another.
        </p>
      ) : (
        link.syncError && <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">The last fetch failed. {link.syncError}</p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <Segmented small options={PERIODS} value={period} onChange={setPeriod} label="Period" />
        <span className="text-xs text-neutral-500">
          Google Search · {link.syncedAt ? `fetched ${timeAgo(link.syncedAt)}` : 'not fetched yet'}
        </span>
      </div>

      {report.isError && !report.data ? (
        <ErrorNote error={report.error} />
      ) : !report.data ? (
        <Spinner />
      ) : (
        <Numbers report={report.data} />
      )}

      <SitemapsCard slug={slug} />

      {unlinking && (
        <ConfirmDialog
          title="Unlink from Search Console?"
          confirmLabel="Unlink"
          message="The numbers kept for this site are deleted. The property stays in your Search Console."
          onConfirm={() => unlink.mutate(undefined, { onSettled: () => setUnlinking(false) })}
          onClose={() => setUnlinking(false)}
        />
      )}
      <ErrorNote error={unlink.error} />
    </div>
  );
}

function Numbers({ report: r }: { report: SiteSearchReportDto }) {
  if (!r.from || !r.to) return <EmptyState>Google has no numbers for this property yet.</EmptyState>;
  const days = Math.max(1, r.days.length);
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatTile label="Clicks" value={r.totals.clicks.toLocaleString()} sub={`${Math.round(r.totals.clicks / days).toLocaleString()} a day`} />
        <StatTile label="Impressions" value={r.totals.impressions.toLocaleString()} sub="times shown in results" />
        <StatTile label="CTR" value={percent(r.totals.ctr)} sub="clicks per impression" />
        <StatTile label="Average position" value={position(r.totals.position)} sub="1 is the top result" />
      </div>

      <Card title="Clicks per day">
        <BarChart
          data={r.days.map((d) => ({
            ts: dayTs(d.day),
            value: d.clicks,
            detail: [`${d.impressions.toLocaleString()} impressions`, ...(d.position !== null ? [`position ${d.position.toFixed(1)}`] : [])],
          }))}
          formatValue={(v) => `${v.toLocaleString()} ${v === 1 ? 'click' : 'clicks'}`}
          formatLabel={dayLabel}
          emptyLabel="No clicks in this period."
        />
        <p className="mt-2 text-xs text-neutral-400">
          {fullDay(r.from)} to {fullDay(r.to)}, Pacific Time.
          {r.incompleteFrom && r.incompleteFrom <= r.to ? ` From ${fullDay(r.incompleteFrom)} on, Google may still change the numbers.` : ''}
        </p>
      </Card>

      {r.liveError && <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">Top searches and pages: {r.liveError}</p>}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Top searches">
          <TopTable rows={r.queries} empty="No searches in this period." />
        </Card>
        <Card title="Top pages">
          <TopTable rows={r.pages} empty="No pages in this period." pages />
        </Card>
      </div>
    </>
  );
}

function TopTable({ rows, empty, pages = false }: { rows: SearchRowDto[] | null; empty: string; pages?: boolean }) {
  if (rows === null) return <EmptyState>Not available.</EmptyState>;
  if (rows.length === 0) return <EmptyState>{empty}</EmptyState>;
  return (
    <table className="w-full table-fixed text-sm">
      <thead>
        <tr className="text-left text-xs text-neutral-500">
          <th className="pb-1 font-normal">{pages ? 'Page' : 'Search'}</th>
          <th className="w-16 pb-1 text-right font-normal">Clicks</th>
          <th className="w-24 pb-1 text-right font-normal">Impressions</th>
          <th className="w-16 pb-1 text-right font-normal">Position</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.key} className="border-t border-neutral-100">
            <td className="truncate py-1.5 pr-2" title={row.key}>
              {pages ? (
                <a className="hover:underline" href={row.key} target="_blank" rel="noreferrer">
                  {pathOf(row.key)}
                </a>
              ) : (
                row.key
              )}
            </td>
            <td className="py-1.5 text-right tabular-nums">{row.clicks.toLocaleString()}</td>
            <td className="py-1.5 text-right tabular-nums text-neutral-600">{row.impressions.toLocaleString()}</td>
            <td className="py-1.5 text-right tabular-nums text-neutral-600">{row.position.toFixed(1)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** A page's path, which is what tells pages of one site apart. */
function pathOf(url: string): string {
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}`;
  } catch {
    return url;
  }
}

function SitemapsCard({ slug }: { slug: string }) {
  const sitemaps = useSearchSitemaps(slug, true);
  const submit = useSubmitSitemap(slug);
  const [url, setUrl] = useState<string | null>(null);
  const data = sitemaps.data;
  const value = url ?? (data && !data.sitemaps.some((s) => s.path === data.suggested) ? (data.suggested ?? '') : '');

  return (
    <Card title="Sitemaps">
      <div className="space-y-3">
        {sitemaps.isError && !data ? (
          <ErrorNote error={sitemaps.error} />
        ) : !data ? (
          <Spinner />
        ) : data.sitemaps.length === 0 ? (
          <p className="text-sm text-neutral-600">Google has no sitemap for this property yet.</p>
        ) : (
          <table className="w-full text-sm">
            <tbody>
              {data.sitemaps.map((s) => (
                <tr key={s.path} className="border-t border-neutral-100 first:border-t-0">
                  <td className="py-2 pr-3 font-mono text-xs">{s.path}</td>
                  <td className="py-2 pr-3 text-xs text-neutral-600">
                    {s.isPending ? 'Waiting for Google' : s.lastDownloaded ? `Read ${timeAgo(Date.parse(s.lastDownloaded))}` : 'Not read yet'}
                  </td>
                  <td className="py-2 pr-3 text-xs text-neutral-600">{s.submitted !== null ? `${s.submitted.toLocaleString()} addresses` : ''}</td>
                  <td className={`py-2 text-right text-xs ${s.errors > 0 ? 'text-red-700' : s.warnings > 0 ? 'text-amber-800' : 'text-neutral-400'}`}>
                    {s.errors > 0 ? `${s.errors} errors` : s.warnings > 0 ? `${s.warnings} warnings` : 'No errors'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (value.trim()) submit.mutate(value.trim(), { onSuccess: () => setUrl(null) });
          }}
        >
          <input
            className={`${inputClass} max-w-md flex-1 font-mono text-xs`}
            value={value}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://example.com/sitemap.xml"
            aria-label="Sitemap address"
          />
          <Button small type="submit" variant="secondary" disabled={!value.trim() || submit.isPending}>
            {submit.isPending ? 'Submitting…' : 'Submit sitemap'}
          </Button>
        </form>
        <ErrorNote error={submit.error} />
      </div>
    </Card>
  );
}
