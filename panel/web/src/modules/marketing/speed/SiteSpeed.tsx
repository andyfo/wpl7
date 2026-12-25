// @docs marketing/speed
import { useState } from 'react';
import { Link } from 'react-router';
import type { SpeedFieldDto, SpeedHistoryDto, SpeedLabDto, SpeedMetric, SpeedRating } from '../../../../../shared/marketing/types';
import { useRunJob } from '../../../api/hooks';
import { Button, Card, EmptyState, ErrorNote, Segmented, Spinner } from '../../../components/ui';
import { timeAgo } from '../../../lib/format';
import { useFetchSpeed, useSiteSpeed } from '../api/views';

/** Google's thresholds for each measure: good up to the first, poor from the second. */
const METRICS: { id: SpeedMetric; label: string; what: string; good: number; poor: number; unit: 'ms' | 'score' }[] = [
  { id: 'lcp', label: 'Largest Contentful Paint', what: 'until the main content shows', good: 2500, poor: 4000, unit: 'ms' },
  { id: 'inp', label: 'Interaction to Next Paint', what: 'until a tap or click shows its effect', good: 200, poor: 500, unit: 'ms' },
  { id: 'cls', label: 'Cumulative Layout Shift', what: 'how much the page jumps while loading', good: 0.1, poor: 0.25, unit: 'score' },
  { id: 'fcp', label: 'First Contentful Paint', what: 'until anything shows', good: 1800, poor: 3000, unit: 'ms' },
  { id: 'ttfb', label: 'Time to First Byte', what: 'until the server answers', good: 800, poor: 1800, unit: 'ms' },
];

const RATING: Record<SpeedRating, [string, string]> = {
  good: ['Good', 'text-emerald-700'],
  'needs-improvement': ['Needs improvement', 'text-amber-700'],
  poor: ['Poor', 'text-red-700'],
};

const show = (v: number, unit: 'ms' | 'score') => (unit === 'score' ? v.toFixed(2) : v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`);
const tone = (v: number, m: (typeof METRICS)[number]) => (v <= m.good ? 'text-emerald-700' : v <= m.poor ? 'text-amber-700' : 'text-red-700');
const fullDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`)).toLocaleDateString(undefined, { dateStyle: 'medium', timeZone: 'UTC' });

type Device = 'phone' | 'desktop';
const DEVICES: { id: Device; label: string }[] = [
  { id: 'phone', label: 'Phones' },
  { id: 'desktop', label: 'Desktops' },
];

/** A site's Speed view: how fast it was for Chrome's users, and Google's test of the home page. */
export function SiteSpeed({ slug }: { slug: string }) {
  const q = useSiteSpeed(slug);
  const fetchNow = useFetchSpeed(slug);
  const run = useRunJob([['marketing-speed', slug]]);
  const [device, setDevice] = useState<Device>('phone');
  if (q.isError && !q.data) return <ErrorNote error={q.error} />;
  if (!q.data) return <Spinner />;
  const d = q.data;

  if (!d.keySet) {
    return (
      <Card title="Speed">
        <p className="measure text-sm text-neutral-600">
          Add a Google API key under{' '}
          <Link className="underline" to="/settings?tab=marketing">
            Settings → Marketing
          </Link>{' '}
          to see how fast the site is for real visitors (Chrome UX Report) and test it at Google (PageSpeed Insights). Both are free.
        </p>
      </Card>
    );
  }
  const noAddress = d.origin ? null : 'Google measures a site on a domain of its own, and this one has none';
  const field = d.field?.[device] ?? null;
  const history = d.history?.[device] ?? null;

  return (
    <div className="space-y-4">
      {d.keyProblem && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{d.keyProblem}</p>}
      {noAddress && <p className="text-sm text-neutral-500">Fetch now and Test now are off. {noAddress}.</p>}
      <Card
        title="Real visitors"
        action={
          <Button small variant="secondary" onClick={() => fetchNow.mutate(undefined)} busy={fetchNow.isPending} disabled={!!noAddress} title={noAddress ?? undefined}>
            Fetch now
          </Button>
        }
      >
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Segmented small options={DEVICES} value={device} onChange={setDevice} label="Device" />
            {d.rating && (
              <span className="text-sm">
                Core Web Vitals: <span className={`font-medium ${RATING[d.rating][1]}`}>{RATING[d.rating][0]}</span>
              </span>
            )}
          </div>
          {d.fieldError && <p className="text-sm text-amber-800">{d.fieldError}</p>}
          {d.field === null ? (
            <EmptyState>Not fetched yet.</EmptyState>
          ) : field === null ? (
            <EmptyState>Chrome has too few visits from {device === 'phone' ? 'phones' : 'desktops'} to the site to measure it. Smaller sites often have none.</EmptyState>
          ) : (
            <FieldTable field={field} />
          )}
          {history && <HistoryTable history={history} />}
          <p className="text-xs text-neutral-400">
            The Chrome UX Report: what 75% of visits by Chrome's users were at or under, over 28 days.
            {d.fieldAt ? ` Fetched ${timeAgo(d.fieldAt)}.` : ''}
          </p>
          <ErrorNote error={fetchNow.error} />
        </div>
      </Card>

      <Card
        title="Test at Google"
        action={
          <Button
            small
            variant="secondary"
            onClick={() => run.mutate({ path: `/api/sites/${slug}/marketing/speed/test`, action: 'test' })}
            busy={run.busy('test')}
            disabled={!!noAddress}
            title={noAddress ?? 'PageSpeed Insights loads the home page on a phone and a desktop: about a minute'}
          >
            Test now
          </Button>
        }
      >
        <div className="space-y-3">
          {d.labError && <p className="text-sm text-amber-800">{d.labError}</p>}
          {!d.lab || (!d.lab.mobile && !d.lab.desktop) ? (
            <EmptyState>Not tested yet.</EmptyState>
          ) : (
            <div className="grid gap-6 lg:grid-cols-2">
              {d.lab.mobile && <LabResult lab={d.lab.mobile} />}
              {d.lab.desktop && <LabResult lab={d.lab.desktop} />}
            </div>
          )}
          {d.labAt && <p className="text-xs text-neutral-400">PageSpeed Insights, tested {timeAgo(d.labAt)}. A lab test: one load, from Google's servers.</p>}
          <ErrorNote error={run.error} />
        </div>
      </Card>
    </div>
  );
}

function FieldTable({ field }: { field: SpeedFieldDto }) {
  return (
    <>
      <table className="w-full text-sm">
        <tbody>
          {METRICS.map((m) => {
            const v = field.metrics[m.id];
            if (!v) return null;
            return (
              <tr key={m.id} className="border-t border-neutral-100 first:border-t-0">
                <td className="py-2 pr-3">
                  <span className="font-medium text-neutral-800">{m.label}</span>
                  <span className="block text-xs text-neutral-500">{m.what}</span>
                </td>
                <td className={`py-2 pr-3 text-right tabular-nums font-medium ${tone(v.p75, m)}`}>{show(v.p75, m.unit)}</td>
                <td className="w-48 py-2">
                  <div className="flex h-2 overflow-hidden rounded-full bg-amber-300" title={`${Math.round(v.good * 100)}% good, ${Math.round(v.poor * 100)}% poor`}>
                    <span className="bg-emerald-500" style={{ width: `${v.good * 100}%` }} />
                    <span className="ml-auto bg-red-500" style={{ width: `${v.poor * 100}%` }} />
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="text-xs text-neutral-400">
        {fullDay(field.period.from)} to {fullDay(field.period.to)}. The bars: share of visits that were good, and poor.
      </p>
    </>
  );
}

/** 25 weeks of the main three, the newest last: whether a change made it faster. */
function HistoryTable({ history }: { history: SpeedHistoryDto }) {
  const periods = history.periods.slice(-25);
  if (periods.length < 2) return null;
  const main = METRICS.slice(0, 3);
  return (
    <div className="space-y-1">
      <div className="text-xs font-medium uppercase tracking-wide text-neutral-500">The last {periods.length} weeks</div>
      {main.map((m) => {
        const values = periods.map((p) => p.p75[m.id] ?? null);
        const known = values.filter((v): v is number => v !== null);
        if (known.length === 0) return null;
        const max = Math.max(...known, m.poor);
        return (
          <div key={m.id} className="flex items-center gap-3 text-xs">
            <span className="w-10 shrink-0 font-medium uppercase text-neutral-600">{m.id}</span>
            <div className="flex h-6 flex-1 items-end gap-px">
              {values.map((v, i) => (
                <span
                  key={periods[i]!.to}
                  className={`flex-1 rounded-sm ${v === null ? 'bg-neutral-100' : v <= m.good ? 'bg-emerald-400' : v <= m.poor ? 'bg-amber-400' : 'bg-red-400'}`}
                  style={{ height: v === null ? 2 : Math.max(2, Math.round((v / max) * 24)) }}
                  title={`${fullDay(periods[i]!.to)}: ${v === null ? 'no data' : show(v, m.unit)}`}
                />
              ))}
            </div>
            <span className={`w-14 shrink-0 text-right tabular-nums ${known.length ? tone(known[known.length - 1]!, m) : ''}`}>{show(known[known.length - 1]!, m.unit)}</span>
          </div>
        );
      })}
    </div>
  );
}

function LabResult({ lab }: { lab: SpeedLabDto }) {
  const score = lab.performance;
  const color = score === null ? 'text-neutral-500' : score >= 90 ? 'text-emerald-700' : score >= 50 ? 'text-amber-700' : 'text-red-700';
  const failed = lab.agentic?.audits.filter((a) => a.passed === false) ?? [];
  const counted = lab.agentic?.audits.filter((a) => a.passed !== null) ?? [];
  return (
    <div className="space-y-2 text-sm">
      <div className="flex items-baseline justify-between">
        <span className="font-medium text-neutral-800">{lab.strategy === 'mobile' ? 'Phone' : 'Desktop'}</span>
        <span className={`text-2xl font-semibold tabular-nums ${color}`}>{score ?? '–'}</span>
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs text-neutral-600">
        {lab.lab.lcp !== null && (
          <>
            <dt>Largest Contentful Paint</dt>
            <dd className="text-right tabular-nums">{show(lab.lab.lcp, 'ms')}</dd>
          </>
        )}
        {lab.lab.tbt !== null && (
          <>
            <dt>Total Blocking Time</dt>
            <dd className="text-right tabular-nums">{show(lab.lab.tbt, 'ms')}</dd>
          </>
        )}
        {lab.lab.cls !== null && (
          <>
            <dt>Cumulative Layout Shift</dt>
            <dd className="text-right tabular-nums">{show(lab.lab.cls, 'score')}</dd>
          </>
        )}
        {lab.lab.fcp !== null && (
          <>
            <dt>First Contentful Paint</dt>
            <dd className="text-right tabular-nums">{show(lab.lab.fcp, 'ms')}</dd>
          </>
        )}
      </dl>
      {lab.agentic && (
        <p className="text-xs text-neutral-600">
          AI agents: {counted.length === 0 ? 'not checked' : `${counted.length - failed.length} of ${counted.length} checks passed`}
          {failed.length > 0 && <span className="block text-neutral-500">To fix: {failed.map((a) => a.title).join('; ')}</span>}
        </p>
      )}
      {lab.warnings.length > 0 && <p className="text-xs text-amber-800">{lab.warnings.join(' ')}</p>}
    </div>
  );
}
