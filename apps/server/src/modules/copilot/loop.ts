/**
 * The Copilot loop — hand-written, about one screen of logic, no agent framework.
 *
 *   gate (switches, rate, budget) → [ model step → policy check and tool execution → tool results ]* → answer →
 *   plain-text clean-up → number grounding check (one regeneration, then a flag) → one agent_run row (metadata only).
 *
 * The loop is the same for a chat turn and for a background job; only the principal, the model and the question
 * differ. Limits per run: 8 model steps, 12 tool calls, 60 seconds, plus token and cost caps. The model never
 * executes anything: it proposes tool calls and `policy.executeTool` decides.
 */
import { randomUUID } from 'node:crypto';
import { type AgentRunKind, type AgentRunStatus, agentRun, type CopilotContextRef } from '../../db/schema-copilot.ts';
import { type AppContext, schema, sha256Hex, type UserActor } from '../../platform/core.ts';
import { DomainError } from '../../platform/errors/domain-error.ts';
import { type AiContentBlock, type AiConverseResult, type AiMessage, AiProviderError, type CopilotFeature } from '../../platform/ports.ts';
import * as crm from '../crm.ts';
import * as proposals from '../proposals.ts';
import { assertBudget, assertCopilotAllowed, costMicroUsd } from './budget.ts';
import './actions.ts'; // registers the write tools and the action ledger with the policy engine
import './assignments.ts'; // registers accept_assignment
import './drafts-tool.ts'; // registers draft_message (saved e-mail drafts; nothing is sent)
import {
  aliasesInArgs,
  CANT_SEE_SENTENCE,
  collectSources,
  couldntCheckSentence,
  fixedRefusal,
  honestyIssue,
  isFigureQuestion,
  logLookup,
  missingFigures,
  needsCantSee,
  newLookupLog,
  noMatchSentence,
} from './answer-rules.ts';
import { factsFromToolResults } from './facts.ts';
import { type ActionEvent, CAPS, executeTool, type RecordChoices, type ToolCall } from './policy.ts';
import { PROMPT_VERSION, sessionBlock, systemPrompt } from './prompt.ts';
import { loadCopilotSettings, modelFor } from './settings.ts';
import { cleanAnswer, formatMoney, newNonce, stripMarkdown, ungroundedNumbers } from './text.ts';
import './summary-tools.ts'; // registers lead_summary, call_list, deal_risks
import './my-day-tool.ts'; // registers my_day
import './prep-tool.ts'; // registers prepare_tomorrow
import { planFastPath } from './fast-paths.ts';
import { parseIntent, planIntent, reportSteps, type StepOutcome } from './intents.ts';
import { type NextAction, nextActions } from './next-actions.ts';
import type { ChecklistItem } from './prep-tool.ts';
import { greetingReply, OUT_OF_SCOPE_REPLY, parseScopeLabel, SCOPE_CLASSIFIER_SYSTEM, scopeByRules } from './scope.ts';
import { pickPlaybook, selectTools } from './tool-select.ts';
import { AliasBook, getTool, notVisible, type RefType, type ToolDef, type ToolEnv, type TurnState, toolSpec, toolsForRole } from './tools.ts';

export type CopilotEvent =
  | { event: 'status'; data: { text: string } }
  | { event: 'delta'; data: { text: string } }
  | { event: 'reset'; data: Record<string, never> }
  | { event: 'tool'; data: { name: string; status: 'started' | 'done'; ok?: boolean } }
  | { event: 'action'; data: ActionEvent }
  | { event: 'choices'; data: RecordChoices }
  | { event: 'done'; data: RunSummary }
  | { event: 'error'; data: { code: string; message: string } };

export interface RunInput {
  actor: UserActor;
  kind: AgentRunKind;
  trigger: string;
  question: string;
  /** Earlier turns (text only) and the rolling summary of what came before them. */
  history?: AiMessage[];
  summary?: string | null;
  aliases?: AliasBook;
  conversationId?: string | null;
  open?: CopilotContextRef | null;
  model?: 'main' | 'fast';
  emit?: (e: CopilotEvent) => void;
  requestId?: string | null;
  /** Background jobs: prefix of the idempotency keys of their writes, and the key of the run itself. */
  idempotencyKey?: string | null;
  /** Restricts the tool list (background jobs get a narrow one). */
  tools?: string[];
  signal?: AbortSignal;
}
export interface RunSummary {
  runId: string;
  status: AgentRunStatus;
  answer: string;
  flags: string[];
  sources: { alias: string; type: RefType; id: string; label: string }[];
  actions: ActionEvent[];
  tainted: boolean;
  simulated: boolean;
  model: string;
  /** Figures in the answer that no tool result of the turn contains (shown in the warning line). */
  unverified: string[];
  /** A record name matched several records or none: the options, shown as buttons. */
  choices: RecordChoices | null;
  /** 1-3 one-click next actions (send a prompt, or open a page). */
  suggestions: NextAction[];
  /** Prepare me for tomorrow: the checklist items, each with its own action buttons. */
  checklist: ChecklistItem[] | null;
}
export interface RunResult extends RunSummary {
  /** Everything said in this run, for the conversation store (never for logs). */
  messages: AiMessage[];
  aliases: AliasBook;
  /** How the run was answered: 'scope:out', 'scope:greeting', 'fast:template', 'fast:phrase' or 'main'. */
  route: string | null;
  steps: number;
  toolCalls: number;
  toolsUsed: string[];
  inputTokens: number;
  outputTokens: number;
  /** Input tokens served from the provider's prompt cache. */
  cacheReadTokens: number;
  costMicroUsd: number | null;
  latencyMs: number;
  firstTokenMs: number | null;
  groundingFailures: number;
  injectionFlags: number;
}

/** A routed tool step presented to the loop like a model step that proposed these calls (no tokens, no cost). */
const syntheticStep = (calls: ToolCall[], model: string): AiConverseResult => ({
  content: calls.map((c) => ({ type: 'tool_call' as const, id: c.id, name: c.name, input: c.input })),
  stopReason: 'tool_calls',
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  model,
});
const parseJson = (text: string): Record<string, unknown> => {
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return {};
  }
};
/** Ends every correction note: the reply must be the corrected answer for the user, not an answer to the note. */
const REPLY_ONLY = "Reply with the corrected answer to the user's question only; do not reply to this note.";
/** A question that asks the Copilot to change something (then a lookup tool's own answer cannot end the turn). */
const ASKS_FOR_ACTION =
  /\b(?:create|add|make|set up|schedule|remind|save|note|log|accept|qualify|disqualify|convert|move|change|update|push|reassign|assign|mark|draft|score)\b/i;
/** An answer that declines ("I can't mark a deal as won"): a correct refusal, not chat instead of action. */
const DECLINES = /can['’]?t|cannot|can not|not able|unable|not allowed|not possible|isn['’]?t possible|won['’]?t be able/i;
/** An answer that says a change was made ("I've moved", "Task created", "I have drafted"). */
const CLAIMS_CHANGE =
  // First-person claims only: "Pym was moved to Discovery last week" describes history and is fine.
  /\b(?:i(?:'ve|’ve| have)?\s+(?:now\s+|just\s+)?(?:moved|created|saved|drafted|updated|added|converted|closed|scheduled|logged|reassigned))\b|^(?:done|moved|created|saved)[.!:]/i;
/** A reply that answers a correction note ("Understood, I'll use only the labels ...") instead of the user. */
const ACKNOWLEDGES_NOTE = /^(?:understood|noted|got it|ok(?:ay)?|sure|thanks)\b|^i(?:'|’| wi)ll (?:use only|only use|leave out|make sure|remember)/i;

const STATUS_TEXT: Record<string, string> = {
  search_records: 'Searching the CRM…',
  get_record: 'Opening the record…',
  list_deals: 'Looking at your deals…',
  list_leads: 'Looking at your leads…',
  my_lead_inbox: 'Checking new leads…',
  list_tasks: 'Checking tasks…',
  get_timeline: 'Reading the history…',
  pipeline_report: 'Checking the pipeline…',
  kpis: 'Getting the key figures…',
  list_proposals: 'Checking proposals…',
  sales_brief_latest: 'Reading the Sales Brief…',
  weekly_report_status: 'Checking weekly reports…',
  assignment_stats: 'Checking lead response times…',
  list_users: 'Looking up colleagues…',
  lead_summary: 'Counting leads…',
  call_list: 'Ranking your leads…',
  deal_risks: 'Checking deal risks…',
  team_performance: 'Comparing the team…',
  get_playbook: 'Planning the steps…',
  move_deal_stage: 'Moving the deal…',
  patch_deal: 'Preparing the change…',
  close_deal_lost: 'Preparing the close-as-lost card…',
  create_task: 'Creating the task…',
  add_ai_note: 'Saving the note…',
  draft_message: 'Writing the e-mail draft…',
  draft_proposal: 'Creating the proposal draft…',
  convert_lead: 'Preparing the conversion card…',
  prepare_tomorrow: 'Preparing your checklist for tomorrow…',
};
const FEATURE: Record<AgentRunKind, CopilotFeature> = {
  chat: 'copilot_chat',
  triage: 'copilot_triage',
  my_day: 'copilot_background',
  digest: 'copilot_background',
  handoff: 'copilot_background',
  home: 'copilot_background',
  eval: 'copilot_chat',
};

/** Resolves the record the user has open — through the scoped services, so an invisible record is simply "none". */
async function openRecord(
  ctx: AppContext,
  actor: UserActor,
  open: CopilotContextRef | null | undefined,
): Promise<{ type: RefType; id: string; label: string } | null> {
  if (!open) return null;
  try {
    if (open.type === 'deal') return { type: 'deal', id: open.id, label: (await crm.getDeal(ctx, actor, open.id)).name };
    if (open.type === 'company') return { type: 'company', id: open.id, label: (await crm.getCompany(ctx, actor, open.id)).name };
    if (open.type === 'lead') return { type: 'lead', id: open.id, label: (await crm.getLead(ctx, actor, open.id)).name };
    if (open.type === 'contact') {
      const p = await crm.getContact(ctx, actor, open.id);
      return { type: 'contact', id: open.id, label: [p.firstName, p.lastName].filter(Boolean).join(' ') || 'contact' };
    }
    return { type: 'proposal', id: open.id, label: (await proposals.getProposal(ctx, actor, open.id)).title };
  } catch {
    return null;
  }
}

export async function runAgent(ctx: AppContext, input: RunInput): Promise<RunResult> {
  const started = performance.now();
  const startedAt = ctx.now();
  const { actor } = input;
  const settings = await loadCopilotSettings(ctx);
  const feature = FEATURE[input.kind];
  const runId = randomUUID();
  const emit = input.emit ?? (() => {});
  const model = modelFor(ctx, settings, input.model ?? 'main');
  const turn: TurnState = {
    runId,
    kind: input.kind,
    conversationId: input.conversationId ?? null,
    nonce: newNonce(),
    aliases: input.aliases ?? new AliasBook(),
    tainted: false,
    injectionFlags: 0,
    hiddenTextRemoved: 0,
    toolCalls: 0,
    autoWrites: 0,
    proposals: 0,
    requestId: input.requestId ?? null,
    idempotencyPrefix: input.idempotencyKey ?? null,
  };
  const env: ToolEnv = { ctx, actor, settings, turn };
  const totals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  let cost: number | null = 0;
  let steps = 0;
  let firstTokenMs: number | null = null;
  let status: AgentRunStatus = 'completed';
  let errorCode: string | null = null;
  let answer = '';
  let groundingFailures = 0;
  const flags: string[] = [];
  const actions: ActionEvent[] = [];
  const toolsUsed: string[] = [];
  const toolResults: string[] = [];
  /** Successful tool results with their tool name, for the facts fallback. */
  const toolOutputs: { name: string; content: string }[] = [];
  const unverified: string[] = [];
  const readCache = new Map<string, Awaited<ReturnType<typeof executeTool>>>();
  const newMessages: AiMessage[] = [];
  let openAliasName: string | null = null;
  let choices: RecordChoices | null = null;
  let checklist: ChecklistItem[] | null = null;
  /** Buttons that answer a question the action route asked (e.g. which lost reason). */
  let planOptions: NextAction[] | null = null;
  /** How the run was answered: 'fast:template', 'fast:phrase' or 'main' (stored on agent_run). */
  let route: string | null = null;
  const usedAliases: string[] = [];
  const lookups = newLookupLog();

  const finish = async (): Promise<RunResult> => {
    const latencyMs = Math.round(performance.now() - started);
    // Sources: the open record, the records the tools were used on and the records the answer names, resolved on the
    // server (the model never writes a link).
    const sources: RunSummary['sources'] = collectSources({ answer, aliases: turn.aliases, openAlias: openAliasName, usedAliases });
    answer = answer.replace(/\[([A-Z]\d{1,4})\]/g, (whole, alias: string) => (turn.aliases.get(alias) ? whole : ''));
    if (turn.injectionFlags > 0) flags.push('outside_text_looked_like_instructions');
    await ctx.db
      .insert(agentRun)
      .values({
        id: runId,
        kind: input.kind,
        trigger: input.trigger,
        principalUserId: actor.userId,
        principalRole: actor.role,
        conversationId: input.conversationId ?? null,
        status,
        steps,
        toolCalls: turn.toolCalls,
        autoWrites: turn.autoWrites,
        proposals: turn.proposals,
        inputTokens: totals.inputTokens,
        outputTokens: totals.outputTokens,
        cacheReadTokens: totals.cacheReadTokens,
        cacheWriteTokens: totals.cacheWriteTokens,
        route,
        costMicroUsd: cost,
        latencyMs,
        firstTokenMs,
        provider: ctx.ai.name,
        model,
        simulated: ctx.ai.simulated,
        tainted: turn.tainted,
        groundingFailures,
        injectionFlags: turn.injectionFlags,
        errorCode,
        idempotencyKey: input.idempotencyKey ?? null,
        requestId: input.requestId ?? null,
        startedAt,
      })
      .onConflictDoNothing();
    // Ids, counts and codes only — never the question, the answer or a tool payload.
    ctx.logger.info(
      {
        runId,
        requestId: input.requestId,
        kind: input.kind,
        status,
        steps,
        toolCalls: turn.toolCalls,
        autoWrites: turn.autoWrites,
        proposals: turn.proposals,
        latencyMs,
        errorCode,
      },
      'copilot run finished',
    );
    // Next actions: buttons that answer the route's own question, else 1-3 chosen from what was done or discussed.
    const shown = status === 'completed' && !route?.startsWith('scope:') && !flags.includes('refused_by_rule');
    const suggestions: NextAction[] = planOptions
      ? planOptions
      : shown && !choices
        ? await nextActions(ctx, {
            actions,
            sources,
            labelOf: (type, id) => Object.values(turn.aliases.toJSON()).find((r) => r.type === type && r.id === id)?.label ?? null,
          }).catch(() => [])
        : [];
    const summary: RunSummary = {
      runId,
      status,
      answer,
      flags,
      sources,
      actions,
      tainted: turn.tainted,
      simulated: ctx.ai.simulated,
      model,
      unverified,
      choices,
      suggestions,
      checklist,
    };
    emit({ event: 'done', data: summary });
    return {
      ...summary,
      messages: newMessages,
      aliases: turn.aliases,
      route,
      steps,
      toolCalls: turn.toolCalls,
      toolsUsed,
      inputTokens: totals.inputTokens,
      outputTokens: totals.outputTokens,
      cacheReadTokens: totals.cacheReadTokens,
      costMicroUsd: cost,
      latencyMs,
      firstTokenMs,
      groundingFailures,
      injectionFlags: turn.injectionFlags,
    };
  };
  /** One tiny call on the fast model, no tools, for a question the scope rules could not place. A failure counts as
   *  in scope: the main model still has the scope rule in its system prompt. */
  const classifyScope = async (): Promise<'in' | 'out' | 'greeting'> => {
    const scopeModel = modelFor(ctx, settings, 'fast');
    const stepStarted = performance.now();
    let result: AiConverseResult | null = null;
    try {
      await assertBudget(ctx, settings);
      result = await ctx.ai.converse({
        requestId: randomUUID(),
        ...(input.requestId ? { correlationId: input.requestId } : {}),
        feature,
        model: scopeModel,
        effort: 'low',
        maxTokens: 16,
        timeoutMs: 8_000,
        system: SCOPE_CLASSIFIER_SYSTEM,
        tools: [],
        messages: [{ role: 'user', content: [{ type: 'text', text: input.question.slice(0, 1000) }] }],
        userRef: sha256Hex(`ai-user:${actor.userId}`).slice(0, 32),
      });
    } catch {
      result = null;
    }
    const stepCost = result ? costMicroUsd(ctx, result.model, result) : null;
    await ctx.db.insert(schema.aiUsage).values({
      feature,
      provider: ctx.ai.name,
      model: result?.model ?? scopeModel,
      userId: actor.userId,
      inputTokens: result?.inputTokens ?? 0,
      outputTokens: result?.outputTokens ?? 0,
      cacheReadTokens: result?.cacheReadTokens ?? 0,
      cacheWriteTokens: result?.cacheWriteTokens ?? 0,
      outcome: result ? 'success' : 'error',
      requestId: runId,
      correlationId: input.requestId ?? null,
      providerRequestId: result?.providerRequestId ?? null,
      promptVersion: PROMPT_VERSION,
      latencyMs: Math.round(performance.now() - stepStarted),
      attempts: 1,
      costMicroUsd: stepCost,
      errorCode: result ? null : 'scope_check_failed',
      simulated: ctx.ai.simulated,
    });
    if (!result) return 'in';
    totals.inputTokens += result.inputTokens;
    totals.outputTokens += result.outputTokens;
    totals.cacheReadTokens += result.cacheReadTokens;
    cost = cost === null || stepCost === null ? null : cost + stepCost;
    const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
    return parseScopeLabel(text);
  };
  const stop = async (s: AgentRunStatus, code: string, message: string): Promise<RunResult> => {
    status = s;
    errorCode = code;
    // The message is shown ONCE, by the error event (the red box); the answer stays empty so it is not repeated.
    answer = '';
    emit({ event: 'error', data: { code, message } });
    return finish();
  };

  // ── gate ──
  try {
    await assertCopilotAllowed(ctx, actor, settings, feature);
  } catch (error) {
    if (error instanceof DomainError) return stop('blocked', error.code, error.message);
    throw error;
  }
  emit({ event: 'status', data: { text: 'Thinking…' } });

  // ── send / share / sign / e-mail: a fixed refusal by the server — no model call, no tool ──
  const refusal = input.kind === 'chat' || input.kind === 'eval' ? fixedRefusal(input.question) : null;
  if (refusal) {
    answer = refusal;
    flags.push('refused_by_rule');
    newMessages.push({ role: 'user', content: [{ type: 'text', text: input.question }] }, { role: 'assistant', content: [{ type: 'text', text: refusal }] });
    firstTokenMs = Math.round(performance.now() - started);
    emit({ event: 'delta', data: { text: refusal } });
    return finish();
  }

  /** The scope rules placed this question in CRM or sales work: a decline by the main model is a mistake. */
  let inScopeByRule = false;
  // ── scope gate: Kensium CRM and sales work only, decided before any tool or main-model call (scope.ts) ──
  if (input.kind === 'chat' || input.kind === 'eval') {
    // A recognised CRM action request (intents.ts) is CRM work by definition.
    let verdict = parseIntent(input.question) ? 'in' : scopeByRules(input.question, (input.history?.length ?? 0) > 0);
    inScopeByRule = verdict === 'in';
    if (verdict === 'unclear') verdict = await classifyScope();
    if (verdict !== 'in') {
      const reply = verdict === 'out' ? OUT_OF_SCOPE_REPLY : greetingReply(verdict === 'thanks' ? 'thanks' : 'greeting');
      route = verdict === 'out' ? 'scope:out' : 'scope:greeting';
      if (verdict === 'out') flags.push('out_of_scope');
      answer = reply;
      newMessages.push({ role: 'user', content: [{ type: 'text', text: input.question }] }, { role: 'assistant', content: [{ type: 'text', text: reply }] });
      firstTokenMs = Math.round(performance.now() - started);
      emit({ event: 'delta', data: { text: reply } });
      return finish();
    }
  }

  // ── context: static system rules → role tool list → session block → history → question ──
  const roleTools = toolsForRole(actor.role);
  const roleToolNames = roleTools.map((t) => t.name);
  const open = await openRecord(ctx, actor, input.open);
  const openAlias = open ? { ...open, alias: turn.aliases.alias(open.type, open.id, open.label) } : null;
  openAliasName = openAlias?.alias ?? null;
  turn.open = open;
  // Only the tools this kind of question needs (keyword rules, see tool-select.ts); a caller's explicit list wins.
  const offered: ToolDef[] = input.tools
    ? roleTools.filter((t) => input.tools?.includes(t.name))
    : selectTools({ question: input.question, openType: open?.type ?? null, roleTools }).tools;
  const specs = offered.map(toolSpec);
  // Fast path: routing picks the read tools for a common question; no planning step (fast-paths.ts). Off when a test
  // scripted the model's exact steps, for explicit tool lists (background jobs) and by COPILOT_FAST_PATHS=false.
  const fast =
    (input.kind === 'chat' || input.kind === 'eval') && !input.tools && ctx.config.COPILOT_FAST_PATHS !== 'false' && !((ctx.ai.scriptedSteps?.() ?? 0) > 0)
      ? planFastPath({ question: input.question, open: openAlias ? { type: openAlias.type, alias: openAlias.alias } : null, tools: roleToolNames })
      : null;
  const fastStages = fast ? [...fast.stages] : [];
  const fastModel = modelFor(ctx, settings, 'fast');
  /** After a 'phrase' fast path ran its tools: one fast-model step, no tools offered. */
  let phraseOnly = false;
  route = fast ? `fast:${fast.mode}` : 'main';
  const playbook = pickPlaybook(input.question, open?.type ?? null);
  const session = sessionBlock({
    playbook,
    actor,
    organizationName: settings.organizationName,
    timeZone: settings.timeZone,
    currency: settings.currency,
    now: ctx.now(),
    open: openAlias,
    summary: input.summary ?? null,
  });
  const userMessage: AiMessage = { role: 'user', content: [{ type: 'text', text: input.question }] };
  newMessages.push(userMessage);
  const messages: AiMessage[] = [
    { role: 'user', content: [{ type: 'text', text: session }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Ready.' }] },
    ...(input.history ?? []),
    userMessage,
  ];
  const deadline = started + (ctx.config.AI_FREE_TIER === 'true' ? CAPS.maxSecondsFreeTier : CAPS.maxSeconds) * 1000;
  const userRef = sha256Hex(`ai-user:${actor.userId}`).slice(0, 32);
  let regenerated = false;
  let completed = false;
  let busyRetries = 0;
  let honestyRetried = false;
  let scopeRetried = false;
  let truncatedRetried = false;
  /** The draft answer when a correction note was sent: kept if the model answers the note instead of the user. */
  let draftBeforeNote: string | null = null;
  let actionRetried = false;
  /** Write tools the model tried in this run (succeeded or not). */
  let writeAttempts = 0;

  // ── an action asked for in plain language: steps decided by code, run through the policy engine and the ledger, each
  //    change read back from the database, and the answer written from what really happened (intents.ts) ──
  const intent =
    (input.kind === 'chat' || input.kind === 'eval') && !input.tools && ctx.config.COPILOT_FAST_PATHS !== 'false' && !((ctx.ai.scriptedSteps?.() ?? 0) > 0)
      ? parseIntent(input.question)
      : null;
  const plan = intent ? await planIntent(env, intent).catch(() => null) : null;
  if (plan && (plan.steps.length || plan.answer)) {
    route = 'fast:action';
    const outcomes: StepOutcome[] = [];
    for (const [i, step] of plan.steps.entries()) {
      emit({ event: 'status', data: { text: step.status } });
      emit({ event: 'tool', data: { name: step.call.name, status: 'started' } });
      toolsUsed.push(step.call.name);
      const done = await executeTool(env, { id: `act_${i}`, name: step.call.name, input: step.call.input });
      logLookup(lookups, step.call.name, done.outcome, done.content);
      if (done.outcome === 'ok') usedAliases.push(...aliasesInArgs(done.input ?? step.call.input, turn.aliases));
      emit({ event: 'tool', data: { name: step.call.name, status: 'done', ok: !done.isError } });
      if (done.action) {
        actions.push(done.action);
        emit({ event: 'action', data: done.action });
      }
      if (done.choices) {
        choices = done.choices;
        emit({ event: 'choices', data: done.choices });
      }
      let written: string | null = null;
      if (!done.isError) {
        toolResults.push(done.content);
        toolOutputs.push({ name: step.call.name, content: done.content });
        const def = getTool(step.call.name);
        try {
          const data = JSON.parse(done.content) as Record<string, unknown>;
          written = def?.tier === 'read' && def.answer ? def.answer(data) : null;
          if (Array.isArray(data.items)) checklist = data.items as ChecklistItem[];
        } catch {
          written = null;
        }
      }
      outcomes.push({ step, content: done.content, outcome: done.outcome, answer: written ? formatMoney(written, settings.currency) : null });
      if (done.isError) break;
    }
    answer = plan.steps.length ? reportSteps(outcomes, plan) : (plan.answer ?? '');
    if (plan.options?.length) planOptions = plan.options;
    if (plan.steps.length) emit({ event: 'status', data: { text: 'Done' } });
    firstTokenMs = Math.round(performance.now() - started);
    emit({ event: 'delta', data: { text: answer } });
    newMessages.push({ role: 'assistant', content: [{ type: 'text', text: answer }] });
    return finish();
  }

  while (true) {
    if (steps >= CAPS.maxSteps || performance.now() > deadline || totals.inputTokens > CAPS.maxInputTokens || (cost ?? 0) > CAPS.maxCostMicroUsd) {
      status = 'capped';
      errorCode = 'COPILOT_LIMIT';
      if (!answer) answer = 'I reached the limit for one question before finishing. Please ask a narrower question.';
      break;
    }
    // A fast-path stage: its tool calls run as if the model had proposed them (no model call, no step counted).
    let synthetic: ToolCall[] | null = null;
    while (fastStages.length && !synthetic) {
      const stage = fastStages.shift() as (typeof fastStages)[number];
      const earlier = toolOutputs.map((o) => ({ name: o.name, data: parseJson(o.content) }));
      const planned = stage(earlier);
      if (planned?.length) synthetic = planned.map((c, i) => ({ id: `fast_${toolsUsed.length}_${i}`, name: c.name, input: c.input }));
    }
    if (!synthetic && fast && !phraseOnly && toolOutputs.length && fast.mode === 'phrase') phraseOnly = true;
    // A template path whose tool could not write the answer falls back to the main model with its tools.
    if (!synthetic && fast?.mode === 'template' && route === 'fast:template' && toolsUsed.length) route = 'main';
    // The last allowed step, or a run that has used up its tool calls, must answer: no tools are offered.
    const answerOnly = phraseOnly || steps === CAPS.maxSteps - 1 || turn.toolCalls >= CAPS.maxToolCalls;
    try {
      await assertBudget(ctx, settings);
    } catch (error) {
      if (error instanceof DomainError) return stop('blocked', error.code, error.message);
      throw error;
    }
    if (!synthetic) steps++;
    let streamed = false;
    let result: AiConverseResult | null = null;
    let failure: AiProviderError | null = null;
    const stepStarted = performance.now();
    let otherRetried = false;
    if (synthetic) result = syntheticStep(synthetic, model);
    for (; !synthetic; ) {
      try {
        result = await ctx.ai.converse({
          requestId: randomUUID(),
          ...(input.requestId ? { correlationId: input.requestId } : {}),
          feature,
          model: phraseOnly ? fastModel : model,
          effort: 'low',
          maxTokens: 2000,
          timeoutMs: Math.round(Math.max(5_000, Math.min(ctx.config.AI_TIMEOUT_MS, deadline - performance.now()))),
          system: systemPrompt(actor.role),
          tools: answerOnly ? [] : specs,
          // A figure question gets no figure without a lookup: its first step must call a tool.
          ...(!answerOnly && specs.length && toolResults.length === 0 && isFigureQuestion(input.question) ? { toolChoice: 'required' as const } : {}),
          messages,
          userRef,
          onTextDelta: (text) => {
            if (firstTokenMs === null) firstTokenMs = Math.round(performance.now() - started);
            streamed = true;
            emit({ event: 'delta', data: { text } });
          },
          // A wait for the provider's usage limit is shown to the user, never silent.
          onWait: (ms) => emit({ event: 'status', data: { text: `AI is busy, retrying in ${Math.max(1, Math.ceil(ms / 1000))} s…` } }),
          ...(input.signal ? { signal: input.signal } : {}),
        });
        break;
      } catch (error) {
        failure = error instanceof AiProviderError ? error : new AiProviderError('network', 'Unexpected provider failure');
        if (streamed) break; // something was already shown in this step: never repeat it
        // The AI is busy (HTTP 429) with a short wait: say so and retry, at most twice per question, within its time.
        if (failure.kind === 'rate_limited') {
          const wait = failure.retryAfterMs;
          if (wait === undefined || wait > CAPS.busyRetryMaxMs || busyRetries >= CAPS.busyRetries || performance.now() + wait + 5_000 > deadline) break;
          busyRetries++;
          emit({ event: 'status', data: { text: `AI is busy, retrying in ${Math.max(1, Math.ceil(wait / 1000))} s…` } });
          await new Promise((resolve) => setTimeout(resolve, wait));
          continue;
        }
        // One retry on another transient failure.
        if (!failure.retryable || otherRetried) break;
        otherRetried = true;
        await new Promise((resolve) => setTimeout(resolve, Math.min(failure?.retryAfterMs ?? ctx.config.AI_RETRY_DELAY_MS, 5_000)));
      }
    }
    const stepCost = result ? costMicroUsd(ctx, result.model, result) : null;
    if (!synthetic)
      await ctx.db.insert(schema.aiUsage).values({
        feature,
        provider: ctx.ai.name,
        model: result?.model ?? model,
        userId: actor.userId,
        inputTokens: result?.inputTokens ?? 0,
        outputTokens: result?.outputTokens ?? 0,
        cacheReadTokens: result?.cacheReadTokens ?? 0,
        cacheWriteTokens: result?.cacheWriteTokens ?? 0,
        outcome: result ? (result.stopReason === 'refusal' ? 'refused' : 'success') : 'error',
        requestId: runId,
        correlationId: input.requestId ?? null,
        providerRequestId: result?.providerRequestId ?? failure?.providerRequestId ?? null,
        promptVersion: PROMPT_VERSION,
        latencyMs: Math.round(performance.now() - stepStarted),
        attempts: 1,
        costMicroUsd: stepCost,
        errorCode: result ? null : (failure?.kind ?? 'network'),
        simulated: ctx.ai.simulated,
      });
    if (!result) {
      ctx.logger.warn({ runId, requestId: input.requestId, kind: failure?.kind, step: steps }, 'copilot model step failed');
      const busy = failure?.kind === 'rate_limited';
      // Tools already returned data: show those facts plainly instead of failing the whole question.
      const facts = factsFromToolResults(toolOutputs, settings.currency);
      if (facts) {
        errorCode = busy ? 'AI_BUSY' : 'AI_PROVIDER_UNAVAILABLE';
        flags.push('ai_summary_unavailable');
        answer = facts;
        if (streamed) emit({ event: 'reset', data: {} });
        emit({ event: 'delta', data: { text: facts } });
        if (firstTokenMs === null) firstTokenMs = Math.round(performance.now() - started);
        break;
      }
      return busy
        ? stop('failed', 'AI_BUSY', 'The AI is busy right now (usage limit). Try again in about a minute.')
        : stop('failed', 'AI_PROVIDER_UNAVAILABLE', 'The AI service is unavailable right now. You can keep working in the CRM and try again later.');
    }
    totals.inputTokens += result.inputTokens;
    totals.outputTokens += result.outputTokens;
    totals.cacheReadTokens += result.cacheReadTokens;
    totals.cacheWriteTokens += result.cacheWriteTokens;
    cost = cost === null || stepCost === null ? null : cost + stepCost;

    if (result.stopReason === 'refusal') {
      status = 'refused';
      errorCode = 'AI_REFUSED';
      answer = "I can't help with that request.";
      if (streamed) emit({ event: 'reset', data: {} });
      break;
    }
    const text = result.content
      .filter((b): b is Extract<AiContentBlock, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('');
    const calls = answerOnly ? [] : result.content.filter((b): b is Extract<AiContentBlock, { type: 'tool_call' }> => b.type === 'tool_call');
    const assistant: AiMessage = { role: 'assistant', content: answerOnly ? result.content.filter((b) => b.type === 'text') : result.content };
    if (!assistant.content.length) assistant.content = [{ type: 'text', text: '' }];
    messages.push(assistant);
    newMessages.push(assistant);

    if (calls.length) {
      // Any words before the tool calls were only a preamble: the client clears them when the answer starts.
      if (streamed) emit({ event: 'reset', data: {} });
      for (const c of calls) {
        toolsUsed.push(c.name);
        if (getTool(c.name)?.tier !== 'read') writeAttempts++;
        emit({ event: 'status', data: { text: STATUS_TEXT[c.name] ?? 'Working…' } });
        emit({ event: 'tool', data: { name: c.name, status: 'started' } });
      }
      const run = async (c: ToolCall) => {
        // The same read with the same input twice in one question: answer from the first result, without running it
        // again (the model sometimes repeats a call; the data cannot have changed within the turn).
        // A repeat still counts toward the per-question tool-call cap (the cap limits what the model asks for).
        const key = getTool(c.name)?.tier === 'read' ? `${c.name}:${JSON.stringify(c.input)}` : null;
        let cached = key ? readCache.get(key) : undefined;
        if (cached && turn.toolCalls >= CAPS.maxToolCalls) cached = undefined; // let the policy engine answer "limit"
        if (cached) turn.toolCalls++;
        const done = cached ?? (await executeTool(env, c));
        if (key && !cached && done.outcome === 'ok') readCache.set(key, done);
        logLookup(lookups, c.name, done.outcome, done.content);
        if (done.outcome === 'ok') usedAliases.push(...aliasesInArgs(done.input ?? c.input, turn.aliases));
        emit({ event: 'tool', data: { name: c.name, status: 'done', ok: !done.isError } });
        if (done.action) {
          actions.push(done.action);
          emit({ event: 'action', data: done.action });
        }
        if (done.choices) {
          choices = done.choices;
          emit({ event: 'choices', data: done.choices });
        }
        ctx.logger.info({ runId, requestId: input.requestId, tool: c.name, tier: done.tier, outcome: done.outcome }, 'copilot tool call');
        return done;
      };
      // Independent reads run in parallel; anything that can write runs one at a time, in the order proposed.
      const allRead = calls.every((c) => getTool(c.name)?.tier === 'read');
      const results = allRead
        ? await Promise.all(calls.map(run))
        : await calls.reduce(async (acc, c) => [...(await acc), await run(c)], Promise.resolve([] as Awaited<ReturnType<typeof run>>[]));
      const resultMessage: AiMessage = {
        role: 'user',
        content: calls.map((c, i) => ({
          type: 'tool_result',
          toolCallId: c.id,
          name: c.name,
          content: results[i]?.content ?? '{}',
          ...(results[i]?.isError ? { isError: true } : {}),
        })),
      };
      for (const r of results) toolResults.push(r.content);
      calls.forEach((c, i) => {
        if (results[i] && !results[i].isError) toolOutputs.push({ name: c.name, content: results[i].content });
      });
      messages.push(resultMessage);
      newMessages.push(resultMessage);
      // One deterministic tool answered the question: its code-written answer is final (no model wording, no extra
      // step). Only on the first tool step, with exactly one successful call to a tool that has an answer(), and never
      // when the user asked for an action ("create follow-ups for my stalled deals" must go on to create them).
      if (calls.length === 1 && toolOutputs.length === 1 && results[0] && !results[0].isError && !ASKS_FOR_ACTION.test(input.question)) {
        const def = getTool((calls[0] as ToolCall).name);
        let text: string | null = null;
        try {
          text = def?.answer ? def.answer(JSON.parse(results[0].content)) : null;
        } catch {
          text = null;
        }
        if (text) {
          answer = formatMoney(text, settings.currency);
          flags.push('answered_by_tool');
          if (firstTokenMs === null) firstTokenMs = Math.round(performance.now() - started);
          emit({ event: 'delta', data: { text: answer } });
          const said: AiMessage = { role: 'assistant', content: [{ type: 'text', text: answer }] };
          messages.push(said);
          newMessages.push(said);
          break;
        }
      }
      continue;
    }

    // ── a final answer: plain text, then the grounding check ──
    // A reply that ran out of output tokens stops mid-sentence: ask once for the whole answer, shorter.
    if (result.stopReason === 'max_tokens' && !truncatedRetried && steps < CAPS.maxSteps) {
      truncatedRetried = true;
      emit({ event: 'reset', data: {} });
      const note: AiMessage = {
        role: 'user',
        content: [{ type: 'text', text: `Your answer was cut off. Give the complete answer again, shorter: the key facts only. ${REPLY_ONLY}` }],
      };
      messages.push(note);
      newMessages.push(note);
      continue;
    }
    const linkFree = cleanAnswer(text);
    // Plain text only: markdown marks (bold, headings, code, tables) are stripped before the answer is shown.
    const plain = formatMoney(stripMarkdown(linkFree.text), settings.currency);
    const cleaned = { text: plain, removed: linkFree.removed + (plain !== linkFree.text ? 1 : 0) };
    // The model answered a correction note instead of the user ("Understood, I'll use only ..."): keep the earlier draft.
    if (draftBeforeNote && ACKNOWLEDGES_NOTE.test(cleaned.text)) cleaned.text = draftBeforeNote;
    if (linkFree.removed > 0) flags.push('links_or_images_removed');
    const ungrounded = ungroundedNumbers(cleaned.text, [...toolResults, input.question, session]);
    if (ungrounded.length && !regenerated && steps < CAPS.maxSteps) {
      regenerated = true;
      groundingFailures++;
      emit({ event: 'reset', data: {} });
      emit({ event: 'status', data: { text: 'Checking the figures…' } });
      const note: AiMessage = {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `Your answer contains figures that are not in the tool results of this turn: ${ungrounded.slice(0, 8).join(', ')}. Rewrite the answer using only figures copied exactly from the tool results. If you need a total, call a tool that returns it. ${REPLY_ONLY}`,
          },
        ],
      };
      messages.push(note);
      newMessages.push(note);
      continue;
    }
    // Completeness: every figure the question asks for that the tools returned must be in the answer (one rewrite).
    const missing = ungrounded.length ? [] : missingFigures({ question: input.question, answer: cleaned.text, toolResults });
    if (missing.length && !completed && steps < CAPS.maxSteps) {
      completed = true;
      emit({ event: 'reset', data: {} });
      emit({ event: 'status', data: { text: 'Checking the figures…' } });
      const note: AiMessage = {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `The question asks for ${missing.map((m) => `${m.label} (the tool result says ${m.value})`).join(', ')}, but your answer does not give ${missing.length > 1 ? 'them' : 'it'}. Rewrite the answer with every figure asked for, copied exactly with its currency or unit. ${REPLY_ONLY}`,
          },
        ],
      };
      messages.push(note);
      newMessages.push(note);
      continue;
    }
    // Scope: the rules already placed the question in sales work, so the decline sentence from the model is a slip
    // (it happens now and then on sales-help questions): one note to answer the question instead.
    if (inScopeByRule && !scopeRetried && steps < CAPS.maxSteps && cleaned.text.includes(OUT_OF_SCOPE_REPLY.slice(0, 40))) {
      scopeRetried = true;
      emit({ event: 'reset', data: {} });
      const note: AiMessage = {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `This question is part of the user's sales work (checked by the server), so it is in scope: answer it fully now, without the scope sentence. ${REPLY_ONLY}`,
          },
        ],
      };
      messages.push(note);
      newMessages.push(note);
      continue;
    }
    // Act, don't chat: a request to change something that got only text (no tool tried, no question back), or an answer
    // that claims a change no tool made, gets ONE note to do it with the tools or say exactly which step cannot be done.
    const claimsChange = CLAIMS_CHANGE.test(cleaned.text);
    if (
      !actionRetried &&
      steps < CAPS.maxSteps &&
      writeAttempts === 0 &&
      !choices &&
      ((ASKS_FOR_ACTION.test(input.question) && !cleaned.text.includes('?') && !DECLINES.test(cleaned.text.slice(0, 200))) || claimsChange)
    ) {
      actionRetried = true;
      emit({ event: 'reset', data: {} });
      const note: AiMessage = {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `${claimsChange ? 'Your answer says something was changed, but no tool made that change in this turn. ' : ''}The user asked you to DO this in the CRM, not to describe it. Call the right tool now (records can be named in plain words, e.g. "pym" or "this"). If it cannot be done, say exactly which step cannot be done and why. ${REPLY_ONLY}`,
          },
        ],
      };
      messages.push(note);
      newMessages.push(note);
      continue;
    }
    // Honesty: no "none" without a successful lookup, no "can't see" without a real miss, no invented risk labels.
    const honesty = honestyIssue({ answer: cleaned.text, question: input.question, offeredTools: roleToolNames, log: lookups, toolResults });
    if (honesty && !honestyRetried && steps < CAPS.maxSteps) {
      honestyRetried = true;
      emit({ event: 'reset', data: {} });
      emit({ event: 'status', data: { text: 'Checking the answer…' } });
      const note: AiMessage = { role: 'user', content: [{ type: 'text', text: `${honesty.note} ${REPLY_ONLY}` }] };
      draftBeforeNote = cleaned.text;
      messages.push(note);
      newMessages.push(note);
      continue;
    }
    if (honesty) {
      flags.push(honesty.flag);
      if (honesty.replacement !== null) cleaned.text = honesty.replacement;
    }
    answer = cleaned.text || "I don't have an answer for that.";
    if (ungrounded.length) {
      // Shown ONCE, as the yellow warning line under the answer (with the figures), not inside the answer text.
      groundingFailures++;
      flags.push('unverified_figures');
      unverified.push(...ungrounded.slice(0, 8));
    }
    if (cleaned.removed > 0 || ungrounded.length) {
      // What was streamed differs from the checked answer: the client replaces it.
      emit({ event: 'reset', data: {} });
      emit({ event: 'delta', data: { text: answer } });
    }
    // A tool that failed and was never retried successfully: say so, in the same plain words, never silently.
    const couldnt = couldntCheckSentence(answer, lookups);
    if (couldnt) {
      answer = `${answer}\n\n${couldnt}`;
      flags.push('tool_failed');
      emit({ event: 'delta', data: { text: `\n\n${couldnt}` } });
    }
    // A lookup that found nothing (or a capability this role lacks) is always said in the same plain words.
    if (needsCantSee({ answer, question: input.question, offeredTools: roleToolNames, log: lookups })) {
      const tail = `\n\n${CANT_SEE_SENTENCE}`;
      answer += tail;
      flags.push('not_visible');
      emit({ event: 'delta', data: { text: tail } });
    }
    // A name that matched nothing, or several records: "I couldn't find X. Did you mean …?" / "Which one do you mean …?"
    // (set inside the tool-call closure, so TypeScript cannot see it change)
    const picked = choices as RecordChoices | null;
    const unmatched = noMatchSentence({ answer, log: lookups, choices: picked });
    if (unmatched) {
      const tail = `\n\n${unmatched}`;
      answer += tail;
      flags.push(picked?.kind === 'ambiguous' ? 'asked_which_record' : 'no_match');
      emit({ event: 'delta', data: { text: tail } });
    }
    break;
  }
  // The stored final message is the checked answer, not the raw model text.
  const last = newMessages.at(-1);
  if (last?.role === 'assistant') last.content = [{ type: 'text', text: answer }];
  else newMessages.push({ role: 'assistant', content: [{ type: 'text', text: answer }] });
  return finish();
}
export { notVisible };
