// @docs marketing/site
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { useSearchParams } from 'react-router';
import type { SiteDetail } from '../../../../../shared/types';
import { Segmented } from '../../../components/ui';
import { SiteAi } from '../ai/SiteAi';
import { SiteBing } from '../bing/SiteBing';
import { SiteSearchConsoleTab } from '../google/SiteSearchConsole';
import { SiteSpeed } from '../speed/SiteSpeed';
import { MarketingOverview } from './Overview';

const VIEWS = [
  { id: 'overview', label: 'Overview' },
  { id: 'google', label: 'Google' },
  { id: 'bing', label: 'Bing' },
  { id: 'ai', label: 'AI' },
  { id: 'speed', label: 'Speed' },
] as const;
type View = (typeof VIEWS)[number]['id'];

/** What Marketing can do for a site follows from the site: read again when it went live, moved, stopped or started meanwhile. */
function useFollowSite(slug: string, site: SiteDetail) {
  const qc = useQueryClient();
  const state = [slug, site.status, site.isLive, ...site.domains].join(' ');
  const seen = useRef(state);
  useEffect(() => {
    if (seen.current === state) return;
    seen.current = state;
    void qc.invalidateQueries({ queryKey: ['site-marketing', slug] });
  }, [qc, slug, state]);
}

/** A site's Marketing tab: one view at a time, kept in the URL as `?tab=marketing&view=`. */
export function SiteMarketingTab({ slug, site }: { slug: string; site: SiteDetail }) {
  useFollowSite(slug, site);
  const [params, setParams] = useSearchParams();
  const view: View = VIEWS.find((v) => v.id === params.get('view'))?.id ?? VIEWS[0].id;
  const setView = (id: View) => setParams(id === VIEWS[0].id ? { tab: 'marketing' } : { tab: 'marketing', view: id });
  return (
    <div className="space-y-6">
      <Segmented options={VIEWS} value={view} onChange={setView} label="Marketing view" />
      {view === 'overview' && <MarketingOverview slug={slug} />}
      {view === 'google' && <SiteSearchConsoleTab slug={slug} />}
      {view === 'bing' && <SiteBing slug={slug} />}
      {view === 'ai' && <SiteAi slug={slug} />}
      {view === 'speed' && <SiteSpeed slug={slug} />}
    </div>
  );
}
