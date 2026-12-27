// @docs marketing/ai, security/privacy
/**
 * AI answer tracking: a site's questions ("best bakery in Brno") put each week to the AI services
 * whose keys are in Settings -> Marketing, with web search on, and whether each answer cited the
 * site, at which place, and who else it cited. Answers vary from one run to the next: the view
 * shows weeks, not one answer. Off until a key is set and a question is added.
 */
import { and, asc, desc, eq, gte, lt, sum } from 'drizzle-orm';
import { z } from 'zod';
import { AI_PROVIDER_IDS, type AiPromptDto, type AiProviderId, type AiRunDto, type SiteAiDto } from '../../../../shared/marketing/types.js';
import { loadSite, type CoreServices, type JobContext, type SiteRow } from '../../api.js';
import { hostsOf, type SearchConsoleService } from '../google/searchConsole.js';
import { checkpoint, during, marketingOf } from '../runtime.js';
import { mktAiPrompts, mktAiRuns, mktGoogleDaily } from '../schema.js';
import type { MarketingService } from '../service.js';
import { AiProviderError, ask, mentionOf, PRICE_HINT, PROVIDER_NAMES } from './index.js';

const DAY = 86_400_000;
export const AI_EVERY_MS = 7 * DAY;
export const MAX_PROMPTS = 10;
/** Weeks in a question's trend. */
const WEEKS = 12;
/** Answers kept: a year of weeks. */
const KEEP_MS = 370 * DAY;

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));
const parseList = (text: string | null): string[] => {
  try {
    const v = JSON.parse(text ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
};

/** The services whose keys are set. */
export function aiProviders(m: MarketingService): AiProviderId[] {
  return AI_PROVIDER_IDS.filter((p) => m.settings.key(p) !== '');
}

/** The names the answers are searched for: the site's own domains, and the name people know it by. */
export function siteNamesOf(m: MarketingService, site: SiteRow): { domains: string[]; brand: string | null } {
  const domains = hostsOf(site);
  const origin = m.origin(site);
  if (domains.length === 0 && origin) domains.push(new URL(origin).hostname);
  return { domains, brand: m.row(site.id)?.brand ?? site.title ?? null };
}

/** The Monday a time falls in, YYYY-MM-DD (UTC): the weeks of a question's trend. */
function weekOf(ms: number): string {
  const d = new Date(ms);
  const back = (d.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - back)).toISOString().slice(0, 10);
}

function runDto(r: typeof mktAiRuns.$inferSelect): AiRunDto {
  return {
    provider: r.provider as AiProviderId,
    model: r.model,
    askedAt: r.askedAt,
    cited: r.cited,
    position: r.position,
    mentioned: r.mentioned,
    links: parseList(r.links),
    others: parseList(r.others),
    error: r.error,
  };
}

export function aiView(m: MarketingService, sc: SearchConsoleService, site: SiteRow): SiteAiDto {
  const db = m.core.db;
  const period = sc.linkRow(site.id) ? sc.periodOf(site.id, '28d') : null;
  let google: SiteAiDto['google'] = null;
  if (sc.linkRow(site.id)) {
    const rows = period
      ? db
          .select()
          .from(mktGoogleDaily)
          .where(and(eq(mktGoogleDaily.siteId, site.id), eq(mktGoogleDaily.kind, 'ai'), gte(mktGoogleDaily.day, period.from)))
          .orderBy(asc(mktGoogleDaily.day))
          .all()
          .filter((r) => r.day <= period.to)
      : [];
    google = {
      clicks: rows.reduce((n, r) => n + r.clicks, 0),
      impressions: rows.reduce((n, r) => n + r.impressions, 0),
      days: rows.map((r) => ({ day: r.day, clicks: r.clicks, impressions: r.impressions })),
    };
  }
  const since = Date.now() - WEEKS * 7 * DAY;
  const runs = db
    .select()
    .from(mktAiRuns)
    .where(and(eq(mktAiRuns.siteId, site.id), gte(mktAiRuns.askedAt, since)))
    .orderBy(desc(mktAiRuns.askedAt))
    .all();
  const prompts: AiPromptDto[] = db
    .select()
    .from(mktAiPrompts)
    .where(eq(mktAiPrompts.siteId, site.id))
    .orderBy(asc(mktAiPrompts.createdAt))
    .all()
    .map((p) => {
      const mine = runs.filter((r) => r.promptId === p.id);
      const latest = AI_PROVIDER_IDS.flatMap((provider) => {
        const r = mine.find((x) => x.provider === provider);
        return r ? [runDto(r)] : [];
      });
      const weeks = new Map<string, { cited: number; asked: number }>();
      for (const r of mine) {
        if (r.error) continue;
        const w = weeks.get(weekOf(r.askedAt)) ?? { cited: 0, asked: 0 };
        w.asked++;
        if (r.cited) w.cited++;
        weeks.set(weekOf(r.askedAt), w);
      }
      return {
        id: p.id,
        prompt: p.prompt,
        createdAt: p.createdAt,
        latest,
        weeks: [...weeks.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([week, w]) => ({ week, ...w })),
      };
    });
  const cost = db
    .select({ total: sum(mktAiRuns.cost) })
    .from(mktAiRuns)
    .where(and(eq(mktAiRuns.siteId, site.id), gte(mktAiRuns.askedAt, Date.now() - 30 * DAY)))
    .get();
  const row = m.row(site.id);
  return {
    google,
    answers: {
      providers: AI_PROVIDER_IDS.map((id) => ({
        id,
        name: PROVIDER_NAMES[id],
        keySet: m.settings.key(id) !== '',
        problem: m.settings.problem(id),
        pricePerAnswer: PRICE_HINT[id],
      })),
      prompts,
      maxPrompts: MAX_PROMPTS,
      brand: row?.brand ?? null,
      askedAt: row?.aiAskedAt ?? null,
      costMonth: Number(cost?.total ?? 0),
    },
  };
}

// ------------------------------------------------------------ asking (a job: three services, a few seconds to a minute each)

export const marketingAiAnswersPayload = z.object({ siteId: z.number().int(), by: z.string().nullable().optional() });

/** Put each of the site's questions to each service with a key, and keep how the answers treat the site. */
export async function marketingAiAnswers(ctx: JobContext<z.infer<typeof marketingAiAnswersPayload>>, s: CoreServices): Promise<void> {
  const m = marketingOf(s).marketing;
  const site = loadSite(s.db, ctx.payload.siteId, { kinds: 'any' });
  const providers = aiProviders(m);
  if (providers.length === 0) throw new Error('No AI service key is set. Add one in Settings → Marketing.');
  const prompts = s.db.select().from(mktAiPrompts).where(eq(mktAiPrompts.siteId, site.id)).orderBy(asc(mktAiPrompts.createdAt)).all();
  if (prompts.length === 0) throw new Error('The site has no questions to ask. Add one on its AI view.');
  const names = siteNamesOf(m, site);
  m.update(site.id, { aiAskedAt: Date.now() });
  let cited = 0;
  let asked = 0;
  /** Not asked any more: the service refused the key, or it was removed. */
  const refused = new Set<AiProviderId>();
  // Removed while the job runs (or the site deleted): not asked, and an answer on its way is dropped.
  const wanted = (id: number) => s.db.select({ id: mktAiPrompts.id }).from(mktAiPrompts).where(eq(mktAiPrompts.id, id)).get() !== undefined;
  for (const p of prompts) {
    // Switching off is how the costs stop: the questions left are not asked.
    checkpoint(ctx, m);
    if (!wanted(p.id)) continue;
    ctx.info(`Asking: ${p.prompt}`);
    // The services side by side: each takes its own time.
    await Promise.all(
      providers.map(async (provider) => {
        if (refused.has(provider)) return;
        const at = Date.now();
        const key = m.keyInUse(provider);
        /** Removing its key is how a service's costs stop. One that took its place is used from the next question on. */
        const keyGone = () => {
          if (!m.keyInUse(provider)) refused.add(provider);
          ctx.info(`  ${PROVIDER_NAMES[provider]}: its key was changed or removed, so it was not asked.`);
        };
        if (!key) return keyGone();
        try {
          // Several requests where a service pauses its answer.
          const answer = await during(() => wanted(p.id), () => ask(provider, key.fetch, key.key, p.prompt));
          if (!wanted(p.id)) return;
          const mention = mentionOf(answer, names);
          const own = answer.citations.filter((c) => mention.cited && names.domains.some((d) => sameSite(c.url, d))).map((c) => c.url);
          s.db.insert(mktAiRuns)
            .values({
              promptId: p.id,
              siteId: site.id,
              provider,
              model: answer.model,
              askedAt: at,
              cited: mention.cited,
              position: mention.rank,
              mentioned: mention.inText,
              links: JSON.stringify(own.slice(0, 10)),
              others: JSON.stringify(mention.others),
              cost: PRICE_HINT[provider],
            })
            .run();
          key.note(null);
          asked++;
          if (mention.cited) cited++;
          ctx.info(`  ${PROVIDER_NAMES[provider]}: ${mention.cited ? `cited the site${mention.rank ? `, ${ordinal(mention.rank)} of the sites cited` : ''}` : mention.inText ? 'named the site, without a link' : 'did not cite the site'}.`);
        } catch (err) {
          // Refused by a switch-off, the service said nothing.
          if (!m.isOn || !wanted(p.id)) return;
          if (!key.stands()) return keyGone();
          s.db.insert(mktAiRuns).values({ promptId: p.id, siteId: site.id, provider, askedAt: at, error: errMsg(err) }).run();
          ctx.warn(`  ${PROVIDER_NAMES[provider]}: ${errMsg(err)}`);
          // A refused key, or no money left: the rest of the questions would fail the same way.
          if (err instanceof AiProviderError && (err.status === 401 || err.status === 403 || err.reason === 'insufficient_quota')) {
            refused.add(provider);
            key.note(errMsg(err));
          }
        }
      }),
    );
  }
  checkpoint(ctx, m);
  s.db.delete(mktAiRuns).where(and(eq(mktAiRuns.siteId, site.id), lt(mktAiRuns.askedAt, Date.now() - KEEP_MS))).run();
  ctx.info(`${asked} ${asked === 1 ? 'answer' : 'answers'}, ${cited} citing the site.`);
}

function sameSite(url: string, domain: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
    const d = domain.toLowerCase().replace(/^www\./, '');
    return host === d || host.endsWith(`.${d}`);
  } catch {
    return false;
  }
}

function ordinal(n: number): string {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] ?? s[v] ?? s[0]}`;
}
