/**
 * Fast paths: for the questions people ask most, routing (not the model) decides which read tools to run, so there is
 * no planning step. Then either
 *  - 'template': the one tool writes the whole answer in code (my day, who to call first, lead counts, at-risk deals,
 *    team performance, week summary) — no model call at all; or
 *  - 'phrase': the fast model writes the answer from the tool results in ONE step with no tools offered (deal counts,
 *    proposal status, a customer or the open record).
 * Anything else (actions, follow-ups that refer to an earlier answer, analysis, several topics) goes to the main model,
 * which plans its own tools. Rules are deterministic keyword patterns over the normalised question; a miss only costs
 * speed, never correctness, because the normal path still answers.
 */
import { normalizeQuestion } from '../../platform/question-normalize.ts';

// biome-ignore lint/suspicious/noExplicitAny: tool results are loosely typed JSON
type Json = Record<string, any>;
export interface PlannedCall {
  name: string;
  input: Record<string, unknown>;
}
/** One stage of tool calls; it may look at the results of the earlier stages (e.g. open what a search found). */
export type Stage = (earlier: { name: string; data: Json }[]) => PlannedCall[] | null;
export interface FastPath {
  name: string;
  mode: 'template' | 'phrase';
  stages: Stage[];
}

/** Questions that change something, or lean on an earlier answer, never take a fast path. */
const ACTION =
  /\b(?:create|add|make|set up|schedule|remind|save|note|log|accept|qualify|disqualify|convert|move|change|update|push|reassign|assign|mark|draft|score|close|send|share|delete|prepare|clean|turn|disable|enable|switch)\b/;
const REFERS_BACK = /\b(?:those|them|these|that one|the (?:first|second|third|last|other) one|and the|what about|week before|instead|same|again|it\b(?!s))/;

const MY_DAY = /\bmy day\b|what needs me|what should i (?:do|work on)(?: today)?\b|today'?s (?:plan|priorities)|start my day|what'?s on (?:my plate|today)/;
const CALL_FIRST =
  /\b(?:call|contact|phone|reach out to|follow up with) (?:first|next|today)\b|who (?:should|do) i (?:call|contact|phone)|which leads? (?:first|should i)/;
const LEAD_COUNTS =
  /how many (?:new |open |qualified )?leads|leads? (?:do i have|did i get|came in|in total)|total leads|lead (?:count|numbers|summary)|any new leads|waiting (?:to be |for )?accept|not (?:yet )?accepted/;
const RISK = /\b(?:at )?risks?\b|risky|need(?:s|ing)? attention|in trouble|slipping/;
const TEAM =
  /how (?:is|are) (?:my team|the team|each|every|everyone)|each (?:sales ?person|salesperson|rep|seller)|salespeople|sales people|team (?:performance|doing)|per (?:rep|person|salesperson)/;
// ... including "how many deals did we win / lose last week" (the brief's own weekly figures, not a deal list).
const WEEK =
  /how did we do|how was (?:the|this|last) week|week(?:ly)? summary|(?:this|last) week'?s (?:numbers|results|sales|figures)|\b(?:win|won|lose|lost)\b[^?]*\blast week\b/;
const DEAL_COUNT = /how many (?:(open|won|lost|stalled) )?(?:deals|opportunities)/;
const PROPOSALS = /\bproposals?\b/;
const PROPOSAL_STATUS = /viewed|opened|status|sent|accepted|declined|signed/;
const OPEN_SUMMARY =
  /^(?:summari[sz]e|tell me about|give me a summary of|what(?:'s| is) (?:happening|the status|the latest) (?:on|with)) (?:this|it)\b|^summari[sz]e\b(?! my| the team| our)/;
const NAMED = /^(?:tell me about|summari[sz]e|who is|what do we know about|give me a summary of|show me) "?([^"?]{2,80}?)"?\??$/i;

export function planFastPath(input: { question: string; open: { type: string; alias: string } | null; tools: string[] }): FastPath | null {
  const q = normalizeQuestion(input.question);
  const has = (t: string) => input.tools.includes(t);
  if (ACTION.test(q) || REFERS_BACK.test(q) || q.length < 6) return null;
  const one = (name: string, mode: FastPath['mode'], callInput: Record<string, unknown> = {}): FastPath | null =>
    has(name) ? { name, mode, stages: [() => [{ name, input: callInput }]] } : null;

  if (MY_DAY.test(q)) return one('my_day', 'template');
  if (CALL_FIRST.test(q)) return one('call_list', 'template');
  if (LEAD_COUNTS.test(q)) return one('lead_summary', 'template');
  if (TEAM.test(q)) return one('team_performance', 'template');
  if (WEEK.test(q)) return one('sales_brief_latest', 'template');
  // One-flag questions ("stalled deals", "past their close date") are lists, not the general risk view.
  if (RISK.test(q) && !/stalled|close date|not viewed/.test(q)) return one('deal_risks', 'template');
  const count = DEAL_COUNT.exec(q);
  if (count) {
    const word = count[1];
    return one('list_deals', 'phrase', word === 'stalled' ? { flag: 'stalled' } : word ? { status: word } : {});
  }
  if (PROPOSALS.test(q) && PROPOSAL_STATUS.test(q) && !/"/.test(input.question)) {
    const status = /\b(accepted|declined|signed)\b/.exec(q)?.[1];
    return one('list_proposals', 'phrase', status ? { status } : {});
  }
  if (input.open && OPEN_SUMMARY.test(q) && has('get_record')) return one('get_record', 'phrase', { ref: input.open.alias });
  const named = NAMED.exec(input.question.trim())?.[1]?.trim();
  if (named && has('search_records') && has('get_record') && !/\b(?:my|our|the team|deals|leads|tasks|proposals|pipeline)\b/i.test(named))
    return {
      name: 'customer_summary',
      mode: 'phrase',
      stages: [
        () => [{ name: 'search_records', input: { query: named } }],
        (earlier) => {
          const found = earlier.find((e) => e.name === 'search_records')?.data;
          if (!found?.matches) return null;
          const rows = (found.rows ?? []) as Json[];
          const company = rows.filter((r) => r.type === 'company');
          // The same rule as the search's own hint: one company and its own deals → open the company.
          const pick =
            typeof found.next === 'string' && company[0]
              ? company[0]
              : rows.filter((r) => r.type !== 'colleague').length === 1
                ? rows.find((r) => r.type !== 'colleague')
                : null;
          return pick ? [{ name: 'get_record', input: { ref: pick.ref } }] : null;
        },
      ],
    };
  return null;
}
