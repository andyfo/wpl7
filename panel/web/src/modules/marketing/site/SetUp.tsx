// @docs marketing/site, sites/domains
import { useState } from 'react';
import type { SiteMarketingDto } from '../../../../../shared/marketing/types';
import { Button, ErrorNote, Modal, Toggle } from '../../../components/ui';
import { useSiteMarketing, useUpdateSiteMarketing } from '../api/marketing';

type Accounts = SiteMarketingDto['accounts'];

const ACCOUNTS: { id: keyof Accounts; label: string }[] = [
  { id: 'google', label: 'Google Search Console' },
  { id: 'bing', label: 'Bing Webmaster Tools' },
];

/** Whether there is anything to tick: an account at Google or Bing in Settings. */
export const hasAccounts = (accounts: Accounts): boolean => ACCOUNTS.some((a) => accounts[a.id] !== null);

/** What Set up is sent: only what was there to tick. */
export const accountsBody = (accounts: Accounts) => Object.fromEntries(ACCOUNTS.filter((a) => accounts[a.id] !== null).map((a) => [a.id, accounts[a.id]]));

/** The panel's accounts Set up adds the site to. */
export function AccountTicks({ accounts, onChange }: { accounts: Accounts; onChange: (next: Accounts) => void }) {
  if (!hasAccounts(accounts)) return null;
  return (
    <fieldset className="space-y-1.5">
      <legend className="mb-1.5 font-medium text-neutral-800">Add it to your accounts at</legend>
      {ACCOUNTS.filter((a) => accounts[a.id] !== null).map((a) => (
        <label key={a.id} className="flex items-center gap-2">
          <input type="checkbox" checked={accounts[a.id] === true} onChange={(e) => onChange({ ...accounts, [a.id]: e.target.checked })} />
          {a.label}
        </label>
      ))}
      <p className="text-xs text-neutral-500">A file on the site proves that it is yours.</p>
    </fieldset>
  );
}

/** Set up again, with the accounts to choose anew. */
export function SetUpAgainDialog({ accounts, onSetUp, onClose }: { accounts: Accounts; onSetUp: (accounts: Accounts) => void; onClose: () => void }) {
  const [chosen, setChosen] = useState(accounts);
  return (
    <Modal title="Set up again" onClose={onClose}>
      <div className="space-y-4 text-sm text-neutral-600">
        <p>Writes the key file, reads the sitemaps and sends the pages again.</p>
        <AccountTicks accounts={chosen} onChange={setChosen} />
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => onSetUp(chosen)}>Set up again</Button>
        </div>
      </div>
    </Modal>
  );
}

/** Whether going live sets the site up. Saved at once; nothing for a site where that is no question. */
export function OnLiveToggle({ slug, label, hint, off }: { slug: string; label: string; hint: string; /** Why it is not going to, whatever is chosen. */ off?: string | false }) {
  const q = useSiteMarketing(slug);
  const update = useUpdateSiteMarketing(slug);
  const d = q.data;
  if (!d || d.onLive === null) return null;
  const added = ACCOUNTS.filter((a) => d.accounts[a.id]).map((a) => a.label);
  return (
    <div className="space-y-2">
      <Toggle
        checked={d.onLive && !off}
        onChange={(onLive) => update.mutate({ onLive })}
        disabled={!!off}
        busy={update.isPending}
        label={
          <span>
            {label}
            <span className="block text-xs text-neutral-500">{off || `${hint}${added.length > 0 ? ` Adds it to ${added.join(' and ')}.` : ''}`}</span>
          </span>
        }
      />
      <ErrorNote error={update.error} />
    </div>
  );
}

/** The module's part of the Go live dialog (ModuleUi.goLive). */
export function MarketingGoLive({ slug, searchEngines }: { slug: string; searchEngines: boolean }) {
  return (
    <OnLiveToggle
      slug={slug}
      label="Set up Marketing"
      hint="Tells search engines about the site and its changes."
      off={!searchEngines && 'Needs Allow search engines.'}
    />
  );
}
