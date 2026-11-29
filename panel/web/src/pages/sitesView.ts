// @docs sites/overview, sites/groups
import type { SiteSummary } from '../../../shared/types';
import { ALL_SITES, listedFirst, placeInOrder, type SiteGroupDto, type SiteGroupSort, type SiteGroupsDto } from '../../../shared/siteGroups';

/** A list on the Sites page: All websites, or a group. */
export type SectionId = typeof ALL_SITES | number;
/** Where a site is, as the server filter sees it: on a server, or hosted elsewhere. */
export type PlaceId = number | 'external';

/** What this browser remembers of the Sites page. */
export interface SitesPrefs {
  /** Lists shown as their header alone. */
  collapsed: SectionId[];
  /** Lists the group filter leaves out. */
  hiddenGroups: SectionId[];
  /** Servers the server filter leaves out; 'external' for the sites hosted elsewhere. */
  hiddenPlaces: PlaceId[];
}

export const DEFAULT_PREFS: SitesPrefs = { collapsed: [], hiddenGroups: [], hiddenPlaces: [] };

const isSectionId = (v: unknown): v is SectionId => v === ALL_SITES || (Number.isInteger(v) && (v as number) > 0);
const isPlaceId = (v: unknown): v is PlaceId => v === 'external' || (Number.isInteger(v) && (v as number) > 0);

/** The preferences as stored, read back. Anything that does not fit is left out. */
export function prefsFrom(raw: string | null): SitesPrefs {
  let value: unknown = null;
  try {
    value = raw ? JSON.parse(raw) : null;
  } catch {
    // Not ours, or cut short: start afresh.
  }
  if (!value || typeof value !== 'object') return DEFAULT_PREFS;
  const v = value as Record<string, unknown>;
  const list = <T>(x: unknown, ok: (y: unknown) => y is T): T[] => (Array.isArray(x) ? [...new Set(x.filter(ok))] : []);
  return {
    collapsed: list(v.collapsed, isSectionId),
    hiddenGroups: list(v.hiddenGroups, isSectionId),
    hiddenPlaces: list(v.hiddenPlaces, isPlaceId),
  };
}

export const placeOf = (site: Pick<SiteSummary, 'kind' | 'serverId'>): PlaceId => (site.kind === 'external' ? 'external' : site.serverId);

/** The server filter's choices: each server, and the sites hosted elsewhere when there are some. */
export function placeChoices(sites: Pick<SiteSummary, 'kind'>[], servers: { id: number; name: string }[]): { id: PlaceId; label: string }[] {
  return [
    ...servers.map((s) => ({ id: s.id as PlaceId, label: s.name })),
    ...(sites.some((s) => s.kind === 'external') ? [{ id: 'external' as const, label: 'Hosted elsewhere' }] : []),
  ];
}

// A–Z as a person reads it: case and accents aside, 2 before 10. The slug settles a tie.
const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

export function sortSites<T extends Pick<SiteSummary, 'title' | 'slug'>>(list: readonly T[], sort: SiteGroupSort): T[] {
  if (sort === 'custom') return [...list];
  const out = [...list].sort((a, b) => collator.compare(a.title, b.title) || collator.compare(a.slug, b.slug));
  return sort === 'za' ? out.reverse() : out;
}

type Listed = Pick<SiteSummary, 'slug' | 'title' | 'kind' | 'serverId'>;

export interface Section<T extends Listed> {
  id: SectionId;
  name: string;
  sort: SiteGroupSort;
  /** Every site of the list, in its own order: what a reorder works from. */
  members: T[];
  /** The ones the server filter keeps, in the order shown. */
  shown: T[];
  collapsed: boolean;
}

/** The lists the page shows, All websites first, as the group filter and the server filter leave them. */
export function buildSections<T extends Listed>(groups: SiteGroupsDto, sites: readonly T[], prefs: SitesPrefs): Section<T>[] {
  const bySlug = new Map(sites.map((s) => [s.slug, s]));
  const hiddenGroups = new Set(prefs.hiddenGroups);
  const hiddenPlaces = new Set(prefs.hiddenPlaces);
  const collapsed = new Set(prefs.collapsed);
  const membersOf = (g: SiteGroupDto): T[] => {
    const members = g.sites.map((slug) => bySlug.get(slug)).filter((s): s is T => s !== undefined);
    // A site newer than the groups' last answer is still one of every site.
    return g.id === ALL_SITES ? listedFirst(members, sites) : members;
  };
  return [groups.all, ...groups.items]
    .filter((g) => !hiddenGroups.has(g.id))
    .map((g) => {
      const members = membersOf(g);
      return {
        id: g.id,
        name: g.name,
        sort: g.sort,
        members,
        shown: sortSites(
          members.filter((s) => !hiddenPlaces.has(placeOf(s))),
          g.sort,
        ),
        collapsed: collapsed.has(g.id),
      };
    });
}

// ------------------------------------------------------------------ columns

export type ColumnId = 'site' | 'status' | 'mode' | 'server' | 'php' | 'updates' | 'visitors' | 'disk' | 'added' | 'remove';

/**
 * The columns of every list, in px; the Site column takes what is left. The lists are separate
 * tables, so widths that do not depend on what is in them are what keeps their columns lined up.
 * `remove` holds a group's ✕, and the same space in All websites.
 */
const COLUMNS: { id: ColumnId; width: number | null }[] = [
  { id: 'site', width: null },
  { id: 'status', width: 128 },
  { id: 'mode', width: 84 },
  { id: 'server', width: 112 },
  { id: 'php', width: 64 },
  { id: 'updates', width: 112 },
  { id: 'visitors', width: 76 },
  { id: 'disk', width: 76 },
  { id: 'added', width: 84 },
  { id: 'remove', width: 32 },
];

/** What a narrow table leaves out first, one by one, so as not to squeeze the site's name. */
const LEFT_OUT_FIRST: ColumnId[] = ['added', 'disk', 'visitors', 'php', 'server'];
/** The room the Site column gets before another column goes. */
const SITE_ROOM = 200;
/** What the Site column keeps at least: below it, the table scrolls sideways instead. */
const SITE_MIN = 160;

/** The columns a table this wide shows. The Server column only with more than one server. */
export function columnsFor(tableWidth: number, multiServer: boolean): { columns: { id: ColumnId; width: number | null }[]; minWidth: number } {
  let columns = COLUMNS.filter((c) => c.id !== 'server' || multiServer);
  const fixed = () => columns.reduce((sum, c) => sum + (c.width ?? 0), 0);
  for (const id of LEFT_OUT_FIRST) {
    if (fixed() + SITE_ROOM <= tableWidth) break;
    columns = columns.filter((c) => c.id !== id);
  }
  return { columns, minWidth: SITE_MIN + fixed() };
}

// ------------------------------------------------------------------ dragging

/** What is being dragged: a site, from the list it was picked up in, or a group by its header. */
export type DragItem = { kind: 'site'; slug: string; from: SectionId } | { kind: 'group'; id: number };

/** Where it would land: in front of a site of a list or at its end (`null`), on a list's header, or among the groups. */
export type DropSpot = { kind: 'site'; section: SectionId; before: string | null; header: boolean } | { kind: 'group'; before: number | null };

/** What a drop asks the panel for. */
export type DropChange =
  /** POST /api/site-groups/:group/sites */
  | { kind: 'place'; group: SectionId; slug: string; before: string | null; from?: number }
  /** A sorted list dragged into an order of its own: PATCH it to `custom`, these first. */
  | { kind: 'reorder'; group: SectionId; order: string[] }
  /** PUT /api/site-groups/order */
  | { kind: 'order'; ids: number[] };

const same = <T>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * What dropping `item` on `spot` would change, or null for nothing: then the page shows no mark
 * there and refuses the drop. Within a list, a site moves; a sorted list then takes the order shown,
 * with the move, as its own. From All websites, a site is added to a group. From one group to
 * another, it moves, or is added with `copy` (Alt or Ctrl held). Nothing is dropped on All websites
 * from a group: every site is in it already.
 */
export function dropChange<T extends Listed>(
  item: DragItem,
  spot: DropSpot,
  sections: readonly Section<T>[],
  groupIds: readonly number[],
  copy = false,
): DropChange | null {
  if (item.kind === 'group') {
    if (spot.kind !== 'group') return null;
    const next = placeInOrder(groupIds, [item.id], spot.before);
    return same(next, groupIds) ? null : { kind: 'order', ids: next };
  }
  if (spot.kind !== 'site') return null;
  const target = sections.find((s) => s.id === spot.section);
  if (!target) return null;
  const order = target.members.map((s) => s.slug);

  if (item.from === target.id) {
    if (spot.header) return null;
    if (target.sort === 'custom') {
      const next = placeInOrder(order, [item.slug], spot.before);
      return same(next, order) ? null : { kind: 'place', group: target.id, slug: item.slug, before: spot.before };
    }
    const shown = sortSites(target.members, target.sort).map((s) => s.slug);
    const next = placeInOrder(shown, [item.slug], spot.before);
    return same(next, shown) ? null : { kind: 'reorder', group: target.id, order: next };
  }

  if (target.id === ALL_SITES) return null;
  const from = item.from === ALL_SITES || copy ? undefined : item.from;
  const at = order.indexOf(item.slug);
  // A sorted list, or a drop on the header: at the end, or where it already is.
  const before = target.sort === 'custom' && !spot.header ? spot.before : at >= 0 ? (order[at + 1] ?? null) : null;
  if (from === undefined && same(placeInOrder(order, [item.slug], before), order)) return null;
  return { kind: 'place', group: target.id, slug: item.slug, before, ...(from !== undefined ? { from } : {}) };
}

/** Whether a drop on `spot` lands at a place in the list, which a line shows, rather than anywhere in it. */
export function dropsAtLine<T extends Listed>(item: DragItem, spot: DropSpot, sections: readonly Section<T>[]): boolean {
  if (spot.kind !== 'site' || spot.header || item.kind !== 'site') return false;
  const target = sections.find((s) => s.id === spot.section);
  return target !== undefined && (item.from === target.id || target.sort === 'custom');
}

/** The groups as they will be once `change` is made: what the page shows until the panel answers. */
export function applyChange(groups: SiteGroupsDto, change: DropChange): SiteGroupsDto {
  const edit = (g: SiteGroupDto): SiteGroupDto => {
    if (change.kind === 'place') {
      if (g.id === change.group) return { ...g, sites: placeInOrder(g.sites, [change.slug], change.before) };
      if (g.id === change.from) return { ...g, sites: g.sites.filter((s) => s !== change.slug) };
    }
    if (change.kind === 'reorder' && g.id === change.group) return { ...g, sort: 'custom', sites: listedFirst(change.order, g.sites) };
    return g;
  };
  if (change.kind === 'order') {
    const listed = new Set<SiteGroupDto['id']>(change.ids);
    const byId = new Map(groups.items.map((g) => [g.id, g]));
    const first = change.ids.map((id) => byId.get(id)).filter((g): g is SiteGroupDto => g !== undefined);
    return { ...groups, items: [...first, ...groups.items.filter((g) => !listed.has(g.id))] };
  }
  return { all: edit(groups.all), items: groups.items.map(edit) };
}

/** The request a change is made with. */
export function requestFor(change: DropChange): { method: 'POST' | 'PATCH' | 'PUT'; path: string; body: unknown } {
  switch (change.kind) {
    case 'place':
      return {
        method: 'POST',
        path: `/api/site-groups/${change.group}/sites`,
        body: { sites: [change.slug], before: change.before, ...(change.from !== undefined ? { from: change.from } : {}) },
      };
    case 'reorder':
      return { method: 'PATCH', path: `/api/site-groups/${change.group}`, body: { sort: 'custom', order: change.order } };
    case 'order':
      return { method: 'PUT', path: '/api/site-groups/order', body: { ids: change.ids } };
  }
}

/** One list changed by `edit`, the others as they are. */
export function editGroup(groups: SiteGroupsDto, id: SectionId, edit: (g: SiteGroupDto) => SiteGroupDto): SiteGroupsDto {
  return {
    all: groups.all.id === id ? edit(groups.all) : groups.all,
    items: groups.items.map((g) => (g.id === id ? edit(g) : g)),
  };
}
