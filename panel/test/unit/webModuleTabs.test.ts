import { describe, expect, it } from 'vitest';
import { withModuleTabs } from '../../web/src/modules/index.js';

/** The tabs the modules add to a site's page (web/src/modules). */
const tabs = (...ids: string[]) => ids.map((id) => ({ id, label: id }));
const ids = (list: readonly { id: string }[]) => list.map((t) => t.id);
const on = { modules: { marketing: { enabled: true } } } as unknown as Parameters<typeof withModuleTabs>[2];
const off = { modules: { marketing: { enabled: false } } } as unknown as Parameters<typeof withModuleTabs>[2];
const hosted = { kind: 'hosted', app: 'wordpress' } as unknown as Parameters<typeof withModuleTabs>[1];
const external = { kind: 'external', app: 'wordpress' } as unknown as Parameters<typeof withModuleTabs>[1];

describe("the modules' tabs of a site", () => {
  it('stand after the core tab they name, and after Overview where a site has none of that name', () => {
    expect(ids(withModuleTabs(tabs('overview', 'visitors', 'backups', 'settings'), hosted, on))).toEqual(['overview', 'visitors', 'marketing', 'backups', 'settings']);
    expect(ids(withModuleTabs(tabs('overview', 'backups', 'settings'), external, on))).toEqual(['overview', 'marketing', 'backups', 'settings']);
  });

  it('are gone while their module is off, or before the site is known', () => {
    const core = tabs('overview', 'visitors', 'settings');
    expect(ids(withModuleTabs(core, hosted, off))).toEqual(ids(core));
    expect(ids(withModuleTabs(core, undefined, on))).toEqual(ids(core));
  });
});
