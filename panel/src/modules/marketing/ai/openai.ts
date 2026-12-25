/**
 * OpenAI's answer: the Responses API with its web search tool.
 *
 * Docs, read 2026-12-21:
 * - https://developers.openai.com/api/docs/guides/tools-web-search: the `web_search` tool,
 *   `url_citation` annotations, `include: ["web_search_call.action.sources"]` for every page
 *   consulted, `max_tool_calls`, and `tool_choice: "required"` "when search must run"
 * - https://developers.openai.com/api/reference/resources/responses/methods/create: the request, and
 *   the answer's `status`, `error`, `incomplete_details` and `output` items
 * - https://developers.openai.com/api/docs/models/gpt-6-luna: web_search among its tools;
 *   $0.10 per 1M input tokens, $0.50 per 1M output
 * - https://developers.openai.com/api/docs/pricing#built-in-tools: web search $10.00 per 1,000 calls,
 *   plus the search content tokens at the model's rates
 * - https://developers.openai.com/api/docs/guides/error-codes: 401, and the 429s that are about money
 *   (insufficient_quota, the spend limits) rather than speed
 */
// @docs marketing/ai, security/privacy
import type { FetchFn } from '../../api.js';
import { answerUrlsSafe, type AiAnswer, type AiLink } from './answers.js';
import { AiProviderError, MAX_OUTPUT_TOKENS, callFor, locationOf, noAnswer, num, obj, objs, postJson, str, type AskOptions } from './client.js';

export const OPENAI_URL = 'https://api.openai.com/v1/responses';

/** The cheapest current model that searches: GPT-6 Luna, "for cost-sensitive, high-volume workloads". */
export const OPENAI_MODEL = 'gpt-6-luna';

/**
 * USD, from the pricing above: one search, and roughly one answer with it (the search, about 8,000
 * tokens of search content and prompt in, 2,000 out with the reasoning).
 */
export const OPENAI_PRICE = { search: 0.01, answer: 0.012 } as const;

function requestOf(prompt: string, model: string, opts: AskOptions) {
  const location = locationOf(opts);
  return {
    model,
    input: prompt,
    tools: [{ type: 'web_search', ...(location ? { user_location: { type: 'approximate', ...location } } : {}) }],
    // An answer from the model's memory cites nothing, which says nothing about a site: search every time.
    tool_choice: 'required',
    // One search per answer, as with the other two: what an answer costs stays what the panel says it does.
    max_tool_calls: 1,
    include: ['web_search_call.action.sources'],
    max_output_tokens: MAX_OUTPUT_TOKENS,
    // Not kept at OpenAI for later retrieval: the panel keeps what it needs.
    store: false,
  };
}

/** The answer in a Responses API answer. Throws an AiProviderError for one that failed or has no text. */
export function parseOpenAI(body: unknown, requestedModel: string): AiAnswer {
  const answer = obj(body);
  const status = str(answer.status);
  if (status === 'failed' || status === 'cancelled') {
    const error = obj(answer.error);
    throw new AiProviderError('openai', 200, `OpenAI: ${str(error.message) ?? `the answer was ${status}`}`, { reason: str(error.code) ?? status });
  }
  const texts: string[] = [];
  const citations: AiLink[] = [];
  const sources: AiLink[] = [];
  let searches = 0;
  let failedSearches = 0;
  let refused: string | null = null;
  for (const item of objs(answer.output)) {
    if (item.type === 'web_search_call') {
      if (item.status === 'failed') {
        failedSearches++;
        continue;
      }
      const action = obj(item.action);
      // A call without an action counts as a search: the API reference's own example answer has none.
      if ((str(action.type) ?? 'search') === 'search') {
        searches++;
        for (const source of objs(action.sources)) {
          const url = str(source.url);
          if (url) sources.push({ url, title: null });
        }
      } else {
        // open_page or find_in_page: a reasoning model read the page itself. Not billed as a search.
        const url = str(action.url);
        if (url) sources.push({ url, title: null });
      }
    } else if (item.type === 'message') {
      for (const part of objs(item.content)) {
        if (part.type === 'refusal') refused = str(part.refusal) ?? refused;
        if (part.type !== 'output_text') continue;
        const text = str(part.text);
        if (text) texts.push(text);
        const notes = objs(part.annotations).filter((a) => a.type === 'url_citation' && str(a.url));
        // In the order the text cites them; a note without its place goes last.
        notes.sort((a, b) => (num(a.start_index) ?? Number.MAX_SAFE_INTEGER) - (num(b.start_index) ?? Number.MAX_SAFE_INTEGER));
        for (const note of notes) citations.push({ url: str(note.url) ?? '', title: str(note.title) });
      }
    }
  }
  if (searches === 0 && failedSearches > 0) {
    throw new AiProviderError('openai', 200, 'OpenAI could not search the web.', { reason: 'search_failed' });
  }
  const text = texts.join('\n\n').trim();
  if (!text) {
    const incomplete = str(obj(answer.incomplete_details).reason);
    throw noAnswer('openai', refused ? `it declined (${refused.trim()})` : incomplete ? `it stopped at ${incomplete}` : status);
  }
  return answerUrlsSafe({ provider: 'openai', model: str(answer.model) ?? requestedModel, text, citations, sources, searches });
}

/** Ask OpenAI, with one web search. */
export async function askOpenAI(fetchImpl: FetchFn, apiKey: string, prompt: string, opts: AskOptions = {}): Promise<AiAnswer> {
  const model = opts.model ?? OPENAI_MODEL;
  const call = callFor('openai', fetchImpl, apiKey, OPENAI_URL, { authorization: `Bearer ${apiKey}` }, opts);
  return parseOpenAI(await postJson(call, requestOf(prompt, model, opts)), model);
}
