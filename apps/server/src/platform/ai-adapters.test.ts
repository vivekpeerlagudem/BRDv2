/**
 * AI provider drivers for the tool conversation (`converse`). No network: the OpenAI-compatible driver gets a fake
 * `fetch` with recorded responses, the Anthropic driver a fake client, and the mock runs as it does in development.
 */
import { describe, expect, it } from 'vitest';
import { aiPacing } from '../composition.ts';
import { AnthropicAiProvider, type AnthropicMessagesClient } from './anthropic.ts';
import { MockAiProvider } from './mock-ai.ts';
import { effortFor, type FetchLike, OpenAiCompatibleProvider, parseResetMs, simplifySchema, splitJsonObjects, toWireMessages } from './openai-compatible.ts';
import type { AiConverseRequest, AiMessage } from './ports.ts';

const KEY = 'test-key-not-real-0123456789';
const TOOLS = [
  {
    name: 'list_deals',
    description: 'Lists deals the user may see',
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      additionalProperties: false,
      required: ['status'],
      properties: {
        status: { type: 'string', enum: ['open', 'won', 'lost'] },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
        since: { anyOf: [{ type: 'string', format: 'date' }, { type: 'null' }] },
      },
    },
  },
];
const request = (over: Partial<AiConverseRequest> = {}): AiConverseRequest => ({
  requestId: '00000000-0000-4000-8000-000000000001',
  feature: 'copilot_chat',
  model: 'test-model',
  effort: 'low',
  maxTokens: 1000,
  timeoutMs: 5000,
  system: 'You are the CRM assistant.',
  tools: TOOLS,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'How many open deals?' }] }],
  userRef: 'u_1',
  ...over,
});
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const sseBody = (chunks: unknown[]) => new Response([...chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`), 'data: [DONE]\n\n'].join(''), { status: 200 });

describe('OpenAI-compatible driver', () => {
  it('reduces a tool schema to the subset every provider accepts', () => {
    expect(simplifySchema(TOOLS[0]?.inputSchema)).toEqual({
      type: 'object',
      required: ['status'],
      properties: {
        status: { type: 'string', enum: ['open', 'won', 'lost'] },
        limit: { type: 'integer', description: '(min 1, max 50)' },
        since: { type: 'string', nullable: true, description: '(format: date)' },
      },
    });
  });

  it('writes tool results as "tool" messages and echoes provider extras on tool calls', () => {
    const history: AiMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'Q' }] },
      {
        role: 'assistant',
        content: [
          { type: 'tool_call', id: 'c1', name: 'list_deals', input: { status: 'open' }, meta: { extra_content: { google: { thought_signature: 'sig' } } } },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', toolCallId: 'c1', name: 'list_deals', content: '{"count":3}' }] },
    ];
    expect(toWireMessages('SYS', history)).toEqual([
      { role: 'system', content: 'SYS' },
      { role: 'user', content: 'Q' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'c1',
            type: 'function',
            function: { name: 'list_deals', arguments: '{"status":"open"}' },
            extra_content: { google: { thought_signature: 'sig' } },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'c1', content: '{"count":3}' },
    ]);
  });

  it('accepts a fractional time limit (the loop computes it from performance.now())', async () => {
    const fetchFake: FetchLike = async () =>
      json({ model: 'm', choices: [{ finish_reason: 'stop', message: { content: 'OK' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
    const provider = new OpenAiCompatibleProvider({ baseUrl: 'https://llm.example/v1/', apiKey: KEY, fetch: fetchFake });
    await expect(provider.converse(request({ timeoutMs: 59_972.0259 }))).resolves.toMatchObject({ stopReason: 'end' });
  });

  it('sends the key only in the Authorization header and maps a tool-call answer', async () => {
    const seen: { url: string; headers: Record<string, string>; body: any }[] = [];
    const fetchFake: FetchLike = async (url, init) => {
      seen.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return json(
        {
          model: 'test-model-001',
          choices: [{ finish_reason: 'stop', message: { content: null, tool_calls: [{ function: { name: 'list_deals', arguments: '{"status":"open"}' } }] } }],
          usage: { prompt_tokens: 120, completion_tokens: 9, prompt_tokens_details: { cached_tokens: 100 } },
        },
        200,
        { 'x-request-id': 'req_1' },
      );
    };
    const provider = new OpenAiCompatibleProvider({ baseUrl: 'https://llm.example/v1/', apiKey: KEY, fetch: fetchFake });
    const result = await provider.converse(request());
    expect(seen[0]?.url).toBe('https://llm.example/v1/chat/completions');
    expect(seen[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.stringify(seen[0]?.body)).not.toContain(KEY);
    expect(seen[0]?.body.tools[0].function.parameters.additionalProperties).toBeUndefined();
    expect(result.stopReason).toBe('tool_calls'); // although the provider said "stop"
    expect(result.content).toHaveLength(1);
    expect(result.content[0]).toMatchObject({ type: 'tool_call', name: 'list_deals', input: { status: 'open' } });
    expect((result.content[0] as { id: string }).id).toMatch(/^call_/); // the provider sent no id
    expect(result).toMatchObject({ model: 'test-model-001', inputTokens: 20, cacheReadTokens: 100, outputTokens: 9, providerRequestId: 'req_1' });
  });

  it('splits parallel calls that the provider merged into one arguments string (Gemini)', async () => {
    const fetchFake: FetchLike = async () =>
      sseBody([
        {
          model: 'm',
          choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_g', function: { name: 'get_timeline', arguments: '{"ref":"C1"}{"ref":"D1"}' } }] } }],
        },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        { choices: [], usage: { prompt_tokens: 5, completion_tokens: 5 } },
      ]);
    const provider = new OpenAiCompatibleProvider({ baseUrl: 'https://llm.example/v1', apiKey: KEY, fetch: fetchFake });
    const result = await provider.converse(request({ onTextDelta: () => {} }));
    expect(result.content).toEqual([
      { type: 'tool_call', id: 'call_g_1', name: 'get_timeline', input: { ref: 'C1' } },
      { type: 'tool_call', id: 'call_g_2', name: 'get_timeline', input: { ref: 'D1' } },
    ]);
  });
  it('splits only real runs of objects: braces and quotes inside strings are kept', () => {
    expect(splitJsonObjects('{"q":"a}{b"}')).toBeNull();
    expect(splitJsonObjects('{"q":"say \\"hi\\" {x}"}{"q":"two"}')).toEqual(['{"q":"say \\"hi\\" {x}"}', '{"q":"two"}']);
    expect(splitJsonObjects('{"a":1} junk {"b":2}')).toBeNull();
    expect(splitJsonObjects('{"a":1}')).toBeNull();
  });

  it('streams text deltas and assembles tool-call fragments by index', async () => {
    const deltas: string[] = [];
    const fetchFake: FetchLike = async (_url, init) => {
      expect(JSON.parse(init.body).stream).toBe(true);
      return sseBody([
        { model: 'm', choices: [{ delta: { content: 'You have ' } }] },
        { choices: [{ delta: { content: '3 open deals.' } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_a', function: { name: 'list_deals', arguments: '{"sta' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'tus":"won"}' } }] }, finish_reason: 'tool_calls' }] },
        { choices: [], usage: { prompt_tokens: 50, completion_tokens: 12 } },
      ]);
    };
    const provider = new OpenAiCompatibleProvider({ baseUrl: 'https://llm.example/v1', apiKey: KEY, fetch: fetchFake });
    const result = await provider.converse(request({ onTextDelta: (t) => deltas.push(t) }));
    expect(deltas).toEqual(['You have ', '3 open deals.']);
    expect(result.content).toEqual([
      { type: 'text', text: 'You have 3 open deals.' },
      { type: 'tool_call', id: 'call_a', name: 'list_deals', input: { status: 'won' } },
    ]);
    expect(result).toMatchObject({ stopReason: 'tool_calls', inputTokens: 50, outputTokens: 12 });
  });

  it.each([
    [401, 'auth', false],
    [429, 'rate_limited', true],
    [500, 'server_error', true],
    [503, 'overloaded', true],
    [400, 'bad_request', false],
  ] as const)('maps HTTP %i to %s without leaking the key or the response body', async (status, kind, retryable) => {
    const provider = new OpenAiCompatibleProvider({
      baseUrl: 'https://llm.example/v1',
      apiKey: KEY,
      fetch: async () => json({ error: { message: `bad key ${KEY}` } }, status, { 'retry-after': '2' }),
    });
    const error = await provider.converse(request()).catch((e) => e);
    expect(error).toMatchObject({ name: 'AiProviderError', kind, retryable, status });
    expect(String(error.message)).not.toContain(KEY);
    if (kind === 'rate_limited') expect(error.retryAfterMs).toBe(2000);
  });

  it('reports a network failure and a missing configuration as provider errors', async () => {
    const down = new OpenAiCompatibleProvider({
      baseUrl: 'https://llm.example/v1',
      apiKey: KEY,
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
    });
    await expect(down.converse(request())).rejects.toMatchObject({ kind: 'network', retryable: true });
    const unset = new OpenAiCompatibleProvider({});
    expect(unset.status().configured).toBe(false);
    await expect(unset.converse(request())).rejects.toMatchObject({ kind: 'auth' });
  });

  describe('gpt-oss on Groq (recorded response shapes)', () => {
    const head = { id: 'chatcmpl-1', object: 'chat.completion.chunk', model: 'openai/gpt-oss-120b', x_groq: { id: 'req_1' } };
    const usage = { x_groq: { usage: { prompt_tokens: 2158, completion_tokens: 42 } }, usage: { prompt_tokens: 2158, completion_tokens: 42 } };
    const reasoning = (text: string, channel = 'analysis') => ({ ...head, choices: [{ index: 0, delta: { reasoning: text, channel } }] });

    it('never passes on the analysis channel; answers from the final channel when content is empty', async () => {
      const deltas: string[] = [];
      const provider = new OpenAiCompatibleProvider({
        baseUrl: 'https://api.groq.example/openai/v1',
        apiKey: KEY,
        fetch: async () =>
          sseBody([
            { ...head, choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] },
            reasoning('The user wants leads. SECRET-REASONING should never be shown.'),
            reasoning('Call Pepper Potts first: her lead is new.', 'final'),
            { ...head, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], ...usage },
          ]),
      });
      const result = await provider.converse(request({ onTextDelta: (t) => deltas.push(t) }));
      expect(result.content).toEqual([{ type: 'text', text: 'Call Pepper Potts first: her lead is new.' }]);
      expect(JSON.stringify(result) + deltas.join('')).not.toContain('SECRET-REASONING');
      expect(result).toMatchObject({ stopReason: 'end', inputTokens: 2158, outputTokens: 42 });
    });

    it('an error chunk inside the stream (tool_use_failed) is a retryable provider error, not an empty answer', async () => {
      const provider = new OpenAiCompatibleProvider({
        baseUrl: 'https://api.groq.example/openai/v1',
        apiKey: KEY,
        fetch: async () =>
          sseBody([
            reasoning('Thinking about which tool to call.'),
            { error: { message: 'Failed to call a function. Please adjust your prompt.', type: 'invalid_request_error', code: 'tool_use_failed' } },
          ]),
      });
      const error = await provider.converse(request({ onTextDelta: () => {} })).catch((e) => e);
      expect(error).toMatchObject({ name: 'AiProviderError', kind: 'server_error', retryable: true });
      expect(String(error.message)).toContain('tool_use_failed');
    });

    it('only private reasoning and no answer is a retryable provider error', async () => {
      const provider = new OpenAiCompatibleProvider({
        baseUrl: 'https://api.groq.example/openai/v1',
        apiKey: KEY,
        fetch: async () => sseBody([reasoning('Hmm.'), { ...head, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], ...usage }]),
      });
      await expect(provider.converse(request({ onTextDelta: () => {} }))).rejects.toMatchObject({ kind: 'server_error', retryable: true });
    });

    it('reads content given as an array of text parts (non-streaming)', async () => {
      const provider = new OpenAiCompatibleProvider({
        baseUrl: 'https://api.groq.example/openai/v1',
        apiKey: KEY,
        fetch: async () =>
          json({ model: 'm', choices: [{ finish_reason: 'stop', message: { content: [{ type: 'text', text: 'Hello' }], reasoning: 'private' } }], usage: {} }),
      });
      const result = await provider.converse(request());
      expect(result.content).toEqual([{ type: 'text', text: 'Hello' }]);
    });
  });

  it('reads the x-ratelimit reset format', () => {
    expect(parseResetMs('990ms')).toBe(990);
    expect(parseResetMs('7.66s')).toBeCloseTo(7660);
    expect(parseResetMs('1m26.4s')).toBeCloseTo(86_400);
    expect(parseResetMs('2h3m')).toBe(7_380_000);
    expect(parseResetMs(null)).toBeNaN();
  });

  describe('rate-limit pacing (x-ratelimit-* headers, e.g. Groq free tier)', () => {
    const ok = (headers: Record<string, string>) =>
      json({ model: 'm', choices: [{ finish_reason: 'stop', message: { content: 'OK' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }, 200, headers);
    const clock = () => {
      const c = { t: 1_000_000, slept: [] as number[] };
      return {
        c,
        now: () => c.t,
        sleep: async (ms: number) => {
          c.slept.push(ms);
          c.t += ms;
        },
      };
    };

    it('waits until the per-minute token budget has room, and not when it has', async () => {
      const { c, now, sleep } = clock();
      const replies = [
        ok({ 'x-ratelimit-limit-tokens': '8000', 'x-ratelimit-remaining-tokens': '100', 'x-ratelimit-remaining-requests': '990' }),
        ok({ 'x-ratelimit-limit-tokens': '8000', 'x-ratelimit-remaining-tokens': '7900', 'x-ratelimit-remaining-requests': '989' }),
        ok({}),
      ];
      const provider = new OpenAiCompatibleProvider({
        baseUrl: 'https://llm.example/v1',
        apiKey: KEY,
        fetch: async () => replies.shift() as Response,
        now,
        sleep,
      });
      await provider.converse(request({ timeoutMs: 60_000 }));
      expect(c.slept).toEqual([]); // nothing known yet
      await provider.converse(request({ timeoutMs: 60_000 }));
      expect(c.slept).toHaveLength(1); // 100 tokens left: waits for the budget to refill
      expect(c.slept[0]).toBeGreaterThan(250);
      expect(c.slept[0]).toBeLessThan(10_000);
      await provider.converse(request({ timeoutMs: 60_000 }));
      expect(c.slept).toHaveLength(1); // 7,900 left: no wait
    });

    it('pacing off (a paid key with large limits): never waits, even with an empty budget in the headers', async () => {
      const { c, now, sleep } = clock();
      const replies = [
        ok({
          'x-ratelimit-limit-tokens': '8000',
          'x-ratelimit-remaining-tokens': '0',
          'x-ratelimit-remaining-requests': '0',
          'x-ratelimit-reset-requests': '2h',
        }),
        ok({}),
      ];
      const provider = new OpenAiCompatibleProvider({
        baseUrl: 'https://api.openai.com/v1',
        apiKey: KEY,
        fetch: async () => replies.shift() as Response,
        now,
        sleep,
        pacing: false,
      });
      await provider.converse(request({ timeoutMs: 60_000 }));
      await provider.converse(request({ timeoutMs: 60_000 }));
      expect(c.slept).toEqual([]);
    });

    it('per provider: pacing is off for api.openai.com and on for free tiers (Groq, Gemini) unless AI_PACING says otherwise', () => {
      const cfg = (AI_BASE_URL: string, AI_FREE_TIER: 'true' | 'false' = 'false', AI_PACING: 'auto' | 'on' | 'off' = 'auto') => ({
        AI_BASE_URL,
        AI_FREE_TIER,
        AI_PACING,
      });
      expect(aiPacing(cfg('https://api.openai.com/v1'))).toBe(false);
      expect(aiPacing(cfg('https://api.groq.com/openai/v1'))).toBe(true);
      expect(aiPacing(cfg('https://generativelanguage.googleapis.com/v1beta/openai'))).toBe(true);
      expect(aiPacing(cfg('https://api.openai.com/v1', 'true'))).toBe(true);
      expect(aiPacing(cfg('https://api.groq.com/openai/v1', 'false', 'off'))).toBe(false);
      expect(aiPacing(cfg('https://api.openai.com/v1', 'false', 'on'))).toBe(true);
    });

    it('regression: an empty budget and a prompt bigger than the minute limit waits for the full minute and sends (never fails unsent)', async () => {
      const { c, now, sleep } = clock();
      const replies = [ok({ 'x-ratelimit-limit-tokens': '8000', 'x-ratelimit-remaining-tokens': '0', 'x-ratelimit-remaining-requests': '900' }), ok({})];
      let sent = 0;
      const provider = new OpenAiCompatibleProvider({
        baseUrl: 'https://llm.example/v1',
        apiKey: KEY,
        now,
        sleep,
        fetch: async () => {
          sent++;
          return replies.shift() ?? ok({});
        },
      });
      await provider.converse(request({ timeoutMs: 60_000 }));
      const big = 'x'.repeat(40_000); // about 11,000 estimated tokens: more than the 8,000-token minute
      await expect(provider.converse(request({ timeoutMs: 60_000, system: big }))).resolves.toMatchObject({ stopReason: 'end' });
      expect(sent).toBe(2);
      expect(c.slept).toEqual([60_000]); // waited for the budget, outside the call's 60 s timeout
    });

    it('with retryRateLimits, on 429 waits the time the provider asks, then retries; a long wait fails at once without retrying', async () => {
      const { c, now, sleep } = clock();
      let calls = 0;
      const provider = new OpenAiCompatibleProvider({
        baseUrl: 'https://llm.example/v1',
        apiKey: KEY,
        now,
        sleep,
        retryRateLimits: true,
        fetch: async () => (++calls === 1 ? json({}, 429, { 'retry-after': '7' }) : ok({})),
      });
      await expect(provider.converse(request({ timeoutMs: 60_000 }))).resolves.toMatchObject({ stopReason: 'end' });
      expect(calls).toBe(2);
      expect(c.slept).toEqual([7250]);

      let daily = 0;
      const exhausted = new OpenAiCompatibleProvider({
        baseUrl: 'https://llm.example/v1',
        apiKey: KEY,
        now,
        sleep,
        retryRateLimits: true,
        fetch: async () => {
          daily++;
          return json({}, 429, { 'retry-after': '3600' });
        },
      });
      await expect(exhausted.converse(request({ timeoutMs: 60_000 }))).rejects.toMatchObject({ kind: 'rate_limited' });
      expect(daily).toBe(1); // no retry loop
    });

    it('by default a 429 is returned at once with retry-after (the chat retries and tells the user), and pacing waits are reported', async () => {
      const { c, now, sleep } = clock();
      let calls = 0;
      const provider = new OpenAiCompatibleProvider({
        baseUrl: 'https://llm.example/v1',
        apiKey: KEY,
        now,
        sleep,
        fetch: async () =>
          ++calls === 1 ? json({}, 429, { 'retry-after': '7' }) : ok({ 'x-ratelimit-limit-tokens': '8000', 'x-ratelimit-remaining-tokens': '0' }),
      });
      await expect(provider.converse(request({ timeoutMs: 60_000 }))).rejects.toMatchObject({ kind: 'rate_limited', retryAfterMs: 7000 });
      expect(calls).toBe(1);
      expect(c.slept).toEqual([]);
      await provider.converse(request({ timeoutMs: 60_000 })); // learns: 0 tokens left this minute
      const waits: number[] = [];
      await provider.converse(request({ timeoutMs: 60_000, onWait: (ms) => waits.push(ms) }));
      expect(waits).toHaveLength(1);
      expect(c.slept).toEqual(waits);
    });

    it('fails fast when the request budget is used up until a reset far away', async () => {
      const { now, sleep } = clock();
      const replies = [
        ok({
          'x-ratelimit-limit-tokens': '8000',
          'x-ratelimit-remaining-tokens': '8000',
          'x-ratelimit-remaining-requests': '0',
          'x-ratelimit-reset-requests': '2h',
        }),
      ];
      let sent = 0;
      const provider = new OpenAiCompatibleProvider({
        baseUrl: 'https://llm.example/v1',
        apiKey: KEY,
        now,
        sleep,
        fetch: async () => {
          sent++;
          return replies.shift() ?? ok({});
        },
      });
      await provider.converse(request({ timeoutMs: 60_000 }));
      await expect(provider.converse(request({ timeoutMs: 60_000 }))).rejects.toMatchObject({ kind: 'rate_limited' });
      expect(sent).toBe(1);
    });
  });

  it('sends tool_choice "required" only when asked and tools are offered', async () => {
    const bodies: any[] = [];
    const provider = new OpenAiCompatibleProvider({
      baseUrl: 'https://llm.example/v1',
      apiKey: KEY,
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(init.body));
        return json({
          choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{ id: 'c', function: { name: 'list_deals', arguments: '{"status":"open"}' } }] } }],
        });
      },
    });
    await provider.converse(request({ toolChoice: 'required' }));
    await provider.converse(request());
    await provider.converse(request({ toolChoice: 'required', tools: [] })).catch(() => null);
    expect(bodies[0].tool_choice).toBe('required');
    expect(bodies[1].tool_choice).toBeUndefined();
    expect(bodies[2].tool_choice).toBeUndefined();
  });

  it('marks unparseable tool arguments instead of guessing', async () => {
    const provider = new OpenAiCompatibleProvider({
      baseUrl: 'https://llm.example/v1',
      apiKey: KEY,
      fetch: async () =>
        json({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{ id: 'x', function: { name: 'list_deals', arguments: '{"status":' } }] } }] }),
    });
    const result = await provider.converse(request());
    expect(result.content[0]).toMatchObject({ type: 'tool_call', input: { __invalid_json: '{"status":' } });
  });
});

describe('Anthropic driver: converse', () => {
  it('sends tools and messages in the Messages API shape and maps tool_use blocks', async () => {
    const bodies: any[] = [];
    const client = {
      messages: {
        create: async (body: any) => {
          bodies.push(body);
          return {
            model: 'claude-test',
            stop_reason: 'tool_use',
            content: [
              { type: 'text', text: 'Checking.' },
              { type: 'tool_use', id: 'toolu_1', name: 'list_deals', input: { status: 'open' } },
            ],
            usage: { input_tokens: 30, output_tokens: 8, cache_read_input_tokens: 400, cache_creation_input_tokens: 0 },
          };
        },
      },
    } as unknown as AnthropicMessagesClient;
    const history: AiMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'Q' }] },
      { role: 'assistant', content: [{ type: 'tool_call', id: 'toolu_0', name: 'list_deals', input: { status: 'won' } }] },
      { role: 'user', content: [{ type: 'tool_result', toolCallId: 'toolu_0', name: 'list_deals', content: '{"count":1}', isError: false }] },
    ];
    const result = await new AnthropicAiProvider({ client }).converse(request({ messages: history }));
    expect(bodies[0].tools[0]).toMatchObject({ name: 'list_deals', input_schema: { type: 'object' } });
    expect(bodies[0].tools.at(-1).cache_control).toEqual({ type: 'ephemeral' });
    expect(bodies[0].messages[1].content[0]).toEqual({ type: 'tool_use', id: 'toolu_0', name: 'list_deals', input: { status: 'won' } });
    expect(bodies[0].messages[2].content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'toolu_0', content: '{"count":1}' });
    expect(bodies[0].tool_choice).toBeUndefined(); // forced tool choice is rejected by current models
    expect(result.stopReason).toBe('tool_calls');
    expect(result.content).toEqual([
      { type: 'text', text: 'Checking.' },
      { type: 'tool_call', id: 'toolu_1', name: 'list_deals', input: { status: 'open' } },
    ]);
    expect(result).toMatchObject({ inputTokens: 30, outputTokens: 8, cacheReadTokens: 400 });
  });

  it('streams text through the SDK stream helper when a delta handler is given', async () => {
    const deltas: string[] = [];
    const final = { model: 'claude-test', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Three.' }], usage: { input_tokens: 5, output_tokens: 2 } };
    const client = {
      messages: {
        create: async () => final,
        stream: () => ({
          on(event: string, handler: (t: string) => void) {
            if (event === 'text') {
              handler('Thr');
              handler('ee.');
            }
            return this;
          },
          finalMessage: async () => final,
        }),
      },
    } as unknown as AnthropicMessagesClient;
    const result = await new AnthropicAiProvider({ client }).converse(request({ onTextDelta: (t) => deltas.push(t) }));
    expect(deltas).toEqual(['Thr', 'ee.']);
    expect(result).toMatchObject({ stopReason: 'end', content: [{ type: 'text', text: 'Three.' }] });
  });

  it('reports a refusal as a stop reason, not as content', async () => {
    const client = {
      messages: { create: async () => ({ model: 'c', stop_reason: 'refusal', content: [], usage: { input_tokens: 1, output_tokens: 0 } }) },
    } as unknown as AnthropicMessagesClient;
    expect((await new AnthropicAiProvider({ client }).converse(request())).stopReason).toBe('refusal');
  });
});

describe('Mock provider: converse', () => {
  it('plays scripted steps in order, then falls back to its own answer', async () => {
    const mock = new MockAiProvider();
    mock.enqueueConverse({ toolCalls: [{ name: 'list_deals', input: { status: 'open' } }] }, { text: 'You have 3 open deals.' });
    const first = await mock.converse(request());
    expect(first.stopReason).toBe('tool_calls');
    expect(first.content[0]).toMatchObject({ type: 'tool_call', name: 'list_deals', input: { status: 'open' } });
    const deltas: string[] = [];
    const second = await mock.converse(request({ onTextDelta: (t) => deltas.push(t) }));
    expect(second).toMatchObject({ stopReason: 'end', content: [{ type: 'text', text: 'You have 3 open deals.' }] });
    expect(deltas.join('')).toBe('You have 3 open deals.');
    expect(mock.converseCalls).toHaveLength(2);
    const third = await mock.converse(request({ tools: [] }));
    expect(third.stopReason).toBe('end');
    expect(third.content[0]?.type).toBe('text');
  });

  it('can be slowed down and can fail on demand', async () => {
    const mock = new MockAiProvider();
    mock.delayMs = 30;
    mock.enqueueConverse({ text: 'ok' });
    const started = performance.now();
    await mock.converse(request());
    expect(performance.now() - started).toBeGreaterThanOrEqual(25);
    mock.delayMs = 0;
    const { AiProviderError } = await import('./ports.ts');
    mock.enqueueConverse(new AiProviderError('overloaded', 'busy'));
    await expect(mock.converse(request())).rejects.toMatchObject({ kind: 'overloaded' });
  });
});

describe('reasoning effort per OpenAI model family', () => {
  it('sends "minimal" instead of "none" to the original GPT-5 family only', () => {
    expect(effortFor('gpt-5-nano', 'none')).toBe('minimal');
    expect(effortFor('gpt-5-mini-2025-08-07', 'none')).toBe('minimal');
    expect(effortFor('gpt-6-luna', 'none')).toBe('none');
    expect(effortFor('gpt-5.6-luna', 'none')).toBe('none');
    expect(effortFor('gpt-5-nano', 'low')).toBe('low');
  });
});
