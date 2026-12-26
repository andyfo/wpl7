// @docs reference/modules
import type { PanelModule } from './host.js';
import { marketing } from './marketing/index.js';

/**
 * The modules this panel is built with: the one place the core names one. Taking a module out of
 * the panel is taking it out of this list (and its folder).
 */
export const INSTALLED_MODULES: readonly PanelModule[] = [marketing as unknown as PanelModule];
