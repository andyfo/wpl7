import { z } from 'zod';

/**
 * The Google client Settings -> Marketing signs in with (src/modules/marketing/google/searchConsole.ts). The secret
 * may be left out to keep the one saved; a new client ID without one is refused there.
 */
export const searchConsoleClientBody = z
  .object({
    clientId: z
      .string()
      .trim()
      .max(200)
      .regex(/^[\w.-]+\.apps\.googleusercontent\.com$/, 'A client ID ends in .apps.googleusercontent.com'),
    clientSecret: z.string().trim().min(8).max(200).optional(),
  })
  .strict();

/** Where Google sends the browser back to. Google adds parameters of its own: no `.strict()`. */
export const searchConsoleCallbackQuery = z.object({
  state: z.string().max(200).optional(),
  code: z.string().max(2000).optional(),
  error: z.string().max(200).optional(),
});

export const searchConsoleLinkBody = z.object({ property: z.string().trim().min(3).max(300) }).strict();

/** `dns`: a Domain property, verified by a TXT record in Cloudflare. `file`: a URL-prefix one, by a file on the site. */
export const searchConsoleAddBody = z.object({ method: z.enum(['dns', 'file']) }).strict();
export type SearchConsoleAddMethod = z.infer<typeof searchConsoleAddBody>['method'];

export const SEARCH_PERIODS = ['7d', '28d', '3m', '12m', '16m', 'all'] as const;
export type SearchPeriod = (typeof SEARCH_PERIODS)[number];
export const searchConsoleReportQuery = z.object({ period: z.enum(SEARCH_PERIODS).default('28d') }).strict();

export const searchConsoleSitemapBody = z.object({ url: z.string().trim().url().max(500) }).strict();

// ------------------------------------------------------------------ Marketing: settings and sites

export const aiTrainingSchema = z.enum(['allow', 'block']);

/** PUT /api/marketing/settings: any of them. */
export const marketingSettingsBody = z
  .object({
    tellOnLive: z.boolean(),
    indexNow: z.boolean(),
    webSub: z.boolean(),
    aiTraining: aiTrainingSchema,
    inspectPerDay: z.number().int().min(0).max(2000),
    monthlyReport: z.boolean(),
    alerts: z.boolean(),
  })
  .partial()
  .strict();

/** PUT /api/marketing/keys/:name: the key, or null to remove it. */
export const marketingKeyBody = z.object({ key: z.string().trim().min(8).max(500).nullable() }).strict();
export const marketingKeyParams = z.object({ name: z.enum(['bing', 'google', 'openai', 'anthropic', 'perplexity']) });

/** PUT /api/sites/:slug/marketing: the site's own choices. */
export const siteMarketingBody = z
  .object({
    notify: z.boolean(),
    /** null: as Settings says. */
    aiTraining: aiTrainingSchema.nullable(),
    /** Set it up when it goes live. A WordPress site hosted here; null: as Settings says. */
    onLive: z.boolean().nullable(),
  })
  .partial()
  .strict();

/**
 * POST /api/sites/:slug/marketing/setup: whether the site goes into the panel's accounts at Google (Search
 * Console) and Bing. Kept for the next time. Left out: as chosen before, else only a site hosted here does.
 */
export const marketingSetupBody = z.object({ google: z.boolean(), bing: z.boolean() }).partial().strict();
export type MarketingSetupBody = z.infer<typeof marketingSetupBody>;

/** POST /api/sites/:slug/marketing/submit: pages to send now; none = the home page. */
export const marketingSubmitBody = z.object({ urls: z.array(z.string().url().max(2048)).max(100).optional() }).strict();

// ------------------------------------------------------------------ Marketing: the site's views

/** GET /api/sites/:slug/marketing/google: the period of the Search Console report beside it. */
export const marketingGoogleQuery = z.object({ period: z.enum(SEARCH_PERIODS).default('28d') }).strict();

/** POST and DELETE /api/sites/:slug/marketing/google/tracked: a search to follow, or to stop following. */
export const trackedSearchBody = z.object({ query: z.string().trim().min(1).max(100) }).strict();

/** GET /api/sites/:slug/marketing/google/pages: which pages, by what Google said of them. */
export const INDEX_FILTERS = ['all', 'indexed', 'not-indexed', 'unknown', 'unchecked'] as const;
export const marketingPagesQuery = z
  .object({ state: z.enum(INDEX_FILTERS).default('all'), q: z.string().trim().max(200).optional() })
  .strict();

/** POST /api/sites/:slug/marketing/ai/prompts: a question to put to the AI services. */
export const aiPromptBody = z.object({ prompt: z.string().trim().min(3).max(300) }).strict();
export const aiPromptParams = z.object({ slug: z.string(), id: z.coerce.number().int().positive() });

/** PUT /api/sites/:slug/marketing/ai: the name looked for in answers; null = the site's title. */
export const siteAiBody = z.object({ brand: z.string().trim().min(2).max(100).nullable() }).strict();

/** POST /api/sites/:slug/marketing/verifications: proof for another service that the site is yours. */
export const verificationBody = z.discriminatedUnion('method', [
  z.object({
    method: z.literal('meta'),
    /** The tag's name: `yandex-verification`, `p:domain_verify`. */
    name: z.string().trim().regex(/^[A-Za-z0-9._:-]{1,100}$/, 'A meta tag name is letters, digits and . _ : -'),
    value: z.string().trim().min(1).max(500),
    label: z.string().trim().max(60).nullable().optional(),
  }),
  z.object({
    method: z.literal('file'),
    /** A file in the web root: `yandex_0123456789abcdef.html`. */
    name: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.(html?|txt|xml)$/i, 'A file name ending in .html, .txt or .xml, without folders'),
    value: z.string().max(10_000),
    label: z.string().trim().max(60).nullable().optional(),
  }),
  z.object({
    method: z.literal('txt'),
    /**
     * The record's name under the domain; '' for the domain itself. Not the names and values that
     * steer certificates and mail: this adds proofs, nothing else.
     */
    name: z
      .string()
      .trim()
      .regex(/^([A-Za-z0-9_-]{1,63}(\.[A-Za-z0-9_-]{1,63})*)?$/, 'A name under the domain, or nothing for the domain itself')
      .refine((n) => !/(^|\.)(_acme-challenge|_dmarc|_domainkey|_mta-sts|_smtp\._tls)(\.|$)/i.test(n), 'That name is for certificates or mail, not a proof'),
    value: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .refine((v) => !/^v=(spf1|dkim1|dmarc1|stsv1|tlsrptv1)\b/i.test(v), 'That value is for mail, not a proof'),
    label: z.string().trim().max(60).nullable().optional(),
  }),
]);
export const verificationParams = z.object({ slug: z.string(), id: z.coerce.number().int().positive() });
