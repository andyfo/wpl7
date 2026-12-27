import { describe, expect, it } from 'vitest';
import type { FetchFn } from '../../../src/modules/api.js';
import {
  ANTHROPIC_VERSION,
  AiProviderError,
  DEFAULT_MODELS,
  PRICE_HINT,
  PRICE_PER_SEARCH,
  ask,
  askAnthropic,
  askOpenAI,
  askPerplexity,
  answerUrlsSafe,
  citedDomains,
  mentionOf,
  registrableDomain,
  type AiAnswer,
  type AiProvider,
} from '../../../src/modules/marketing/ai/index.js';

/**
 * AI answer tracking's clients and analysis. The answers below are shaped as each provider's docs
 * show them (the provider files list the pages, read 2026-12-21); nothing here reaches the network.
 */

type Json = Record<string, unknown>;
type Reply = Response | ((init: RequestInit) => Promise<Response>);

const KEY = 'sk-test-0123456789abcdefABCDEF';

function fakeFetch(...replies: Reply[]) {
  const calls: { url: string; init: RequestInit; body: Json }[] = [];
  const fetchImpl: FetchFn = async (url, init = {}) => {
    calls.push({ url, init, body: JSON.parse(String(init.body)) as Json });
    const reply = replies.shift();
    if (!reply) throw new Error('the test has no reply left');
    return typeof reply === 'function' ? reply(init) : reply;
  };
  return { fetchImpl, calls };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const headersOf = (init: RequestInit) => init.headers as Record<string, string>;

/** A fetch that answers only by failing when the signal ends, as fetch does. */
const hanging = (init: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
  });

async function caught(p: Promise<unknown>): Promise<AiProviderError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof AiProviderError) return err;
    throw err;
  }
  throw new Error('expected an AiProviderError');
}

// ------------------------------------------------------------ OpenAI: Responses API, web_search

const OPENAI_TEXT =
  'Pekárna Example on the main square is the favourite ([bakery.example](https://www.bakery.example/?utm_source=chatgpt.com)). ' +
  "The city guide's list starts with Sourdough Corner ([guide.test](https://guide.test/brno/bakeries?utm_source=chatgpt.com)). " +
  "Pekárna Example's sourdough tops the reviews ([bakery.example](https://www.bakery.example/menu?utm_source=chatgpt.com)), " +
  'and it opens at 7 ([bakery.example](https://www.bakery.example/?utm_source=chatgpt.com)).';

/** An url_citation for the n-th (from 0) link of the text that starts with `link`. */
function citationAt(link: string, url: string, title: string, nth = 0) {
  let start = -1;
  for (let i = 0; i <= nth; i++) start = OPENAI_TEXT.indexOf(link, start + 1);
  return { type: 'url_citation', start_index: start, end_index: start + link.length, url, title };
}

const OPENAI_ANSWER = {
  id: 'resp_67ccf18ef5fc8190b16dbee19bc54e5f087bb177ab789d5c',
  object: 'response',
  created_at: 1766349000,
  status: 'completed',
  completed_at: 1766349012,
  error: null,
  incomplete_details: null,
  instructions: null,
  max_output_tokens: 8192,
  max_tool_calls: 1,
  model: 'gpt-6-luna',
  output: [
    {
      type: 'web_search_call',
      id: 'ws_67c9fa0502748190b7dd390736892e100be649c1a5ff9609',
      status: 'completed',
      action: {
        type: 'search',
        query: 'best bakery in Brno',
        sources: [
          { type: 'url', url: 'https://www.bakery.example/' },
          { type: 'url', url: 'https://guide.test/brno/bakeries' },
          { type: 'url', url: 'https://news.example/brno-bakeries' },
          { type: 'url', url: 'javascript:alert(1)' },
        ],
      },
    },
    {
      id: 'msg_67c9fa077e288190af08fdffda2e34f20be649c1a5ff9609',
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [
        {
          type: 'output_text',
          text: OPENAI_TEXT,
          annotations: [
            // Out of order on purpose: the text's order is what counts.
            citationAt('([guide.test]', 'https://guide.test/brno/bakeries?utm_source=chatgpt.com', 'Brno bakeries - City Guide'),
            citationAt('([bakery.example]', 'https://www.bakery.example/?utm_source=chatgpt.com', 'Pekárna Example'),
            citationAt('([bakery.example]', 'https://www.bakery.example/menu?utm_source=chatgpt.com', 'Menu - Pekárna Example', 1),
            citationAt('([bakery.example]', 'https://www.bakery.example/?utm_source=chatgpt.com', 'Pekárna Example', 2),
          ],
          logprobs: [],
        },
      ],
    },
  ],
  parallel_tool_calls: true,
  previous_response_id: null,
  reasoning: { effort: 'medium', summary: null },
  store: false,
  text: { format: { type: 'text' } },
  tool_choice: 'required',
  tools: [{ type: 'web_search', search_context_size: 'medium', user_location: { type: 'approximate', city: null, country: 'US', region: null, timezone: null } }],
  usage: {
    input_tokens: 7310,
    input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
    output_tokens: 1240,
    output_tokens_details: { reasoning_tokens: 896 },
    total_tokens: 8550,
  },
};

describe('askOpenAI', () => {
  it('asks the Responses API for one required web search with its sources, and nothing stored', async () => {
    const { fetchImpl, calls } = fakeFetch(json(200, OPENAI_ANSWER));
    await askOpenAI(fetchImpl, KEY, 'best bakery in Brno', { location: { country: 'cz', city: 'Brno' } });
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.url).toBe('https://api.openai.com/v1/responses');
    expect(call?.init.method).toBe('POST');
    expect(headersOf(call!.init).authorization).toBe(`Bearer ${KEY}`);
    expect(call?.body).toMatchObject({
      model: 'gpt-6-luna',
      input: 'best bakery in Brno',
      tools: [{ type: 'web_search', user_location: { type: 'approximate', country: 'CZ', city: 'Brno' } }],
      tool_choice: 'required',
      max_tool_calls: 1,
      include: ['web_search_call.action.sources'],
      store: false,
    });
  });

  it('reads the citations in the order of the text, each once and without utm_, and every source', async () => {
    const { fetchImpl } = fakeFetch(json(200, OPENAI_ANSWER));
    const answer = await askOpenAI(fetchImpl, KEY, 'best bakery in Brno');
    expect(answer).toEqual({
      provider: 'openai',
      model: 'gpt-6-luna',
      text: OPENAI_TEXT,
      citations: [
        { url: 'https://www.bakery.example/', title: 'Pekárna Example' },
        { url: 'https://guide.test/brno/bakeries', title: 'Brno bakeries - City Guide' },
        { url: 'https://www.bakery.example/menu', title: 'Menu - Pekárna Example' },
      ],
      sources: [
        // OpenAI's sources have no titles: the citations of the same pages lend theirs.
        { url: 'https://www.bakery.example/', title: 'Pekárna Example' },
        { url: 'https://guide.test/brno/bakeries', title: 'Brno bakeries - City Guide' },
        { url: 'https://news.example/brno-bakeries', title: null },
      ],
      searches: 1,
    } satisfies AiAnswer);
  });

  it('turns a failed answer, or one with nothing written, into an error', async () => {
    const failed = { ...OPENAI_ANSWER, status: 'failed', output: [], error: { code: 'server_error', message: 'The model had an error.' } };
    const err = await caught(askOpenAI(fakeFetch(json(200, failed)).fetchImpl, KEY, 'x'));
    expect(err.message).toBe('OpenAI: The model had an error.');
    expect(err.reason).toBe('server_error');

    const cut = { ...OPENAI_ANSWER, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [OPENAI_ANSWER.output[0]] };
    expect((await caught(askOpenAI(fakeFetch(json(200, cut)).fetchImpl, KEY, 'x'))).message).toBe('OpenAI gave no answer: it stopped at max_output_tokens.');

    const searchFailed = { ...OPENAI_ANSWER, output: [{ type: 'web_search_call', id: 'ws_1', status: 'failed' }, OPENAI_ANSWER.output[1]] };
    expect((await caught(askOpenAI(fakeFetch(json(200, searchFailed)).fetchImpl, KEY, 'x'))).reason).toBe('search_failed');
  });

  it('counts only searches, not the pages a reasoning model opened, and keeps those pages as sources', async () => {
    const opened = {
      ...OPENAI_ANSWER,
      output: [
        { type: 'web_search_call', id: 'ws_1', status: 'completed', action: { type: 'search', queries: ['best bakery Brno'] } },
        { type: 'web_search_call', id: 'ws_2', status: 'completed', action: { type: 'open_page', url: 'https://guide.test/brno/bakeries' } },
        OPENAI_ANSWER.output[1],
      ],
    };
    const answer = await askOpenAI(fakeFetch(json(200, opened)).fetchImpl, KEY, 'x');
    expect(answer.searches).toBe(1);
    expect(answer.sources.map((s) => s.url)).toEqual(['https://guide.test/brno/bakeries']);
  });
});

// ------------------------------------------------------------ Anthropic: Messages API, web_search server tool

const searchResult = (url: string, title: string, pageAge: string | null) => ({
  type: 'web_search_result',
  url,
  title,
  encrypted_content: 'EqgfCioIARgBIiQ3YTAwMjY1Mi1mZjM5LTQ1NGUtODgxNC1kNjNjNTk1ZWI3Y...',
  page_age: pageAge,
});

const located = (url: string, title: string, citedText: string) => ({
  type: 'web_search_result_location',
  url,
  title,
  encrypted_index: 'Eo8BCioIAhgBIiQyYjQ0OWJmZi1lNm..',
  cited_text: citedText,
});

const ANTHROPIC_SEARCH = [
  { type: 'text', text: "I'll search for the best bakeries in Brno." },
  { type: 'server_tool_use', id: 'srvtoolu_01WYG3ziw53XMcoyKL4XcZmE', name: 'web_search', input: { query: 'best bakery Brno' } },
  {
    type: 'web_search_tool_result',
    tool_use_id: 'srvtoolu_01WYG3ziw53XMcoyKL4XcZmE',
    content: [
      searchResult('https://guide.test/brno/bakeries', 'Brno bakeries - City Guide', 'November 30, 2026'),
      searchResult('https://www.bakery.example/', 'Pekárna Example', null),
      searchResult('https://reviews.test/brno', 'The 10 best bakeries in Brno', 'December 2, 2026'),
    ],
  },
];

const ANTHROPIC_WRITING = [
  { type: 'text', text: 'Based on the search results, ' },
  {
    type: 'text',
    text: "Sourdough Corner tops the city guide's list",
    citations: [located('https://guide.test/brno/bakeries', 'Brno bakeries - City Guide', 'Sourdough Corner, Brno, is the first on our list...')],
  },
  { type: 'text', text: ', and ' },
  {
    type: 'text',
    text: 'Pekárna Example on the main square is known for its sourdough',
    citations: [
      located('https://www.bakery.example/', 'Pekárna Example', 'Sourdough baked every morning on the main square...'),
      located('https://guide.test/brno/bakeries', 'Brno bakeries - City Guide', 'Pekárna Example: the sourdough...'),
    ],
  },
  { type: 'text', text: '.' },
];

const anthropicAnswer = (content: unknown[], stopReason: string, searches: number) => ({
  id: 'msg_a930390d3a',
  type: 'message',
  role: 'assistant',
  model: 'claude-haiku-5-5',
  content,
  stop_reason: stopReason,
  stop_sequence: null,
  usage: { input_tokens: 6039, output_tokens: 931, server_tool_use: { web_search_requests: searches } },
});

const ANTHROPIC_TEXT = "Based on the search results, Sourdough Corner tops the city guide's list, and Pekárna Example on the main square is known for its sourdough.";

describe('askAnthropic', () => {
  it('asks the Messages API with the basic web search tool, one use, and the current API version', async () => {
    const { fetchImpl, calls } = fakeFetch(json(200, anthropicAnswer([...ANTHROPIC_SEARCH, ...ANTHROPIC_WRITING], 'end_turn', 1)));
    await askAnthropic(fetchImpl, KEY, 'best bakery in Brno', { location: { country: 'CZ', city: 'Brno', timezone: 'Europe/Prague' } });
    const [call] = calls;
    expect(call?.url).toBe('https://api.anthropic.com/v1/messages');
    expect(headersOf(call!.init)['x-api-key']).toBe(KEY);
    expect(headersOf(call!.init)['anthropic-version']).toBe(ANTHROPIC_VERSION);
    expect(headersOf(call!.init).authorization).toBeUndefined();
    expect(call?.body).toMatchObject({
      model: 'claude-haiku-5-5',
      messages: [{ role: 'user', content: 'best bakery in Brno' }],
      tools: [
        {
          type: 'web_search_20250305',
          name: 'web_search',
          max_uses: 1,
          user_location: { type: 'approximate', country: 'CZ', city: 'Brno', timezone: 'Europe/Prague' },
        },
      ],
    });
    expect(typeof call?.body.system).toBe('string');
    expect(call?.body.max_tokens).toBeGreaterThan(0);
  });

  it('reads the answer after the search, its citations and every search result', async () => {
    const { fetchImpl } = fakeFetch(json(200, anthropicAnswer([...ANTHROPIC_SEARCH, ...ANTHROPIC_WRITING], 'end_turn', 1)));
    expect(await askAnthropic(fetchImpl, KEY, 'best bakery in Brno')).toEqual({
      provider: 'anthropic',
      model: 'claude-haiku-5-5',
      text: ANTHROPIC_TEXT,
      citations: [
        { url: 'https://guide.test/brno/bakeries', title: 'Brno bakeries - City Guide' },
        { url: 'https://www.bakery.example/', title: 'Pekárna Example' },
      ],
      sources: [
        { url: 'https://guide.test/brno/bakeries', title: 'Brno bakeries - City Guide' },
        { url: 'https://www.bakery.example/', title: 'Pekárna Example' },
        { url: 'https://reviews.test/brno', title: 'The 10 best bakeries in Brno' },
      ],
      searches: 1,
    } satisfies AiAnswer);
  });

  it('goes on after pause_turn, sending the paused content back as it came', async () => {
    const paused = anthropicAnswer(ANTHROPIC_SEARCH, 'pause_turn', 1);
    const { fetchImpl, calls } = fakeFetch(json(200, paused), json(200, anthropicAnswer(ANTHROPIC_WRITING, 'end_turn', 0)));
    const answer = await askAnthropic(fetchImpl, KEY, 'best bakery in Brno');
    expect(calls).toHaveLength(2);
    expect(calls[1]?.body.messages).toEqual([
      { role: 'user', content: 'best bakery in Brno' },
      { role: 'assistant', content: ANTHROPIC_SEARCH },
    ]);
    expect(calls[1]?.body.tools).toEqual(calls[0]?.body.tools);
    expect(answer.text).toBe(ANTHROPIC_TEXT);
    expect(answer.citations).toHaveLength(2);
    expect(answer.sources).toHaveLength(3);
    expect(answer.searches).toBe(1);
  });

  it('is an error when the search failed, though the answer was a 200', async () => {
    const failed = anthropicAnswer(
      [
        { type: 'server_tool_use', id: 'srvtoolu_a93jad', name: 'web_search', input: { query: 'best bakery Brno' } },
        { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_a93jad', content: { type: 'web_search_tool_result_error', error_code: 'too_many_requests' } },
        { type: 'text', text: 'I could not search the web just now.' },
      ],
      'end_turn',
      0,
    );
    const err = await caught(askAnthropic(fakeFetch(json(200, failed)).fetchImpl, KEY, 'x'));
    expect(err.message).toBe('Anthropic could not search the web: too_many_requests.');
    expect(err.reason).toBe('too_many_requests');
    expect(err.status).toBe(200);
  });

  it('keeps all the text of an answer that did not search, and counts no search', async () => {
    const memory = anthropicAnswer([{ type: 'text', text: 'Pekárna Example is often recommended.' }], 'end_turn', 0);
    const answer = await askAnthropic(fakeFetch(json(200, memory)).fetchImpl, KEY, 'x');
    expect(answer).toMatchObject({ text: 'Pekárna Example is often recommended.', citations: [], sources: [], searches: 0 });
  });
});

// ------------------------------------------------------------ Perplexity: Agent API, web_search

const PERPLEXITY_TEXT =
  "Sourdough Corner tops the city guide's list[1]. Pekárna Example on the main square is known for its sourdough[2][1], " +
  'and reviewers rank it first[web:3]. An unknown mark[9] cites nothing.';

const PERPLEXITY_ANSWER = {
  id: 'resp_85783af3-39c4-4565-9f09-144482151abf',
  created_at: 1766349000,
  model: 'perplexity/sonar',
  object: 'response',
  output: [
    {
      results: [
        {
          id: 1,
          snippet: 'Sourdough Corner, Brno, is the first on our list...',
          title: 'Brno bakeries - City Guide',
          url: 'https://guide.test/brno/bakeries',
          date: '2026-11-30',
          last_updated: '2026-12-10',
          source: 'web',
        },
        { id: 2, snippet: 'Sourdough baked every morning...', title: 'Pekárna Example', url: 'https://www.bakery.example/', date: null, last_updated: '2026-12-01', source: 'web' },
        { id: 3, snippet: 'Our readers voted...', title: 'The 10 best bakeries in Brno', url: 'https://reviews.test/brno', date: '2026-12-02', last_updated: '2026-12-02', source: 'web' },
      ],
      type: 'search_results',
      queries: ['best bakery Brno', 'Brno sourdough bakery'],
    },
    {
      id: 'msg_edef631a-cd00-4ba7-85ab-cea139ca9f13',
      content: [{ text: PERPLEXITY_TEXT, type: 'output_text', annotations: [], logprobs: [] }],
      role: 'assistant',
      status: 'completed',
      type: 'message',
    },
  ],
  status: 'completed',
  error: null,
  usage: {
    input_tokens: 6599,
    output_tokens: 657,
    total_tokens: 7256,
    cost: { currency: 'USD', input_cost: 0.00165, output_cost: 0.00164, total_cost: 0.00579, cache_creation_cost: null, cache_read_cost: 0, tool_calls_cost: 0.0025 },
    input_tokens_details: { cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cached_tokens: 0 },
    tool_calls_details: { search_web: { invocation: 1 } },
    output_tokens_details: { reasoning_tokens: 0 },
  },
  completed_at: 1766349004,
};

describe('askPerplexity', () => {
  it('asks the Agent API for perplexity/sonar with web search, one step, and asks for [n] marks', async () => {
    const { fetchImpl, calls } = fakeFetch(json(200, PERPLEXITY_ANSWER));
    await askPerplexity(fetchImpl, KEY, 'best bakery in Brno', { location: { country: 'CZ', city: 'Brno', timezone: 'Europe/Prague' } });
    const [call] = calls;
    expect(call?.url).toBe('https://api.perplexity.ai/v1/agent');
    expect(headersOf(call!.init).authorization).toBe(`Bearer ${KEY}`);
    expect(call?.body).toMatchObject({
      model: 'perplexity/sonar',
      input: 'best bakery in Brno',
      tools: [{ type: 'web_search', user_location: { country: 'CZ', city: 'Brno' } }],
      max_steps: 1,
      store: false,
    });
    // Perplexity's user_location has no time zone.
    expect(JSON.stringify(call?.body.tools)).not.toContain('timezone');
    expect(call?.body.instructions).toContain('[1]');
  });

  it("reads the citations from the text's marks, in their order, and every search result", async () => {
    const { fetchImpl } = fakeFetch(json(200, PERPLEXITY_ANSWER));
    expect(await askPerplexity(fetchImpl, KEY, 'best bakery in Brno')).toEqual({
      provider: 'perplexity',
      model: 'perplexity/sonar',
      text: PERPLEXITY_TEXT,
      citations: [
        { url: 'https://guide.test/brno/bakeries', title: 'Brno bakeries - City Guide' },
        { url: 'https://www.bakery.example/', title: 'Pekárna Example' },
        { url: 'https://reviews.test/brno', title: 'The 10 best bakeries in Brno' },
      ],
      sources: [
        { url: 'https://guide.test/brno/bakeries', title: 'Brno bakeries - City Guide' },
        { url: 'https://www.bakery.example/', title: 'Pekárna Example' },
        { url: 'https://reviews.test/brno', title: 'The 10 best bakeries in Brno' },
      ],
      searches: 1,
    } satisfies AiAnswer);
  });

  it('takes url_citation annotations over the marks when a model gives them', async () => {
    const annotated = structuredClone(PERPLEXITY_ANSWER);
    annotated.output[1] = {
      ...PERPLEXITY_ANSWER.output[1],
      content: [
        {
          text: 'Pekárna Example is the favourite.',
          type: 'output_text',
          annotations: [{ type: 'url_citation', start_index: 0, end_index: 15, url: 'https://www.bakery.example/', title: 'Pekárna Example' }] as never[],
          logprobs: [],
        },
      ],
    } as (typeof annotated.output)[number];
    const answer = await askPerplexity(fakeFetch(json(200, annotated)).fetchImpl, KEY, 'x');
    expect(answer.citations).toEqual([{ url: 'https://www.bakery.example/', title: 'Pekárna Example' }]);
  });

  it('turns a failed run into an error in its own words', async () => {
    const failed = { ...PERPLEXITY_ANSWER, status: 'failed', output: [], error: { code: 'upstream_error', message: 'The model provider failed.', type: 'api_error' } };
    const err = await caught(askPerplexity(fakeFetch(json(200, failed)).fetchImpl, KEY, 'x'));
    expect(err.message).toBe('Perplexity: The model provider failed.');
    expect(err.reason).toBe('api_error');
  });
});

// ------------------------------------------------------------ errors, the same for all three

const ASK: Record<AiProvider, typeof askOpenAI> = { openai: askOpenAI, anthropic: askAnthropic, perplexity: askPerplexity };
const NAMES: Record<AiProvider, string> = { openai: 'OpenAI', anthropic: 'Anthropic', perplexity: 'Perplexity' };

/** Each provider's error body, as its docs show it. */
const ERROR_BODY: Record<AiProvider, (type: string, message: string) => unknown> = {
  openai: (type, message) => ({ error: { message, type, param: null, code: type } }),
  anthropic: (type, message) => ({ type: 'error', error: { type, message }, request_id: 'req_011CSHoEeqs5C35K2UUqR7Fy' }),
  perplexity: (type, message) => ({ error: { message, type, code: 429 } }),
};

describe.each(['openai', 'anthropic', 'perplexity'] as const)('%s errors', (provider) => {
  const name = NAMES[provider];
  const askIt = (reply: Reply, opts = {}) => caught(ASK[provider](fakeFetch(reply).fetchImpl, KEY, 'best bakery in Brno', opts));

  it('401: the key was refused, in no words of the provider, which can quote the key', async () => {
    const err = await askIt(json(401, ERROR_BODY[provider]('authentication_error', `Incorrect API key provided: sk-test-************CDEF. (${KEY})`)));
    expect(err.message).toBe(`${name} refused the API key.`);
    expect(err).toMatchObject({ provider, status: 401, statusCode: 502, code: 'bad_gateway' });
    expect(err.message).not.toContain('CDEF');
  });

  it('403: the key was refused, and why, without the key', async () => {
    const err = await askIt(json(403, ERROR_BODY[provider]('permission_error', `The key ${KEY} may not use this model.`)));
    expect(err.message).toBe(`${name} refused the API key: The key [key] may not use this model.`);
  });

  it('429 with Retry-After: asked to slow down, and for how long', async () => {
    const err = await askIt(json(429, ERROR_BODY[provider]('rate_limit_error', 'Rate limit reached.'), { 'retry-after': '30' }));
    expect(err.message).toBe(`${name} asked to slow down: try again in 30 s.`);
    expect(err).toMatchObject({ status: 429, retryAfterSec: 30, reason: 'rate_limit_error' });
  });

  it('429 for money: the provider says what it is, and waiting is not suggested', async () => {
    const err = await askIt(json(429, ERROR_BODY[provider]('insufficient_quota', 'You exceeded your current quota, please check your plan and billing details.')));
    expect(err.message).toBe(`${name}: You exceeded your current quota, please check your plan and billing details.`);
    expect(err.retryAfterSec).toBeNull();
  });

  it("500: the provider's message, trimmed, and the key never", async () => {
    const err = await askIt(json(500, ERROR_BODY[provider]('api_error', `  Internal error\n while serving ${KEY}.  `)));
    expect(err.message).toBe(`${name}: Internal error while serving [key].`);
    expect(err.status).toBe(500);
    expect(err.message).not.toContain(KEY);
  });

  it('an answer that is not JSON: its status', async () => {
    const err = await askIt(new Response('<html>Bad gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } }));
    expect(err.message).toBe(`${name} answered HTTP 502.`);
  });

  it('no answer within the time: a timeout, which the panel answers 504', async () => {
    const err = await askIt(hanging, { timeoutMs: 30 });
    expect(err.message).toBe(`${name} did not answer within 30 ms.`);
    expect(err).toMatchObject({ provider, status: 0, reason: 'timeout', statusCode: 504, code: 'timeout' });
  });

  it('a fetch that does not listen to the signal times out all the same', async () => {
    const err = await askIt(() => new Promise<Response>(() => undefined), { timeoutMs: 30 });
    expect(err.reason).toBe('timeout');
  });

  it('a body that comes too slowly times out too', async () => {
    const slow = new Response(new ReadableStream({ start: () => undefined }), { status: 200 });
    const err = await askIt(slow, { timeoutMs: 30 });
    expect(err.reason).toBe('timeout');
  });

  it("no connection: fetch's reason, from its cause", async () => {
    const err = await askIt(() => Promise.reject(new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND api.provider.test') })));
    expect(err.message).toBe(`${name} could not be reached: fetch failed (getaddrinfo ENOTFOUND api.provider.test)`);
    expect(err).toMatchObject({ status: 0, reason: 'unreachable' });
  });
});

describe('Retry-After', () => {
  it("takes OpenAI's Retry-After-Ms, and a date", async () => {
    const ms = await caught(askOpenAI(fakeFetch(json(429, ERROR_BODY.openai('requests', 'Slow down.'), { 'retry-after-ms': '1500' })).fetchImpl, KEY, 'x'));
    expect(ms).toMatchObject({ retryAfterSec: 2, message: 'OpenAI asked to slow down: try again in 2 s.' });
    const date = new Date(Date.now() + 10 * 60_000).toUTCString();
    const later = await caught(askAnthropic(fakeFetch(json(429, ERROR_BODY.anthropic('rate_limit_error', 'Slow down.'), { 'retry-after': date })).fetchImpl, KEY, 'x'));
    expect(later.message).toMatch(/^Anthropic asked to slow down: try again in 1[01] min\.$/);
  });

  it("Anthropic's spend cap is about money, whatever its type says", async () => {
    const capped = {
      type: 'error',
      error: { type: 'rate_limit_error', message: 'You have reached your API usage limits.', details: { error_code: 'enforced_spend_limit_reached' } },
      request_id: 'req_018EeWyXxfu5pfWkrYcMdjWG',
    };
    const err = await caught(askAnthropic(fakeFetch(json(429, capped)).fetchImpl, KEY, 'x'));
    expect(err).toMatchObject({ message: 'Anthropic: You have reached your API usage limits.', reason: 'enforced_spend_limit_reached' });
  });
});

// ------------------------------------------------------------ ask, and the defaults

describe('ask', () => {
  it('sends each provider to its own API with its default model', async () => {
    const replies: Record<AiProvider, unknown> = {
      openai: OPENAI_ANSWER,
      anthropic: anthropicAnswer([...ANTHROPIC_SEARCH, ...ANTHROPIC_WRITING], 'end_turn', 1),
      perplexity: PERPLEXITY_ANSWER,
    };
    for (const provider of ['openai', 'anthropic', 'perplexity'] as const) {
      const { fetchImpl, calls } = fakeFetch(json(200, replies[provider]));
      const answer = await ask(provider, fetchImpl, KEY, 'best bakery in Brno');
      expect(answer.provider).toBe(provider);
      expect(calls[0]?.body.model).toBe(DEFAULT_MODELS[provider]);
      expect(answer.citations.length).toBeGreaterThan(0);
    }
  });

  it('a model of the caller’s choice', async () => {
    const { fetchImpl, calls } = fakeFetch(json(200, { ...PERPLEXITY_ANSWER, model: 'perplexity/hydra-1-flash' }));
    const answer = await ask('perplexity', fetchImpl, KEY, 'x', { model: 'perplexity/hydra-1-flash' });
    expect(calls[0]?.body.model).toBe('perplexity/hydra-1-flash');
    expect(answer.model).toBe('perplexity/hydra-1-flash');
  });

  it('has a model and prices for every provider', () => {
    for (const provider of ['openai', 'anthropic', 'perplexity'] as const) {
      expect(DEFAULT_MODELS[provider]).toBeTruthy();
      expect(PRICE_PER_SEARCH[provider]).toBeGreaterThan(0);
      expect(PRICE_HINT[provider]).toBeGreaterThanOrEqual(PRICE_PER_SEARCH[provider]);
      expect(PRICE_HINT[provider]).toBeLessThan(0.05);
    }
  });
});

// ------------------------------------------------------------ links, domains, the site's place

const answerOf = (citations: string[], sources: string[] = [], text = ''): AiAnswer => ({
  provider: 'openai',
  model: 'gpt-6-luna',
  text,
  citations: citations.map((url) => ({ url, title: null })),
  sources: sources.map((url) => ({ url, title: null })),
  searches: 1,
});

describe('answerUrlsSafe', () => {
  it('keeps http and https links only, without utm_, fragments or passwords, each once', () => {
    const safe = answerUrlsSafe({
      ...answerOf([]),
      citations: [
        { url: 'javascript:alert(document.cookie)', title: 'x' },
        { url: 'data:text/html,<script>alert(1)</script>', title: 'x' },
        { url: 'ftp://files.example/menu.pdf', title: 'x' },
        { url: 'not a url', title: 'x' },
        { url: 'https://www.bakery.example/menu?utm_source=chatgpt.com&lang=cs&utm_medium=x#prices', title: null },
        { url: 'https://www.bakery.example/menu?lang=cs', title: '  Menu\n Pekárna  ' },
        { url: 'http://user:secret@guide.test/brno', title: 'Guide' },
        { url: `https://guide.test/${'a'.repeat(2100)}`, title: 'Too long' },
      ],
    });
    expect(safe.citations).toEqual([
      { url: 'https://www.bakery.example/menu?lang=cs', title: 'Menu Pekárna' },
      { url: 'http://guide.test/brno', title: 'Guide' },
    ]);
  });

  it('keeps the encoding of the parameters it leaves', () => {
    const safe = answerUrlsSafe(answerOf(['https://guide.test/search?q=bakery%20brno&utm_source=openai&x=a+b']));
    expect(safe.citations[0]?.url).toBe('https://guide.test/search?q=bakery%20brno&x=a+b');
  });
});

describe('citedDomains', () => {
  it('registrable domains, in the order first cited: www., subdomains and co.uk', () => {
    const answer = answerOf([
      'https://www.bakery.example/',
      'https://guide.test/brno',
      'https://shop.bakery.example/bread',
      'https://www.example.co.uk/brno',
      'https://blog.example.co.uk/bakeries',
      'https://example.com/a',
      'https://www.example.com/b',
      'http://192.0.2.10/page',
    ]);
    expect(citedDomains(answer)).toEqual(['bakery.example', 'guide.test', 'example.co.uk', 'example.com', '192.0.2.10']);
  });

  // Private suffixes (two blogs on one shared host are two sites) go untested here: every one of
  // them is a real name, and fixtures in this public repository name none.
  it('any case, and the root dot, make no difference', () => {
    expect(registrableDomain('WWW.Example.COM.')).toBe('example.com');
    expect(registrableDomain('Shop.Bakery.EXAMPLE')).toBe('bakery.example');
  });
});

describe('mentionOf', () => {
  const site = { domains: ['bakery.example', 'www.bakery.example'], brand: 'Pekárna Example' };

  it('cited: its place among the cited sites, and the others', () => {
    const answer = answerOf(['https://guide.test/brno', 'https://reviews.test/a', 'https://guide.test/b', 'https://www.bakery.example/menu', 'https://example.com/']);
    expect(mentionOf(answer, site)).toEqual({ cited: true, rank: 3, inSources: true, inText: false, others: ['guide.test', 'reviews.test', 'example.com'] });
  });

  it('a subdomain of the site counts; its registrable domain does not make every name under it the site', () => {
    expect(mentionOf(answerOf(['https://shop.bakery.example/']), site).rank).toBe(1);
    const brno = { domains: ['brno.bakery.example'] };
    expect(mentionOf(answerOf(['https://praha.bakery.example/']), brno)).toMatchObject({ cited: false, rank: null, others: ['bakery.example'] });
    expect(mentionOf(answerOf(['https://guide.test/', 'https://www.brno.bakery.example/']), brno)).toMatchObject({ cited: true, rank: 2 });
  });

  it('in the sources only: searched for, not cited', () => {
    const answer = answerOf(['https://guide.test/brno'], ['https://guide.test/brno', 'https://www.bakery.example/']);
    expect(mentionOf(answer, site)).toEqual({ cited: false, rank: null, inSources: true, inText: false, others: ['guide.test'] });
  });

  it('named in the text: the brand, case and accents aside, as a whole word', () => {
    const named = (text: string, brand: string | null = site.brand) => mentionOf(answerOf([], [], text), { ...site, brand }).inText;
    expect(named('Try PEKARNA EXAMPLE on the square.')).toBe(true);
    expect(named("Pekárna  Example's sourdough is the best.")).toBe(true);
    expect(named('Try the bakery on the square.', 'Bake')).toBe(false);
    expect(named('Pekárna Examples abound.')).toBe(false);
    expect(named('A is for apple.', 'A')).toBe(false);
  });

  it('named in the text: a domain of the site, but not a longer name that starts with it', () => {
    const named = (text: string) => mentionOf(answerOf([], [], text), { domains: ['www.bakery.example'] }).inText;
    expect(named('See www.bakery.example for the menu.')).toBe(true);
    expect(named('Order at bakery.example.')).toBe(true);
    expect(named('Write to orders@bakery.example')).toBe(true);
    expect(named('See bakery.example.test instead.')).toBe(false);
    expect(named('See notbakery.example instead.')).toBe(false);
    expect(mentionOf(answerOf([], [], 'Visit café.example today.'), { domains: ['café.example'] }).inText).toBe(true);
  });

  it('none: not cited, not searched for, not named', () => {
    const answer = answerOf(['https://guide.test/brno', 'https://reviews.test/'], ['https://news.example/'], 'Sourdough Corner is the favourite.');
    expect(mentionOf(answer, site)).toEqual({ cited: false, rank: null, inSources: false, inText: false, others: ['guide.test', 'reviews.test'] });
  });

  it('lists at most ten others', () => {
    const answer = answerOf(Array.from({ length: 14 }, (_, i) => `https://site${i}.example/`));
    expect(mentionOf(answer, site).others).toEqual(Array.from({ length: 10 }, (_, i) => `site${i}.example`));
  });
});
