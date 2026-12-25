// @docs automations/jobs
import type { JobTypeInfo } from '../jobTypes.js';

/** The Marketing module's job types (src/modules/marketing), appended to the core's list. */
export const MARKETING_JOB_TYPES = [
  // A site added to Google Search Console and verified there: a DNS record or a file on the site.
  'site.searchConsoleAdd',
  // A site set up for search engines: its IndexNow key, sitemaps, Bing and Google, and its pages sent.
  'marketing.setup',
  // The site's home page tested at Google (PageSpeed Insights), as a phone and as a desktop.
  'marketing.speedTest',
  // The site's questions put to the AI services, and whether their answers cite it.
  'marketing.aiAnswers',
] as const;

export const MARKETING_JOB_TYPE_INFO = {
  'site.searchConsoleAdd': {
    label: 'Add to Search Console',
    description:
      "Adds the site to Google Search Console and verifies it there, with a DNS record in Cloudflare or a file in the site's web root. Both stay, as Google checks them again. Then the site is linked to it.",
    category: 'sites',
  },
  'marketing.setup': {
    label: 'Set up for search engines',
    description:
      "Puts the site's IndexNow key file in place, reads its sitemaps, adds it to Bing and Google Search Console where the panel has their keys, and tells the search engines about its pages. From then on its changes are sent as they happen.",
    category: 'sites',
  },
  'marketing.speedTest': {
    label: 'Test speed',
    description: "Tests the site's home page at Google (PageSpeed Insights), as a phone and as a desktop, with the checks for AI agents.",
    category: 'sites',
  },
  'marketing.aiAnswers': {
    label: 'Ask AI services',
    description: "Puts the site's questions to the AI services whose keys are set, with web search on, and keeps whether each answer cited the site.",
    category: 'sites',
  },
} as const satisfies Record<(typeof MARKETING_JOB_TYPES)[number], JobTypeInfo>;

/** What a Marketing job is about, for the Jobs page (src/jobs/summaries.ts); null = nothing to add. */
export function marketingJobSummary(type: string, p: Record<string, unknown>): string | null {
  if (type === 'site.searchConsoleAdd') return p.method === 'dns' ? 'Verified by a DNS record' : p.method === 'file' ? 'Verified by a file on the site' : null;
  if (type === 'marketing.setup') return p.by ? null : 'After going live';
  if (type === 'marketing.aiAnswers') return p.by ? null : 'Weekly';
  return null;
}
