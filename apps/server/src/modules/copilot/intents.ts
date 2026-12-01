/**
 * Action requests in plain language → CRM steps, decided by code (route 'fast:action'): understand → find the records
 * (resolver.ts) → plan the steps → execute them with the CRM tools (policy engine, ledger, read-back) → answer from
 * what was really done. The model is not needed for these, so they are fast, cheap and reproducible; anything the
 * patterns do not recognise goes to the main model, which has the same tools.
 *
 *   move <deal> [from <stage>] to <stage> · move my deals from <stage> to <stage> · move this to <stage>
 *   change the close date of <deal> to <date> · mark <deal> as lost [because <reason>] · convert <lead>
 *   write a [follow-up | proposal reminder | meeting recap | intro] e-mail for <record> · draft a proposal for <deal>
 *   create a task to <do something with someone> <when> · follow up on <record> · prepare me for tomorrow
 */
import * as crm from '../crm.ts';
import * as drafts from '../message-drafts.ts';
import type { EmailTemplate } from './compose.ts';
import { type ResolveKind, resolveRecord, similarity } from './resolver.ts';
import type { ToolEnv } from './tools.ts';

export type Intent =
  | { kind: 'move'; record: string; from?: string; to: string }
  | { kind: 'move_bulk'; from: string; to: string }
  | { kind: 'close_date'; record: string; date: string }
  | { kind: 'close_lost'; record: string; reason: string | null }
  | { kind: 'convert'; record: string }
  | { kind: 'email'; record: string; template: EmailTemplate | null }
  | { kind: 'proposal'; record: string; template: string | null }
  | { kind: 'task'; title: string; record: string | null; due: string | null }
  | { kind: 'follow_up'; record: string }
  | { kind: 'prepare_tomorrow' };

// ───────────────────────── understanding (pure) ─────────────────────────
const LEAD_IN = '^(?:please\\s+|can you\\s+|could you\\s+|would you\\s+|pls\\s+)?';
const END = '\\s*[.!?]*$';
const re = (body: string) => new RegExp(`${LEAD_IN}${body}${END}`, 'i');
const MOVE = re('(?:move|put|advance|push|shift|progress|change)\\s+(.+?)\\s+(?:from\\s+(?:the\\s+)?(.+?)\\s+)?(?:to|into)\\s+(?:the\\s+)?(.+?)(?:\\s+stage)?');
const STAGE_WORD = /qualif|discover|propos|negotiat|demo|contract|evaluat|closing|stage/i;
const NOT_A_DEAL = /^(?:the\s+)?(?:amount|close\s*date|owner|meeting|call|task|date|due date)\b/i;
const BULK = /^(?:all\s+(?:of\s+)?)?(?:my|our|the)\s+(?:open\s+)?deals$|^(?:all\s+)?deals$/i;
const CLOSE_DATE = re(
  '(?:change|set|move|push|update|shift)\\s+(?:the\\s+)?(?:expected\\s+)?close\\s*date\\s+(?:of|for|on)\\s+(?:the\\s+)?(.+?)\\s+to\\s+(.+?)',
);
const CLOSE_LOST = re(
  '(?:close|mark)\\s+(?:the\\s+)?(.+?)\\s+(?:as\\s+)?(?:closed\\s+)?lost(?:\\s*(?:because(?:\\s+of)?|reason:?|due to|[:,(-])\\s*(.+?))?\\)?',
);
const CONVERT = re('convert\\s+(?:the\\s+)?(?:lead\\s+)?(.+?)(?:\\s+(?:into|to)\\s+(?:a\\s+|an\\s+)?(?:deal|opportunity|customer|account|contact))?');
const EMAIL_VERB = re(
  '(?:write|draft|prepare|compose|create)\\s+(?:me\\s+)?(?:a|an|the)?\\s*(follow[- ]?up|proposal reminder|reminder|meeting recap|recap|intro(?:duction)?|thank[- ]you)?\\s*e-?mail(?:\\s+draft)?\\s+(?:for|to|on|about)\\s+(?:the\\s+)?(.+?)',
);
const EMAIL_NOUN = re('(?:a\\s+|an\\s+)?(follow[- ]?up|proposal reminder|meeting recap|intro(?:duction)?)\\s+e-?mail\\s+(?:for|to|on)\\s+(?:the\\s+)?(.+?)');
const PROPOSAL = re(
  '(?:draft|create|prepare|write|make|build)\\s+(?:me\\s+)?(?:a|an|the)?\\s*(?:new\\s+)?proposal\\s+(?:for|on)\\s+(?:the\\s+)?(.+?)(?:\\s+(?:using|with|from)\\s+(?:the\\s+)?(.+?)\\s+template)?',
);
const TASK = re('(?:create|add|make|set up|schedule)\\s+(?:a\\s+|an\\s+)?(?:follow-up\\s+)?(?:task|reminder|to-?do)\\s+(?:to\\s+|for\\s+me\\s+to\\s+)?(.+?)');
const REMIND = re('remind me to\\s+(.+?)');
const FOLLOW_UP = re('follow[- ]?up\\s+(?:on|with)\\s+(?:the\\s+)?(.+?)');
const PREPARE =
  /\bprep(?:are)?\s+(?:me\s+)?for\s+tomorrow\b|\bwhat(?:'s|’s| is)\s+(?:on\s+)?(?:for\s+)?tomorrow\b|\btomorrow(?:'s|’s)?\s+(?:plan|prep|agenda|checklist)\b|\bplan (?:for )?tomorrow\b/i;
const WHEN =
  /\s+((?:on\s+)?(?:today|tonight|tomorrow|next week|this week|end of (?:the )?week|(?:next\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|in \d{1,2} days?|\d{4}-\d{2}-\d{2}))$/i;
const WHO = /^(?:call|phone|ring|e-?mail|meet(?: with)?|ping|contact|follow up with|follow up on|check in with|write to|visit|chase)\s+(.+)$/i;

const tidy = (s: string) =>
  s
    .trim()
    .replace(/^["'“‘]+|["'”’]+$/g, '')
    .replace(/\s+(?:deal|opportunity|lead|account)$/i, '')
    .replace(/^the\s+/i, '')
    .trim();
const TEMPLATE_OF = (w: string | undefined): EmailTemplate | null => {
  if (!w) return null;
  const t = w.toLowerCase();
  if (t.startsWith('follow')) return 'follow_up';
  if (t.includes('reminder')) return 'proposal_reminder';
  if (t.includes('recap')) return 'meeting_recap';
  if (t.startsWith('intro')) return 'intro';
  return null;
};

export function parseIntent(question: string): Intent | null {
  const q = question.trim().replace(/\s+/g, ' ');
  if (PREPARE.test(q)) return { kind: 'prepare_tomorrow' };
  let m = CLOSE_DATE.exec(q);
  if (m) return { kind: 'close_date', record: tidy(m[1] as string), date: (m[2] as string).trim() };
  m = CLOSE_LOST.exec(q);
  if (m && !/\bwon\b/i.test(q)) return { kind: 'close_lost', record: tidy(m[1] as string), reason: m[2]?.trim() || null };
  m = EMAIL_VERB.exec(q) ?? EMAIL_NOUN.exec(q);
  if (m) return { kind: 'email', record: tidy(m[2] as string), template: TEMPLATE_OF(m[1]) };
  m = PROPOSAL.exec(q);
  if (m) return { kind: 'proposal', record: tidy(m[1] as string), template: m[2]?.trim() ?? null };
  m = CONVERT.exec(q);
  if (m) return { kind: 'convert', record: tidy(m[1] as string) };
  m = TASK.exec(q) ?? REMIND.exec(q);
  if (m) {
    let body = (m[1] as string).trim();
    const when = WHEN.exec(body);
    if (when) body = body.slice(0, when.index).trim();
    const who = WHO.exec(body)?.[1];
    const title = body.charAt(0).toUpperCase() + body.slice(1);
    return { kind: 'task', title, record: who ? tidy(who) : null, due: when ? (when[1] as string).replace(/^on\s+/i, '').toLowerCase() : null };
  }
  m = FOLLOW_UP.exec(q);
  if (m) return { kind: 'follow_up', record: tidy(m[1] as string) };
  m = MOVE.exec(q);
  if (m) {
    const record = tidy(m[1] as string);
    const to = tidy(m[3] as string);
    if (NOT_A_DEAL.test(record) || !STAGE_WORD.test(to) || /\bwon\b/i.test(to)) return null;
    const from = m[2] ? tidy(m[2]) : undefined;
    if (BULK.test(record)) return from ? { kind: 'move_bulk', from, to } : null;
    return from ? { kind: 'move', record, from, to } : { kind: 'move', record, to };
  }
  return null;
}

// ───────────────────────── dates ─────────────────────────
const DAY_MS = 86_400_000;
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const isoIn = (d: Date, tz: string) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
/** "tomorrow", "friday", "next week", "in 3 days", "2026-12-20" → YYYY-MM-DD in the organization's time zone. */
export function resolveDay(word: string, now: Date, tz: string): string | null {
  const w = word.trim().toLowerCase();
  if (/^\d{4}-\d{2}-\d{2}$/.test(w)) return w;
  const today = new Date(`${isoIn(now, tz)}T12:00:00Z`);
  if (w === 'today' || w === 'tonight') return isoIn(today, 'UTC');
  if (w === 'tomorrow') return isoIn(new Date(today.getTime() + DAY_MS), 'UTC');
  if (w === 'next week') return isoIn(new Date(today.getTime() + 7 * DAY_MS), 'UTC');
  if (w === 'this week' || /^end of (?:the )?week$/.test(w)) {
    const toFriday = (5 - today.getUTCDay() + 7) % 7;
    return isoIn(new Date(today.getTime() + toFriday * DAY_MS), 'UTC');
  }
  const inDays = /^in (\d{1,2}) days?$/.exec(w);
  if (inDays) return isoIn(new Date(today.getTime() + Number(inDays[1]) * DAY_MS), 'UTC');
  const wd = /^(next\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)$/.exec(w);
  if (wd) {
    let ahead = (WEEKDAYS.indexOf(wd[2] as string) - today.getUTCDay() + 7) % 7 || 7;
    if (wd[1] && ahead < 7) ahead += 7;
    return isoIn(new Date(today.getTime() + ahead * DAY_MS), 'UTC');
  }
  return null;
}
/** Two working days from today (Monday–Friday), for follow-up tasks. */
export function inBusinessDays(n: number, now: Date, tz: string): string {
  let d = new Date(`${isoIn(now, tz)}T12:00:00Z`);
  let left = n;
  while (left > 0) {
    d = new Date(d.getTime() + DAY_MS);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) left--;
  }
  return isoIn(d, 'UTC');
}

// ───────────────────────── planning ─────────────────────────
export interface PlannedStep {
  /** What the user sees while it runs ("Moving Pym Technologies – Sensor hub to Proposal sent…"). */
  status: string;
  /** What this step is, for an explanation when it cannot be done ("move the deal"). */
  what: string;
  call: { name: string; input: Record<string, unknown> };
}
export interface Plan {
  steps: PlannedStep[];
  /** An answer written without running anything (e.g. a reason is needed first). */
  answer?: string;
  /** Buttons that answer the question in `answer` (each sends its prompt). */
  options?: { label: string; prompt: string }[];
  /** A suggested next step, added after the results ("Call Pepper to walk through the proposal"). */
  nextStep?: string | null;
}

const KINDS: Record<string, ResolveKind[]> = {
  move: ['deal'],
  close_date: ['deal'],
  close_lost: ['deal'],
  proposal: ['deal'],
  convert: ['lead'],
  email: ['deal', 'lead', 'contact', 'company'],
  task: ['deal', 'lead', 'contact', 'company'],
  follow_up: ['deal', 'lead', 'contact', 'company'],
};
const WORD: Record<ResolveKind, string> = { deal: 'deal', lead: 'lead', contact: 'person', company: 'company', proposal: 'proposal' };

/** The record a request names: its alias when exactly one matches, else the user's own words (the tool explains). */
async function find(env: ToolEnv, text: string, kinds: ResolveKind[]) {
  const r = await resolveRecord(env, text, kinds);
  return r.status === 'one' ? { arg: r.ref.alias, ref: r.ref, none: false } : { arg: text, ref: null, none: r.status === 'none' && !r.blocked };
}

export async function planIntent(env: ToolEnv, intent: Intent): Promise<Plan> {
  const tz = env.settings.timeZone;
  const now = env.ctx.now();
  switch (intent.kind) {
    case 'prepare_tomorrow':
      return { steps: [{ status: 'Preparing your checklist for tomorrow…', what: 'prepare the checklist', call: { name: 'prepare_tomorrow', input: {} } }] };
    case 'move': {
      const f = await find(env, intent.record, KINDS.move as ResolveKind[]);
      if (f.none) return { steps: [] };
      const name = f.ref?.label ?? intent.record;
      return {
        steps: [
          {
            status: `Moving ${name} to ${intent.to}…`,
            what: `move ${name} to ${intent.to}`,
            call: { name: 'move_deal_stage', input: { deal: f.arg, stage: intent.to, ...(intent.from ? { fromStage: intent.from } : {}) } },
          },
        ],
        nextStep: f.ref ? `Write a follow-up e-mail for ${name}` : null,
      };
    }
    case 'move_bulk': {
      const mine = await crm.listDeals(env.ctx, env.actor, { ownerId: env.actor.userId, status: 'open', limit: 100, offset: 0 });
      const inFrom = mine.items.filter((d) => similarity(intent.from, d.stageName) >= 0.75).slice(0, 5);
      if (!inFrom.length) return { steps: [], answer: `None of your open deals is in ${intent.from}, so nothing was moved.` };
      return {
        steps: inFrom.map((d) => ({
          status: `Moving ${d.name} to ${intent.to}…`,
          what: `move ${d.name} to ${intent.to}`,
          call: { name: 'move_deal_stage', input: { deal: env.turn.aliases.alias('deal', d.id, d.name), stage: intent.to, fromStage: intent.from } },
        })),
      };
    }
    case 'close_date': {
      const f = await find(env, intent.record, KINDS.close_date as ResolveKind[]);
      if (f.none) return { steps: [] };
      const day = resolveDay(intent.date, now, tz);
      if (!day)
        return {
          steps: [],
          answer: `Which date should the close date of ${f.ref?.label ?? intent.record} be? Give it as a date (YYYY-MM-DD) or a day such as "next friday".`,
        };
      return {
        steps: [
          {
            status: `Setting the close date to ${day}…`,
            what: `set the close date to ${day}`,
            call: { name: 'patch_deal', input: { deal: f.arg, closeDate: day } },
          },
        ],
      };
    }
    case 'close_lost': {
      const f = await find(env, intent.record, KINDS.close_lost as ResolveKind[]);
      if (f.none) return { steps: [] };
      if (!intent.reason) {
        const { lostReasons } = await crm.getPipeline(env.ctx);
        const name = f.ref?.label ?? intent.record;
        return {
          steps: [],
          answer: `To close ${name} as lost I need the reason. Which one?`,
          options: lostReasons.slice(0, 6).map((r) => ({ label: r.name, prompt: `Mark ${name} as lost because ${r.name}` })),
        };
      }
      return {
        steps: [
          {
            status: 'Preparing the close-as-lost card…',
            what: 'close the deal as lost',
            call: { name: 'close_deal_lost', input: { deal: f.arg, reason: intent.reason } },
          },
        ],
      };
    }
    case 'convert': {
      const f = await find(env, intent.record, KINDS.convert as ResolveKind[]);
      if (f.none) return { steps: [] };
      return { steps: [{ status: 'Preparing the conversion card…', what: 'convert the lead', call: { name: 'convert_lead', input: { lead: f.arg } } }] };
    }
    case 'email': {
      const f = await find(env, intent.record, KINDS.email as ResolveKind[]);
      if (f.none) return { steps: [] };
      return {
        steps: [
          {
            status: `Writing the e-mail draft${f.ref ? ` for ${f.ref.label}` : ''}…`,
            what: 'write the e-mail draft',
            call: { name: 'draft_message', input: { record: f.arg, ...(intent.template ? { template: intent.template } : {}) } },
          },
        ],
      };
    }
    case 'proposal': {
      const f = await find(env, intent.record, KINDS.proposal as ResolveKind[]);
      if (f.none) return { steps: [] };
      return {
        steps: [
          {
            status: `Creating the proposal draft${f.ref ? ` for ${f.ref.label}` : ''}…`,
            what: 'create the proposal draft',
            call: { name: 'draft_proposal', input: { deal: f.arg, ...(intent.template ? { template: intent.template } : {}) } },
          },
        ],
      };
    }
    case 'task': {
      if (!intent.record) return { steps: [] }; // nothing to attach it to: the main model asks
      const f = await find(env, intent.record, KINDS.task as ResolveKind[]);
      if (f.none) return { steps: [] };
      const due = (intent.due ? resolveDay(intent.due, now, tz) : null) ?? inBusinessDays(1, now, tz);
      return {
        steps: [{ status: 'Creating the task…', what: 'create the task', call: { name: 'create_task', input: { related: f.arg, title: intent.title, due } } }],
      };
    }
    case 'follow_up': {
      const f = await find(env, intent.record, KINDS.follow_up as ResolveKind[]);
      if (f.none) return { steps: [] };
      if (!f.ref)
        // Let the first step explain (several matches → buttons; none → did you mean).
        return { steps: [{ status: 'Finding the record…', what: 'find the record', call: { name: 'draft_message', input: { record: f.arg } } }] };
      const to = await drafts.defaultRecipient(env.ctx, env.actor, { relatedType: f.ref.type as 'deal', relatedId: f.ref.id }).catch(() => null);
      const who = to?.name ?? f.ref.label;
      let nextStep: string | null = `Call ${who} if there is no reply in two days`;
      if (f.ref.type === 'deal') {
        const d = await crm.getDeal(env.ctx, env.actor, f.ref.id);
        const stage = d.stage?.name ?? '';
        if (/proposal/i.test(stage)) nextStep = `Call ${who} to walk through the proposal, then move ${d.name} to Negotiation`;
        else if (d.flags.some((x) => x.kind === 'stalled')) nextStep = `Book a short call with ${who} to restart the conversation`;
        else nextStep = `When ${who} replies, move ${d.name} to the next stage`;
      }
      return {
        steps: [
          {
            status: `Writing the follow-up e-mail draft for ${f.ref.label}…`,
            what: 'write the follow-up e-mail draft',
            call: { name: 'draft_message', input: { record: f.arg } },
          },
          {
            status: 'Creating the follow-up task…',
            what: 'create the follow-up task',
            call: { name: 'create_task', input: { related: f.arg, title: `Follow up with ${who}`, due: inBusinessDays(2, now, tz) } },
          },
        ],
        nextStep,
      };
    }
  }
}

// ───────────────────────── reporting what was done ─────────────────────────
export interface StepOutcome {
  step: PlannedStep;
  content: string;
  outcome: string;
  /** Set by the code-written answer of a read tool (prepare_tomorrow). */
  answer?: string | null;
}
const names = (xs: { name: string }[]) =>
  xs.length > 1
    ? `${xs
        .slice(0, -1)
        .map((x) => x.name)
        .join(', ')} or ${xs.at(-1)?.name}`
    : (xs[0]?.name ?? '');

/** One line per step, from what the tools really returned (only a verified change is "Done"). */
export function reportSteps(outcomes: StepOutcome[], plan: Plan): string {
  const lines: string[] = [];
  let stopped = false;
  outcomes.forEach((o, i) => {
    let r: Record<string, unknown> = {};
    try {
      r = JSON.parse(o.content) as Record<string, unknown>;
    } catch {}
    const n = outcomes.length > 1 || plan.steps.length > 1 ? `${i + 1}. ` : '';
    if (o.answer) {
      lines.push(o.answer);
      return;
    }
    if (r.status === 'done') lines.push(`${n}Done: ${r.what}.`);
    else if (r.status === 'draft_saved') lines.push(`${n}Saved: ${r.what}.`);
    else if (r.status === 'waiting_for_approval') lines.push(`${n}Waiting for your OK: ${r.what}. Approve it on the card below.`);
    else if (r.status === 'already_done') lines.push(`${n}Already done: ${r.what}.`);
    else if (r.error === 'ambiguous') {
      lines.push(`${n}Which one do you mean: ${names((r.options as { name: string }[]) ?? [])}? Nothing was changed yet.`);
      stopped = true;
    } else if (r.error === 'no_match') {
      const dym = (r.didYouMean as { name: string }[]) ?? [];
      lines.push(`${n}I couldn't find "${r.query}"${dym.length ? `. Did you mean ${names(dym)}?` : ' in the records you can see.'} Nothing was changed.`);
      stopped = true;
    } else if (r.error === 'not_found') {
      lines.push(`${n}I can't see that record, so I could not ${o.step.what}.`);
      stopped = true;
    } else if (r.error === 'refused') lines.push(`${n}I couldn't ${o.step.what}: ${String(r.note ?? 'the CRM refused it')}`);
    else if (r.error === 'invalid_input') lines.push(`${n}I couldn't ${o.step.what}: ${((r.issues as string[]) ?? []).join('; ')}`);
    else if (r.error === 'limit_reached' || r.error === 'tool_limit_reached')
      lines.push(`${n}I couldn't ${o.step.what}: ${String(r.note ?? 'the limit for one question was reached')}`);
    else lines.push(`${n}I couldn't ${o.step.what} because of an error; nothing was changed in that step. Please try again.`);
  });
  const allDone =
    !stopped && outcomes.length > 0 && outcomes.every((o) => /"status":"(done|draft_saved|waiting_for_approval|already_done)"/.test(o.content) || o.answer);
  if (allDone && plan.nextStep) lines.push(`Suggested next step: ${plan.nextStep}.`);
  if (outcomes.length < plan.steps.length && !stopped) lines.push('The remaining steps were not run.');
  return lines.join('\n');
}

export const describeKind = (k: ResolveKind) => WORD[k];
