// @docs marketing/alerts, marketing/overview, panel/settings
import { useState } from 'react';
import type { MarketingKeyName, MarketingSettingsDto } from '../../../../../shared/marketing/types';
import { useMeta } from '../../../api/hooks';
import { Button, Card, ConfirmDialog, ErrorNote, OutLink, Segmented, Spinner, Toggle, inputClass } from '../../../components/ui';
import { moduleOn } from '../../index';
import { useMarketingKey, useMarketingSettings, useUpdateMarketingSettings } from '../api/marketing';
import { useDeleteMarketingData, useMarketingSwitch } from '../api/module';
import { SearchConsoleTab } from './GoogleSettings';

/** Settings → Marketing: the module's switch, and while it is on, its defaults, accounts and keys. */
export function MarketingSettings() {
  const meta = useMeta();
  const on = moduleOn(meta.data, 'marketing');
  return (
    <div className="space-y-6">
      <SwitchCard on={on} loading={!meta.data} />
      {on && <OnSettings />}
    </div>
  );
}

function OnSettings() {
  const q = useMarketingSettings();
  if (q.isError && !q.data) return <ErrorNote error={q.error} />;
  if (!q.data) return <Spinner />;
  return (
    <>
      <DefaultsCard s={q.data} />
      <WatchingCard s={q.data} />
      <SearchConsoleTab />
      <KeysCard s={q.data} />
    </>
  );
}

function SwitchCard({ on, loading }: { on: boolean; loading: boolean }) {
  const toggle = useMarketingSwitch();
  const wipe = useDeleteMarketingData();
  const [confirm, setConfirm] = useState(false);
  const [confirmOff, setConfirmOff] = useState(false);
  return (
    <Card title="Marketing">
      <div className="measure space-y-3 text-sm text-neutral-600">
        <Toggle
          checked={on}
          onChange={(v) => (v ? toggle.mutate(true) : setConfirmOff(true))}
          busy={toggle.isPending}
          disabled={loading}
          label="Use Marketing"
        />
        <p>Tell search engines about your sites, and see how they and AI assistants show them.</p>
        {!on && !loading && (
          <>
            <p>Off: nothing is sent to these services, the Marketing pages are hidden, and its key and verification files leave the sites. What it kept stays.</p>
            <Button small variant="secondary" busy={wipe.isPending} onClick={() => setConfirm(true)}>
              Delete Marketing data
            </Button>
          </>
        )}
        <ErrorNote error={toggle.error ?? wipe.error} />
      </div>
      {confirmOff && (
        <ConfirmDialog
          title="Turn Marketing off?"
          confirmLabel="Turn off"
          message={
            <ul className="list-disc space-y-1 pl-5">
              <li>Nothing more is sent to search engines or AI services.</li>
              <li>The IndexNow key files and the verification files and tags leave the sites. A service that checks then can drop the verification.</li>
              <li>What it kept stays. Turning it on puts the files back.</li>
            </ul>
          }
          onConfirm={() => toggle.mutate(false)}
          onClose={() => setConfirmOff(false)}
        />
      )}
      {confirm && (
        <ConfirmDialog
          title="Delete Marketing data?"
          message="The Google account, the API keys, every site's numbers, checks and Marketing settings. TXT records it added stay in DNS."
          confirmLabel="Delete"
          onConfirm={() => wipe.mutate(undefined, { onSuccess: () => setConfirm(false) })}
          onClose={() => setConfirm(false)}
        />
      )}
    </Card>
  );
}

function DefaultsCard({ s }: { s: MarketingSettingsDto }) {
  const update = useUpdateMarketingSettings();
  const set = (patch: Partial<Omit<MarketingSettingsDto, 'keys'>>) => update.mutate(patch);
  return (
    <Card title="Telling search engines">
      <div className="measure space-y-4 text-sm text-neutral-600">
        <Toggle
          checked={s.tellOnLive}
          onChange={(tellOnLive) => set({ tellOnLive })}
          disabled={update.isPending}
          label={
            <span>
              Set up WordPress sites when they go live
              <span className="block text-xs text-neutral-500">Only if they allow search engines. You can choose for each in Go live. Set up others on their Marketing tab.</span>
            </span>
          }
        />
        <Toggle
          checked={s.indexNow}
          onChange={(indexNow) => set({ indexNow })}
          disabled={update.isPending}
          label={
            <span>
              Send changed pages to IndexNow
              <span className="block text-xs text-neutral-500">Bing, Yandex, Seznam, Naver and others share it. Google does not take part.</span>
            </span>
          }
        />
        <Toggle
          checked={s.webSub}
          onChange={(webSub) => set({ webSub })}
          disabled={update.isPending}
          label={
            <span>
              Tell the feed hub when a WordPress feed changes
              <span className="block text-xs text-neutral-500">WebSub: feed readers and Google pick up new posts sooner.</span>
            </span>
          }
        />
        <div className="space-y-1">
          <div className="font-medium text-neutral-800">AI training</div>
          <Segmented
            options={[
              { id: 'allow', label: 'Allow' },
              { id: 'block', label: 'Refuse' },
            ]}
            value={s.aiTraining}
            onChange={(aiTraining) => set({ aiTraining })}
            disabled={update.isPending}
            label="AI training"
          />
          <p className="text-xs text-neutral-500">For sites that do not choose their own, set up or not. Refuse adds lines to robots.txt asking AI companies not to train on the site.</p>
        </div>
        <ErrorNote error={update.error} />
      </div>
    </Card>
  );
}

function WatchingCard({ s }: { s: MarketingSettingsDto }) {
  const update = useUpdateMarketingSettings();
  const [perDay, setPerDay] = useState<string | null>(null);
  const value = perDay ?? String(s.inspectPerDay);
  const n = Number(value);
  const valid = value.trim() !== '' && Number.isInteger(n) && n >= 0 && n <= 2000;
  return (
    <Card title="Alerts and reports">
      <div className="measure space-y-4 text-sm text-neutral-600">
        <Toggle
          checked={s.alerts}
          onChange={(alerts) => update.mutate({ alerts })}
          disabled={update.isPending}
          label={
            <span>
              Email alerts
              <span className="block text-xs text-neutral-500">
                When a site is kept out of search, is listed as unsafe, loses half its Google clicks, loses pages in Google or its sitemap, turns slow, or a top
                page breaks. To the alert address under Monitoring.
              </span>
            </span>
          }
        />
        <Toggle
          checked={s.monthlyReport}
          onChange={(monthlyReport) => update.mutate({ monthlyReport })}
          disabled={update.isPending}
          label={
            <span>
              Monthly report
              <span className="block text-xs text-neutral-500">One email on the 3rd: each site's clicks, pages in Google, speed and problems last month.</span>
            </span>
          }
        />
        <form
          className="space-y-1"
          onSubmit={(e) => {
            e.preventDefault();
            if (valid) update.mutate({ inspectPerDay: n }, { onSuccess: () => setPerDay(null) });
          }}
        >
          <label className="block font-medium text-neutral-800" htmlFor="inspect-per-day">
            Pages checked in Google a day
          </label>
          <div className="flex items-center gap-2">
            <input
              id="inspect-per-day"
              className={`${inputClass} w-28`}
              type="number"
              min={0}
              max={2000}
              value={value}
              onChange={(e) => setPerDay(e.target.value)}
            />
            <span className="text-xs text-neutral-500">per site</span>
            <Button
              small
              type="submit"
              variant="secondary"
              busy={update.isPending}
              disabled={!valid || n === s.inspectPerDay}
              title={!valid ? 'A number from 0 to 2,000' : n === s.inspectPerDay ? 'Nothing changed' : undefined}
            >
              Save
            </Button>
          </div>
          <p className="text-xs text-neutral-500">Whether each page is in Google's index (URL Inspection). Google allows 2,000 a day per property. 0 turns it off.</p>
        </form>
        <ErrorNote error={update.error} />
      </div>
    </Card>
  );
}

const KEYS: { name: MarketingKeyName; label: string; what: string; where: string }[] = [
  { name: 'bing', label: 'Bing Webmaster Tools', what: "Adds sites to Bing, and shows Bing's clicks, searches and links.", where: 'https://www.bing.com/webmasters/' },
  { name: 'google', label: 'Google API key', what: 'Speed from real visitors (Chrome UX Report), PageSpeed and Safe Browsing checks.', where: 'https://console.cloud.google.com/apis/credentials' },
  { name: 'openai', label: 'OpenAI', what: 'Asks ChatGPT your questions, to see whether it names your sites.', where: 'https://platform.openai.com/api-keys' },
  { name: 'anthropic', label: 'Anthropic', what: 'Asks Claude your questions, to see whether it names your sites.', where: 'https://console.anthropic.com/settings/keys' },
  { name: 'perplexity', label: 'Perplexity', what: 'Asks Perplexity your questions, to see whether it names your sites.', where: 'https://www.perplexity.ai/settings/api' },
];

function KeysCard({ s }: { s: MarketingSettingsDto }) {
  return (
    <Card title="API keys">
      <div className="space-y-5 text-sm text-neutral-600">
        <p className="measure text-xs text-neutral-500">Each is optional: without it, its part stays off. Keys are never shown again once saved.</p>
        {KEYS.map((k) => (
          <KeyRow key={k.name} k={k} state={s.keys[k.name]} />
        ))}
      </div>
    </Card>
  );
}

function KeyRow({ k, state }: { k: (typeof KEYS)[number]; state: { set: boolean; problem: string | null } }) {
  const save = useMarketingKey(k.name);
  const [value, setValue] = useState('');
  const [editing, setEditing] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const open = editing || !state.set;
  return (
    <div className="space-y-1.5 border-t border-neutral-100 pt-4 first-of-type:border-t-0 first-of-type:pt-0">
      <div className="flex items-baseline justify-between gap-3">
        <div className="font-medium text-neutral-800">{k.label}</div>
        <span className={`text-xs ${state.set ? (state.problem ? 'text-red-700' : 'text-emerald-700') : 'text-neutral-400'}`}>
          {state.set ? (state.problem ? 'Refused' : 'Saved') : 'Not set'}
        </span>
      </div>
      <p className="text-xs text-neutral-500">
        {k.what} <OutLink href={k.where}>Get a key</OutLink>
      </p>
      {state.problem && <p className="text-xs text-red-700">{state.problem}</p>}
      {open ? (
        <form
          className="flex max-w-xl gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate(value.trim(), { onSuccess: () => (setValue(''), setEditing(false)) });
          }}
        >
          <input
            className={inputClass}
            type="password"
            autoComplete="off"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder={state.set ? 'New key' : 'Key'}
            aria-label={`${k.label} key`}
          />
          <Button type="submit" small busy={save.isPending} disabled={value.trim().length < 8} title={value.trim().length < 8 ? 'Paste the key first' : undefined}>
            Save
          </Button>
          {state.set && (
            <Button small variant="ghost" onClick={() => setEditing(false)}>
              Cancel
            </Button>
          )}
        </form>
      ) : (
        <div className="flex gap-2">
          <Button small variant="secondary" onClick={() => setEditing(true)}>
            Change
          </Button>
          <Button small variant="ghost" onClick={() => setConfirmRemove(true)} busy={save.isPending}>
            Remove
          </Button>
        </div>
      )}
      <ErrorNote error={save.error} />
      {confirmRemove && (
        <ConfirmDialog
          title={`Remove the ${k.name === 'google' ? 'Google API' : k.label} key?`}
          confirmLabel="Remove key"
          message="Its part stays off until you save a key again. The panel can't show you this one."
          onConfirm={() => save.mutate(null)}
          onClose={() => setConfirmRemove(false)}
        />
      )}
    </div>
  );
}
