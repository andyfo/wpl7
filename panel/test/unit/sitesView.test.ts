import { describe, expect, it } from 'vitest';
import { listedFirst, placeInOrder, type SiteGroupsDto } from '../../shared/siteGroups.js';
import { toggled } from '../../web/src/components/ui.js';
import {
  applyChange,
  buildSections,
  columnsFor,
  DEFAULT_PREFS,
  dropChange,
  dropsAtLine,
  placeChoices,
  prefsFrom,
  requestFor,
  sortSites,
  type DragItem,
  type SitesPrefs,
} from '../../web/src/pages/sitesView.js';

/** Four sites on servers 1 and 2, and one hosted elsewhere (whose backups server 1 keeps). */
const site = (slug: string, title: string, serverId = 1, kind: 'hosted' | 'external' = 'hosted') => ({ slug, title, serverId, kind });
const SITES = [
  site('bakery', 'Northwind Bakery'),
  site('florist', 'blue Fern Florist', 2),
  site('vet', 'Meadow Vet', 1, 'external'),
  site('yoga', 'Harbor Yoga', 2),
  site('dental', 'Alpine Dental'),
];
const GROUPS: SiteGroupsDto = {
  all: { id: 'all', name: 'All websites', sort: 'custom', sites: ['bakery', 'florist', 'vet', 'yoga', 'dental'] },
  items: [
    { id: 4, name: 'Clients', sort: 'custom', sites: ['yoga', 'bakery', 'vet'] },
    { id: 7, name: 'Shops', sort: 'az', sites: ['florist', 'bakery'] },
  ],
};
const slugs = (list: { slug: string }[]) => list.map((s) => s.slug);
const sections = (prefs: SitesPrefs = DEFAULT_PREFS, groups = GROUPS) => buildSections(groups, SITES, prefs);
const fromAll = (slug: string): DragItem => ({ kind: 'site', slug, from: 'all' });
const fromGroup = (slug: string, from: number): DragItem => ({ kind: 'site', slug, from });

describe('placing items in an order', () => {
  it('moves items in front of another, to the end, or adds them', () => {
    expect(placeInOrder(['a', 'b', 'c', 'd'], ['d'], 'b')).toEqual(['a', 'd', 'b', 'c']);
    expect(placeInOrder(['a', 'b', 'c', 'd'], ['a'], null)).toEqual(['b', 'c', 'd', 'a']);
    expect(placeInOrder(['a', 'b'], ['x', 'y'], 'b')).toEqual(['a', 'x', 'y', 'b']);
    expect(placeInOrder(['a', 'b'], ['x'], 'nowhere')).toEqual(['a', 'b', 'x']);
  });

  it('leaves an item in front of itself where it was', () => {
    expect(placeInOrder(['a', 'b', 'c'], ['b'], 'b')).toEqual(['a', 'b', 'c']);
    expect(placeInOrder(['a', 'b', 'c'], ['c'], 'c')).toEqual(['a', 'b', 'c']);
  });

  it('orders All websites: the sites it has a place for, then the others as given', () => {
    expect(listedFirst([3, 1], [1, 2, 3, 4])).toEqual([3, 1, 2, 4]);
    expect(listedFirst([], [1, 2])).toEqual([1, 2]);
  });
});

describe('the Sites page lists', () => {
  it('shows All websites first, then each group with its sites in its order', () => {
    const [all, clients, shops] = sections();
    expect(all).toMatchObject({ id: 'all', name: 'All websites', collapsed: false });
    expect(slugs(all!.shown)).toEqual(['bakery', 'florist', 'vet', 'yoga', 'dental']);
    expect(slugs(clients!.shown)).toEqual(['yoga', 'bakery', 'vet']);
    // A–Z by title, whatever the case.
    expect(slugs(shops!.shown)).toEqual(['florist', 'bakery']);
    expect(slugs(shops!.members)).toEqual(['florist', 'bakery']);
  });

  it('sorts A–Z and Z–A as a person reads, numbers by value', () => {
    const list = [site('b', 'Site 10'), site('a', 'site 2'), site('c', 'Ábaco')];
    expect(slugs(sortSites(list, 'az'))).toEqual(['c', 'a', 'b']);
    expect(slugs(sortSites(list, 'za'))).toEqual(['b', 'a', 'c']);
    expect(slugs(sortSites(list, 'custom'))).toEqual(['b', 'a', 'c']);
  });

  it('keeps a site the groups have not heard of yet in All websites', () => {
    const [all] = buildSections(GROUPS, [...SITES, site('new', 'New')], DEFAULT_PREFS);
    expect(slugs(all!.shown).at(-1)).toBe('new');
  });

  it('leaves out the groups and servers the filters hide, and collapses lists', () => {
    const prefs: SitesPrefs = { collapsed: [4], hiddenGroups: ['all', 7], hiddenPlaces: [2, 'external'] };
    const shown = sections(prefs);
    expect(shown.map((s) => s.id)).toEqual([4]);
    expect(shown[0]).toMatchObject({ collapsed: true });
    expect(slugs(shown[0]!.shown)).toEqual(['bakery']);
    expect(slugs(shown[0]!.members)).toEqual(['yoga', 'bakery', 'vet']);
  });

  it('offers each server in the server filter, and the sites hosted elsewhere when there are some', () => {
    const servers = [
      { id: 1, name: 'web-1' },
      { id: 2, name: 'web-2' },
    ];
    expect(placeChoices(SITES, servers).map((c) => c.label)).toEqual(['web-1', 'web-2', 'Hosted elsewhere']);
    expect(placeChoices(SITES.filter((s) => s.kind === 'hosted'), servers).map((c) => c.label)).toEqual(['web-1', 'web-2']);
  });

  it('remembers only what fits', () => {
    expect(prefsFrom(null)).toEqual(DEFAULT_PREFS);
    expect(prefsFrom('{broken')).toEqual(DEFAULT_PREFS);
    expect(prefsFrom(JSON.stringify({ collapsed: ['all', 3, 3, -1, 'x'], hiddenGroups: 'all', hiddenPlaces: [2, 'external', 'all'] }))).toEqual({
      collapsed: ['all', 3],
      hiddenGroups: [],
      hiddenPlaces: [2, 'external'],
    });
    expect(toggled(['all', 3], 3)).toEqual(['all']);
    expect(toggled(['all'], 3)).toEqual(['all', 3]);
  });
});

describe('dropping a site', () => {
  it('adds a site from All websites to a group, where it is dropped or on the header at the end', () => {
    expect(dropChange(fromAll('dental'), { kind: 'site', section: 4, before: 'bakery', header: false }, sections(), [4, 7])).toEqual({
      kind: 'place',
      group: 4,
      slug: 'dental',
      before: 'bakery',
    });
    expect(dropChange(fromAll('dental'), { kind: 'site', section: 4, before: null, header: true }, sections(), [4, 7])).toEqual({
      kind: 'place',
      group: 4,
      slug: 'dental',
      before: null,
    });
    // Already in it: the header changes nothing, a line moves it.
    expect(dropChange(fromAll('yoga'), { kind: 'site', section: 4, before: null, header: true }, sections(), [4, 7])).toBeNull();
    expect(dropChange(fromAll('yoga'), { kind: 'site', section: 4, before: null, header: false }, sections(), [4, 7])).toMatchObject({
      kind: 'place',
      before: null,
    });
  });

  it('moves a site from one group to another, or adds it there too with copy held', () => {
    expect(dropChange(fromGroup('vet', 4), { kind: 'site', section: 7, before: 'bakery', header: false }, sections(), [4, 7])).toEqual({
      kind: 'place',
      group: 7,
      slug: 'vet',
      // Shops sorts by name: a place in it means nothing, the site goes at the end of its own order.
      before: null,
      from: 4,
    });
    expect(dropChange(fromGroup('vet', 4), { kind: 'site', section: 7, before: null, header: true }, sections(), [4, 7], true)).toEqual({
      kind: 'place',
      group: 7,
      slug: 'vet',
      before: null,
    });
    // In both already: the move takes it out of the first and keeps its place in the second.
    expect(dropChange(fromGroup('bakery', 4), { kind: 'site', section: 7, before: null, header: true }, sections(), [4, 7])).toEqual({
      kind: 'place',
      group: 7,
      slug: 'bakery',
      before: null,
      from: 4,
    });
    expect(dropChange(fromGroup('bakery', 4), { kind: 'site', section: 7, before: null, header: true }, sections(), [4, 7], true)).toBeNull();
  });

  it('reorders a list, and gives a sorted one the order shown with the move', () => {
    expect(dropChange(fromGroup('vet', 4), { kind: 'site', section: 4, before: 'yoga', header: false }, sections(), [4, 7])).toEqual({
      kind: 'place',
      group: 4,
      slug: 'vet',
      before: 'yoga',
    });
    // Where it is already: nothing.
    expect(dropChange(fromGroup('bakery', 4), { kind: 'site', section: 4, before: 'vet', header: false }, sections(), [4, 7])).toBeNull();
    expect(dropChange(fromGroup('bakery', 4), { kind: 'site', section: 4, before: null, header: true }, sections(), [4, 7])).toBeNull();
    expect(dropChange(fromGroup('florist', 7), { kind: 'site', section: 7, before: null, header: false }, sections(), [4, 7])).toEqual({
      kind: 'reorder',
      group: 7,
      order: ['bakery', 'florist'],
    });
    expect(dropChange(fromAll('dental'), { kind: 'site', section: 'all', before: 'bakery', header: false }, sections(), [4, 7])).toMatchObject({
      kind: 'place',
      group: 'all',
      before: 'bakery',
    });
  });

  it('keeps, in a reorder, the sites the group holds that the page does not know yet', () => {
    const groups: SiteGroupsDto = { ...GROUPS, items: [GROUPS.items[0]!, { ...GROUPS.items[1]!, sites: ['florist', 'new-shop', 'bakery'] }] };
    const change = dropChange(fromGroup('florist', 7), { kind: 'site', section: 7, before: null, header: false }, buildSections(groups, SITES, DEFAULT_PREFS), [4, 7]);
    // An order, not the whole list: the panel keeps the sites it does not name after them.
    expect(change).toEqual({ kind: 'reorder', group: 7, order: ['bakery', 'florist'] });
    expect(applyChange(groups, change!).items[1]!.sites).toEqual(['bakery', 'florist', 'new-shop']);
  });

  it('drops nothing from a group on All websites, which holds every site', () => {
    expect(dropChange(fromGroup('vet', 4), { kind: 'site', section: 'all', before: 'bakery', header: false }, sections(), [4, 7])).toBeNull();
    expect(dropChange(fromGroup('vet', 4), { kind: 'site', section: 'all', before: null, header: true }, sections(), [4, 7])).toBeNull();
  });

  it('marks a place with a line only where the drop lands there', () => {
    const item = fromAll('dental');
    expect(dropsAtLine(item, { kind: 'site', section: 4, before: 'bakery', header: false }, sections())).toBe(true);
    expect(dropsAtLine(item, { kind: 'site', section: 7, before: 'bakery', header: false }, sections())).toBe(false);
    expect(dropsAtLine(fromGroup('florist', 7), { kind: 'site', section: 7, before: null, header: false }, sections())).toBe(true);
    expect(dropsAtLine(item, { kind: 'site', section: 4, before: null, header: true }, sections())).toBe(false);
  });

  it('reorders the groups by their headers', () => {
    const groupDrag: DragItem = { kind: 'group', id: 7 };
    expect(dropChange(groupDrag, { kind: 'group', before: 4 }, sections(), [4, 7])).toEqual({ kind: 'order', ids: [7, 4] });
    expect(dropChange(groupDrag, { kind: 'group', before: null }, sections(), [4, 7])).toBeNull();
    expect(dropChange(groupDrag, { kind: 'site', section: 4, before: null, header: true }, sections(), [4, 7])).toBeNull();
  });
});

describe('the columns', () => {
  const ids = (width: number, multiServer: boolean) => columnsFor(width, multiServer).columns.map((c) => c.id);

  it('shows every column where there is room, and leaves out Added, Disk, Visitors, PHP and Server in turn where there is not', () => {
    expect(ids(1072, true)).toEqual(['site', 'status', 'mode', 'server', 'php', 'updates', 'visitors', 'disk', 'added', 'remove']);
    expect(ids(912, true)).not.toContain('added');
    expect(ids(912, true)).toContain('disk');
    expect(ids(714, true)).toEqual(['site', 'status', 'mode', 'server', 'updates', 'remove']);
    expect(ids(400, true)).toEqual(['site', 'status', 'mode', 'updates', 'remove']);
  });

  it('keeps Added on one server, where no Server column takes the room', () => {
    expect(ids(912, false)).toEqual(['site', 'status', 'mode', 'php', 'updates', 'visitors', 'disk', 'added', 'remove']);
  });

  it('scrolls rather than squeeze the Site column below its least', () => {
    const { columns, minWidth } = columnsFor(400, true);
    expect(minWidth).toBe(160 + columns.reduce((sum, c) => sum + (c.width ?? 0), 0));
  });
});

describe('what a drop changes', () => {
  it('shows the change before the panel answers, as the request will make it', () => {
    const moved = applyChange(GROUPS, { kind: 'place', group: 7, slug: 'vet', before: 'bakery', from: 4 });
    expect(moved.items).toMatchObject([{ sites: ['yoga', 'bakery'] }, { sites: ['florist', 'vet', 'bakery'] }]);
    const sorted = applyChange(GROUPS, { kind: 'reorder', group: 7, order: ['bakery', 'florist'] });
    expect(sorted.items[1]).toMatchObject({ sort: 'custom', sites: ['bakery', 'florist'] });
    expect(applyChange(GROUPS, { kind: 'order', ids: [7] }).items.map((g) => g.id)).toEqual([7, 4]);

    expect(requestFor({ kind: 'place', group: 7, slug: 'vet', before: null, from: 4 })).toEqual({
      method: 'POST',
      path: '/api/site-groups/7/sites',
      body: { sites: ['vet'], before: null, from: 4 },
    });
    expect(requestFor({ kind: 'reorder', group: 'all', order: ['a'] })).toEqual({
      method: 'PATCH',
      path: '/api/site-groups/all',
      body: { sort: 'custom', order: ['a'] },
    });
    expect(requestFor({ kind: 'order', ids: [7, 4] })).toEqual({ method: 'PUT', path: '/api/site-groups/order', body: { ids: [7, 4] } });
  });
});
