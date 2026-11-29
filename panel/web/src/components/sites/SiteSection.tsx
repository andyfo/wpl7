// @docs sites/overview, sites/groups
import type { ReactNode } from 'react';
import { Link, useNavigate, type NavigateFunction } from 'react-router';
import type { SiteSummary } from '../../../../shared/types';
import { ALL_SITES, type SiteGroupSort } from '../../../../shared/siteGroups';
import { Button, ExternalLinkIcon, Segmented, SiteHealthBadge, StatusBadge } from '../ui';
import { Icon } from '../Icon';
import { SeverityBadge } from '../wp/severity';
import { PhpRelease } from '../PhpRelease';
import { PhpLabel } from '../php/PhpLabel';
import { AppLabel } from '../app/AppParts';
import { formatBytes, timeAgo } from '../../lib/format';
import { siteHealth } from '../../lib/siteHealth';
import type { ColumnId, DragItem, DropSpot, Section } from '../../pages/sitesView';

const SORTS = [
  { id: 'custom', label: 'Custom', title: 'Your own order: drag sites to change it' },
  { id: 'az', label: 'A–Z' },
  { id: 'za', label: 'Z–A' },
] as const;

/** What a list's drop mark is: on its header, anywhere in it, or a line in front of a site or after the last. */
export type DropMark = { kind: 'header' } | { kind: 'into' } | { kind: 'line'; before: string | null } | { kind: 'group'; after: boolean };

export interface SectionDrag {
  /** What is being dragged, if anything. */
  item: DragItem | null;
  /** This list's mark while something would land on it. */
  mark: DropMark | null;
  /** A drag moved over the list: the page works out what dropping there would do. */
  over: (e: React.DragEvent, spot: DropSpot) => void;
  drop: (e: React.DragEvent, spot: DropSpot) => void;
  start: (e: React.DragEvent, item: DragItem, label: string) => void;
  end: () => void;
}

/**
 * A column as the table draws it: its head, and its cells. `right` aligns both to the right,
 * `pad` keeps the next column's content away; the head takes both, so it sits over its cells.
 */
interface ColumnView {
  head: ReactNode;
  title?: string;
  right?: boolean;
  pad?: boolean;
  /** More classes for the cells. */
  cell?: string;
  /** What a cell says when hovered. */
  hover?: (site: SiteSummary) => string | undefined;
  render: (site: SiteSummary, address: string) => ReactNode;
}

/**
 * A list of the Sites page: All websites or a group, its header always, its table while it is
 * open. Sites drag out of it and into it, and a group drags by its handle among the others.
 */
export function SiteSection({
  section,
  columns,
  editable,
  scheme,
  addedLabel,
  nextGroup,
  drag,
  onToggle,
  onSort,
  onEdit,
  onRemove,
}: {
  section: Section<SiteSummary>;
  /** The page's columns, the same in every list (sitesView.ts columnsFor). */
  columns: { columns: { id: ColumnId; width: number | null }[]; minWidth: number };
  /** False while the groups cannot be read: no dragging, sorting or editing. */
  editable: boolean;
  scheme: string;
  /** "Added" while some sites are hosted elsewhere, "Created" when every one was made here. */
  addedLabel: string;
  /** The group shown after this one, which a group dropped on its lower half goes in front of. */
  nextGroup: number | null;
  drag: SectionDrag;
  onToggle: () => void;
  onSort: (sort: SiteGroupSort) => void;
  onEdit?: () => void;
  onRemove?: (slug: string) => void;
}) {
  const navigate = useNavigate();
  const { id, name, collapsed, shown, members } = section;
  const isGroup = id !== ALL_SITES;
  /** Where the pointer is, as a drop would take it. */
  const spotAt = (e: React.DragEvent): DropSpot => {
    if (drag.item?.kind === 'group') {
      const rect = e.currentTarget.getBoundingClientRect();
      const upper = e.clientY < rect.top + rect.height / 2;
      // All websites stays first: a group dropped on it goes in front of the first group.
      return { kind: 'group', before: !isGroup ? nextGroup : upper ? id : nextGroup };
    }
    const target = e.target as HTMLElement;
    if (target.closest('[data-drop-header]')) return { kind: 'site', section: id, before: null, header: true };
    // The column names: in front of the first site.
    if (target.closest('thead')) return { kind: 'site', section: id, before: shown[0]?.slug ?? null, header: false };
    const row = target.closest<HTMLElement>('tr[data-slug]');
    if (row) {
      const rect = row.getBoundingClientRect();
      const slug = row.dataset.slug!;
      const at = shown.findIndex((s) => s.slug === slug);
      const before = e.clientY < rect.top + rect.height / 2 ? slug : (shown[at + 1]?.slug ?? null);
      return { kind: 'site', section: id, before, header: false };
    }
    return { kind: 'site', section: id, before: null, header: false };
  };

  const view: Record<ColumnId, ColumnView> = {
    site: {
      head: 'Site',
      pad: true,
      cell: 'relative',
      render: (site, address) => (
        <>
          <span className="pointer-events-none absolute top-1/2 -left-5 -translate-y-1/2 text-neutral-300 opacity-0 group-hover:opacity-100" aria-hidden>
            <Icon name="grip" size={16} />
          </span>
          <SiteCell site={site} href={address} />
        </>
      ),
    },
    status: { head: 'Status', pad: true, render: (site) => <SiteHealthBadge health={siteHealth(site)} /> },
    mode: {
      head: 'Mode',
      pad: true,
      render: (site) => <StatusBadge status={site.kind === 'external' ? 'external' : site.isLive ? 'live' : 'dev'} />,
    },
    server: {
      head: 'Server',
      pad: true,
      cell: 'truncate text-xs text-neutral-600',
      hover: (site) => (site.kind === 'external' ? 'Hosted elsewhere' : site.serverName),
      render: (site) => (site.kind === 'external' ? '–' : site.serverName),
    },
    php: { head: 'PHP', pad: true, cell: 'text-neutral-600', render: (site) => <PhpRelease site={site} /> },
    updates: {
      head: 'Updates',
      title: 'Plugin, theme and core updates found by the last scan',
      right: true,
      pad: true,
      cell: 'whitespace-nowrap',
      render: (site) => <UpdatesCell site={site} />,
    },
    visitors: {
      head: 'Visitors',
      title: 'Unique visitors in the last 24 hours',
      right: true,
      pad: true,
      cell: 'tabular-nums text-neutral-500',
      hover: (site) =>
        site.kind === 'external'
          ? 'Not counted for sites hosted elsewhere'
          : site.recentTraffic
            ? `${site.recentTraffic.pageViews.toLocaleString()} page views in the last 24h`
            : 'no visits recorded in the last 24h',
      render: (site) => (site.recentTraffic ? site.recentTraffic.visitors.toLocaleString() : '–'),
    },
    disk: {
      head: 'Disk',
      right: true,
      pad: true,
      cell: 'text-neutral-500',
      // A site hosted elsewhere: the copy its backups keep here.
      hover: (site) =>
        site.kind !== 'external' ? undefined : site.external?.lastBackupAt ? `Last backup ${timeAgo(site.external.lastBackupAt)}` : 'Not backed up yet',
      render: (site) => formatBytes(site.diskBytes),
    },
    added: { head: addedLabel, right: true, cell: 'text-xs whitespace-nowrap text-neutral-500', render: (site) => timeAgo(site.createdAt) },
    remove: {
      head: null,
      right: true,
      render: (site) =>
        onRemove && (
          <button
            type="button"
            onClick={() => onRemove(site.slug)}
            title={`Remove from ${name}`}
            aria-label={`Remove ${site.title} from ${name}`}
            className="remove-from-group rounded px-1.5 text-neutral-400 opacity-0 group-hover:opacity-100 hover:bg-neutral-100 hover:text-neutral-800 focus:opacity-100"
          >
            ✕
          </button>
        ),
    },
  };
  const align = (c: ColumnView) => `${c.right ? 'text-right' : ''} ${c.pad ? 'pr-3' : ''}`;

  const mark = drag.mark;
  const count = shown.length === members.length ? `${members.length}` : `${shown.length} of ${members.length}`;
  return (
    <section
      className={`site-section panel-card ${mark?.kind === 'into' ? 'is-drop-into' : ''} ${mark?.kind === 'group' ? (mark.after ? 'is-drop-group-after' : 'is-drop-group-before') : ''}`}
      onDragOver={(e) => drag.over(e, spotAt(e))}
      onDrop={(e) => drag.drop(e, spotAt(e))}
    >
      <div data-drop-header className={`panel-card-header site-section-header ${collapsed ? 'is-collapsed' : ''} ${mark?.kind === 'header' ? 'is-drop-header' : ''}`}>
        <div className="flex min-w-0 items-center gap-1">
          {isGroup && editable && (
            <span
              draggable
              onDragStart={(e) => drag.start(e, { kind: 'group', id }, name)}
              onDragEnd={drag.end}
              title="Drag to move the group"
              aria-hidden
              className="-ml-2 cursor-grab text-neutral-400 hover:text-neutral-700"
            >
              <Icon name="grip" size={16} />
            </span>
          )}
          <h2 className="panel-card-title min-w-0">
            <button type="button" aria-expanded={!collapsed} onClick={onToggle} className="section-toggle">
              <span className={`shrink-0 transition-transform ${collapsed ? '-rotate-90' : ''}`}>
                <Icon name="chevron" size={16} />
              </span>
              <span className="truncate">{name}</span>
              <span className="text-sm font-normal tabular-nums text-neutral-400">{count}</span>
            </button>
          </h2>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {editable && !collapsed && members.length > 1 && <Segmented small muted label={`Order of ${name}`} options={SORTS} value={section.sort} onChange={onSort} />}
          {onEdit && (
            <Button small variant="ghost" onClick={onEdit}>
              Edit
            </Button>
          )}
        </div>
      </div>
      {!collapsed && (
        <div className="panel-card-body">
          {shown.length === 0 ? (
            <div className={`site-section-empty ${mark?.kind === 'line' ? 'is-drop-line' : ''}`}>
              {members.length > 0 ? 'None on the chosen servers.' : isGroup ? 'Drag sites here.' : 'No sites yet.'}
            </div>
          ) : (
            <table className="w-full table-fixed text-sm" style={{ minWidth: columns.minWidth }}>
              <colgroup>
                {columns.columns.map((c) => (
                  <col key={c.id} style={c.width === null ? undefined : { width: c.width }} />
                ))}
              </colgroup>
              <thead>
                <tr className="text-left text-xs uppercase tracking-wide text-neutral-400">
                  {columns.columns.map((c) => (
                    <th key={c.id} className={`pb-2 ${align(view[c.id])}`} title={view[c.id].title}>
                      {view[c.id].head}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {shown.map((site, i) => {
                  const line = mark?.kind === 'line' ? (mark.before === site.slug ? 'is-drop-before' : mark.before === null && i === shown.length - 1 ? 'is-drop-after' : '') : '';
                  const dragged = drag.item?.kind === 'site' && drag.item.slug === site.slug && drag.item.from === id;
                  const address = site.kind === 'external' ? (site.external?.home ?? `https://${site.primaryDomain}`) : `${scheme}://${site.primaryDomain}`;
                  return (
                    <tr
                      key={site.slug}
                      data-slug={site.slug}
                      draggable={editable}
                      onDragStart={(e) => {
                        e.dataTransfer.setData('text/uri-list', address);
                        e.dataTransfer.setData('text/plain', address);
                        drag.start(e, { kind: 'site', slug: site.slug, from: id }, site.title);
                      }}
                      onDragEnd={drag.end}
                      onClick={openSite(navigate, site.slug)}
                      className={`site-row group cursor-pointer border-t border-neutral-100 transition-colors hover:bg-neutral-50 ${line} ${dragged ? 'is-dragged' : ''}`}
                    >
                      {columns.columns.map((c) => (
                        <td key={c.id} className={`py-2.5 ${align(view[c.id])} ${view[c.id].cell ?? ''}`} title={view[c.id].hover?.(site)}>
                          {view[c.id].render(site, address)}
                        </td>
                      ))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      )}
    </section>
  );
}

/**
 * A row opens its site. A mouse convenience on top of the real link in the first cell, not a
 * replacement for it: the title stays an anchor so the row is still reachable by keyboard and
 * still opens in a tab on cmd/middle click.
 */
function openSite(navigate: NavigateFunction, slug: string) {
  return (e: React.MouseEvent) => {
    // The domain link and anything else interactive owns its own click.
    if ((e.target as HTMLElement).closest('a, button, input, select')) return;
    if (e.metaKey || e.ctrlKey) window.open(`/sites/${slug}`, '_blank');
    else void navigate(`/sites/${slug}`);
  };
}

/**
 * The title, which opens the site's page, and its address, which opens the site in a new tab.
 * Neither drags on its own: the row does, the links in it with it.
 */
function SiteCell({ site, href }: { site: SiteSummary; href: string }) {
  return (
    <>
      <Link to={`/sites/${site.slug}`} draggable={false} className="font-medium hover:underline">
        {site.title}
      </Link>
      {site.app === 'php' && (
        <span className="ml-2 align-middle">
          <PhpLabel />
        </span>
      )}
      {site.app === 'container' && (
        <span className="ml-2 align-middle">
          <AppLabel />
        </span>
      )}
      <div className="truncate text-xs text-neutral-500">
        <a
          href={href}
          target="_blank"
          rel="noreferrer"
          draggable={false}
          title={`Open ${site.primaryDomain} in a new tab`}
          className="inline-flex items-center gap-1 hover:text-neutral-700 hover:underline"
        >
          {site.primaryDomain}
          <ExternalLinkIcon />
        </a>
      </div>
    </>
  );
}

/** Updates the last scan found, and the worst known vulnerability. */
function UpdatesCell({ site }: { site: SiteSummary }) {
  // No WordPress to update.
  if (site.app !== 'wordpress') {
    return (
      <span className="text-neutral-300" title={site.app === 'php' ? 'A PHP site has no WordPress updates' : 'A container app deploys its own image'}>
        –
      </span>
    );
  }
  if (!site.wp) {
    return (
      <span className="text-neutral-300" title="Not scanned yet">
        –
      </span>
    );
  }
  return (
    <Link
      to={`/sites/${site.slug}`}
      draggable={false}
      className="inline-flex items-center justify-end gap-1.5"
      title={`Scanned ${timeAgo(site.wp.scannedAt)}${site.wp.coreUpdate ? ` · WordPress ${site.wp.coreUpdate} available` : ''}`}
    >
      {site.wp.updates > 0 ? <span className="font-medium text-amber-600 tabular-nums">{site.wp.updates} ↑</span> : <span className="text-neutral-300">0</span>}
      {site.wp.vulnerable > 0 && site.wp.worstSeverity && (
        <SeverityBadge severity={site.wp.worstSeverity} title={`${site.wp.vulnerable} component(s) with a known vulnerability`} />
      )}
    </Link>
  );
}
