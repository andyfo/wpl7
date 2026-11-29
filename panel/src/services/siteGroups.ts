// @docs sites/groups
import { asc, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { siteGroupSites, siteGroups, sites, type SiteGroupRow } from '../db/schema.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import {
  ALL_SITES,
  ALL_SITES_NAME,
  MAX_SITE_GROUPS,
  listedFirst,
  placeInOrder,
  sameGroupName,
  type SiteGroupCreateBody,
  type SiteGroupDto,
  type SiteGroupId,
  type SiteGroupPlaceBody,
  type SiteGroupSort,
  type SiteGroupsDto,
  type SiteGroupUpdateBody,
} from '../../shared/siteGroups.js';

/** All websites' row: the migration makes it, and nothing deletes it. The API calls it `all`. */
const ALL_ROW = 0;

const rowIdOf = (id: SiteGroupId): number => (id === ALL_SITES ? ALL_ROW : id);

/** The sites, oldest first, and each group's places, by group. */
interface Context {
  slugOf: Map<number, string>;
  siteIds: number[];
  byGroup: Map<number, number[]>;
}

/**
 * The Sites page's groups (shared/siteGroups.ts): what they are called, which sites each holds
 * and in what order. Nothing else reads them: a group changes how the list shows, never a site.
 * Every change is one transaction, so two admins dragging at once each see one whole change.
 */
export class SiteGroupsService {
  constructor(private readonly db: Db) {}

  list(): SiteGroupsDto {
    const rows = this.db.select().from(siteGroups).orderBy(asc(siteGroups.position), asc(siteGroups.id)).all();
    const ctx = this.context();
    return {
      all: this.dto(rows.find((r) => r.id === ALL_ROW)!, ctx),
      items: rows.filter((r) => r.id !== ALL_ROW).map((r) => this.dto(r, ctx)),
    };
  }

  get(id: SiteGroupId): SiteGroupDto {
    return this.dto(this.row(id), this.context());
  }

  create(body: SiteGroupCreateBody): SiteGroupDto {
    return this.db.transaction(() => {
      const rows = this.db.select().from(siteGroups).all();
      const groups = rows.filter((r) => r.id !== ALL_ROW);
      if (groups.length >= MAX_SITE_GROUPS) throw conflict(`There are ${MAX_SITE_GROUPS} groups already, the most there can be`);
      this.assertNameFree(body.name, rows);
      const siteIds = this.siteIdsOf(body.sites ?? []);
      const now = Date.now();
      const created = this.db
        .insert(siteGroups)
        .values({
          name: body.name,
          sort: body.sort ?? 'custom',
          position: Math.max(0, ...rows.map((r) => r.position)) + 1,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get();
      this.writeMembers(created.id, siteIds);
      return this.get(created.id);
    });
  }

  update(id: SiteGroupId, body: SiteGroupUpdateBody): SiteGroupDto {
    return this.db.transaction(() => {
      const row = this.row(id);
      if (body.name !== undefined && !sameGroupName(body.name, row.name)) {
        if (row.id === ALL_ROW) throw conflict(`${ALL_SITES_NAME} cannot be renamed`);
        this.assertNameFree(body.name, this.db.select().from(siteGroups).all(), row.id);
      }
      if (row.id === ALL_ROW && (body.sites ?? body.add ?? body.remove) !== undefined) {
        const field = body.sites ? 'sites' : body.add ? 'add' : 'remove';
        throw badRequest(`Every site is in ${ALL_SITES_NAME}: change where they show with order`, [{ path: field, message: 'not for all' }]);
      }
      if (body.sites !== undefined) this.writeMembers(row.id, this.siteIdsOf(body.sites));
      if (body.add !== undefined || body.remove !== undefined || body.order !== undefined) {
        // From the group as it is now, not as the caller last read it.
        let order = this.orderOf(row.id);
        if (body.remove) {
          const gone = new Set(this.knownIdsOf(body.remove));
          order = order.filter((siteId) => !gone.has(siteId));
        }
        if (body.add) order = listedFirst(order, this.siteIdsOf(body.add));
        if (body.order) {
          const there = new Set(order);
          order = listedFirst(this.knownIdsOf(body.order).filter((siteId) => there.has(siteId)), order);
        }
        this.writeMembers(row.id, order);
      }
      this.db
        .update(siteGroups)
        .set({
          ...(body.name !== undefined && row.id !== ALL_ROW ? { name: body.name } : {}),
          ...(body.sort !== undefined ? { sort: body.sort } : {}),
          updatedAt: Date.now(),
        })
        .where(eq(siteGroups.id, row.id))
        .run();
      return this.get(id);
    });
  }

  remove(id: SiteGroupId): void {
    const row = this.row(id);
    if (row.id === ALL_ROW) throw conflict(`${ALL_SITES_NAME} cannot be deleted`);
    // Its sites stay: only their places in it go, with the group (cascade).
    this.db.delete(siteGroups).where(eq(siteGroups.id, row.id)).run();
  }

  /**
   * Puts sites in a group, in front of `before` or at its end, or moves them there if they are in
   * it. `from` takes them out of another group in the same change: what dragging from one group to
   * another does.
   */
  place(id: SiteGroupId, body: SiteGroupPlaceBody): SiteGroupDto {
    return this.db.transaction(() => {
      const row = this.row(id);
      const siteIds = this.siteIdsOf(body.sites);
      if (body.from !== undefined && body.from !== row.id) {
        if (row.id === ALL_ROW) throw badRequest(`Every site is in ${ALL_SITES_NAME}: take a site out of a group with DELETE /api/site-groups/:id/sites/:slug`, [{ path: 'from', message: 'not for all' }]);
        const from = this.row(body.from);
        const moved = new Set(siteIds);
        this.writeMembers(from.id, this.orderOf(from.id).filter((s) => !moved.has(s)));
        this.touch(from.id);
      }
      const order = this.orderOf(row.id);
      let before: number | null = null;
      if (body.before) {
        before = this.siteIdsOf([body.before])[0]!;
        if (!order.includes(before) && !siteIds.includes(before)) {
          throw badRequest(`"${body.before}" is not in ${row.name}`, [{ path: 'before', message: 'not in the group' }]);
        }
      }
      this.writeMembers(row.id, placeInOrder(order, siteIds, before));
      this.touch(row.id);
      return this.get(id);
    });
  }

  /** Takes a site out of a group. One that is not in it is no change. */
  removeSite(id: SiteGroupId, slug: string): SiteGroupDto {
    return this.db.transaction(() => {
      const row = this.row(id);
      if (row.id === ALL_ROW) throw conflict(`Every site is in ${ALL_SITES_NAME}`);
      const [siteId] = this.siteIdsOf([slug]);
      const order = this.orderOf(row.id);
      if (order.includes(siteId!)) {
        this.writeMembers(row.id, order.filter((s) => s !== siteId));
        this.touch(row.id);
      }
      return this.get(id);
    });
  }

  /** The groups in the order the page shows them: these first, the ones left out after, as they were. */
  order(ids: number[]): SiteGroupsDto {
    return this.db.transaction(() => {
      const rows = this.db
        .select()
        .from(siteGroups)
        .orderBy(asc(siteGroups.position), asc(siteGroups.id))
        .all()
        .filter((r) => r.id !== ALL_ROW);
      const known = new Set(rows.map((r) => r.id));
      const unknown = ids.find((id) => !known.has(id));
      if (unknown !== undefined) throw notFound(`No group ${unknown}`);
      const listed = new Set(ids);
      const next = [...ids, ...rows.map((r) => r.id).filter((id) => !listed.has(id))];
      next.forEach((groupId, i) => {
        this.db
          .update(siteGroups)
          .set({ position: i + 1 })
          .where(eq(siteGroups.id, groupId))
          .run();
      });
      return this.list();
    });
  }

  // ------------------------------------------------------------------ internals

  private row(id: SiteGroupId): SiteGroupRow {
    const row = this.db.select().from(siteGroups).where(eq(siteGroups.id, rowIdOf(id))).get();
    if (!row) throw notFound(`No group ${id}`);
    return row;
  }

  private assertNameFree(name: string, rows: SiteGroupRow[], except?: number): void {
    if (sameGroupName(name, ALL_SITES_NAME)) throw conflict(`"${ALL_SITES_NAME}" is the list of every site; choose another name`);
    const taken = rows.find((r) => r.id !== ALL_ROW && r.id !== except && sameGroupName(r.name, name));
    if (taken) throw conflict(`There is a group called "${taken.name}" already`);
  }

  /** Site ids for the slugs that are sites, in the same order: a slug no site has is left out. */
  private knownIdsOf(slugs: string[]): number[] {
    if (slugs.length === 0) return [];
    const found = this.db.select({ id: sites.id, slug: sites.slug }).from(sites).where(inArray(sites.slug, slugs)).all();
    const bySlug = new Map(found.map((s) => [s.slug, s.id]));
    return slugs.flatMap((slug) => bySlug.get(slug) ?? []);
  }

  /** Site ids for slugs, in the same order; a slug no site has is a 404 naming it. */
  private siteIdsOf(slugs: string[]): number[] {
    if (slugs.length === 0) return [];
    const found = this.db.select({ id: sites.id, slug: sites.slug }).from(sites).where(inArray(sites.slug, slugs)).all();
    const bySlug = new Map(found.map((s) => [s.slug, s.id]));
    return slugs.map((slug) => {
      const id = bySlug.get(slug);
      if (id === undefined) throw notFound(`Site "${slug}" not found`);
      return id;
    });
  }

  /** A group's site ids in its own order, as the page shows them: what every change starts from. */
  private orderOf(groupId: number): number[] {
    return this.orderIn(this.context(), groupId);
  }

  /** The one reader of a group's order. All websites: every site, as listedFirst puts them. */
  private orderIn(ctx: Context, groupId: number): number[] {
    const placed = ctx.byGroup.get(groupId) ?? [];
    return groupId === ALL_ROW ? listedFirst(placed, ctx.siteIds) : placed;
  }

  private writeMembers(groupId: number, siteIds: number[]): void {
    this.db.delete(siteGroupSites).where(eq(siteGroupSites.groupId, groupId)).run();
    if (siteIds.length === 0) return;
    // In slices: SQLite takes at most 32766 bound values in one statement.
    for (let i = 0; i < siteIds.length; i += 500) {
      this.db
        .insert(siteGroupSites)
        .values(siteIds.slice(i, i + 500).map((siteId, j) => ({ groupId, siteId, position: i + j })))
        .run();
    }
  }

  private touch(groupId: number): void {
    this.db.update(siteGroups).set({ updatedAt: Date.now() }).where(eq(siteGroups.id, groupId)).run();
  }

  /** What every DTO is made from: one read of the sites and of every group's places. */
  private context(): Context {
    const siteRows = this.db.select({ id: sites.id, slug: sites.slug }).from(sites).orderBy(asc(sites.id)).all();
    const members = this.db.select().from(siteGroupSites).orderBy(asc(siteGroupSites.position)).all();
    const byGroup = new Map<number, number[]>();
    for (const m of members) {
      const list = byGroup.get(m.groupId) ?? [];
      list.push(m.siteId);
      byGroup.set(m.groupId, list);
    }
    return { slugOf: new Map(siteRows.map((s) => [s.id, s.slug])), siteIds: siteRows.map((s) => s.id), byGroup };
  }

  private dto(row: SiteGroupRow, ctx: Context): SiteGroupDto {
    return {
      id: row.id === ALL_ROW ? ALL_SITES : row.id,
      name: row.id === ALL_ROW ? ALL_SITES_NAME : row.name,
      // Only the API's schema writes it.
      sort: row.sort as SiteGroupSort,
      sites: this.orderIn(ctx, row.id).map((id) => ctx.slugOf.get(id)!),
    };
  }
}
