import type { TestWorld } from '../../test/helpers.js';
import { SiteGroupsService } from '../../src/services/siteGroups.js';

/**
 * The Sites page's groups: one per kind of customer, kept in an order of their own or by name,
 * and the two sites hosted elsewhere in a group of their own as well. Most sites are in one
 * group, a few in two, and some in none: they are in All websites alone.
 */
export function seedGroups(w: TestWorld): void {
  const groups = new SiteGroupsService(w.db);
  groups.create({ name: 'Retail', sites: ['ridge-outfitters', 'northwind-bakery', 'summit-coffee', 'blue-fern', 'bayside-bikes'] });
  groups.create({ name: 'Health & fitness', sort: 'az', sites: ['alpine-dental', 'harbor-yoga', 'meadow-vet', 'granite-gym'] });
  groups.create({ name: 'External', sites: ['meadow-vet', 'granite-gym'] });
}
