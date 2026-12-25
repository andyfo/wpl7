// @docs marketing/bing
import { Link } from 'react-router';
import type { BacklinkDto, SiteBingDto } from '../../../../../shared/marketing/types';
import { BarChart } from '../../../components/BarChart';
import { Button, Card, EmptyState, ErrorNote, OutLink, Spinner, StatTile } from '../../../components/ui';
import { timeAgo } from '../../../lib/format';
import { useSiteBing, useSyncBing } from '../api/views';

const dayTs = (day: string) => Date.parse(`${day}T00:00:00Z`);
const dayLabel = (ts: number) => new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
const pathOf = (url: string) => {
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}`;
  } catch {
    return url;
  }
};
const hostOf = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
};

/** A site's Bing view: Bing Webmaster Tools' numbers, its crawl, and who links to the site. */
export function SiteBing({ slug }: { slug: string }) {
  const q = useSiteBing(slug);
  const sync = useSyncBing(slug);
  if (q.isError && !q.data) return <ErrorNote error={q.error} />;
  if (!q.data) return <Spinner />;
  const d = q.data;

  if (!d.keySet) {
    return (
      <Card title="Bing">
        <p className="measure text-sm text-neutral-600">
          Add a Bing Webmaster Tools key under{' '}
          <Link className="underline" to="/settings?tab=marketing">
            Settings → Marketing
          </Link>{' '}
          to see Bing's clicks, searches and links here. Bing's numbers include Copilot.
        </p>
      </Card>
    );
  }
  if (!d.site || !d.verified) {
    return (
      <Card title="Bing">
        <p className="measure text-sm text-neutral-600">
          {!d.used
            ? 'The site is not in Bing Webmaster Tools. To add it, set it up on the Overview with Bing ticked.'
            : `${d.site ? 'Bing has not verified the site yet.' : 'The site is not in Bing Webmaster Tools yet.'} Set it up, or set it up again, on the Overview.`}
        </p>
        {d.keyProblem && <p className="mt-2 text-sm text-red-700">{d.keyProblem}</p>}
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-neutral-500">
          Bing Webmaster Tools · {d.syncedAt ? `fetched ${timeAgo(d.syncedAt)}` : 'not fetched yet'}
        </span>
        <Button small variant="secondary" onClick={() => sync.mutate(undefined)} busy={sync.isPending}>
          Fetch now
        </Button>
      </div>
      {(d.keyProblem ?? d.syncError) && <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">{d.keyProblem ?? d.syncError}</p>}
      <ErrorNote error={sync.error} />

      <div className="grid gap-4 sm:grid-cols-2">
        <StatTile label="Clicks" value={d.totals.clicks.toLocaleString()} sub="last 28 days, Copilot included" />
        <StatTile label="Impressions" value={d.totals.impressions.toLocaleString()} sub="times shown in results" />
      </div>

      <Card title="Clicks per day">
        <BarChart
          data={d.days.map((x) => ({
            ts: dayTs(x.day),
            value: x.clicks ?? 0,
            detail: [
              ...(x.impressions !== null ? [`${x.impressions.toLocaleString()} impressions`] : []),
              ...(x.crawled !== null ? [`${x.crawled.toLocaleString()} pages crawled`] : []),
              ...(x.crawlErrors ? [`${x.crawlErrors.toLocaleString()} crawl errors`] : []),
            ],
          }))}
          formatValue={(v) => `${v.toLocaleString()} ${v === 1 ? 'click' : 'clicks'}`}
          formatLabel={dayLabel}
          emptyLabel="Bing has no numbers for the site yet."
        />
      </Card>

      {d.liveError && <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">From Bing now: {d.liveError}</p>}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Top searches">
          {d.queries === null ? (
            <EmptyState>Not available.</EmptyState>
          ) : d.queries.length === 0 ? (
            <EmptyState>No searches yet.</EmptyState>
          ) : (
            <table className="w-full table-fixed text-sm">
              <thead>
                <tr className="text-left text-xs text-neutral-500">
                  <th className="pb-1 font-normal">Search</th>
                  <th className="w-16 pb-1 text-right font-normal">Clicks</th>
                  <th className="w-24 pb-1 text-right font-normal">Impressions</th>
                  <th className="w-16 pb-1 text-right font-normal">Position</th>
                </tr>
              </thead>
              <tbody>
                {d.queries.map((r) => (
                  <tr key={r.key} className="border-t border-neutral-100">
                    <td className="truncate py-1.5 pr-2" title={r.key}>
                      {r.key}
                    </td>
                    <td className="py-1.5 text-right tabular-nums">{r.clicks.toLocaleString()}</td>
                    <td className="py-1.5 text-right tabular-nums text-neutral-600">{r.impressions.toLocaleString()}</td>
                    <td className="py-1.5 text-right tabular-nums text-neutral-600">{r.position === null ? '–' : r.position.toFixed(1)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
        <Card title="Most linked pages">
          {d.linkedPages === null ? (
            <EmptyState>Not available.</EmptyState>
          ) : d.linkedPages.length === 0 ? (
            <EmptyState>Bing knows of no links to the site yet.</EmptyState>
          ) : (
            <table className="w-full table-fixed text-sm">
              <tbody>
                {d.linkedPages.map((p) => (
                  <tr key={p.url} className="border-t border-neutral-100 first:border-t-0">
                    <td className="truncate py-1.5 pr-2" title={p.url}>
                      {pathOf(p.url)}
                    </td>
                    <td className="w-28 py-1.5 text-right tabular-nums text-neutral-600">{p.count.toLocaleString()} links</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      </div>

      <LinksCard links={d.links} />
      <SitemapsCard d={d} />
      <IssuesCard d={d} />
    </div>
  );
}

function LinkList({ rows }: { rows: BacklinkDto[] }) {
  return (
    <ul className="space-y-1.5 text-sm">
      {rows.map((l) => (
        <li key={`${l.source} ${l.target}`} className="min-w-0">
          <OutLink href={l.source}>{hostOf(l.source)}</OutLink>
          <span className="text-neutral-500"> → {pathOf(l.target)}</span>
          {l.anchor && <span className="block truncate text-xs text-neutral-400">“{l.anchor}”</span>}
        </li>
      ))}
    </ul>
  );
}

function LinksCard({ links }: { links: SiteBingDto['links'] }) {
  return (
    <Card title="Links to the site">
      {links.readAt === null ? (
        <EmptyState>Read once a week. Not read yet.</EmptyState>
      ) : (
        <div className="grid gap-6 lg:grid-cols-2">
          <div>
            <h3 className="mb-2 text-xs font-medium uppercase tracking-wide text-neutral-500">New</h3>
            {links.fresh.length === 0 ? <p className="text-sm text-neutral-500">None since the last read.</p> : <LinkList rows={links.fresh} />}
          </div>
          <div>
            <h3 className="mb-2 text-xs font-medium uppercase tracking-wide text-neutral-500">Lost</h3>
            {links.lost.length === 0 ? <p className="text-sm text-neutral-500">None lost.</p> : <LinkList rows={links.lost} />}
          </div>
          <p className="text-xs text-neutral-400 lg:col-span-2">As Bing knows them, for the site's most linked pages. Read {timeAgo(links.readAt)}.</p>
        </div>
      )}
    </Card>
  );
}

function SitemapsCard({ d }: { d: SiteBingDto }) {
  if (d.sitemaps === null) return null;
  return (
    <Card title="Sitemaps in Bing">
      {d.sitemaps.length === 0 ? (
        <EmptyState>Bing has no sitemap for the site. Set it up again on the Overview to send it.</EmptyState>
      ) : (
        <table className="w-full text-sm">
          <tbody>
            {d.sitemaps.map((s) => (
              <tr key={s.url} className="border-t border-neutral-100 first:border-t-0">
                <td className="py-2 pr-3 font-mono text-xs">{s.url}</td>
                <td className="py-2 pr-3 text-xs text-neutral-600">{s.status ?? ''}</td>
                <td className="py-2 pr-3 text-xs text-neutral-600">{s.lastCrawled ? `Read ${timeAgo(s.lastCrawled)}` : 'Not read yet'}</td>
                <td className="py-2 text-right text-xs text-neutral-600">{s.urlCount !== null ? `${s.urlCount.toLocaleString()} addresses` : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

function IssuesCard({ d }: { d: SiteBingDto }) {
  if (d.issues === null) return null;
  return (
    <Card title="Crawl issues">
      {d.issues.length === 0 ? (
        <EmptyState>Bing reports no crawl issues.</EmptyState>
      ) : (
        <table className="w-full table-fixed text-sm">
          <tbody>
            {d.issues.map((i) => (
              <tr key={i.url} className="border-t border-neutral-100 first:border-t-0 align-top">
                <td className="truncate py-1.5 pr-2" title={i.url}>
                  {pathOf(i.url)}
                </td>
                <td className="w-16 py-1.5 text-right text-xs tabular-nums text-neutral-600">{i.httpCode ?? ''}</td>
                <td className="w-64 py-1.5 pl-3 text-xs text-neutral-600">{i.issues.join(', ')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}
