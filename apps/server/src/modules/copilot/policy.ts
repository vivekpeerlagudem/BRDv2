/**
 * Policy engine — applied by the server to EVERY tool call the model proposes, before any handler runs:
 *   1. the tool exists and the user's role is offered it;
 *   2. the arguments pass strict validation (unknown keys are rejected);
 *   3. the per-run caps are not exceeded (tool calls, auto writes);
 *   4. taint: in a run that has read outside text, an auto write with free text becomes an approval card;
 *   5. tier routing: read → run · auto → run in a unit of work and record it with an Undo recipe ·
 *      approval → record a card for a person · draft → the existing "suggestion a person accepts" features.
 * The model's wording never decides any of this.
 */
import type { z } from 'zod';
import type { ActionStatus } from '../../db/schema-copilot.ts';
import { DomainError } from '../../platform/errors/domain-error.ts';
import { getTool, renderToolOutput, type ToolDef, type ToolEnv } from './tools.ts';

export const CAPS = {
  maxSteps: 8,
  maxToolCalls: 12,
  maxSeconds: 60,
  /** With AI_FREE_TIER=true: a question may wait for the provider's next per-minute token window. */
  maxSecondsFreeTier: 180,
  /** HTTP 429 with a short wait: the chat retries (status "AI is busy, retrying in N s"), at most this often per question. */
  busyRetries: 2,
  busyRetryMaxMs: 20_000,
  maxAutoWritesChat: 5,
  maxAutoWritesBackground: 20,
  maxInputTokens: 250_000,
  maxCostMicroUsd: 500_000,
};

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}
export interface ActionEvent {
  id: string;
  tool: string;
  tier: 'auto' | 'approval' | 'draft';
  status: ActionStatus;
  summary: string;
  target: { type: string; id: string } | null;
  undoable: boolean;
  /** The change was read back from the database after it ran (only verified changes are reported as done). */
  verified: boolean;
  /** Where the result can be opened in the CRM (the record, the draft, the proposal). */
  href: string | null;
}
export interface ToolExecution {
  content: string;
  isError: boolean;
  /** Outcome for logs and events: ids and codes only. */
  outcome: 'ok' | 'unknown_tool' | 'invalid_input' | 'limit' | 'not_found' | 'refused' | 'failed' | 'ambiguous' | 'no_match';
  tier: ToolDef['tier'] | null;
  action?: ActionEvent;
  /** The record name matched several records (choose one) or none (did you mean): shown to the user as buttons. */
  choices?: RecordChoices;
  /** The arguments after normalisation (record names resolved to aliases): which records the call was about. */
  input?: Record<string, unknown>;
}
export interface RecordChoices {
  kind: 'ambiguous' | 'not_found';
  query: string;
  options: { ref: string; type: string; name: string; detail: string | null }[];
}
/** Write tiers are handled by the action ledger (actions.ts registers itself here, so this file stays free of writes). */
export type WriteHandler = (env: ToolEnv, tool: ToolDef, input: Record<string, unknown>) => Promise<{ content: string; action: ActionEvent }>;
let writeHandler: WriteHandler | null = null;
export function setWriteHandler(handler: WriteHandler): void {
  writeHandler = handler;
}

import { normalizeToolInput } from './input-normalize.ts';

const err = (code: string, extra: Record<string, unknown> = {}) => JSON.stringify({ error: code, ...extra });

/**
 * The resolver's answers about a record name (resolver.ts): several matches → the user chooses; no match → the closest
 * names. Neither is "I can't see that record" (that is only for a record permission hides, which stays not_found).
 */
function recordChoices(error: unknown, tool: ToolDef): ToolExecution | null {
  if (!(error instanceof DomainError) || (error.code !== 'RECORD_AMBIGUOUS' && error.code !== 'RECORD_NOT_FOUND')) return null;
  const meta = (error.meta ?? {}) as { query?: string; options?: RecordChoices['options']; didYouMean?: RecordChoices['options'] };
  const query = meta.query ?? '';
  if (error.code === 'RECORD_AMBIGUOUS') {
    const options = meta.options ?? [];
    return {
      content: err('ambiguous', {
        query,
        options,
        note: 'Several records match. Do not pick one and do not act: ask the user ONE short question naming these options (the screen shows them as buttons).',
      }),
      isError: true,
      outcome: 'ambiguous',
      tier: tool.tier,
      choices: { kind: 'ambiguous', query, options },
    };
  }
  const options = meta.didYouMean ?? [];
  return {
    content: err('no_match', {
      query,
      didYouMean: options,
      note: options.length
        ? `Nothing is named "${query}". Do not act. Tell the user you could not find it and ask "Did you mean …?" with these names (shown as buttons).`
        : `Nothing is named "${query}" among the records the user can see. Do not act; say you could not find it and ask for the exact name.`,
    }),
    isError: true,
    outcome: 'no_match',
    tier: tool.tier,
    ...(options.length ? { choices: { kind: 'not_found' as const, query, options } } : {}),
  };
}

export async function executeTool(env: ToolEnv, call: ToolCall): Promise<ToolExecution> {
  const tool = getTool(call.name);
  // Unknown tool, or one this role is not offered: the same answer, so tool names cannot be probed.
  if (!tool?.roles.includes(env.actor.role) || (tool.systemOnly && !env.turn.systemCaller))
    return { content: err('unknown_tool'), isError: true, outcome: 'unknown_tool', tier: null };
  if (env.turn.toolCalls >= CAPS.maxToolCalls)
    return { content: err('tool_limit_reached', { note: 'Answer now with what you already have.' }), isError: true, outcome: 'limit', tier: tool.tier };
  env.turn.toolCalls++;
  // Robust to how models call tools: empty keys dropped, natural dates, names for owners and records, clamped limits,
  // case-insensitive enum values (input-normalize.ts). Unknown keys and wrong values are still rejected, with a short
  // actionable message that names the allowed arguments.
  let input: unknown;
  try {
    input = await normalizeToolInput(env, tool, call.input);
  } catch (error) {
    const named = recordChoices(error, tool);
    if (named) return named;
    if (error instanceof DomainError && (error.status === 404 || error.status === 403))
      return { content: err('not_found', { note: 'The user cannot see this, or it does not exist.' }), isError: true, outcome: 'not_found', tier: tool.tier };
    throw error;
  }
  const parsed = (tool.input as z.ZodObject).strict().safeParse(input);
  if (!parsed.success) {
    const allowed = Object.keys((tool.input as z.ZodObject).shape);
    const issues = parsed.error.issues.slice(0, 4).map((i) => `${i.path.join('.') || '(input)'}: ${i.message}`);
    return {
      content: err('invalid_input', {
        issues,
        allowedArguments: allowed,
        note: allowed.length ? 'Call again with only these arguments.' : 'This tool takes no arguments: call it with {}.',
      }),
      isError: true,
      outcome: 'invalid_input',
      tier: tool.tier,
    };
  }
  try {
    if (tool.tier === 'read') {
      const out = await tool.run(env, parsed.data);
      return { content: renderToolOutput(env, out).content, isError: false, outcome: 'ok', tier: 'read', input: parsed.data as Record<string, unknown> };
    }
    if (!writeHandler) return { content: err('unknown_tool'), isError: true, outcome: 'unknown_tool', tier: tool.tier };
    const { content, action } = await writeHandler(env, tool, parsed.data as Record<string, unknown>);
    return { content, isError: false, outcome: 'ok', tier: tool.tier, action, input: parsed.data as Record<string, unknown> };
  } catch (error) {
    const named = recordChoices(error, tool);
    if (named) return named;
    if (error instanceof DomainError) {
      // Not found and not allowed look identical to the model: it must not learn that a hidden record exists.
      if (error.status === 404 || error.status === 403)
        return { content: err('not_found', { note: 'The user cannot see this, or it does not exist.' }), isError: true, outcome: 'not_found', tier: tool.tier };
      if (error.code === 'COPILOT_LIMIT') return { content: err('limit_reached', { note: error.message }), isError: true, outcome: 'limit', tier: tool.tier };
      return { content: err('refused', { code: error.code, note: error.message }), isError: true, outcome: 'refused', tier: tool.tier };
    }
    env.ctx.logger.warn({ runId: env.turn.runId, tool: tool.name, tier: tool.tier, outcome: 'failed' }, 'copilot tool failed');
    return { content: err('tool_failed'), isError: true, outcome: 'failed', tier: tool.tier };
  }
}
