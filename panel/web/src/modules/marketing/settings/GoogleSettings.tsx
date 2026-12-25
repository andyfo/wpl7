// @docs integrations/search-console, panel/settings
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import type { SearchConsoleStatusDto } from '../../../../../shared/marketing/types';
import { useConnectSearchConsole, useDisconnectSearchConsole, useSaveSearchConsoleClient, useSearchConsole } from '../api/searchConsole';
import { formatDate, timeAgo } from '../../../lib/format';
import { Button, Card, ConfirmDialog, CopyField, ErrorNote, Field, OutLink, Spinner, inputClass } from '../../../components/ui';

const DOCS = 'https://wpl7.com/docs/integrations/search-console/';

/** What Google's redirect back says, as `?google=`. */
const RESULTS: Record<string, { ok: boolean; text: string }> = {
  connected: { ok: true, text: 'Connected.' },
  denied: { ok: false, text: 'Google was not given access.' },
  expired: { ok: false, text: 'That sign-in expired. Connect again.' },
  failed: { ok: false, text: 'Connecting failed.' },
};

/**
 * Settings -> Marketing -> Google Search Console: the Google client the panel signs in with, and the
 * Google account it reads Search Console with. Each site's link to a property is on that site's
 * Marketing tab, in the Google view.
 */
export function SearchConsoleTab() {
  const status = useSearchConsole();
  const [params, setParams] = useSearchParams();
  const [result, setResult] = useState<string | null>(null);

  // Google's redirect back, said once: a reload must not say it again.
  const google = params.get('google');
  useEffect(() => {
    if (!google) return;
    setResult(google);
    setParams(
      (p) => {
        p.delete('google');
        return p;
      },
      { replace: true },
    );
  }, [google, setParams]);

  return (
    <div className="space-y-6">
      <Card title="Google Search Console" id="search-console">
        <div className="space-y-5">
          <p className="measure text-sm text-neutral-600">
            Shows each site&apos;s Google search numbers on its Marketing tab, under Google. The panel reads them with a Google client of your own.{' '}
            <OutLink href={DOCS}>How to make one</OutLink>
          </p>
          {result && RESULTS[result] && (
            <p className={`measure rounded-lg px-3 py-2 text-sm ${RESULTS[result].ok ? 'bg-emerald-50 text-emerald-800' : 'bg-amber-50 text-amber-900'}`}>
              {RESULTS[result].text}
            </p>
          )}
          {status.data ? (
            <>
              <ClientSection status={status.data} />
              <AccountSection status={status.data} />
            </>
          ) : status.error ? (
            <ErrorNote error={status.error} />
          ) : (
            <Spinner />
          )}
        </div>
      </Card>
    </div>
  );
}

function ClientSection({ status }: { status: SearchConsoleStatusDto }) {
  const save = useSaveSearchConsoleClient();
  const [editing, setEditing] = useState(false);
  const [clientId, setClientId] = useState('');
  const [secret, setSecret] = useState('');
  const saved = status.clientId !== '' && status.secretSet;
  const sameClient = clientId.trim() === status.clientId;
  // A new client ID needs its secret; the same one may keep the saved secret.
  const canSave = clientId.trim() !== '' && (secret.trim() !== '' || (sameClient && status.secretSet));

  const start = () => {
    setClientId(status.clientId);
    setSecret('');
    save.reset();
    setEditing(true);
  };

  return (
    <section className="space-y-3">
      <h3 className="text-sm font-semibold text-neutral-900">1. Google client</h3>
      {saved && !editing ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <span className="text-sm text-neutral-800">
            <span className="text-emerald-600">✓</span> <code className="text-xs">{status.clientId}</code>
          </span>
          <Button small variant="secondary" onClick={start}>
            Change
          </Button>
        </div>
      ) : (
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!canSave) return;
            save.mutate(
              { clientId: clientId.trim(), ...(secret.trim() ? { clientSecret: secret.trim() } : {}) },
              { onSuccess: () => (setEditing(false), setSecret('')) },
            );
          }}
        >
          <p className="measure text-xs text-neutral-500">
            In Google Cloud, set up <b>Personal mode</b> with a client of the type <b>Web application</b>. Give it the redirect URI
            below.
          </p>
          {status.redirectUri && (
            <div className="measure">
              <div className="mb-1 text-sm font-medium text-neutral-700">Redirect URI</div>
              <CopyField value={status.redirectUri} tone="plain" />
            </div>
          )}
          <Field label="Client ID" width="lg">
            <input
              className={`${inputClass} font-mono`}
              spellCheck={false}
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
              placeholder="1234567890-abc.apps.googleusercontent.com"
            />
          </Field>
          <Field label="Client secret" width="lg" hint={status.secretSet && sameClient ? 'Leave empty to keep the saved one.' : undefined}>
            <input
              className={`${inputClass} font-mono`}
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
            />
          </Field>
          {saved && !sameClient && clientId.trim() !== '' && (
            <p className="measure text-xs text-amber-800">Another client disconnects the Google account. Connect again after saving.</p>
          )}
          <ErrorNote error={save.error} />
          <div className="flex gap-2">
            <Button type="submit" disabled={!canSave || save.isPending}>
              {save.isPending ? 'Saving…' : 'Save'}
            </Button>
            {editing && (
              <Button variant="ghost" onClick={() => setEditing(false)}>
                Cancel
              </Button>
            )}
          </div>
        </form>
      )}
    </section>
  );
}

function AccountSection({ status }: { status: SearchConsoleStatusDto }) {
  const connect = useConnectSearchConsole();
  const disconnect = useDisconnectSearchConsole();
  const [confirming, setConfirming] = useState(false);
  const account = status.account;
  const why = status.connectProblem;

  const connectButton = (label: string, variant: 'primary' | 'secondary') => (
    <span title={why ?? undefined}>
      <Button small={variant === 'secondary'} variant={variant} disabled={why !== null || connect.isPending} onClick={() => connect.mutate()}>
        {connect.isPending ? 'Opening Google…' : label}
      </Button>
    </span>
  );

  return (
    <section className="space-y-3">
      <h3 className="text-sm font-semibold text-neutral-900">2. Google account</h3>
      {account ? (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <span className="text-sm text-neutral-800">
              <span className="text-emerald-600">✓</span> Connected{account.email ? <> as <b>{account.email}</b></> : null}
              <span className="text-neutral-500">
                {' '}
                · {account.connectedBy ? `by ${account.connectedBy}, ` : ''}
                {timeAgo(account.connectedAt)}
              </span>
            </span>
            <div className="flex gap-2">
              {connectButton('Connect again', 'secondary')}
              <Button small variant="ghost" disabled={disconnect.isPending} onClick={() => setConfirming(true)}>
                Disconnect
              </Button>
            </div>
          </div>
          {!account.canVerify && (
            <p className="measure text-xs text-amber-800">Adding sites is off: Google was not allowed to verify sites. Connect again and allow it.</p>
          )}
          {account.expiresAt && <p className="text-xs text-neutral-500">Google ends the access on {formatDate(account.expiresAt)}.</p>}
          <p className="text-xs text-neutral-500">
            {status.linkedSites === 0 ? 'No site is linked yet.' : `${status.linkedSites} ${status.linkedSites === 1 ? 'site is' : 'sites are'} linked.`}
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {connectButton('Connect a Google account', 'primary')}
          {why && <p className="measure text-xs text-neutral-500">{why}</p>}
        </div>
      )}
      {status.problem && <p className="measure rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{status.problem}</p>}
      <ErrorNote error={connect.error ?? disconnect.error} />

      {confirming && (
        <ConfirmDialog
          title="Disconnect the Google account?"
          confirmLabel="Disconnect"
          message="Sites stay linked and keep their numbers. The numbers stop updating until you connect again."
          onConfirm={() => disconnect.mutate(undefined, { onSettled: () => setConfirming(false) })}
          onClose={() => setConfirming(false)}
        />
      )}
    </section>
  );
}
