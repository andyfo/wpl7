// @docs marketing/checks, marketing/site, marketing/verify
import { useState } from 'react';
import type { VerificationMethod, WatchedPageDto, WatchSnapshotDto } from '../../../../../shared/marketing/types';
import { Button, Card, ConfirmDialog, CopyField, EmptyState, ErrorNote, Field, OutButton, Segmented, Spinner, inputClass } from '../../../components/ui';
import { timeAgo } from '../../../lib/format';
import { useAddVerification, useCheckWatch, useRemoveVerification, useVerifications, useWatch } from '../api/views';

const pathOf = (url: string) => {
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}`;
  } catch {
    return url;
  }
};

const FIELD_LABEL: Record<keyof WatchSnapshotDto, string> = {
  status: 'Answer',
  location: 'Redirect',
  noindex: 'Noindex',
  canonical: 'Canonical',
  title: 'Title',
  description: 'Description',
  ogTitle: 'Share title',
  ogImage: 'Share image',
  ogImageOk: 'Share image loads',
  type: 'Type',
  error: 'Error',
};

const shown = (v: WatchSnapshotDto[keyof WatchSnapshotDto] | undefined) => (v === null || v === undefined || v === '' ? '–' : typeof v === 'boolean' ? (v ? 'yes' : 'no') : String(v));

/** The pages that bring the site most visits: what they say to search engines, and what changed. Of a site that is not set up only when they were opened before. */
export function TopPagesCard({ slug, isSetUp }: { slug: string; isSetUp: boolean }) {
  const q = useWatch(slug);
  const check = useCheckWatch(slug);
  const [open, setOpen] = useState<string | null>(null);
  if (q.isError && !q.data) return <ErrorNote error={q.error} />;
  if (!q.data) return <Spinner />;
  const d = q.data;
  if (!isSetUp && d.watchedAt === null) return null;
  return (
    <Card
      title="Top pages"
      action={
        <Button small variant="secondary" onClick={() => check.mutate(undefined)} busy={check.isPending} disabled={!!d.blocked} title={d.blocked ?? 'Open them now: up to 20'}>
          Check now
        </Button>
      }
    >
      <div className="space-y-3">
        {d.blocked && <p className="text-xs text-amber-700">Check now is off: {d.blocked}</p>}
        <p className="measure text-xs text-neutral-500">
          {isSetUp
            ? 'The pages with the most clicks from Google, or else the most visits, opened daily and after updates. A page that stops answering, says noindex or loses its title shows here, and is emailed.'
            : 'The pages with the most clicks from Google, or else the most visits. Opened with Check now: the site is not set up.'}
        </p>
        {d.pages.length === 0 ? (
          <EmptyState>{d.watchedAt ? 'No pages with visits yet.' : 'Not checked yet.'}</EmptyState>
        ) : (
          <ul className="divide-y divide-neutral-100 text-sm">
            {d.pages.map((p) => (
              <PageRow key={p.url} p={p} open={open === p.url} toggle={() => setOpen(open === p.url ? null : p.url)} />
            ))}
          </ul>
        )}
        {d.watchedAt && <p className="text-xs text-neutral-400">Checked {timeAgo(d.watchedAt)}.</p>}
        <ErrorNote error={check.error} />
      </div>
    </Card>
  );
}

function PageRow({ p, open, toggle }: { p: WatchedPageDto; open: boolean; toggle: () => void }) {
  const s = p.snapshot;
  return (
    <li className="py-2">
      <button type="button" className="flex w-full items-start gap-2 text-left" onClick={toggle} aria-expanded={open}>
        <span className={`inline-block w-3 shrink-0 text-center ${p.problem ? 'text-red-600' : 'text-emerald-600'}`} aria-label={p.problem ? 'problem' : 'ok'}>
          {p.problem ? '✗' : '✓'}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium text-neutral-800" title={p.url}>
            {pathOf(p.url)}
          </span>
          {p.problem ? (
            <span className="block text-red-700">{p.problem}</span>
          ) : (
            <span className="block truncate text-neutral-500">{s?.title ?? ''}</span>
          )}
          {p.changed.length > 0 && <span className="block text-xs text-amber-800">Changed: {p.changed.map((k) => FIELD_LABEL[k]).join(', ')}</span>}
        </span>
        <span className="shrink-0 text-xs text-neutral-400">{open ? '▾' : '▸'}</span>
      </button>
      {open && s && (
        <table className="ml-5 mt-2 w-[calc(100%-1.25rem)] table-fixed text-xs">
          <thead>
            <tr className="text-left text-neutral-400">
              <th className="w-28 pb-1 font-normal" />
              <th className="pb-1 font-normal">Now</th>
              {p.previous && <th className="pb-1 font-normal">Before</th>}
            </tr>
          </thead>
          <tbody>
            {(Object.keys(FIELD_LABEL) as (keyof WatchSnapshotDto)[])
              .filter((k) => k !== 'error' || s.error)
              .map((k) => (
                <tr key={k} className={p.changed.includes(k) ? 'bg-amber-50' : ''}>
                  <td className="py-0.5 pr-2 text-neutral-500">{FIELD_LABEL[k]}</td>
                  <td className="truncate py-0.5 pr-2 text-neutral-800" title={shown(s[k])}>
                    {shown(s[k])}
                  </td>
                  {p.previous && (
                    <td className="truncate py-0.5 text-neutral-500" title={shown(p.previous[k])}>
                      {shown(p.previous[k])}
                    </td>
                  )}
                </tr>
              ))}
          </tbody>
        </table>
      )}
    </li>
  );
}

const METHODS: { id: VerificationMethod; label: string }[] = [
  { id: 'meta', label: 'Meta tag' },
  { id: 'file', label: 'File' },
  { id: 'txt', label: 'TXT record' },
];

const METHOD_HELP: Record<VerificationMethod, { name: string; namePlaceholder: string; value: string; valuePlaceholder: string }> = {
  meta: { name: 'Tag name', namePlaceholder: 'yandex-verification', value: 'Content', valuePlaceholder: '0123456789abcdef' },
  file: { name: 'File name', namePlaceholder: 'yandex_0123456789abcdef.html', value: 'What the file says', valuePlaceholder: 'The text the service gives you' },
  txt: { name: 'Name', namePlaceholder: 'Empty for the domain itself', value: 'Value', valuePlaceholder: 'pinterest-site-verification=…' },
};

/** Proofs for other services (Yandex, Pinterest, Baidu...) that the site is yours. */
export function VerificationsCard({ slug }: { slug: string }) {
  const q = useVerifications(slug);
  const add = useAddVerification(slug);
  const remove = useRemoveVerification(slug);
  const [picked, setPicked] = useState<VerificationMethod | null>(null);
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [label, setLabel] = useState('');
  const [removing, setRemoving] = useState<number | null>(null);
  if (q.isError && !q.data) return <ErrorNote error={q.error} />;
  if (!q.data) return <Spinner />;
  const d = q.data;
  // The first way that works for this site, until another is picked.
  const method = picked ?? METHODS.find((m) => !d.methods[m.id])?.id ?? 'meta';
  const why = d.methods[method];
  const help = METHOD_HELP[method];
  const ready = !why && value.trim() !== '' && (method === 'txt' || name.trim() !== '');
  return (
    <Card title="Verify for other services">
      <div className="space-y-4">
        <p className="measure text-xs text-neutral-500">
          Yandex, Pinterest, Baidu and others ask you to prove the site is yours with a meta tag, a file or a DNS record. Paste what they give you; the panel
          puts it in place and keeps it.
        </p>
        {d.list.length > 0 && (
          <table className="w-full table-fixed text-sm">
            <tbody>
              {d.list.map((v) => (
                <tr key={v.id} className="border-t border-neutral-100 first:border-t-0 align-top">
                  <td className="w-24 py-1.5 pr-2 text-xs text-neutral-500">{METHODS.find((m) => m.id === v.method)!.label}</td>
                  <td className="truncate py-1.5 pr-2" title={`${v.fqdn ?? v.name} ${v.value}`}>
                    {v.label && <span className="font-medium text-neutral-800">{v.label} · </span>}
                    <code className="text-xs">{v.fqdn ?? v.name}</code>
                    {v.error && <span className="block text-xs text-red-700">{v.error}</span>}
                  </td>
                  <td className="w-24 py-1.5 text-right">
                    <button type="button" className="text-xs text-neutral-500 underline" onClick={() => setRemoving(v.id)}>
                      Remove
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!ready) return;
            add.mutate(
              { method, name: name.trim(), value: value.trim(), label: label.trim() || null },
              { onSuccess: () => (setName(''), setValue(''), setLabel('')) },
            );
          }}
        >
          <Segmented small options={METHODS} value={method} onChange={setPicked} label="How" />
          {why ? (
            <p className="text-xs text-neutral-500">{why}</p>
          ) : (
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label={help.name} width="full">
                <input className={inputClass} value={name} onChange={(e) => setName(e.target.value)} placeholder={help.namePlaceholder} />
              </Field>
              <Field label={help.value} width="full">
                <input className={inputClass} value={value} onChange={(e) => setValue(e.target.value)} placeholder={help.valuePlaceholder} />
              </Field>
              <Field label="For" width="full">
                <input className={inputClass} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Yandex" maxLength={60} />
              </Field>
            </div>
          )}
          <Button small type="submit" variant="secondary" busy={add.isPending} disabled={!ready} title={why ?? (ready ? undefined : 'Fill in what the service gave you')}>
            Add
          </Button>
        </form>
        <ErrorNote error={add.error ?? remove.error} />
      </div>
      {removing !== null && (
        <ConfirmDialog
          title="Remove this proof?"
          message="The tag, file or record goes. The service may stop treating the site as yours."
          confirmLabel="Remove"
          onConfirm={() => remove.mutate(removing, { onSettled: () => setRemoving(null) })}
          onClose={() => setRemoving(null)}
        />
      )}
    </Card>
  );
}

/** Brave Search takes no API submissions: its form, with the address to paste. */
export function BraveLine({ home }: { home: string }) {
  return (
    <div className="space-y-1.5">
      <div className="text-sm font-medium text-neutral-800">Brave Search</div>
      <p className="text-xs text-neutral-500">Brave has no way to send pages to it. Paste the address into its form once.</p>
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 max-w-md flex-1">
          <CopyField value={home} tone="plain" />
        </div>
        <OutButton href="https://search.brave.com/submit-url">Open Brave's form</OutButton>
      </div>
    </div>
  );
}
