// @docs marketing/ai
import { useState } from 'react';
import { Link } from 'react-router';
import type { AiPromptDto, AiRunDto, SiteAiDto } from '../../../../../shared/marketing/types';
import { useRunJob } from '../../../api/hooks';
import { BarChart } from '../../../components/BarChart';
import { Button, Card, ConfirmDialog, EmptyState, ErrorNote, Spinner, StatTile, inputClass } from '../../../components/ui';
import { timeAgo } from '../../../lib/format';
import { useAddPrompt, useRemovePrompt, useSetBrand, useSiteAi } from '../api/views';

const dayTs = (day: string) => Date.parse(`${day}T00:00:00Z`);
const dayLabel = (ts: number) => new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
const usd = (v: number) => (v < 0.01 && v > 0 ? 'under $0.01' : `$${v.toFixed(2)}`);

/** A site's AI view: Google's AI answers, and whether AI services cite the site for its questions. */
export function SiteAi({ slug }: { slug: string }) {
  const q = useSiteAi(slug);
  if (q.isError && !q.data) return <ErrorNote error={q.error} />;
  if (!q.data) return <Spinner />;
  const d = q.data;
  return (
    <div className="space-y-4">
      <GoogleAiCard d={d} />
      <AnswersCard slug={slug} d={d} />
    </div>
  );
}

function GoogleAiCard({ d }: { d: SiteAiDto }) {
  if (!d.google) {
    return (
      <Card title="Google's AI answers">
        <p className="text-sm text-neutral-600">Link the site to Search Console on the Google view to see clicks from AI Overviews and AI Mode.</p>
      </Card>
    );
  }
  return (
    <Card title="Google's AI answers">
      <div className="space-y-3">
        <div className="grid gap-4 sm:grid-cols-2">
          <StatTile label="Clicks" value={d.google.clicks.toLocaleString()} sub="from AI Overviews and AI Mode, last 28 days" />
          <StatTile label="Impressions" value={d.google.impressions.toLocaleString()} sub="times shown in them" />
        </div>
        <BarChart
          data={d.google.days.map((x) => ({ ts: dayTs(x.day), value: x.impressions, detail: [`${x.clicks.toLocaleString()} clicks`] }))}
          formatValue={(v) => `${v.toLocaleString()} impressions`}
          formatLabel={dayLabel}
          emptyLabel="Not shown in Google's AI answers in the last 28 days."
        />
      </div>
    </Card>
  );
}

const PROVIDER_SHORT: Record<AiRunDto['provider'], string> = { openai: 'ChatGPT', anthropic: 'Claude', perplexity: 'Perplexity' };

function AnswersCard({ slug, d }: { slug: string; d: SiteAiDto }) {
  const a = d.answers;
  const run = useRunJob([['marketing-ai', slug]]);
  const add = useAddPrompt(slug);
  const [prompt, setPrompt] = useState('');
  const keys = a.providers.filter((p) => p.keySet);
  const full = a.prompts.length >= a.maxPrompts;
  const askBlocked = keys.length === 0 ? 'Add an AI service key first' : a.prompts.length === 0 ? 'Add a question first' : null;
  const perRun = keys.reduce((sum, p) => sum + p.pricePerAnswer, 0) * a.prompts.length;

  return (
    <Card
      title="AI assistants"
      action={
        <Button
          small
          variant="secondary"
          onClick={() => run.mutate({ path: `/api/sites/${slug}/marketing/ai/ask`, action: 'ask' })}
          busy={run.busy('ask')}
          disabled={!!askBlocked}
          title={askBlocked ?? `Asks ${keys.length === 1 ? keys[0]!.name : `${keys.length} services`}: about ${usd(perRun)}`}
        >
          Ask now
        </Button>
      }
    >
      <div className="space-y-4">
        <p className="measure text-sm text-neutral-600">
          Questions people might ask, put to each service whose key is set, once a week. Each answer shows whether it cites the site.
        </p>
        {keys.length === 0 ? (
          <p className="text-sm text-neutral-600">
            No AI service key is set. Add one under{' '}
            <Link className="underline" to="/settings?tab=marketing">
              Settings → Marketing
            </Link>
            .
          </p>
        ) : (
          <p className="text-xs text-neutral-500">
            {keys.map((p) => p.name).join(', ')} · about {usd(perRun)} a week · {usd(a.costMonth)} in the last 30 days
            {a.askedAt ? ` · asked ${timeAgo(a.askedAt)}` : ''}
          </p>
        )}
        {a.providers
          .filter((p) => p.problem)
          .map((p) => (
            <p key={p.id} className="text-sm text-red-700">
              {p.name}: {p.problem}
            </p>
          ))}

        <BrandField slug={slug} brand={a.brand} />

        {a.prompts.length === 0 ? (
          <EmptyState>No questions yet.</EmptyState>
        ) : (
          <ul className="space-y-3">
            {a.prompts.map((p) => (
              <PromptRow key={p.id} slug={slug} p={p} />
            ))}
          </ul>
        )}

        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (prompt.trim().length >= 3) add.mutate(prompt.trim(), { onSuccess: () => setPrompt('') });
          }}
        >
          <input
            className={`${inputClass} max-w-xl flex-1`}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="best bakery in Springfield"
            aria-label="Question"
            maxLength={300}
          />
          <Button
            small
            type="submit"
            variant="secondary"
            busy={add.isPending}
            disabled={prompt.trim().length < 3 || full}
            title={full ? `${a.maxPrompts} questions at most` : prompt.trim().length < 3 ? 'Type a question first' : undefined}
          >
            Add question
          </Button>
          {full && <span className="text-xs text-neutral-500">{a.maxPrompts} at most: remove one first.</span>}
        </form>
        <ErrorNote error={run.error ?? add.error} />
      </div>
    </Card>
  );
}

function BrandField({ slug, brand }: { slug: string; brand: string | null }) {
  const set = useSetBrand(slug);
  const [value, setValue] = useState<string | null>(null);
  const shown = value ?? brand ?? '';
  const changed = value !== null && value.trim() !== (brand ?? '');
  const tooShort = shown.trim().length === 1;
  return (
    <form
      className="flex flex-wrap items-center gap-2 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        const v = shown.trim();
        if (!tooShort) set.mutate(v === '' ? null : v, { onSuccess: () => setValue(null) });
      }}
    >
      <label className="text-neutral-600" htmlFor={`brand-${slug}`}>
        Name to look for
      </label>
      <input
        id={`brand-${slug}`}
        className={`${inputClass} w-56`}
        value={shown}
        onChange={(e) => setValue(e.target.value)}
        placeholder="The site's title"
        maxLength={100}
      />
      <Button
        small
        type="submit"
        variant="secondary"
        busy={set.isPending}
        disabled={!changed || tooShort}
        title={tooShort ? 'At least 2 letters' : changed ? undefined : 'Nothing changed'}
      >
        Save
      </Button>
      <span className={`text-xs ${tooShort ? 'text-amber-700' : 'text-neutral-500'}`}>
        {tooShort ? 'At least 2 letters.' : "Besides the domain. Empty: the site's title."}
      </span>
      <ErrorNote error={set.error} />
    </form>
  );
}

function PromptRow({ slug, p }: { slug: string; p: AiPromptDto }) {
  const remove = useRemovePrompt(slug);
  const [confirm, setConfirm] = useState(false);
  const recent = p.weeks.slice(-12);
  return (
    <li className="rounded-lg border border-neutral-200 p-3">
      <div className="flex items-start justify-between gap-3">
        <div className="font-medium text-neutral-800">{p.prompt}</div>
        <button type="button" className="shrink-0 text-xs text-neutral-500 underline" onClick={() => setConfirm(true)}>
          Remove
        </button>
      </div>
      {p.latest.length === 0 ? (
        <p className="mt-1 text-xs text-neutral-500">Not asked yet.</p>
      ) : (
        <ul className="mt-2 space-y-1 text-sm">
          {p.latest.map((r) => (
            <li key={r.provider} className="flex flex-wrap items-baseline gap-x-2">
              <span className="w-20 shrink-0 text-neutral-500">{PROVIDER_SHORT[r.provider]}</span>
              {r.error ? (
                <span className="text-red-700">{r.error}</span>
              ) : r.cited ? (
                <span className="text-emerald-700">
                  Cites the site{r.position !== null ? `, #${r.position} of the sources` : ''}
                </span>
              ) : r.mentioned ? (
                <span className="text-amber-800">Names the site, without a link</span>
              ) : (
                <span className="text-neutral-600">Not cited</span>
              )}
              {!r.error && !r.cited && r.others.length > 0 && (
                <span className="truncate text-xs text-neutral-400" title={r.others.join(', ')}>
                  cites {r.others.slice(0, 3).join(', ')}
                  {r.others.length > 3 ? ` and ${r.others.length - 3} more` : ''}
                </span>
              )}
              <span className="text-xs text-neutral-400">{timeAgo(r.askedAt)}</span>
            </li>
          ))}
        </ul>
      )}
      {recent.length > 1 && (
        <div className="mt-2 flex items-end gap-0.5" title="Week by week: answers that cited the site, of all answers">
          {recent.map((w) => (
            <span
              key={w.week}
              className={`inline-block w-3 rounded-sm ${w.asked === 0 ? 'bg-neutral-100' : w.cited === 0 ? 'bg-neutral-300' : 'bg-emerald-500'}`}
              style={{ height: 6 + (w.asked === 0 ? 0 : Math.round((w.cited / w.asked) * 14)) }}
              aria-label={`Week of ${w.week}: ${w.cited} of ${w.asked}`}
            />
          ))}
          <span className="ml-2 text-xs text-neutral-400">last {recent.length} weeks</span>
        </div>
      )}
      <ErrorNote error={remove.error} />
      {confirm && (
        <ConfirmDialog
          title="Remove this question?"
          message="Its answers go with it."
          confirmLabel="Remove"
          onConfirm={() => remove.mutate(p.id, { onSuccess: () => setConfirm(false) })}
          onClose={() => setConfirm(false)}
        />
      )}
    </li>
  );
}
