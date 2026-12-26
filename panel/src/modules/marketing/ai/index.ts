/**
 * AI answer tracking (answers.ts says what it is, and why Gemini is not in it): the three
 * assistants' clients, and what a caller needs to choose and pay for them.
 */
// @docs marketing/ai, security/privacy
import type { FetchFn } from '../../api.js';
import type { AiAnswer, AiProvider } from './answers.js';
import { ANTHROPIC_MODEL, ANTHROPIC_PRICE, askAnthropic } from './anthropic.js';
import type { AskOptions } from './client.js';
import { OPENAI_MODEL, OPENAI_PRICE, askOpenAI } from './openai.js';
import { PERPLEXITY_MODEL, PERPLEXITY_PRICE, askPerplexity } from './perplexity.js';

export * from './answers.js';
export { AiProviderError, DEFAULT_TIMEOUT_MS, type AiLocation, type AskOptions } from './client.js';
export { ANTHROPIC_MODEL, ANTHROPIC_VERSION, askAnthropic, parseAnthropic } from './anthropic.js';
export { OPENAI_MODEL, askOpenAI, parseOpenAI } from './openai.js';
export { PERPLEXITY_MODEL, askPerplexity, parsePerplexity } from './perplexity.js';

/** Each provider's cheapest current model that searches the web (the provider files say why each). */
export const DEFAULT_MODELS: Record<AiProvider, string> = {
  openai: OPENAI_MODEL,
  anthropic: ANTHROPIC_MODEL,
  perplexity: PERPLEXITY_MODEL,
};

/** USD per web search, as each provider bills it: AiAnswer.searches times this, plus the tokens. */
export const PRICE_PER_SEARCH: Record<AiProvider, number> = {
  openai: OPENAI_PRICE.search,
  anthropic: ANTHROPIC_PRICE.search,
  perplexity: PERPLEXITY_PRICE.search,
};

/** USD per answer with the default model, roughly, tokens included: what the UI can say an answer costs. */
export const PRICE_HINT: Record<AiProvider, number> = {
  openai: OPENAI_PRICE.answer,
  anthropic: ANTHROPIC_PRICE.answer,
  perplexity: PERPLEXITY_PRICE.answer,
};

/** Ask one assistant, with one web search. Every failure, a timeout included, is an AiProviderError. */
export function ask(provider: AiProvider, fetchImpl: FetchFn, apiKey: string, prompt: string, opts: AskOptions = {}): Promise<AiAnswer> {
  switch (provider) {
    case 'openai':
      return askOpenAI(fetchImpl, apiKey, prompt, opts);
    case 'anthropic':
      return askAnthropic(fetchImpl, apiKey, prompt, opts);
    case 'perplexity':
      return askPerplexity(fetchImpl, apiKey, prompt, opts);
  }
}
