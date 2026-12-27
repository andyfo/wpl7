import { lazy, Suspense, type ComponentType } from 'react';
import type { SiteDetail } from '../../../../shared/types';
import { Spinner } from '../../components/ui';
import type { ModuleUi } from '../index';

// Loaded when first opened: a panel that never opens Marketing never downloads it.
const SiteMarketingTab = lazy(() => import('./site/SiteMarketingTab').then((m) => ({ default: m.SiteMarketingTab })));
const MarketingGoLive = lazy(() => import('./site/SetUp').then((m) => ({ default: m.MarketingGoLive })));
const MarketingSettings = lazy(() => import('./settings/MarketingSettings').then((m) => ({ default: m.MarketingSettings })));
const MarketingSites = lazy(() => import('./fleet/MarketingSites').then((m) => ({ default: m.MarketingSites })));

const suspended =
  <P extends object>(Component: ComponentType<P>) =>
  (props: P) => (
    <Suspense fallback={<Spinner />}>
      <Component {...props} />
    </Suspense>
  );

export const marketingUi: ModuleUi = {
  id: 'marketing',
  siteTabs: [
    {
      id: 'marketing',
      label: 'Marketing',
      kinds: ['wordpress', 'php', 'container', 'external'],
      after: 'visitors',
      Component: suspended<{ slug: string; site: SiteDetail }>(SiteMarketingTab),
    },
  ],
  goLive: suspended<{ slug: string; searchEngines: boolean }>(MarketingGoLive),
  settingsTab: { id: 'marketing', label: 'Marketing', before: 'monitoring', Component: suspended(MarketingSettings) },
  nav: [{ parent: '/sites', to: '/marketing', label: 'Marketing' }],
  // Not under /sites, where it would stand before the page of a site called "marketing".
  pages: [{ path: 'marketing', Component: suspended(MarketingSites) }],
};
