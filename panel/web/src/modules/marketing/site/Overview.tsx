// @docs marketing/checks, marketing/site
import { useState } from 'react';
import type { AiTraining, MarketingCheckDto, MarketingSendDto, SiteMarketingDto } from '../../../../../shared/marketing/types';
import { useRunJob } from '../../../api/hooks';
import { Button, Card, ConfirmDialog, CopyField, EmptyState, ErrorNote, OutLink, Segmented, Spinner, Toggle } from '../../../components/ui';
import { timeAgo } from '../../../lib/format';
import { useCheckMarketing, useSiteMarketing, useStopMarketing, useSubmitNow, useUpdateSiteMarketing } from '../api/marketing';
import { BraveLine, TopPagesCard, VerificationsCard } from './OverviewMore';
import { AccountTicks, accountsBody, hasAccounts, OnLiveToggle, SetUpAgainDialog } from './SetUp';

const SERVICE_LABEL: Record<MarketingSendDto['service'], string> = {
  indexnow: 'IndexNow',
  bing: 'Bing',
  websub: 'Feed hub',
  'bing-sitemap': 'Bing sitemap',
  'google-sitemap': 'Google sitemap',
};

/** A site's Marketing tab, Overview: set up or not, what was sent, and what stands in the way. */
export function MarketingOverview({ slug }: { slug: string }) {
  const q = useSiteMarketing(slug);
  if (q.isError && !q.data) return <ErrorNote error={q.error} />;
  if (!q.data) return <Spinner />;
  const d = q.data;
  const isSetUp = d.setUpAt !== null;
  // The panel adds the lines itself where WordPress is hosted here. Elsewhere the checks of a site that is set up give them.
  const aiTraining = isSetUp || d.changesFrom === 'wordpress' || d.aiTraining !== null;
  return (
    <div className="space-y-6">
      <SetupCard slug={slug} d={d} />
      {isSetUp || d.checks.length > 0 ? <ChecksCard slug={slug} d={d} /> : null}
      {d.home && <TopPagesCard slug={slug} isSetUp={isSetUp} />}
      {aiTraining && <AiTrainingCard slug={slug} d={d} />}
      {d.sends.length > 0 && <SentCard sends={d.sends} />}
      <VerificationsCard slug={slug} />
    </div>
  );
}

function SetupCard({ slug, d }: { slug: string; d: SiteMarketingDto }) {
  const run = useRunJob([['site-marketing', slug], ['marketing-sites']]);
  const update = useUpdateSiteMarketing(slug);
  const stop = useStopMarketing(slug);
  const submit = useSubmitNow(slug);
  const [confirmStop, setConfirmStop] = useState(false);
  const [again, setAgain] = useState(false);
  const [ticked, setTicked] = useState<Partial<SiteMarketingDto['accounts']>>({});
  const accounts = { ...d.accounts, ...ticked };
  const busy = run.active || d.setupJob !== null;
  const setUp = (chosen: SiteMarketingDto['accounts']) => run.mutate({ path: `/api/sites/${slug}/marketing/setup`, body: accountsBody(chosen), action: 'setup' });
  const blocked = d.canSetUp.ok ? null : d.canSetUp.reason;

  if (d.setUpAt === null) {
    return (
      <Card title="Search engines">
        <div className="measure space-y-3 text-sm text-neutral-600">
          <p>{d.setupWaits && !blocked ? 'WPL7 is about to set it up, if its WordPress allows search engines.' : 'Not set up: search engines are not told about this site.'}</p>
          <p>Set up writes an IndexNow key file to the site, reads its sitemaps and sends its pages. After that, changed pages are sent as they happen.</p>
          {!blocked && <AccountTicks accounts={accounts} onChange={setTicked} />}
          <div className="flex items-center gap-3">
            <Button onClick={() => setUp(accounts)} busy={busy} disabled={!!blocked} title={blocked ?? undefined}>
              Set up
            </Button>
            {blocked && <span className="text-xs text-neutral-500">{blocked}</span>}
          </div>
          <OnLiveToggle slug={slug} label="Set up when it goes live" hint="If it allows search engines then." />
          <ErrorNote error={run.error} />
        </div>
      </Card>
    );
  }

  return (
    <Card
      title="Search engines"
      action={
        <div className="flex gap-2">
          <Button
            small
            variant="secondary"
            onClick={() => (hasAccounts(d.accounts) ? setAgain(true) : setUp(d.accounts))}
            busy={busy}
            disabled={!!blocked}
            title={blocked ?? 'Write the key file, read the sitemaps and send the pages again'}
          >
            Set up again
          </Button>
          <Button small variant="ghost" onClick={() => setConfirmStop(true)}>
            Stop
          </Button>
        </div>
      }
    >
      <div className="space-y-4 text-sm text-neutral-600">
        {blocked && <p className="text-xs text-amber-700">Set up again and Send home page now are off: {blocked}</p>}
        <p>
          Set up {timeAgo(d.setUpAt)}
          {d.setUpBy ? ` by ${d.setUpBy}` : ' when it went live'}.{' '}
          {d.changesFrom === 'wordpress' ? 'WordPress says which pages change.' : 'Changed pages are found by reading the sitemaps.'}
        </p>
        <Toggle
          checked={d.notify}
          onChange={(notify) => update.mutate({ notify })}
          busy={update.isPending}
          label={
            <span>
              Send changed pages
              <span className="block text-xs text-neutral-500">To IndexNow, which Bing and other search engines share.</span>
            </span>
          }
        />
        <div className="flex flex-wrap items-center gap-3">
          <Button
            small
            variant="secondary"
            onClick={() => submit.mutate(undefined)}
            busy={submit.isPending}
            disabled={!d.notify || !!blocked}
            title={blocked ?? (d.notify ? undefined : 'Sending is off')}
          >
            Send home page now
          </Button>
          {d.queued > 0 && <span className="text-xs text-neutral-500">{d.queued.toLocaleString()} pages waiting to be sent</span>}
          {!d.notify && <span className="text-xs text-neutral-500">Sending is off.</span>}
        </div>
        <SitemapsLine d={d} />
        {d.home && <BraveLine home={d.home} />}
        <ErrorNote error={run.error ?? update.error ?? submit.error ?? stop.error} />
      </div>
      {again && (
        <SetUpAgainDialog
          accounts={d.accounts}
          onSetUp={(chosen) => {
            setUp(chosen);
            setAgain(false);
          }}
          onClose={() => setAgain(false)}
        />
      )}
      {confirmStop && (
        <ConfirmDialog
          title="Stop telling search engines?"
          message="Changed pages are not sent any more. The key file and the site's place in Bing and Google stay."
          confirmLabel="Stop"
          onConfirm={() => stop.mutate(undefined, { onSuccess: () => setConfirmStop(false) })}
          onClose={() => setConfirmStop(false)}
        />
      )}
    </Card>
  );
}

function SitemapsLine({ d }: { d: SiteMarketingDto }) {
  if (d.sitemapsReadAt === null) return null;
  if (d.sitemaps.length === 0) return <p className="text-xs text-amber-700">{d.sitemapError ?? 'No sitemap found.'}</p>;
  return (
    <div className="text-xs text-neutral-500">
      {d.sitemaps.length === 1 ? 'Sitemap' : 'Sitemaps'}:{' '}
      {d.sitemaps.map((url, i) => (
        <span key={url}>
          {i > 0 && ', '}
          <OutLink href={url}>{url.replace(/^https?:\/\//, '')}</OutLink>
        </span>
      ))}{' '}
      · {d.pages.toLocaleString()} pages · read {timeAgo(d.sitemapsReadAt)}
      {d.sitemapError && <span className="block text-amber-700">{d.sitemapError}</span>}
    </div>
  );
}

const GLYPH: Record<MarketingCheckDto['state'], [string, string, string]> = {
  ok: ['✓', 'text-emerald-600', 'ok'],
  warn: ['!', 'font-bold text-amber-600', 'warning'],
  fail: ['✗', 'text-red-600', 'problem'],
  info: ['i', 'text-sky-600', 'note'],
};

function ChecksCard({ slug, d }: { slug: string; d: SiteMarketingDto }) {
  const check = useCheckMarketing(slug);
  const blocked = d.canSetUp.ok ? null : d.canSetUp.reason;
  return (
    <Card
      title="Checks"
      action={
        <Button small variant="secondary" onClick={() => check.mutate(undefined)} busy={check.isPending} disabled={!!blocked} title={blocked ?? undefined}>
          Check now
        </Button>
      }
    >
      {blocked && <p className="mb-2 text-xs text-amber-700">Check now is off: {blocked}</p>}
      {d.checks.length === 0 ? (
        <EmptyState>Not checked yet.</EmptyState>
      ) : (
        <ul className="space-y-2 text-sm">
          {d.checks.map((c) => {
            const [glyph, color, label] = GLYPH[c.state];
            return (
              <li key={c.id} className="flex items-start gap-2">
                <span className={`inline-block w-3 shrink-0 text-center ${color}`} aria-label={label}>
                  {glyph}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="font-medium text-neutral-800">{c.title}</span>
                  {c.detail && <span className="block text-neutral-500">{c.detail}</span>}
                  {c.copy && (
                    <span className="mt-1 block">
                      <CopyField value={c.copy} tone="plain" />
                    </span>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {d.checkedAt && <p className="mt-3 text-xs text-neutral-400">Checked {timeAgo(d.checkedAt)}.</p>}
      <ErrorNote error={check.error} />
    </Card>
  );
}

function AiTrainingCard({ slug, d }: { slug: string; d: SiteMarketingDto }) {
  const update = useUpdateSiteMarketing(slug);
  type Choice = 'default' | AiTraining;
  const value: Choice = d.aiTraining ?? 'default';
  const options: { id: Choice; label: string }[] = [
    { id: 'default', label: `As in Settings (${d.aiTrainingDefault === 'block' ? 'refuse' : 'allow'})` },
    { id: 'allow', label: 'Allow' },
    { id: 'block', label: 'Refuse' },
  ];
  return (
    <Card title="AI training">
      <div className="measure space-y-3 text-sm text-neutral-600">
        <Segmented options={options} value={value} onChange={(v) => update.mutate({ aiTraining: v === 'default' ? null : v })} disabled={update.isPending} label="AI training" />
        <p className="text-xs text-neutral-500">
          Refuse asks AI companies, in robots.txt, not to train their models on the site. Their assistants can still read it to answer questions.
        </p>
        <ErrorNote error={update.error} />
      </div>
    </Card>
  );
}

function SentCard({ sends }: { sends: MarketingSendDto[] }) {
  return (
    <Card title="Sent">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-xs uppercase tracking-wide text-neutral-400">
            <th className="pb-2">When</th>
            <th className="pb-2">To</th>
            <th className="pb-2 text-right">Pages</th>
            <th className="pb-2 pl-3">Result</th>
          </tr>
        </thead>
        <tbody>
          {sends.map((s) => (
            <tr key={s.id} className="border-t border-neutral-100 align-top">
              <td className="whitespace-nowrap py-2 pr-3 text-xs text-neutral-500">{timeAgo(s.at)}</td>
              <td className="whitespace-nowrap py-2 pr-3">{SERVICE_LABEL[s.service]}</td>
              <td className="py-2 text-right tabular-nums">{s.urls.toLocaleString()}</td>
              <td className={`py-2 pl-3 ${s.ok ? 'text-neutral-600' : 'text-red-700'}`}>
                {s.ok ? 'Taken' : (s.message ?? `HTTP ${s.status ?? '–'}`)}
                {s.sample && <span className="block truncate text-xs text-neutral-400" title={s.sample}>{s.sample}</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}
