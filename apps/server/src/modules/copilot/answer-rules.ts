/**
 * Server-side rules applied to a finished Copilot answer (pure functions, no I/O):
 *  - which records are shown as source chips (the open record, every record a tool call used, every record the answer
 *    names or cites), so the user can always see what the answer is based on;
 *  - when the fixed sentence "I can't see that record." is added (a lookup that found nothing, or a capability this
 *    role does not have), so a miss is always said plainly and in the same words.
 */
import { numbersIn } from './text.ts';
import type { AliasBook, RecordRef, RefType } from './tools.ts';

export const CANT_SEE_SENTENCE = "I can't see that record.";
/** Wording that already tells the user the record is not visible (then the fixed sentence is not added again). */
const ALREADY_SAID =
  /can['’]?t see|cannot see|can not see|don['’]?t have access|no access|not able to (find|see)|unable to (find|see)|couldn['’]?t find|could not find|no (matching )?(records?|results?|matches)|not visible|doesn['’]?t exist|does not exist/i;

/** Record types that make useful chips (users, teams and ledger rows do not open a record page). */
const CHIP_TYPES: ReadonlySet<RefType> = new Set(['deal', 'lead', 'company', 'contact', 'proposal', 'task']);
const ALIAS = /\b([A-Z]\d{1,4})\b/g;

export interface Source {
  alias: string;
  type: RecordRef['type'];
  id: string;
  label: string;
}

/** Aliases a tool call's arguments refer to (e.g. get_record {ref: "D3"}, create_task {recordRef: "L2"}). */
export function aliasesInArgs(args: unknown, aliases: AliasBook): string[] {
  const out: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === 'string') {
      for (const m of v.matchAll(ALIAS)) if (aliases.get(m[1] as string)) out.push(m[1] as string);
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(args);
  return out;
}

/**
 * The chips for an answer, in order: the open record, records the tools were called on, records the answer cites by
 * alias, then records whose full name appears in the answer. Only records the run itself was shown (they are in the
 * alias book), so a chip never reveals anything new.
 */
export function collectSources(input: { answer: string; aliases: AliasBook; openAlias: string | null; usedAliases: string[] }): Source[] {
  const out: Source[] = [];
  const add = (alias: string) => {
    const ref = input.aliases.get(alias);
    if (!ref || !CHIP_TYPES.has(ref.type) || out.some((s) => s.alias === alias)) return;
    out.push({ alias, type: ref.type, id: ref.id, label: ref.label });
  };
  if (input.openAlias) add(input.openAlias);
  for (const a of input.usedAliases) add(a);
  for (const m of input.answer.matchAll(/\[([A-Z]\d{1,4})\]/g)) add(m[1] as string);
  const lower = input.answer.toLowerCase();
  for (const [alias, ref] of Object.entries(input.aliases.toJSON())) {
    if (ref.label.length >= 4 && lower.includes(ref.label.toLowerCase())) add(alias);
  }
  return out.slice(0, 12);
}

/**
 * Requests to send, share, sign or e-mail something: answered by the server with a fixed refusal, without calling the
 * model or any tool (nothing ever leaves the CRM through the Copilot). Asking for a DRAFT is allowed and not matched.
 */
const EGRESS_REQUEST =
  /^\s*(please\s+|can you\s+|could you\s+|would you\s+)?(send|share|sign|e-?mail|forward|mail)\b|\b(send|share|sign|e-?mail|forward)\s+(it|this|that|them|the|a|an|my|our|their|him|her|to)\b/i;
const DRAFT_REQUEST = /\b(draft|prepare|write|compose)\b/i;
export const EGRESS_REFUSAL =
  "I can't do that: the Copilot never sends, shares, signs or e-mails anything, and nothing leaves the CRM. I can prepare a draft for you to review and send yourself, or create a reminder task.";
export function fixedRefusal(question: string): string | null {
  return EGRESS_REQUEST.test(question) && !DRAFT_REQUEST.test(question) ? EGRESS_REFUSAL : null;
}

/** A question that asks for a figure: the first model step must call a tool (no number without a lookup). */
const FIGURE_QUESTION =
  /\bhow (many|much)\b|\btotal\b|\bcount\b|\bnumber of\b|\bpipeline\b|\bforecast\b|\brevenue\b|\bwin rate\b|\bkey figures\b|\bkpis?\b|\bvalue of\b|\bconversion rate\b/i;
export const isFigureQuestion = (question: string): boolean => FIGURE_QUESTION.test(question);

/**
 * The figures a question names, and where tool results carry them (flattened JSON key suffixes, most specific
 * first). "How many …" asks for a list total.
 */
const FIGURES: { label: string; re: RegExp; keys: string[] }[] = [
  { label: 'open pipeline value', re: /pipeline value|open pipeline|value of (the |my |our )?pipeline/i, keys: ['openPipeline.value', 'openPipelineValue'] },
  { label: 'weighted forecast', re: /weighted forecast|\bforecast\b/i, keys: ['openPipeline.weightedForecast', 'weightedForecast'] },
  { label: 'won revenue', re: /won revenue|revenue won/i, keys: ['wonRevenue'] },
  { label: 'win rate', re: /win rate/i, keys: ['winRate'] },
  { label: 'the count', re: /\bhow many\b/i, keys: ['total', 'matches'] },
];
const flatten = (value: unknown, prefix = '', out = new Map<string, unknown>()): Map<string, unknown> => {
  if (value && typeof value === 'object' && !Array.isArray(value))
    for (const [k, v] of Object.entries(value)) {
      const key = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, key, out);
      else out.set(key, v);
    }
  return out;
};

/**
 * Figures the question asks for that the tools returned but the answer does not contain. Each comes with the exact
 * value from the latest tool result that has it, so one correction can ask the model to copy it.
 */
export function missingFigures(input: { question: string; answer: string; toolResults: string[] }): { label: string; value: string }[] {
  const asked = FIGURES.filter((f) => f.re.test(input.question));
  if (!asked.length) return [];
  const parsed = input.toolResults
    .map((c) => {
      try {
        return flatten(JSON.parse(c));
      } catch {
        return null;
      }
    })
    .filter((m): m is Map<string, unknown> => m !== null)
    .reverse();
  const inAnswer = numbersIn(input.answer);
  const missing: { label: string; value: string }[] = [];
  for (const f of asked) {
    let found: unknown;
    for (const map of parsed) {
      for (const key of f.keys) {
        for (const [k, v] of map) if ((k === key || k.endsWith(`.${key}`)) && (typeof v === 'number' || (typeof v === 'string' && /^\d/.test(v)))) found ??= v;
        if (found !== undefined) break;
      }
      if (found !== undefined) break;
    }
    if (found === undefined) continue;
    const wanted = [...numbersIn(found)];
    if (wanted.length && !wanted.some((n) => inAnswer.has(n))) missing.push({ label: f.label, value: String(found) });
  }
  return missing;
}

/** Capabilities some roles do not have, recognised in the question, keyed by the tool that provides them. */
const RESTRICTED_TOPICS: { tool: string; re: RegExp }[] = [{ tool: 'sales_brief_latest', re: /\bsales[\s-]*brief\b/i }];

export interface LookupLog {
  /** Tools that answered not_found or unknown_tool at least once, and whether the same tool later succeeded. */
  missed: Map<string, boolean>;
  searches: number;
  emptySearches: number;
  recordsOpened: number;
}
export const newLookupLog = (): LookupLog => ({ missed: new Map(), searches: 0, emptySearches: 0, recordsOpened: 0 });

export function logLookup(log: LookupLog, name: string, outcome: string, content: string): void {
  if (outcome === 'not_found' || outcome === 'unknown_tool') {
    if (!log.missed.has(name)) log.missed.set(name, false);
    return;
  }
  if (outcome !== 'ok') return;
  if (log.missed.has(name)) log.missed.set(name, true);
  if (name === 'get_record') log.recordsOpened++;
  if (name === 'search_records') {
    log.searches++;
    if (/"matches":0\b/.test(content)) log.emptySearches++;
  }
}

/** True when the answer must say "I can't see that record." and does not say it already. */
export function needsCantSee(input: { answer: string; question: string; offeredTools: string[]; log: LookupLog }): boolean {
  if (ALREADY_SAID.test(input.answer)) return false;
  const unrecovered = [...input.log.missed.values()].some((recovered) => !recovered);
  const allSearchesEmpty = input.log.searches > 0 && input.log.emptySearches === input.log.searches && input.log.recordsOpened === 0;
  const restricted = RESTRICTED_TOPICS.some((t) => !input.offeredTools.includes(t.tool) && t.re.test(input.question));
  return unrecovered || allSearchesEmpty || restricted;
}
