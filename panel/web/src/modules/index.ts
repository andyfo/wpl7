// @docs reference/modules
import type { ComponentType } from 'react';
import type { RouteObject } from 'react-router';
import type { MetaDto, SiteDetail } from '../../../shared/types';
import { marketingUi } from './marketing/ui';

/** Which sites a module's site tab is for. */
export type SiteKindOf = 'wordpress' | 'php' | 'container' | 'external';

export const siteKindOf = (site: Pick<SiteDetail, 'kind' | 'app'>): SiteKindOf =>
  site.kind === 'external' ? 'external' : site.app === 'php' ? 'php' : site.app === 'container' ? 'container' : 'wordpress';

/**
 * A module's pages in the panel (src/modules on the server). The core's pages ask this list where
 * to put them, and show them only while the module is on (GET /api/meta: `modules`). The pages
 * themselves load when first opened, so a panel that never opens one never downloads it.
 */
export interface ModuleUi {
  id: string;
  /** Tabs of a site's page, each after the core tab it names (after Overview on a kind of site without it). */
  siteTabs?: { id: string; label: string; kinds: readonly SiteKindOf[]; after: string; Component: ComponentType<{ slug: string; site: SiteDetail }> }[];
  /** A part of the Go live dialog of a WordPress site: what the module does then, and the site's choice, which it saves itself. */
  goLive?: ComponentType<{ slug: string; searchEngines: boolean }>;
  /** A tab of Settings, shown while the module is off too: it holds the module's on switch. */
  settingsTab?: { id: string; label: string; before: string; Component: ComponentType };
  /** Entries under a sidebar section (`parent` is the section's link). */
  nav?: { parent: string; to: string; label: string; match?: RegExp }[];
  /** Pages of its own, under the layout. Each says so itself when the module is off. */
  pages?: RouteObject[];
}

export const MODULE_UI: readonly ModuleUi[] = [marketingUi];

export const moduleOn = (meta: Pick<MetaDto, 'modules'> | undefined, id: string): boolean => meta?.modules?.[id]?.enabled === true;

/** A site's tabs with those of the modules that are on: each after the core tab it names, or after Overview where the site has none of that name. */
export function withModuleTabs(
  core: readonly { id: string; label: string }[],
  site: Pick<SiteDetail, 'kind' | 'app'> | undefined,
  meta: Parameters<typeof moduleOn>[0],
): readonly { id: string; label: string }[] {
  if (!site) return core;
  const kind = siteKindOf(site);
  const out = [...core];
  for (const ui of MODULE_UI) {
    if (!moduleOn(meta, ui.id)) continue;
    for (const t of ui.siteTabs ?? []) {
      if (!t.kinds.includes(kind)) continue;
      const at = out.findIndex((c) => c.id === t.after);
      out.splice(at < 0 ? 1 : at + 1, 0, { id: t.id, label: t.label });
    }
  }
  return out;
}
