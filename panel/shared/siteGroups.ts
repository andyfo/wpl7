// @docs sites/groups
import { z } from 'zod';
import { siteSlugParam } from './schemas.js';

/**
 * Site groups: lists of sites an admin makes on the Sites page, such as one per customer. A site
 * can be in any number of them. **All websites** is the list of every site above the groups: it
 * sorts and reorders like a group, and is never renamed, deleted or emptied. The API calls it
 * `all`.
 */

/** How a list shows its sites: in its own order, the one dragging sets, or by name. */
export const siteGroupSorts = ['custom', 'az', 'za'] as const;
export type SiteGroupSort = (typeof siteGroupSorts)[number];

/** All websites' id in the API. */
export const ALL_SITES = 'all';
export type SiteGroupId = number | typeof ALL_SITES;
export const ALL_SITES_NAME = 'All websites';

export const MAX_SITE_GROUPS = 100;
export const SITE_GROUP_NAME_MAX = 60;

export interface SiteGroupDto {
  /** `all` for All websites. */
  id: SiteGroupId;
  name: string;
  sort: SiteGroupSort;
  /** Slugs, in the group's own order, whatever `sort` shows. All websites: every site. */
  sites: string[];
}

export interface SiteGroupsDto {
  all: SiteGroupDto;
  /** The groups, in the order the Sites page shows them under All websites. */
  items: SiteGroupDto[];
}

const groupName = z
  .string()
  .trim()
  .min(1, 'Enter a name')
  .max(SITE_GROUP_NAME_MAX, `A name has at most ${SITE_GROUP_NAME_MAX} characters`);

const slugList = z
  .array(siteSlugParam)
  .max(5000)
  .refine((slugs) => new Set(slugs).size === slugs.length, 'A site is listed twice');

/** A group in a path: its id, or `all`. */
export const siteGroupParam = z.union([z.literal(ALL_SITES), z.coerce.number().int().positive()]);

export const siteGroupCreateBody = z
  .object({
    name: groupName,
    sort: z.enum(siteGroupSorts).optional(),
    /** In the group's order. */
    sites: slugList.optional(),
  })
  .strict();

/**
 * A change to a group. `add`, `remove` and `order` change it from what it is when the panel gets
 * them, so two admins' changes both stay; `sites` replaces what is there, whoever changed it last.
 * They apply in that order: what `remove` names goes, `add` puts the rest at the end, then `order`.
 */
export const siteGroupUpdateBody = z
  .object({
    name: groupName.optional(),
    sort: z.enum(siteGroupSorts).optional(),
    /** A group's sites, exactly and in this order. Not with add, remove or order; not for All websites. */
    sites: slugList.optional(),
    /** Sites to put at the end of a group, unless they are in it. Not for All websites. */
    add: slugList.optional(),
    /** Sites to take out of a group. One not in it, or no longer a site, is no change. Not for All websites. */
    remove: slugList.optional(),
    /** These sites first, in this order; the others follow as they were. One not in the list is left out. */
    order: slugList.optional(),
  })
  .strict()
  .refine((b) => b.sites === undefined || (b.add === undefined && b.remove === undefined && b.order === undefined), {
    message: 'sites replaces the whole list: send it alone, or use add, remove and order',
    path: ['sites'],
  });

export const siteGroupPlaceBody = z
  .object({
    /** Sites to put in the group, or to move within it, in this order. */
    sites: slugList.refine((slugs) => slugs.length > 0, 'Name at least one site'),
    /** The site they go in front of. Left out or null: at the end. */
    before: siteSlugParam.nullable().optional(),
    /** A group to take them out of in the same change: a move from one group to another. */
    from: z.number().int().positive().optional(),
  })
  .strict();

export const siteGroupOrderBody = z
  .object({
    /** Group ids in the order the page shows them. Groups left out follow, as they were. */
    ids: z
      .array(z.number().int().positive())
      .max(MAX_SITE_GROUPS)
      .refine((ids) => new Set(ids).size === ids.length, 'A group is listed twice'),
  })
  .strict();

export type SiteGroupCreateBody = z.infer<typeof siteGroupCreateBody>;
export type SiteGroupUpdateBody = z.infer<typeof siteGroupUpdateBody>;
export type SiteGroupPlaceBody = z.infer<typeof siteGroupPlaceBody>;

/**
 * `order` with `moved` taken out and put back, in the order given, in front of `before`: at the
 * end when `before` is null or in neither list. `before` being one of `moved` keeps them where
 * they were. Items of `moved` that `order` lacks are added. The server and the Sites page's
 * instant update both go by this.
 */
export function placeInOrder<T>(order: readonly T[], moved: readonly T[], before: T | null): T[] {
  const movedSet = new Set(moved);
  const rest = order.filter((x) => !movedSet.has(x));
  let at = rest.length;
  if (before !== null) {
    if (movedSet.has(before)) {
      // In front of itself: in front of the first item after it that stays.
      const from = order.indexOf(before);
      const next = from < 0 ? undefined : order.slice(from + 1).find((x) => !movedSet.has(x));
      if (next !== undefined) at = rest.indexOf(next);
    } else if (rest.includes(before)) {
      at = rest.indexOf(before);
    }
  }
  return [...rest.slice(0, at), ...moved, ...rest.slice(at)];
}

/**
 * `listed` first, in that order, then the rest of `all` as they come. All websites' order is the
 * sites it has a place for, then every other one, oldest first: a site made after the last reorder
 * is one of them. The server and the Sites page both go by this.
 */
export function listedFirst<T>(listed: readonly T[], all: readonly T[]): T[] {
  const seen = new Set(listed);
  return [...listed, ...all.filter((x) => !seen.has(x))];
}

/** Whether a name is already taken: by another group, or by All websites. Case does not count. */
export function sameGroupName(a: string, b: string): boolean {
  return a.trim().toLocaleLowerCase() === b.trim().toLocaleLowerCase();
}
