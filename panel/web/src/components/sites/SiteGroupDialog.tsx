// @docs sites/groups
import { useMemo, useState } from 'react';
import type { SiteSummary } from '../../../../shared/types';
import { SITE_GROUP_NAME_MAX, type SiteGroupDto } from '../../../../shared/siteGroups';
import { Button, ConfirmDialog, ErrorNote, Field, Modal, inputClass, toggled } from '../ui';
import { sortSites } from '../../pages/sitesView';

/** With more sites than this, the list gets a box to filter it by name or address. */
const FILTER_FROM = 8;

/**
 * A new group, or one to change: its name and its sites. The list is the way to fill a group
 * without dragging, on a touch screen or from the keyboard. Sites added here go at its end.
 */
export function SiteGroupDialog({
  group,
  sites,
  busy,
  error,
  onSave,
  onDelete,
  onClose,
}: {
  /** Null for a new group. */
  group: SiteGroupDto | null;
  sites: SiteSummary[];
  busy: boolean;
  error: unknown;
  /** A new group's body (POST), or an edit's (PATCH): only what changed. */
  onSave: (body: { name?: string; sites?: string[]; add?: string[]; remove?: string[] }) => void;
  onDelete?: () => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(group?.name ?? '');
  const [picked, setPicked] = useState<string[]>(group?.sites ?? []);
  const [find, setFind] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const sorted = useMemo(() => sortSites(sites, 'az'), [sites]);
  const words = find.trim().toLowerCase();
  const listed = words ? sorted.filter((s) => `${s.title} ${s.primaryDomain}`.toLowerCase().includes(words)) : sorted;
  const has = new Set(picked);
  // A site ticked here and deleted since leaves the list: it is not counted, and not sent.
  const known = new Set(sites.map((s) => s.slug));

  /**
   * A new group gets its name and sites. An edit sends only what changed, as add and remove: the
   * panel applies them to the group as it is then, so a site another admin added meanwhile stays.
   */
  const save = () => {
    const trimmed = name.trim();
    if (!group) return onSave({ name: trimmed, sites: picked.filter((slug) => known.has(slug)) });
    const before = new Set(group.sites);
    const add = picked.filter((slug) => !before.has(slug) && known.has(slug));
    const remove = group.sites.filter((slug) => !has.has(slug));
    const body = { ...(trimmed !== group.name ? { name: trimmed } : {}), ...(add.length ? { add } : {}), ...(remove.length ? { remove } : {}) };
    if (Object.keys(body).length === 0) onClose();
    else onSave(body);
  };

  return (
    <Modal
      title={group ? 'Edit group' : 'New group'}
      onClose={onClose}
      dismissible={false}
      footer={
        <div className="flex items-center justify-between gap-2">
          <div>
            {onDelete && (
              <Button variant="ghost" onClick={() => setConfirmDelete(true)}>
                <span className="text-red-600">Delete group</span>
              </Button>
            )}
          </div>
          <div className="flex gap-2">
            <Button variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button busy={busy} disabled={name.trim() === ''} onClick={save}>
              {group ? 'Save' : 'Create'}
            </Button>
          </div>
        </div>
      }
    >
      {/* Not a form: Enter in a form with two text boxes and no submit button in it does nothing. */}
      <div className="space-y-4">
        <Field label="Name">
          <input
            className={inputClass}
            value={name}
            maxLength={SITE_GROUP_NAME_MAX}
            autoFocus
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              // 229: Safari can end a composition before the Enter that confirms it.
              if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.keyCode === 229) return;
              e.preventDefault();
              if (name.trim() && !busy) save();
            }}
            placeholder="Clients"
          />
        </Field>
        <div>
          <div className="mb-1 flex items-baseline justify-between gap-3">
            <span className="text-sm font-medium text-neutral-700">Sites</span>
            <span className="text-xs text-neutral-500 tabular-nums">{picked.filter((slug) => known.has(slug)).length} selected</span>
          </div>
          {sites.length > FILTER_FROM && (
            <input className={`${inputClass} mb-2`} value={find} onChange={(e) => setFind(e.target.value)} placeholder="Filter sites" aria-label="Filter sites" />
          )}
          <div className="max-h-72 overflow-y-auto rounded-lg border border-neutral-200">
            {listed.length === 0 ? (
              <div className="px-3 py-4 text-center text-sm text-neutral-500">{sites.length === 0 ? 'No sites yet.' : 'No site matches.'}</div>
            ) : (
              listed.map((site) => (
                <label key={site.slug} className="flex cursor-pointer items-center gap-2.5 border-t border-neutral-100 px-3 py-2 text-sm first:border-t-0 hover:bg-neutral-50">
                  <input
                    type="checkbox"
                    checked={has.has(site.slug)}
                    onChange={() => setPicked((list) => toggled(list, site.slug))}
                  />
                  <span className="min-w-0 flex-1 truncate">
                    <span className="font-medium text-neutral-800">{site.title}</span>
                    <span className="ml-2 text-xs text-neutral-500">{site.primaryDomain}</span>
                  </span>
                </label>
              ))
            )}
          </div>
        </div>
        <ErrorNote error={error} />
      </div>
      {confirmDelete && onDelete && (
        <ConfirmDialog
          title="Delete group"
          message={
            <>
              Delete <strong>{group?.name}</strong>? Its sites stay.
            </>
          }
          confirmLabel="Delete group"
          onConfirm={onDelete}
          onClose={() => setConfirmDelete(false)}
        />
      )}
    </Modal>
  );
}
