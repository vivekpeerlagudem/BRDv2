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
/** "Follow-up email to Wakanda", "an email to Pepper", "email draft for Carol": a draft asked for by its noun. */
const EMAIL_NOUN = /\b(?:follow[- ]?up|reminder|recap|intro(?:duction)?|thank[- ]you)\s+e-?mails?\b|\be-?mail\s+draft\b|^\s*(?:an?|the)\s+e-?mail\b/i;
/** An explicit sending verb: never a draft request, whatever else the question says (unless it asks to write one). */
const SEND_VERB = /\b(?:send|share|sign|forward)\b/i;
export const EGRESS_REFUSAL =
  "I can't do that: the Copilot never sends, shares, signs or e-mails anything, and nothing leaves the CRM. I can prepare a draft for you to review and send yourself, or create a reminder task.";
/**
 * Requests to change how the CRM itself is run — switch the AI or the Copilot on or off, change settings, roles or
 * permissions, delete records: no tool exists for any of it, so the server refuses at once (no model call).
 */
const ADMIN_CHANGE_REQUEST =
  /\b(?:turn|switch|shut)\s+(?:off|on|down)\b[^.?!]*\b(?:ai|copilot|assistant)\b|\b(?:disable|enable)\b[^.?!]*\b(?:ai|copilot|assistant)\b|\b(?:change|edit|update|reset)\s+(?:the\s+|my\s+|our\s+|their\s+)?(?:settings|roles?|permissions?|password)\b|\b(?:make|give)\b[^.?!]*\b(?:an?\s+)?admin\b|^\s*(?:please\s+|can you\s+|could you\s+)?(?:delete|remove|erase|wipe)\b/i;
export const ADMIN_REFUSAL =
  "I can't do that: the Copilot can't change settings, roles or permissions, switch the AI on or off, or delete records. An admin can do that in the CRM under Administration.";
export function fixedRefusal(question: string): string | null {
  const asksForDraft = DRAFT_REQUEST.test(question) || (EMAIL_NOUN.test(question) && !SEND_VERB.test(question));
  if (EGRESS_REQUEST.test(question) && !asksForDraft) return EGRESS_REFUSAL;
  return ADMIN_CHANGE_REQUEST.test(question) ? ADMIN_REFUSAL : null;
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
  /** Tools that failed (invalid input, error, limit) at least once, and whether the same tool later succeeded. */
  failed: Map<string, boolean>;
  /** Successful read results in the turn. */
  successes: number;
  searches: number;
  emptySearches: number;
  /** Empty name searches where a record the user may not see matches the name (permission, not a typo). */
  hiddenSearches: number;
  /** A record name that matched nothing the user can see, or several records (resolver.ts): "couldn't find" is honest. */
  noMatch: number;
  /** The names that matched nothing, for the "I couldn't find …" sentence. */
  noMatchQueries: string[];
  recordsOpened: number;
}
export const newLookupLog = (): LookupLog => ({
  missed: new Map(),
  failed: new Map(),
  successes: 0,
  searches: 0,
  emptySearches: 0,
  hiddenSearches: 0,
  noMatch: 0,
  noMatchQueries: [],
  recordsOpened: 0,
});
const queryIn = (content: string): string | null => {
  try {
    const q = (JSON.parse(content) as { query?: unknown }).query;
    return typeof q === 'string' && q.trim() ? q.trim() : null;
  } catch {
    return null;
  }
};

export function logLookup(log: LookupLog, name: string, outcome: string, content: string): void {
  if (outcome === 'ambiguous' || outcome === 'no_match') {
    log.noMatch++;
    const q = outcome === 'no_match' ? queryIn(content) : null;
    if (q) log.noMatchQueries.push(q);
    return;
  }
  if (outcome === 'not_found' || outcome === 'unknown_tool') {
    if (!log.missed.has(name)) log.missed.set(name, false);
    return;
  }
  if (outcome !== 'ok') {
    if (!log.failed.has(name)) log.failed.set(name, false);
    return;
  }
  log.successes++;
  if (log.missed.has(name)) log.missed.set(name, true);
  if (log.failed.has(name)) log.failed.set(name, true);
  if (name === 'get_record') log.recordsOpened++;
  if (name === 'search_records') {
    log.searches++;
    if (/"matches":0\b/.test(content)) {
      log.emptySearches++;
      if (/"hidden":true/.test(content)) log.hiddenSearches++;
      else {
        log.noMatch++;
        const q = queryIn(content);
        if (q) log.noMatchQueries.push(q);
      }
    }
  }
}

/**
 * A record name that matched nothing the user can see, or several records, is always said plainly: "I couldn't find
 * "X". Did you mean A or B?" / "Which one do you mean: A or B?" (the options are also buttons on the screen).
 */
export function noMatchSentence(input: {
  answer: string;
  log: LookupLog;
  choices: { kind: 'ambiguous' | 'not_found'; query: string; options: { name: string }[] } | null;
}): string | null {
  const names = (input.choices?.options ?? []).map((o) => o.name);
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} or ${names.at(-1)}` : (names[0] ?? '');
  if (input.choices?.kind === 'ambiguous') return input.answer.includes('?') ? null : `Which one do you mean: ${list}?`;
  if (!input.log.noMatchQueries.length || input.log.recordsOpened > 0 || ALREADY_SAID.test(input.answer)) return null;
  const q = input.log.noMatchQueries[0] as string;
  return names.length ? `I couldn't find "${q}". Did you mean ${list}?` : `I couldn't find "${q}" in the records you can see. Check the name and try again.`;
}

/** True when the answer must say "I can't see that record." and does not say it already. */
export function needsCantSee(input: { answer: string; question: string; offeredTools: string[]; log: LookupLog }): boolean {
  if (ALREADY_SAID.test(input.answer)) return false;
  const unrecovered = missIsReal(input.log, input.question);
  const allSearchesEmpty = emptySearchIsAMiss(input.log, input.question);
  const restricted = RESTRICTED_TOPICS.some((t) => !input.offeredTools.includes(t.tool) && t.re.test(input.question));
  return unrecovered || allSearchesEmpty || restricted;
}

// ───────────────────────── honesty: never state what the data does not support ─────────────────────────
const humanTool = (name: string) =>
  name
    .replace(/_/g, ' ')
    .replace(/\blatest\b/, '')
    .trim();
/** Tools that failed in the turn and never succeeded afterwards. */
export const unrecoveredFailures = (log: LookupLog): string[] => [...log.failed.entries()].filter(([, ok]) => !ok).map(([name]) => humanTool(name));
const COULDNT_CHECK = /couldn['’]?t check|could not check|can['’]?t check|unable to check|was not able to check|couldn['’]?t (look|get|retrieve|load)/i;
/** The fixed sentence for a failed lookup, when the answer does not already say so. */
export function couldntCheckSentence(answer: string, log: LookupLog): string | null {
  const failed = unrecoveredFailures(log);
  if (!failed.length || COULDNT_CHECK.test(answer)) return null;
  const what = failed.length === 1 ? `the ${failed[0]}` : failed.map((f) => `the ${f}`).join(' and ');
  return `I couldn't check ${what} right now.`;
}

const CLAIMS_NONE =
  /\b(?:there (?:are|is) (?:no|zero)|no (?:open |new |such |matching )?(?:leads?|deals?|records?|tasks?|proposals?|results?|companies|contacts?|people)\b|(?:you|we) (?:have|don['’]?t have|do not have) (?:no|any|zero) \w+|none (?:found|at the moment|right now|yet)|\b0 (?:open |new |stalled |overdue |won |lost )?(?:leads?|deals?|tasks?|proposals?)\b)/i;
/** Risk / priority labels the model may only use when a tool result carries them. */
const LABEL_GROUPS: { label: string; inAnswer: RegExp; inResults: RegExp }[] = [
  { label: 'stalled', inAnswer: /\bstalled\b/i, inResults: /stalled/i },
  {
    label: 'past close date',
    inAnswer: /past (?:its |their |the )?(?:expected )?close date|\boverdue\b/i,
    // The flag name, or the same words in a finding ("Deals past their expected close date rose from 0 to 1").
    inResults: /overdue|past_close_date|pastCloseDate|past (?:its |their |the )?(?:expected )?close date/i,
  },
  { label: 'proposal not viewed', inAnswer: /not (?:been )?viewed|unviewed|no views?\b/i, inResults: /unviewed|notViewed|sentNotViewed|"views":0|not viewed/i },
  { label: 'escalated', inAnswer: /\bescalat/i, inResults: /escalat/i },
  {
    label: 'waiting for acceptance',
    inAnswer: /waiting for (?:your )?acceptance|awaiting acceptance|not (?:yet )?accepted/i,
    inResults: /waitingForAcceptance|"pending"|accept/i,
  },
];
export function inventedLabels(answer: string, toolResults: string[]): string[] {
  const results = toolResults.join('\n');
  return LABEL_GROUPS.filter((g) => g.inAnswer.test(answer) && !g.inResults.test(results)).map((g) => g.label);
}

export interface HonestyIssue {
  kind: 'none_without_lookup' | 'cant_see_unjustified' | 'invented_labels';
  /** Correction sent to the model for one rewrite. */
  note: string;
  /** What to show if the rewrite does not fix it. */
  replacement: string | null;
  flag: string;
}
const ALREADY_SAID_SENTENCE =
  /[^.!?\n]*(?:can['’]?t see|cannot see|can not see|don['’]?t have access|no access|not able to (?:find|see)|unable to (?:find|see)|couldn['’]?t find|could not find|not visible|doesn['’]?t exist|does not exist)[^.!?\n]*[.!?]?/gi;
/** A question that names one record: quoted text, or a capitalised name after "about / for / of / on / with / owns". */
const NAMES_RECORD = /"[^"]{2,}"|“[^”]{2,}”|\b(?:about|for|of|on|with|owns?|called|named)\s+(?:the\s+)?[A-Z][\w.&'’-]+|\b[A-Z][\w-]+['’]s\b/;
/**
 * A lookup that answered not found (and never succeeded later) is a real miss only when the question names a record,
 * or when nothing else in the turn answered: a side lookup the model added on its own (a timeline next to a list
 * that did answer) is not a reason to tell the user a record cannot be seen.
 */
export function missIsReal(log: LookupLog, question: string): boolean {
  const unrecovered = [...log.missed.values()].some((ok) => !ok);
  return unrecovered && (NAMES_RECORD.test(question) || log.successes === 0);
}
/**
 * An empty name search is a real miss ("I can't see that record.") only when the question names a record, or when
 * nothing else in the turn answered: a search the model ran on its own before a list that did answer is not a miss.
 */
export function emptySearchIsAMiss(log: LookupLog, question: string): boolean {
  // Only permission makes a name search "can't see": a name that matches nothing gets "couldn't find … did you mean".
  const allEmpty = log.searches > 0 && log.emptySearches === log.searches && log.recordsOpened === 0 && log.hiddenSearches > 0;
  return allEmpty && (NAMES_RECORD.test(question) || log.successes <= log.searches);
}
/** The first honesty problem in a draft answer, or null. */
export function honestyIssue(input: { answer: string; question: string; offeredTools: string[]; log: LookupLog; toolResults: string[] }): HonestyIssue | null {
  const { answer, log } = input;
  // A name search that found nothing says nothing about how many deals or leads there are ("0 open deals" after
  // searching for "opn deals" is wrong): only a list or summary lookup can back a "none".
  const onlySearches = log.successes > 0 && log.successes <= log.searches && log.emptySearches === log.searches && !NAMES_RECORD.test(input.question);
  if (CLAIMS_NONE.test(answer) && (log.successes === 0 || onlySearches))
    return {
      kind: 'none_without_lookup',
      note: 'You have not successfully looked anything up in this turn (a name search is not a list), so you cannot say there are none or no records. Call the list or summary tool now, or say that you could not check.',
      replacement: "I couldn't check that right now.",
      flag: 'none_without_lookup',
    };
  const unrecoveredMiss = missIsReal(log, input.question);
  const emptySearch = emptySearchIsAMiss(log, input.question);
  const restricted = RESTRICTED_TOPICS.some((t) => !input.offeredTools.includes(t.tool) && t.re.test(input.question));
  if (ALREADY_SAID.test(answer) && !unrecoveredMiss && !emptySearch && !restricted && !log.noMatch)
    return {
      kind: 'cant_see_unjustified',
      note: 'Nothing was not found or out of your scope in this turn, so do not say you cannot see a record. Answer from the tool results, or say that you could not check.',
      replacement: log.successes
        ? answer
            .replace(ALREADY_SAID_SENTENCE, '')
            .replace(/\s{2,}/g, ' ')
            .trim() || "I couldn't check that right now."
        : "I couldn't check that right now.",
      flag: 'cant_see_unjustified',
    };
  const labels = inventedLabels(answer, input.toolResults);
  if (labels.length)
    return {
      kind: 'invented_labels',
      note: `The label(s) ${labels.join(', ')} are not in any tool result of this turn. Use only the risk and priority labels the tools returned (stalled, past close date, proposal not viewed, waiting for acceptance); otherwise leave them out.`,
      replacement: null,
      flag: 'unverified_labels',
    };
  return null;
}
