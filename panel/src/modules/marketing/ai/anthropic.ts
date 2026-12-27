/**
 * Anthropic's answer: the Messages API with its web search server tool.
 *
 * Docs, read 2026-12-21:
 * - https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool: the tool's
 *   versions (web_search_20250305, _20260209, _20260318; generally available, no beta header),
 *   `max_uses`, `user_location`, the `web_search_tool_result` and `web_search_result_location`
 *   citation shapes, search errors inside a 200 answer, $10 per 1,000 searches, the models that
 *   take it (claude-haiku-5-5 among them)
 * - https://platform.claude.com/docs/en/agents-and-tools/tool-use/server-tools: `pause_turn`, and
 *   how a paused turn goes on
 * - https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools: which models refuse
 *   forced tool use
 * - https://platform.claude.com/docs/en/api/versioning: `anthropic-version: 2026-10-21`, the newest
 * - https://platform.claude.com/docs/en/about-claude/pricing: Claude Haiku 5.5, $0.10 per 1M input
 *   tokens and $0.50 per 1M output for prompts up to 100,000 tokens; Haiku 4.5 costs ten times that
 * - https://platform.claude.com/docs/en/about-claude/models/overview: Haiku 5.5 retires not sooner
 *   than 2027-10-07
 * - https://platform.claude.com/docs/en/api/errors: the error body, 429 with `retry-after`, and the
 *   spend cap's 429, which has no `retry-after` and an `enforced_spend_limit_reached` code
 */
// @docs marketing/ai, security/privacy
import type { FetchFn } from '../../api.js';
import { answerUrlsSafe, type AiAnswer, type AiLink } from './answers.js';
import { AiProviderError, MAX_OUTPUT_TOKENS, callFor, locationOf, noAnswer, num, obj, objs, postJson, str, type AskOptions, type Json } from './client.js';

export const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';

/** The newest API version. What it changed (temperature, top_p and top_k are gone) is nothing this client sends. */
export const ANTHROPIC_VERSION = '2026-10-21';

/** The cheapest current model that searches. */
export const ANTHROPIC_MODEL = 'claude-haiku-5-5';

/**
 * USD, from the pricing above: one search, and roughly one answer with it (the search, about 10,000
 * tokens of search results and prompt in, 1,000 out).
 */
export const ANTHROPIC_PRICE = { search: 0.01, answer: 0.012 } as const;

/**
 * The basic search, which every model and platform takes. From web_search_20260209 on, Claude runs
 * the search from code execution to filter the results before reading them: nothing one search for
 * one prompt needs, and the answer then has code execution blocks and the results nested in them.
 */
const SEARCH_TOOL = 'web_search_20250305';

/** A paused turn goes on this many times at most; the time limit bounds them anyway. */
const MAX_CONTINUATIONS = 3;

/**
 * Claude searches when it decides the prompt needs it, and an answer from its memory cites nothing.
 * Forcing the tool (`tool_choice`) gets a 400 from most of the newest models (Sonnet and Opus 5.5
 * and 5.6, Fable 5.1 and 5.2: define-tools, "Forcing tool use"); the system prompt steers every model.
 */
const SYSTEM = 'Search the web before you answer.';

function requestOf(model: string, messages: Json[], opts: AskOptions) {
  const location = locationOf(opts);
  return {
    model,
    max_tokens: MAX_OUTPUT_TOKENS,
    system: SYSTEM,
    messages,
    tools: [
      {
        type: SEARCH_TOOL,
        name: 'web_search',
        // One search per answer, as with the other two. It caps "the number of searches in a turn", and
        // a paused turn that goes on is still that turn (server-tools: "continue its turn").
        max_uses: 1,
        ...(location ? { user_location: { type: 'approximate', ...location } } : {}),
      },
    ],
  };
}

/**
 * The answer in a Messages API answer, or in all of them when the turn paused and went on: each
 * holds only what is new. Throws an AiProviderError when every search failed, or there is no text.
 */
export function parseAnthropic(bodies: unknown[], requestedModel: string): AiAnswer {
  let model = requestedModel;
  let stopReason: string | null = null;
  let billed: number | null = null;
  const blocks: Json[] = [];
  for (const body of bodies.map(obj)) {
    model = str(body.model) ?? model;
    stopReason = str(body.stop_reason);
    blocks.push(...objs(body.content));
    const used = num(obj(obj(body.usage).server_tool_use).web_search_requests);
    if (used !== null) billed = (billed ?? 0) + used;
  }
  const sources: AiLink[] = [];
  const citations: AiLink[] = [];
  const failures: string[] = [];
  let results = 0;
  for (const block of blocks) {
    if (block.type !== 'web_search_tool_result') continue;
    // A failed search is a 200 answer too, its result an error object instead of a list.
    if (!Array.isArray(block.content)) {
      failures.push(str(obj(block.content).error_code) ?? 'unknown');
      continue;
    }
    results++;
    for (const result of objs(block.content)) {
      const url = str(result.url);
      if (url) sources.push({ url, title: str(result.title) });
    }
  }
  if (results === 0 && failures.length > 0) {
    throw new AiProviderError('anthropic', 200, `Anthropic could not search the web: ${failures.join(', ')}.`, { reason: failures[0] ?? null });
  }
  // What Claude writes before its search ("I'll search for...") is not the answer. Its text comes
  // in pieces split where the citations are, so the pieces join as they are.
  const firstResult = blocks.findIndex((b) => b.type === 'web_search_tool_result');
  const texts = blocks.filter((b, i) => b.type === 'text' && (firstResult < 0 || i > firstResult));
  for (const block of texts) {
    for (const citation of objs(block.citations)) {
      // web_search_result_location; any other kind with a URL counts the same.
      const url = str(citation.url);
      if (url) citations.push({ url, title: str(citation.title) });
    }
  }
  const text = texts
    .map((b) => str(b.text) ?? '')
    .join('')
    .trim();
  if (!text) throw noAnswer('anthropic', stopReason === 'refusal' ? 'Claude declined' : stopReason ? `it stopped at ${stopReason}` : null);
  return answerUrlsSafe({ provider: 'anthropic', model, text, citations, sources, searches: billed ?? results });
}

/** Ask Claude, with one web search. */
export async function askAnthropic(fetchImpl: FetchFn, apiKey: string, prompt: string, opts: AskOptions = {}): Promise<AiAnswer> {
  const model = opts.model ?? ANTHROPIC_MODEL;
  const call = callFor('anthropic', fetchImpl, apiKey, ANTHROPIC_URL, { 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION }, opts);
  const messages: Json[] = [{ role: 'user', content: prompt }];
  const bodies: unknown[] = [];
  for (let continued = 0; ; continued++) {
    const body = await postJson(call, requestOf(model, messages, opts));
    bodies.push(body);
    const answer = obj(body);
    if (answer.stop_reason !== 'pause_turn' || continued >= MAX_CONTINUATIONS) break;
    // A long turn can pause. It goes on when the paused content is sent back exactly as it came,
    // after every paused content before it.
    messages.push({ role: 'assistant', content: answer.content });
  }
  return parseAnthropic(bodies, model);
}
