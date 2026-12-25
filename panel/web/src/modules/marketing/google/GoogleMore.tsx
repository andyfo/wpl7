// @docs marketing/google
import { useState } from 'react';
import type { ChartMarkDto, GoogleExtraKind, PageIndexDto, SiteGoogleExtrasDto } from '../../../../../shared/marketing/types';
import type { BarMark } from '../../../components/BarChart';
import { Button, Card, EmptyState, ErrorNote, OutLink, Segmented, Spinner, StatTile, inputClass } from '../../../components/ui';
import { timeAgo } from '../../../lib/format';
import { type IndexFilter, useNearPageOne, usePagesInGoogle, useTrackSearch, useUntrackSearch } from '../api/views';

const dayTs = (day: string) => Date.parse(`${day}T00:00:00Z`);

/** A one-day mark draws as a dashed line (a border colour); a longer one as a band (a background). */
const MARK: Record<ChartMarkDto['kind'], { label: string; line: string; band: string; swatch: string }> = {
  live: { label: 'Went live', line: 'border-emerald-500', band: 'bg-emerald-200/40', swatch: 'bg-emerald-500' },
  domains: { label: 'Domains', line: 'border-emerald-500', band: 'bg-emerald-200/40', swatch: 'bg-emerald-500' },
  update: { label: 'Update', line: 'border-amber-500', band: 'bg-amber-200/40', swatch: 'bg-amber-500' },
  sent: { label: 'Pages sent', line: 'border-sky-400', band: 'bg-sky-200/40', swatch: 'bg-sky-400' },
  outage: { label: 'Down', line: 'border-red-400', band: 'bg-red-200/50', swatch: 'bg-red-300' },
  ranking: { label: 'Google ranking update', line: 'border-violet-400', band: 'bg-violet-200/40', swatch: 'bg-violet-300' },
};

/** The site's events and Google's ranking updates, for the clicks chart. */
export function chartMarks(marks: ChartMarkDto[]): BarMark[] {
  return marks.map((m) => ({
    from: dayTs(m.from),
    to: m.to ? dayTs(m.to) : null,
    label: m.label,
    className: m.to ? MARK[m.kind].band : MARK[m.kind].line,
  }));
}

export function MarksLegend({ marks }: { marks: ChartMarkDto[] }) {
  const kinds = [...new Set(marks.map((m) => (m.kind === 'domains' ? 'live' : m.kind)))];
  if (kinds.length === 0) return null;
  return (
    <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-neutral-500">
      {kinds.map((k) => (
        <span key={k} className="inline-flex items-center gap-1.5">
          <span className={`inline-block h-2.5 w-2.5 rounded-sm ${MARK[k].swatch}`} aria-hidden />
          {k === 'live' ? 'Went live, domains' : MARK[k].label}
        </span>
      ))}
      <span className="text-neutral-400">Point at a day to see what happened.</span>
    </p>
  );
}

const EXTRA: { kind: GoogleExtraKind; label: string; sub: string }[] = [
  { kind: 'ai', label: 'AI Overviews, AI Mode', sub: "Google's AI answers" },
  { kind: 'image', label: 'Images', sub: 'Google Images' },
  { kind: 'video', label: 'Videos', sub: 'the Videos tab' },
  { kind: 'news', label: 'News tab', sub: 'in Google Search' },
  { kind: 'discover', label: 'Discover', sub: 'the feed in the Google app' },
  { kind: 'googleNews', label: 'Google News', sub: 'news.google.com and the app' },
];

/** Google beyond its web results: the AI answers, images, video, news, Discover. */
export function ExtrasCard({ extras }: { extras: SiteGoogleExtrasDto }) {
  const shown = EXTRA.filter((e) => (extras.totals[e.kind]?.impressions ?? 0) > 0);
  const branded = extras.totals.branded;
  const other = extras.totals.nonBranded;
  const brandedShare = branded && other && branded.clicks + other.clicks > 0 ? branded.clicks / (branded.clicks + other.clicks) : null;
  if (shown.length === 0 && brandedShare === null) return null;
  return (
    <Card title="More of Google">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {shown.map((e) => {
          const t = extras.totals[e.kind]!;
          return <StatTile key={e.kind} label={e.label} value={`${t.clicks.toLocaleString()} clicks`} sub={`${t.impressions.toLocaleString()} impressions · ${e.sub}`} />;
        })}
        {brandedShare !== null && (
          <StatTile
            label="Searches for the site's name"
            value={`${Math.round(brandedShare * 100)}% of clicks`}
            sub={`${branded!.clicks.toLocaleString()} of ${(branded!.clicks + other!.clicks).toLocaleString()}, as Google tells them apart`}
          />
        )}
      </div>
    </Card>
  );
}

function move(now: number | null, before: number | null) {
  if (now === null || before === null) return null;
  const d = before - now;
  if (Math.abs(d) < 0.1) return <span className="text-neutral-400">=</span>;
  return d > 0 ? <span className="text-emerald-700">▲ {d.toFixed(1)}</span> : <span className="text-red-700">▼ {(-d).toFixed(1)}</span>;
}

/** Searches the site follows: where it shows up for them, and how that moved. */
export function TrackedCard({ slug, extras }: { slug: string; extras: SiteGoogleExtrasDto }) {
  const track = useTrackSearch(slug);
  const untrack = useUntrackSearch(slug);
  const [query, setQuery] = useState('');
  const full = extras.tracked.length >= 20;
  return (
    <Card title="Followed searches">
      <div className="space-y-3">
        {extras.tracked.length === 0 ? (
          <p className="text-sm text-neutral-600">None yet. Follow a search to see the site's position for it every day.</p>
        ) : (
          <table className="w-full table-fixed text-sm">
            <thead>
              <tr className="text-left text-xs text-neutral-500">
                <th className="pb-1 font-normal">Search</th>
                <th className="w-20 pb-1 text-right font-normal">Position</th>
                <th className="w-20 pb-1 text-right font-normal" title="Against the period before">
                  Change
                </th>
                <th className="w-16 pb-1 text-right font-normal">Clicks</th>
                <th className="w-24 pb-1 text-right font-normal">Impressions</th>
                <th className="w-20 pb-1" />
              </tr>
            </thead>
            <tbody>
              {extras.tracked.map((t) => (
                <tr key={t.query} className="border-t border-neutral-100">
                  <td className="truncate py-1.5 pr-2" title={t.query}>
                    {t.query}
                  </td>
                  <td className="py-1.5 text-right tabular-nums">{t.position === null ? '–' : t.position.toFixed(1)}</td>
                  <td className="py-1.5 text-right text-xs tabular-nums">{move(t.position, t.positionBefore)}</td>
                  <td className="py-1.5 text-right tabular-nums">{t.clicks.toLocaleString()}</td>
                  <td className="py-1.5 text-right tabular-nums text-neutral-600">{t.impressions.toLocaleString()}</td>
                  <td className="py-1.5 text-right">
                    <button type="button" className="text-xs text-neutral-500 underline" onClick={() => untrack.mutate(t.query)} disabled={untrack.isPending}>
                      Unfollow
                    </button>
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
            if (query.trim()) track.mutate(query.trim(), { onSuccess: () => setQuery('') });
          }}
        >
          <input
            className={`${inputClass} max-w-sm flex-1`}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="A search, as people type it"
            aria-label="Search to follow"
            maxLength={100}
          />
          <Button small type="submit" variant="secondary" busy={track.isPending} disabled={!query.trim() || full} title={full ? 'A site follows 20 searches at most' : undefined}>
            Follow
          </Button>
          {full && <span className="text-xs text-neutral-500">20 at most: unfollow one first.</span>}
        </form>
        <ErrorNote error={track.error ?? untrack.error} />
      </div>
    </Card>
  );
}

/** The follow stars of one list: one request at a time, and the list shows its error. */
export function useFollowStars(slug: string) {
  const track = useTrackSearch(slug);
  const untrack = useUntrackSearch(slug);
  return { track, untrack, busy: track.isPending || untrack.isPending, error: track.error ?? untrack.error };
}

/** A star that follows a search, or shows that it is followed. */
export function FollowStar({ follow, query, followed, full }: { follow: ReturnType<typeof useFollowStars>; query: string; followed: boolean; full: boolean }) {
  const title = followed ? 'Unfollow' : full ? 'A site follows 20 searches at most' : 'Follow: its position every day';
  return (
    <button
      type="button"
      className={`px-1 ${followed ? 'text-amber-500' : 'text-neutral-300 hover:text-amber-500'} disabled:cursor-not-allowed`}
      onClick={() => (followed ? follow.untrack.mutate(query) : follow.track.mutate(query))}
      disabled={follow.busy || (!followed && full)}
      title={title}
      aria-label={`${title}: ${query}`}
      aria-pressed={followed}
    >
      {followed ? '★' : '☆'}
    </button>
  );
}

/** Searches the site is on page two for: the nearest to more clicks. */
export function NearPageOneCard({ slug, followed, full }: { slug: string; followed: Set<string>; full: boolean }) {
  const q = useNearPageOne(slug, true);
  const follow = useFollowStars(slug);
  return (
    <Card title="Close to page one">
      {q.isError ? (
        <ErrorNote error={q.error} />
      ) : !q.data ? (
        <Spinner />
      ) : q.data.error ? (
        <p className="text-sm text-amber-800">{q.data.error}</p>
      ) : q.data.rows.length === 0 ? (
        <EmptyState>No searches at positions 8 to 20 in the last 28 days.</EmptyState>
      ) : (
        <>
          <p className="mb-2 text-xs text-neutral-500">Positions 8 to 20 in the last 28 days, the most shown first. A better page for one of these can bring clicks soon.</p>
          <table className="w-full table-fixed text-sm">
            <thead>
              <tr className="text-left text-xs text-neutral-500">
                <th className="w-6 pb-1" />
                <th className="pb-1 font-normal">Search</th>
                <th className="w-20 pb-1 text-right font-normal">Position</th>
                <th className="w-24 pb-1 text-right font-normal">Impressions</th>
                <th className="w-16 pb-1 text-right font-normal">Clicks</th>
              </tr>
            </thead>
            <tbody>
              {q.data.rows.map((r) => (
                <tr key={r.query} className="border-t border-neutral-100">
                  <td className="py-1">
                    <FollowStar follow={follow} query={r.query} followed={followed.has(r.query.toLowerCase())} full={full} />
                  </td>
                  <td className="truncate py-1.5 pr-2" title={r.query}>
                    {r.query}
                  </td>
                  <td className="py-1.5 text-right tabular-nums">{r.position.toFixed(1)}</td>
                  <td className="py-1.5 text-right tabular-nums text-neutral-600">{r.impressions.toLocaleString()}</td>
                  <td className="py-1.5 text-right tabular-nums">{r.clicks.toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <ErrorNote error={follow.error} />
        </>
      )}
    </Card>
  );
}

const FILTERS: { id: IndexFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'indexed', label: 'In Google' },
  { id: 'not-indexed', label: 'Not in Google' },
  { id: 'unchecked', label: 'Not checked yet' },
];

const STATE: Record<NonNullable<PageIndexDto['state']>, [string, string]> = {
  indexed: ['In Google', 'text-emerald-700'],
  'not-indexed': ['Not in Google', 'text-red-700'],
  unknown: ['Unknown to Google', 'text-amber-800'],
};

const pathOf = (url: string) => {
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}`;
  } catch {
    return url;
  }
};

/** The sitemap's pages and whether each is in Google's index (URL Inspection). */
export function PagesInGoogleCard({ slug }: { slug: string }) {
  const [state, setState] = useState<IndexFilter>('all');
  const [search, setSearch] = useState('');
  const q = usePagesInGoogle(slug, state, search.trim(), true);
  const d = q.data;
  return (
    <Card title="Pages in Google">
      {q.isError && !d ? (
        <ErrorNote error={q.error} />
      ) : !d ? (
        <Spinner />
      ) : (
        <div className="space-y-3">
          {d.problem && <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">{d.problem}</p>}
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <StatTile label="In Google" value={d.counts.indexed.toLocaleString()} sub="pages Google has indexed" />
            <StatTile label="Not in Google" value={d.counts.notIndexed.toLocaleString()} sub="crawled or found, left out" />
            <StatTile label="Unknown to Google" value={d.counts.unknown.toLocaleString()} sub="not found by Google yet" />
            <StatTile label="Not checked yet" value={d.counts.unchecked.toLocaleString()} sub={`${d.perDay.toLocaleString()} checked a day at most`} />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Segmented small options={FILTERS} value={state} onChange={setState} label="Pages" />
            <input
              className={`${inputClass} w-56`}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Part of the address"
              aria-label="Find a page"
            />
          </div>
          {d.pages.length === 0 ? (
            <EmptyState>No pages here.</EmptyState>
          ) : (
            <table className="w-full table-fixed text-sm">
              <thead>
                <tr className="text-left text-xs text-neutral-500">
                  <th className="pb-1 font-normal">Page</th>
                  <th className="w-56 pb-1 font-normal">Google</th>
                  <th className="w-28 pb-1 text-right font-normal">Crawled</th>
                </tr>
              </thead>
              <tbody>
                {d.pages.map((p) => {
                  const [label, color] = p.state ? STATE[p.state] : ['Not checked yet', 'text-neutral-400'];
                  return (
                    <tr key={p.url} className="border-t border-neutral-100 align-top">
                      <td className="truncate py-1.5 pr-2" title={p.url}>
                        <a className="hover:underline" href={p.url} target="_blank" rel="noreferrer">
                          {pathOf(p.url)}
                        </a>
                      </td>
                      <td className="py-1.5 pr-2 text-xs">
                        <span className={color}>{label}</span>
                        {p.detail && <span className="block text-neutral-500">{p.detail}</span>}
                        {p.googleCanonical && p.userCanonical && p.googleCanonical !== p.userCanonical && (
                          <span className="block truncate text-amber-800" title={p.googleCanonical}>
                            Google picked another page: {pathOf(p.googleCanonical)}
                          </span>
                        )}
                        {p.link && (
                          <span className="block">
                            <OutLink href={p.link}>In Search Console</OutLink>
                          </span>
                        )}
                      </td>
                      <td className="py-1.5 text-right text-xs text-neutral-500">
                        {p.lastCrawlAt ? timeAgo(p.lastCrawlAt) : '–'}
                        {p.inspectedAt && <span className="block text-neutral-400">asked {timeAgo(p.inspectedAt)}</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          {d.total > d.pages.length && (
            <p className="text-xs text-neutral-400">
              {d.pages.length.toLocaleString()} of {d.total.toLocaleString()} shown. Narrow it down with the filter or the address.
            </p>
          )}
        </div>
      )}
    </Card>
  );
}
