/**
 * OpenAI-compatible driver for the AiProvider port (Chat Completions wire format over plain `fetch` — no SDK).
 * Works with any endpoint that speaks that format: OpenAI, Gemini's OpenAI endpoint, OpenRouter, Groq, Ollama.
 *  - The base URL and key come from configuration only; the key is sent in the Authorization header and is never
 *    logged, echoed or put into an error message.
 *  - Tool schemas are reduced to the JSON Schema subset every such provider accepts (see `simplifySchema`); the
 *    server validates tool input itself with Zod, so nothing is lost.
 *  - Streaming: text deltas are forwarded as they arrive; tool-call fragments are assembled by index.
 *  - Retries are OFF here: the caller owns retry policy so attempts are counted once.
 * Automated tests inject a fake `fetch`; no test makes a network call.
 */
import { randomUUID } from 'node:crypto';
import {
  type AiContentBlock,
  type AiConverseRequest,
  type AiConverseResult,
  type AiMessage,
  type AiProvider,
  AiProviderError,
  type AiProviderStatus,
  type AiRequest,
  type AiResult,
  type AiStopReason,
} from './ports.ts';

type Json = Record<string, unknown>;
export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<Response>;

const KEEP = new Set(['type', 'properties', 'required', 'items', 'enum', 'description', 'nullable']);
/**
 * Reduces a JSON Schema to the subset that OpenAI-compatible providers share. Drops `$schema`, `additionalProperties`,
 * `default`, formats, patterns and numeric/length limits; turns `anyOf: [X, null]` and `type: [X, "null"]` into a
 * nullable X; describes a dropped constraint in the description so the model still sees it.
 */
export function simplifySchema(schema: unknown): Json {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return { type: 'string' };
  const src = schema as Json;
  const variants = (src.anyOf ?? src.oneOf) as Json[] | undefined;
  if (Array.isArray(variants)) {
    const real = variants.filter((v) => v && (v as Json).type !== 'null');
    const out = simplifySchema(real[0] ?? { type: 'string' });
    if (real.length < variants.length) out.nullable = true;
    if (typeof src.description === 'string' && !out.description) out.description = src.description;
    return out;
  }
  const out: Json = {};
  for (const [key, value] of Object.entries(src)) {
    if (!KEEP.has(key)) continue;
    if (key === 'type' && Array.isArray(value)) {
      const real = value.filter((t) => t !== 'null');
      out.type = real[0] ?? 'string';
      if (real.length < value.length) out.nullable = true;
    } else if (key === 'properties' && value && typeof value === 'object') {
      out.properties = Object.fromEntries(Object.entries(value as Json).map(([k, v]) => [k, simplifySchema(v)]));
    } else if (key === 'items') out.items = simplifySchema(value);
    else out[key] = value;
  }
  if (src.const !== undefined && out.enum === undefined) out.enum = [src.const];
  if (out.type === undefined) out.type = out.properties ? 'object' : out.enum ? 'string' : 'string';
  const hints: string[] = [];
  if (typeof src.format === 'string') hints.push(`format: ${src.format}`);
  if (typeof src.maxLength === 'number') hints.push(`max ${src.maxLength} characters`);
  if (typeof src.minimum === 'number') hints.push(`min ${src.minimum}`);
  if (typeof src.maximum === 'number') hints.push(`max ${src.maximum}`);
  if (typeof src.maxItems === 'number') hints.push(`at most ${src.maxItems} items`);
  if (hints.length) out.description = [out.description, `(${hints.join(', ')})`].filter(Boolean).join(' ');
  return out;
}

/** Internal messages → Chat Completions messages. Opaque provider data on a tool call (`meta`) is echoed back unchanged. */
export function toWireMessages(system: string, messages: AiMessage[]): Json[] {
  const out: Json[] = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (m.role === 'assistant') {
      const text = m.content
        .filter((b): b is Extract<AiContentBlock, { type: 'text' }> => b.type === 'text')
        .map((b) => b.text)
        .join('');
      const calls = m.content.filter((b): b is Extract<AiContentBlock, { type: 'tool_call' }> => b.type === 'tool_call');
      const msg: Json = { role: 'assistant', content: text || null };
      if (calls.length)
        msg.tool_calls = calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.input) }, ...(c.meta ?? {}) }));
      out.push(msg);
      continue;
    }
    // A user turn: tool results first (each is its own "tool" message), then any text.
    for (const b of m.content) if (b.type === 'tool_result') out.push({ role: 'tool', tool_call_id: b.toolCallId, content: b.content });
    const text = m.content
      .filter((b): b is Extract<AiContentBlock, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    if (text) out.push({ role: 'user', content: text });
  }
  return out;
}

const STOP: Record<string, AiStopReason> = {
  stop: 'end',
  tool_calls: 'tool_calls',
  function_call: 'tool_calls',
  length: 'max_tokens',
  content_filter: 'refusal',
};

/**
 * OpenAI's newer models (gpt-5.4 and later, gpt-6) accept function tools on chat completions only with reasoning
 * effort "none"; the original GPT-5 family (gpt-5, gpt-5-mini, gpt-5-nano) has no "none" and takes "minimal" instead.
 */
export function effortFor(model: string, configured: string): string {
  return configured === 'none' && /^gpt-5(?:-mini|-nano)?(?:-\d{4}-\d{2}-\d{2})?$/.test(model) ? 'minimal' : configured;
}

const BACKSLASH = String.fromCharCode(92);
/**
 * Several JSON objects run together ('{"ref":"C1"}{"ref":"D1"}'): some OpenAI-compatible endpoints (Gemini's) merge
 * parallel calls to the same tool into one arguments string. Returns the objects' texts, or null when it is not that.
 */
export function splitJsonObjects(raw: string): string[] | null {
  const parts: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] as string;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === BACKSLASH) escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth < 0) return null;
      if (depth === 0) parts.push(raw.slice(start, i + 1));
    } else if (depth === 0 && ch.trim()) return null;
  }
  if (depth !== 0 || parts.length < 2) return null;
  return parts.every((p) => {
    try {
      const v = JSON.parse(p);
      return v && typeof v === 'object' && !Array.isArray(v);
    } catch {
      return false;
    }
  })
    ? parts
    : null;
}

function parseArgs(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    // Unparseable arguments are passed on as-is under a marker; the loop's Zod validation then rejects the call.
    return { __invalid_json: raw.slice(0, 500) };
  }
}

/** Text of a content given as an array of parts ([{type:'text', text}]); other part types are ignored. */
const partsText = (v: unknown): string =>
  Array.isArray(v) ? v.map((p) => (p && typeof p === 'object' && (p as Json).type === 'text' ? String((p as Json).text ?? '') : '')).join('') : '';

export function mapHttpError(status: number, retryAfter: string | null, requestId?: string): AiProviderError {
  const base = { status, ...(requestId ? { providerRequestId: requestId } : {}) };
  if (status === 401 || status === 403) return new AiProviderError('auth', 'The AI provider rejected the configured credential', base);
  if (status === 429) {
    const seconds = retryAfter ? Number(retryAfter) : Number.NaN;
    const wait = Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1000, 60_000) : undefined;
    return new AiProviderError('rate_limited', 'The AI provider is rate limiting requests', { ...base, ...(wait !== undefined ? { retryAfterMs: wait } : {}) });
  }
  if (status === 408) return new AiProviderError('timeout', 'The AI provider timed out', base);
  if (status === 529 || status === 503) return new AiProviderError('overloaded', 'The AI provider is overloaded', base);
  if (status >= 500) return new AiProviderError('server_error', 'The AI provider had an internal error', base);
  return new AiProviderError('bad_request', 'The AI provider rejected the request', base);
}

/** "1m26.4s", "990ms", "7.66s", "2h3m" → milliseconds (the x-ratelimit-reset-* header format). NaN when unreadable. */
export function parseResetMs(value: string | null): number {
  if (!value) return Number.NaN;
  if (/^\d+(\.\d+)?$/.test(value.trim())) return Number(value) * 1000;
  let ms = 0;
  let matched = false;
  for (const m of value.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)) {
    matched = true;
    const n = Number(m[1]);
    ms += m[2] === 'ms' ? n : m[2] === 's' ? n * 1000 : m[2] === 'm' ? n * 60_000 : n * 3_600_000;
  }
  return matched ? ms : Number.NaN;
}

/** What the provider's x-ratelimit-* headers last said for one model. */
interface Budget {
  tokenLimit: number;
  tokensLeft: number;
  tokensAt: number;
  requestsLeft: number;
  requestsResetAt: number;
}
/** Waiting longer than this for a per-minute budget is not done inside one call; the caller gets rate_limited. */
const MAX_PACE_WAIT_MS = 60_000;

interface Options {
  baseUrl?: string | undefined;
  apiKey?: string | undefined;
  /** Model used when a request names a model of another provider family (e.g. the claude-* defaults of older features). */
  defaultModel?: string | undefined;
  reasoningEffort?: string | undefined;
  fetch?: FetchLike;
  /** Test seams for the rate-limit pacing. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Retry an HTTP 429 inside the adapter (silently). Off by default: the Copilot chat retries itself and tells the user. */
  retryRateLimits?: boolean;
  /** Wait for the per-minute token budget from the x-ratelimit-* headers before sending (free tiers such as Groq or
   *  Gemini). Off for a paid key with large limits (api.openai.com): no artificial waits, a 429 is still handled. */
  pacing?: boolean;
}

export class OpenAiCompatibleProvider implements AiProvider {
  readonly name = 'openai';
  readonly simulated = false;
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly defaultModel: string | undefined;
  private readonly reasoningEffort: string | undefined;
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly budgets = new Map<string, Budget>();
  private readonly retryRateLimits: boolean;
  private readonly pacing: boolean;

  constructor(opts: Options) {
    this.baseUrl = (opts.baseUrl ?? '').replace(/\/+$/, '');
    this.apiKey = opts.apiKey;
    this.defaultModel = opts.defaultModel;
    this.reasoningEffort = opts.reasoningEffort;
    this.fetchImpl = opts.fetch ?? ((url, init) => fetch(url, init));
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = opts.now ?? (() => Date.now());
    this.retryRateLimits = opts.retryRateLimits ?? false;
    this.pacing = opts.pacing ?? true;
  }

  /** Remembers the x-ratelimit-* headers of a response (providers that do not send them are never paced). */
  private noteBudget(model: string, h: Headers): void {
    const limit = Number(h.get('x-ratelimit-limit-tokens'));
    const left = Number(h.get('x-ratelimit-remaining-tokens'));
    const reqLeft = Number(h.get('x-ratelimit-remaining-requests'));
    const reqReset = parseResetMs(h.get('x-ratelimit-reset-requests'));
    if (!Number.isFinite(limit) || !Number.isFinite(left) || limit <= 0) return;
    this.budgets.set(model, {
      tokenLimit: limit,
      tokensLeft: left,
      tokensAt: this.now(),
      requestsLeft: Number.isFinite(reqLeft) ? reqLeft : Number.POSITIVE_INFINITY,
      requestsResetAt: this.now() + (Number.isFinite(reqReset) ? reqReset : 0),
    });
  }

  /**
   * Milliseconds to wait before sending `estimate` tokens to `model` so the per-minute token budget is not exceeded.
   * The budget refills evenly over a minute (limit / 60 s). Throws rate_limited when the wait would be too long or
   * the request budget is used up (e.g. the daily request limit), instead of waiting or failing at the provider.
   */
  private paceMs(model: string, estimate: number): number {
    const b = this.pacing ? this.budgets.get(model) : undefined;
    if (!b) return 0;
    const now = this.now();
    if (b.requestsLeft <= 0 && b.requestsResetAt > now) {
      const wait = b.requestsResetAt - now;
      if (wait > MAX_PACE_WAIT_MS) throw new AiProviderError('rate_limited', 'The AI provider request limit is used up', { retryAfterMs: wait });
      return wait;
    }
    const refilled = Math.min(b.tokenLimit, b.tokensLeft + ((now - b.tokensAt) / 60_000) * b.tokenLimit);
    const need = Math.min(estimate, b.tokenLimit) - refilled;
    if (need <= 0) return 0;
    // A per-minute budget is always full again within a minute: wait for it (a large prompt waits for the whole minute).
    return Math.min(MAX_PACE_WAIT_MS, Math.ceil((need / b.tokenLimit) * 60_000) + 250);
  }

  status(): AiProviderStatus {
    const configured = Boolean(this.baseUrl && this.apiKey);
    let host = 'not set';
    try {
      host = new URL(this.baseUrl).host;
    } catch {}
    return {
      provider: this.name,
      simulated: false,
      configured,
      detail: configured ? `OpenAI-compatible endpoint ${host}; API key present (not verified — no test call is made)` : 'AI_BASE_URL or AI_API_KEY is not set',
    };
  }

  private model(requested: string): string {
    return /^claude-/.test(requested) && this.defaultModel ? this.defaultModel : requested;
  }

  /**
   * Sends one request. Rate limits (providers that send x-ratelimit-* headers, e.g. Groq's free tier): waits until
   * the per-minute token budget has room for this request, and on a 429 waits the time the provider asks for
   * (retry-after, at most 60 s) and tries again, at most twice — never a fast loop. A longer wait (a daily limit)
   * fails at once with rate_limited. Pacing waits do not count against the call's timeout (it starts after the wait);
   * the 429 retry waits together must fit in it.
   */
  private async post(body: Json, timeoutMs: number, outer?: AbortSignal, onWait?: (ms: number) => void): Promise<Response> {
    if (!this.baseUrl || !this.apiKey) throw new AiProviderError('auth', 'The AI provider is not configured');
    const model = String(body.model);
    const payload = JSON.stringify(body);
    const estimate = Math.ceil(payload.length / 3.5) + 200; // prompt tokens (rough) plus a small answer
    let retryWaited = 0;
    for (let attempt = 1; ; attempt++) {
      const pace = this.paceMs(model, estimate);
      if (pace > 0) {
        onWait?.(pace);
        await this.sleep(pace);
      }
      const timeout = AbortSignal.timeout(Math.max(1, Math.round(timeoutMs))); // must be a whole number of ms
      const signal = outer ? AbortSignal.any([timeout, outer]) : timeout;
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
          body: payload,
          signal,
        });
      } catch (error) {
        const name = (error as { name?: string } | null)?.name;
        if (name === 'TimeoutError' || name === 'AbortError') throw new AiProviderError('timeout', 'The AI provider did not answer in time');
        throw new AiProviderError('network', 'Could not reach the AI provider');
      }
      if (res.headers) this.noteBudget(model, res.headers);
      if (res.ok) return res;
      // The response body is NOT included: it can echo request content. Status and request id are enough to diagnose.
      try {
        await res.body?.cancel();
      } catch {}
      const retryAfter = res.headers?.get('retry-after') ?? null;
      const error = mapHttpError(res.status, retryAfter, res.headers?.get('x-request-id') ?? undefined);
      const seconds = retryAfter ? Number(retryAfter) : Number.NaN;
      // Retry a 429 only when the provider says how long to wait and it is a short (per-minute) wait.
      if (!this.retryRateLimits || res.status !== 429 || attempt >= 3 || !Number.isFinite(seconds) || seconds * 1000 > MAX_PACE_WAIT_MS) throw error;
      const ms = Math.ceil(seconds * 1000) + 250;
      if (retryWaited + ms > timeoutMs - 2_000) throw error;
      retryWaited += ms;
      await this.sleep(ms);
    }
  }

  private baseBody(model: string, maxTokens: number): Json {
    const body: Json = { model };
    // OpenAI's own API takes max_completion_tokens; the compatible endpoints take max_tokens.
    if (/api\.openai\.com/.test(this.baseUrl)) body.max_completion_tokens = maxTokens;
    else body.max_tokens = maxTokens;
    if (this.reasoningEffort) body.reasoning_effort = effortFor(model, this.reasoningEffort);
    return body;
  }

  async complete(req: AiRequest): Promise<AiResult> {
    const model = this.model(req.model);
    const res = await this.post(
      {
        ...this.baseBody(model, req.maxTokens),
        messages: [
          { role: 'system', content: `${req.system}\n\nReply with one JSON object that matches this JSON Schema exactly:\n${JSON.stringify(req.jsonSchema)}` },
          { role: 'user', content: req.user },
        ],
        response_format: { type: 'json_object' },
      },
      req.timeoutMs,
    );
    const requestId = res.headers.get('x-request-id') ?? undefined;
    const ids = requestId ? { providerRequestId: requestId } : {};
    let data: Json;
    try {
      data = (await res.json()) as Json;
    } catch {
      throw new AiProviderError('server_error', 'The AI provider returned an unreadable answer', ids);
    }
    const choice = ((data.choices as Json[] | undefined) ?? [])[0] ?? {};
    const finish = String(choice.finish_reason ?? 'stop');
    if (finish === 'content_filter') throw new AiProviderError('refused', 'The AI provider declined this request', ids);
    if (finish === 'length') throw new AiProviderError('truncated', 'The AI answer was cut off before it finished', ids);
    const usage = (data.usage ?? {}) as Json;
    const cached = Number(((usage.prompt_tokens_details ?? {}) as Json).cached_tokens ?? 0);
    return {
      text: String(((choice.message ?? {}) as Json).content ?? ''),
      model: String(data.model ?? model),
      inputTokens: Math.max(0, Number(usage.prompt_tokens ?? 0) - cached),
      outputTokens: Number(usage.completion_tokens ?? 0),
      cacheReadTokens: cached,
      cacheWriteTokens: 0,
      ...ids,
    };
  }

  async converse(req: AiConverseRequest): Promise<AiConverseResult> {
    const model = this.model(req.model);
    const stream = Boolean(req.onTextDelta);
    const body: Json = {
      ...this.baseBody(model, req.maxTokens),
      messages: toWireMessages(req.system, req.messages),
      ...(req.tools.length
        ? {
            tools: req.tools.map((t) => ({
              type: 'function',
              function: { name: t.name, description: t.description, parameters: simplifySchema(t.inputSchema) },
            })),
            ...(req.toolChoice === 'required' ? { tool_choice: 'required' } : {}),
          }
        : {}),
      ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
    };
    const res = await this.post(body, req.timeoutMs, req.signal, req.onWait);
    const requestId = res.headers.get('x-request-id') ?? undefined;
    const ids = requestId ? { providerRequestId: requestId } : {};

    let text = '';
    /** gpt-oss (Groq) streams its reasoning in delta.reasoning tagged with a channel. Only the "final" channel is answer
     *  text; "analysis" is private reasoning and is NEVER passed on. */
    let finalChannel = '';
    let streamError: string | null = null;
    let finish = 'stop';
    let servedModel = model;
    let usage: Json = {};
    const calls = new Map<number, { id: string; name: string; args: string; meta: Json }>();
    const takeCalls = (list: unknown) => {
      if (!Array.isArray(list)) return;
      list.forEach((raw, position) => {
        const c = raw as Json;
        const index = typeof c.index === 'number' ? c.index : position;
        const fn = (c.function ?? {}) as Json;
        const cur = calls.get(index) ?? { id: '', name: '', args: '', meta: {} };
        if (typeof c.id === 'string' && c.id) cur.id = c.id;
        if (typeof fn.name === 'string' && fn.name) cur.name = fn.name;
        if (typeof fn.arguments === 'string') cur.args += fn.arguments;
        // Provider-specific extras (e.g. Gemini thought signatures) must be sent back with the call: keep them opaque.
        for (const [k, v] of Object.entries(c)) if (!['index', 'id', 'type', 'function'].includes(k)) cur.meta[k] = v;
        calls.set(index, cur);
      });
    };

    if (!stream) {
      let data: Json;
      try {
        data = (await res.json()) as Json;
      } catch {
        throw new AiProviderError('server_error', 'The AI provider returned an unreadable answer', ids);
      }
      const choice = ((data.choices as Json[] | undefined) ?? [])[0] ?? {};
      const message = (choice.message ?? {}) as Json;
      text = typeof message.content === 'string' ? message.content : partsText(message.content);
      takeCalls(message.tool_calls);
      finish = String(choice.finish_reason ?? 'stop');
      servedModel = String(data.model ?? model);
      usage = (data.usage ?? {}) as Json;
    } else {
      if (!res.body) throw new AiProviderError('server_error', 'The AI provider returned no stream', ids);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const handle = (line: string) => {
        if (!line.startsWith('data:')) return;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') return;
        let chunk: Json;
        try {
          chunk = JSON.parse(payload) as Json;
        } catch {
          return;
        }
        // An error inside the stream (e.g. Groq "tool_use_failed" when the model wrote a malformed tool call).
        const inStreamError = (chunk.error ?? ((chunk.x_groq ?? {}) as Json).error) as Json | string | undefined;
        if (inStreamError) streamError = typeof inStreamError === 'string' ? 'error' : String(inStreamError.code ?? inStreamError.type ?? 'error');
        if (typeof chunk.model === 'string') servedModel = chunk.model;
        if (chunk.usage && typeof chunk.usage === 'object') usage = chunk.usage as Json;
        const choice = ((chunk.choices as Json[] | undefined) ?? [])[0];
        if (!choice) return;
        const delta = (choice.delta ?? {}) as Json;
        if (typeof delta.content === 'string' && delta.content) {
          text += delta.content;
          req.onTextDelta?.(delta.content);
        }
        if (delta.channel === 'final' && typeof delta.reasoning === 'string') finalChannel += delta.reasoning;
        takeCalls(delta.tool_calls);
        if (choice.finish_reason) finish = String(choice.finish_reason);
      };
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let nl = buffer.indexOf('\n');
          while (nl >= 0) {
            handle(buffer.slice(0, nl).trimEnd());
            buffer = buffer.slice(nl + 1);
            nl = buffer.indexOf('\n');
          }
        }
        if (buffer.trim()) handle(buffer.trim());
      } catch (error) {
        const name = (error as { name?: string } | null)?.name;
        if (name === 'TimeoutError' || name === 'AbortError') throw new AiProviderError('timeout', 'The AI provider did not answer in time', ids);
        throw new AiProviderError('network', 'The connection to the AI provider was lost', ids);
      }
    }

    const failedWith = streamError as string | null; // set inside the stream callback
    if (failedWith) throw new AiProviderError('server_error', `The AI provider stopped while answering (${failedWith.slice(0, 40)})`, ids);
    if (!text && finalChannel) {
      text = finalChannel;
      req.onTextDelta?.(finalChannel);
    }
    const content: AiContentBlock[] = [];
    if (text) content.push({ type: 'text', text });
    for (const [, c] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
      if (!c.name) continue;
      const id = c.id || `call_${randomUUID().slice(0, 12)}`;
      // Merged parallel calls ('{...}{...}') become one call each, so none is rejected as unreadable.
      const merged = splitJsonObjects(c.args);
      (merged ?? [c.args]).forEach((args, k) => {
        content.push({
          type: 'tool_call',
          id: merged ? `${id}_${k + 1}` : id,
          name: c.name,
          input: parseArgs(args),
          ...(Object.keys(c.meta).length ? { meta: c.meta } : {}),
        });
      });
    }
    const hasCalls = content.some((b) => b.type === 'tool_call');
    // Neither answer text nor a tool call (only private reasoning, or nothing): a provider fault, retried by the loop.
    if (!hasCalls && !text && finish !== 'length' && finish !== 'content_filter')
      throw new AiProviderError('server_error', 'The AI provider returned an empty answer', ids);
    const cached = Number(((usage.prompt_tokens_details ?? {}) as Json).cached_tokens ?? 0);
    return {
      content,
      // Some compatible providers report "stop" even when they return tool calls.
      stopReason: hasCalls ? 'tool_calls' : (STOP[finish] ?? 'end'),
      model: servedModel,
      inputTokens: Math.max(0, Number(usage.prompt_tokens ?? 0) - cached),
      outputTokens: Number(usage.completion_tokens ?? 0),
      cacheReadTokens: cached,
      cacheWriteTokens: 0,
      ...ids,
    };
  }
}
