/**
 * Perplexity's answer: the Agent API with its web search tool. Sonar Chat Completions
 * (`/chat/completions`), which answered with `citations` and `search_results` of its own, lost its
 * support on 2026-09-27; Perplexity's way to keep its Sonar model is the Agent API with
 * `"model": "perplexity/sonar"` and the `web_search` tool.
 *
 * Docs, read 2026-12-21:
 * - https://docs.perplexity.ai/docs/agent-api/migrate-from-sonar/overview and
 *   https://docs.perplexity.ai/docs/agent-api/migrate-from-sonar/how-to: the end of Sonar Chat
 *   Completions, `perplexity/sonar` with `web_search`, and the inline [n] citations, each the `id`
 *   of a search result
 * - https://docs.perplexity.ai/api-reference/agent-post: `POST https://api.perplexity.ai/v1/agent`,
 *   `Authorization: Bearer`, the request (`input`, `instructions`, `tools`, `max_steps`, which is 1 by
 *   default for a request naming a model) and the answer (`status`, `error`, `output` items,
 *   `usage.tool_calls_details`)
 * - https://docs.perplexity.ai/docs/agent-api/tools/web-search: the `search_results` item (`id`, `url`,
 *   `title`, `snippet`, `date`, `last_updated`), "Whether the model adds markers to the answer is
 *   prompt-dependent, so ask for them explicitly", `tool_calls_details.search_web.invocation`, and
 *   $2.50 per 1,000 searches ($1.00 with `search_type: "fast"`)
 * - https://docs.perplexity.ai/docs/agent-api/models: `perplexity/sonar`, $0.25 per 1M input tokens
 *   and $2.50 per 1M output
 * - https://docs.perplexity.ai/docs/admin/rate-limits-usage-tiers: 429 with `Retry-After`, and the
 *   error body (`{"error":{"message","type","code"}}`, `code` being the status as a number)
 */
// @docs marketing/ai, security/privacy
import type { FetchFn } from '../../api.js';
import { answerUrlsSafe, type AiAnswer, type AiLink } from './answers.js';
import { AiProviderError, MAX_OUTPUT_TOKENS, callFor, locationOf, noAnswer, num, obj, objs, postJson, str, type AskOptions } from './client.js';

export const PERPLEXITY_URL = 'https://api.perplexity.ai/v1/agent';

/**
 * Perplexity's own answering model, the one its Sonar answers came from. hydra-1-flash costs less
 * per token, but is not what Perplexity has been answering with.
 */
export const PERPLEXITY_MODEL = 'perplexity/sonar';

/**
 * USD, from the pricing above: one search, and roughly one answer with it (the search, about 7,000
 * tokens of search results and prompt in, 700 out).
 */
export const PERPLEXITY_PRICE = { search: 0.0025, answer: 0.006 } as const;

/**
 * Without being asked, a model may search or not and mark its sources or not. The marks are those
 * of Perplexity's own `fast` effort level: one result's `id` per bracket, right after the statement.
 */
const INSTRUCTIONS =
  'Search the web before you answer. Cite the search results inline: right after each statement that uses one, ' +
  'put its number in square brackets, like [1], or [1][2] for two.';

function requestOf(prompt: string, model: string, opts: AskOptions) {
  const where = locationOf(opts);
  // Perplexity's user_location has no time zone.
  const location = where && (where.country || where.region || where.city) ? { country: where.country, region: where.region, city: where.city } : null;
  return {
    model,
    input: prompt,
    instructions: INSTRUCTIONS,
    tools: [{ type: 'web_search', ...(location ? { user_location: location } : {}) }],
    // One round of searching and the answer: the default for a request that names a model, said here
    // so that a change of default cannot multiply the searches.
    max_steps: 1,
    max_output_tokens: MAX_OUTPUT_TOKENS,
    // Not kept at Perplexity for later retrieval: the panel keeps what it needs.
    store: false,
  };
}

/** [1] or [web:1]: the marks of Perplexity's models. Others ([finance:1]) are not web pages. */
const MARK = /\[(?:web:)?(\d{1,4})\]/g;

/** The pages the text cites, by the marks in it, in the order it first cites each. */
function marked(text: string, byId: Map<number, AiLink>): AiLink[] {
  const out: AiLink[] = [];
  for (const m of text.matchAll(MARK)) {
    const link = byId.get(Number(m[1]));
    if (link) out.push(link);
  }
  return out;
}

/** The answer in an Agent API answer. Throws an AiProviderError for one that failed or has no text. */
export function parsePerplexity(body: unknown, requestedModel: string): AiAnswer {
  const answer = obj(body);
  const status = str(answer.status);
  if (status === 'failed' || status === 'cancelled') {
    const error = obj(answer.error);
    throw new AiProviderError('perplexity', 200, `Perplexity: ${str(error.message) ?? `the answer was ${status}`}`, { reason: str(error.type) ?? status });
  }
  const sources: AiLink[] = [];
  const byId = new Map<number, AiLink>();
  const texts: string[] = [];
  const annotated: AiLink[] = [];
  let resultLists = 0;
  for (const item of objs(answer.output)) {
    if (item.type === 'search_results') {
      resultLists++;
      for (const result of objs(item.results)) {
        const url = str(result.url);
        if (!url) continue;
        const link = { url, title: str(result.title) };
        sources.push(link);
        const id = num(result.id);
        if (id !== null && !byId.has(id)) byId.set(id, link);
      }
    } else if (item.type === 'message') {
      for (const part of objs(item.content)) {
        if (part.type !== 'output_text') continue;
        const text = str(part.text);
        if (text) texts.push(text);
        for (const note of objs(part.annotations)) {
          const url = str(note.url);
          if (url) annotated.push({ url, title: str(note.title) });
        }
      }
    }
  }
  const text = texts.join('\n\n').trim();
  if (!text) throw noAnswer('perplexity', str(obj(answer.incomplete_details).reason) ?? status);
  // The schema has `url_citation` annotations, but Perplexity's own answers leave them empty and mark
  // the text instead: annotations when there are any, the marks otherwise.
  const citations = annotated.length > 0 ? annotated : marked(text, byId);
  const details = obj(obj(answer.usage).tool_calls_details);
  const searches = num(obj(details.search_web).invocation) ?? num(obj(details.web_search).invocation) ?? resultLists;
  return answerUrlsSafe({ provider: 'perplexity', model: str(answer.model) ?? requestedModel, text, citations, sources, searches });
}

/** Ask Perplexity, with one round of web search. */
export async function askPerplexity(fetchImpl: FetchFn, apiKey: string, prompt: string, opts: AskOptions = {}): Promise<AiAnswer> {
  const model = opts.model ?? PERPLEXITY_MODEL;
  const call = callFor('perplexity', fetchImpl, apiKey, PERPLEXITY_URL, { authorization: `Bearer ${apiKey}` }, opts);
  return parsePerplexity(await postJson(call, requestOf(prompt, model, opts)), model);
}
