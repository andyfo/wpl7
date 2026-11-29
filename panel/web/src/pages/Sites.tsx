// @docs sites/overview, sites/groups
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import type { SiteSummary } from '../../../shared/types';
import { ALL_SITES, ALL_SITES_NAME, type SiteGroupDto, type SiteGroupsDto } from '../../../shared/siteGroups';
import { useMeta, useSites } from '../api/hooks';
import { useSiteGroupChange, useSiteGroups, type SiteGroupRequest } from '../api/siteGroups';
import { Button, Card, CheckMenu, EmptyState, ErrorNote, Spinner, toggled } from '../components/ui';
import { SiteSection, type DropMark, type SectionDrag } from '../components/sites/SiteSection';
import { SiteGroupDialog } from '../components/sites/SiteGroupDialog';
import {
  applyChange,
  buildSections,
  columnsFor,
  dropChange,
  dropsAtLine,
  editGroup,
  placeChoices,
  prefsFrom,
  requestFor,
  type DragItem,
  type DropSpot,
  type Section,
  type SectionId,
  type SitesPrefs,
} from './sitesView';

/** Where this browser keeps what the page shows: the lists collapsed, and both filters. */
const PREFS_KEY = 'wpl7-sites-view';

/**
 * What a drag from the lists carries besides the site's address: how a list tells its own drags
 * from a file, a link or a drag from another tab, whose types it can read while they pass over it.
 */
const DRAG_TYPE = 'application/x-wpl7-sites';

/** A list's table is this much narrower than the list: the card's border and padding (styles.css .panel-card-body). */
const CARD_INSET = 46;

function storedPrefs(): SitesPrefs {
  try {
    return prefsFrom(localStorage.getItem(PREFS_KEY));
  } catch {
    return prefsFrom(null);
  }
}

/** While the groups cannot be read: All websites alone, with every site in it (buildSections adds them). */
const NO_GROUPS: SiteGroupsDto = { all: { id: ALL_SITES, name: ALL_SITES_NAME, sort: 'custom', sites: [] }, items: [] };

const sameSpot = (a: DropSpot | null, b: DropSpot) => JSON.stringify(a) === JSON.stringify(b);
const ours = (e: React.DragEvent) => Array.from(e.dataTransfer.types).includes(DRAG_TYPE);

/** What the pointer carries: the site's or the group's name on a chip, not a picture of the whole row. */
function dragImage(e: React.DragEvent, label: string) {
  const chip = document.createElement('div');
  chip.className = 'drag-chip';
  chip.textContent = label;
  document.body.appendChild(chip);
  e.dataTransfer.setDragImage(chip, 14, 16);
  setTimeout(() => chip.remove(), 0);
}

/** The element's width, kept up to date; 0 until it is laid out. */
function useWidth(ref: React.RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth);
    const observer = new ResizeObserver(() => setWidth(el.clientWidth));
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

export function Sites() {
  const sites = useSites();
  const groups = useSiteGroups();
  const meta = useMeta();
  // Every refused drag, sort or ✕: one a later change overlapped too, which `change.error` misses.
  const [changeError, setChangeError] = useState<unknown>(null);
  const change = useSiteGroupChange({ onError: setChangeError });
  const save = useSiteGroupChange();
  const [prefs, setPrefs] = useState<SitesPrefs>(storedPrefs);
  const [dialog, setDialog] = useState<{ group: SiteGroupDto | null } | null>(null);
  // The ref decides what a drag does; the state only draws it, a moment later (see start).
  const dragRef = useRef<DragItem | null>(null);
  const [dragItem, setDragItem] = useState<DragItem | null>(null);
  const [spot, setSpot] = useState<DropSpot | null>(null);
  const listsRef = useRef<HTMLDivElement>(null);
  const width = useWidth(listsRef);

  const multiServer = meta.data?.multiServer ?? false;
  // Whether a site is reachable over https depends on the deployment's TLS mode, not on
  // whether it has gone live: under TLS_MODE=none every "live" link was a dead https URL.
  const scheme = meta.data?.tlsMode === 'none' ? 'http' : 'https';
  const allSites = useMemo(() => sites.data ?? [], [sites.data]);
  const lists = groups.data ?? NO_GROUPS;
  // Without the groups, All websites is the site list alone: nothing in it can be dragged or sorted.
  const editable = groups.data !== undefined;
  const places = placeChoices(allSites, meta.data?.servers ?? []);
  // The server filter holds only while its menu is there to undo it: not on one server, nor for a
  // server that is gone.
  const serverMenu = multiServer && places.length > 1;
  const hiddenPlaces = serverMenu ? prefs.hiddenPlaces.filter((p) => places.some((c) => c.id === p)) : [];
  // Cheap enough to build on every render, drags included.
  const sections = buildSections(lists, allSites, { ...prefs, hiddenPlaces });
  const groupIds = lists.items.map((g) => g.id as number);
  const addedLabel = allSites.some((s) => s.kind === 'external') ? 'Added' : 'Created';
  const columns = columnsFor(width > 0 ? width - CARD_INSET : Infinity, multiServer);

  const keep = (next: SitesPrefs) => {
    setPrefs(next);
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(next));
    } catch {
      // Storage refused (a private window): the choice lasts until the page is left.
    }
  };

  // While dragging, a dragover no list took - outside them all - takes the mark away.
  useEffect(() => {
    if (!dragItem) return;
    const onOver = (e: DragEvent) => {
      if (!e.defaultPrevented) setSpot(null);
    };
    window.addEventListener('dragover', onOver);
    return () => window.removeEventListener('dragover', onOver);
  }, [dragItem]);

  const run = (req: SiteGroupRequest) => {
    setChangeError(null);
    change.mutate(req);
  };
  const endDrag = () => {
    dragRef.current = null;
    setDragItem(null);
    setSpot(null);
  };

  const drag: Omit<SectionDrag, 'mark'> = {
    item: dragItem,
    over: (e, next) => {
      const item = dragRef.current;
      // A file, a link or a drag from another tab is not for the lists.
      if (!item || !ours(e) || !editable) return;
      const copy = e.altKey || e.ctrlKey;
      const c = dropChange(item, next, sections, groupIds, copy);
      if (!c) {
        setSpot(null);
        return;
      }
      e.preventDefault();
      // A site added to a group without leaving another shows the copy cursor.
      e.dataTransfer.dropEffect = c.kind === 'place' && item.kind === 'site' && item.from !== c.group && c.from === undefined ? 'copy' : 'move';
      setSpot((prev) => (sameSpot(prev, next) ? prev : next));
    },
    drop: (e, next) => {
      const item = dragRef.current;
      if (!item || !ours(e) || !editable) return;
      e.preventDefault();
      const c = dropChange(item, next, sections, groupIds, e.altKey || e.ctrlKey);
      endDrag();
      if (c) run({ ...requestFor(c), optimistic: (g) => applyChange(g, c) });
    },
    start: (e, item, label) => {
      e.dataTransfer.effectAllowed = 'copyMove';
      e.dataTransfer.setData(DRAG_TYPE, item.kind === 'site' ? item.slug : String(item.id));
      if (item.kind === 'group') e.dataTransfer.setData('text/plain', label);
      dragImage(e, label);
      dragRef.current = item;
      // Drawn after the browser has taken its picture: a render in the dragstart itself can end
      // the drag in some browsers.
      setTimeout(() => {
        if (dragRef.current === item) setDragItem(item);
      }, 0);
    },
    end: endDrag,
  };

  const lastGroup = [...sections].reverse().find((s) => s.id !== ALL_SITES)?.id ?? null;
  const markOf = (s: Section<SiteSummary>): DropMark | null => {
    if (!spot || !dragItem) return null;
    if (spot.kind === 'group') {
      if (spot.before === s.id) return { kind: 'group', after: false };
      return spot.before === null && s.id === lastGroup ? { kind: 'group', after: true } : null;
    }
    if (spot.section !== s.id) return null;
    if (spot.header) return { kind: 'header' };
    return dropsAtLine(dragItem, spot, sections) ? { kind: 'line', before: spot.before } : { kind: 'into' };
  };

  const groupOptions: { id: SectionId; label: string }[] = [lists.all, ...lists.items].map((g) => ({ id: g.id, label: g.name }));
  const loading = sites.isPending || (groups.isPending && !groups.error);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="page-title">Sites</h1>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {lists.items.length > 0 && (
            <CheckMenu
              label="Groups"
              every="All groups"
              options={groupOptions}
              hidden={prefs.hiddenGroups}
              onChange={(hidden) => keep({ ...prefs, hiddenGroups: hidden })}
            />
          )}
          {serverMenu && (
            <CheckMenu
              label="Servers"
              every="All servers"
              options={places}
              hidden={prefs.hiddenPlaces}
              onChange={(hidden) => keep({ ...prefs, hiddenPlaces: hidden })}
            />
          )}
          <Button variant="secondary" disabled={!editable} title={editable ? undefined : 'The groups could not be loaded'} onClick={() => setDialog({ group: null })}>
            New group
          </Button>
          <Link to="/sites/connect" className="whitespace-nowrap">
            <Button variant="secondary">Connect site</Button>
          </Link>
          <Link to="/sites/import" className="whitespace-nowrap">
            <Button variant="secondary">Import site</Button>
          </Link>
          <Link to="/sites/new" className="whitespace-nowrap">
            <Button>New site</Button>
          </Link>
        </div>
      </div>
      <ErrorNote error={sites.error || groups.error || changeError} />
      <div ref={listsRef} className="space-y-6">
        {loading ? (
          <Spinner />
        ) : sections.length === 0 ? (
          <Card>
            <EmptyState>
              The group filter hides every list.{' '}
              <button type="button" className="font-medium text-neutral-800 underline" onClick={() => keep({ ...prefs, hiddenGroups: [] })}>
                Show all
              </button>
            </EmptyState>
          </Card>
        ) : (
          sections.map((section, i) => {
            const isGroup = section.id !== ALL_SITES;
            const group = lists.items.find((g) => g.id === section.id);
            return (
              <SiteSection
                key={section.id}
                section={section}
                columns={columns}
                editable={editable}
                scheme={scheme}
                addedLabel={addedLabel}
                nextGroup={(sections.slice(i + 1).find((s) => s.id !== ALL_SITES)?.id as number | undefined) ?? null}
                drag={{ ...drag, mark: markOf(section) }}
                onToggle={() => keep({ ...prefs, collapsed: toggled(prefs.collapsed, section.id) })}
                onSort={(sort) =>
                  run({
                    method: 'PATCH',
                    path: `/api/site-groups/${section.id}`,
                    body: { sort },
                    optimistic: (g) => editGroup(g, section.id, (x) => ({ ...x, sort })),
                  })
                }
                onEdit={isGroup && group ? () => setDialog({ group }) : undefined}
                onRemove={
                  isGroup
                    ? (slug) =>
                        run({
                          method: 'DELETE',
                          path: `/api/site-groups/${section.id}/sites/${slug}`,
                          optimistic: (g) => editGroup(g, section.id, (x) => ({ ...x, sites: x.sites.filter((s) => s !== slug) })),
                        })
                    : undefined
                }
              />
            );
          })
        )}
      </div>
      {dialog && (
        <SiteGroupDialog
          group={dialog.group}
          sites={allSites}
          busy={save.isPending}
          error={save.error}
          onClose={() => {
            save.reset();
            setDialog(null);
          }}
          onSave={(body) => {
            const group = dialog.group;
            save.mutate(group ? { method: 'PATCH', path: `/api/site-groups/${group.id}`, body } : { method: 'POST', path: '/api/site-groups', body }, {
              onSuccess: () => setDialog(null),
            });
          }}
          onDelete={
            dialog.group
              ? () => {
                  const id = dialog.group!.id;
                  save.mutate(
                    { method: 'DELETE', path: `/api/site-groups/${id}`, optimistic: (g) => ({ ...g, items: g.items.filter((x) => x.id !== id) }) },
                    { onSuccess: () => setDialog(null) },
                  );
                }
              : undefined
          }
        />
      )}
    </div>
  );
}
