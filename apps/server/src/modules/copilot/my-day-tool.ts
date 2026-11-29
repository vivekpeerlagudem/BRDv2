/**
 * my_day: the role home card as a Copilot answer, in ONE call from precomputed data (home-data.ts) — for a
 * salesperson the leads to accept, tasks due, deals at risk and proposals viewed but not answered; for a manager the
 * team's waiting and escalated leads, stalled deals by rep, approvals waiting and the forecast against last week; for
 * an admin the company pipeline, deals won this week, lead throughput and response times. Its answer is written by
 * code, so "what's my day" needs no model step at all.
 */
import { z } from 'zod';
import { homeData } from './home-data.ts';
import { CRM_LABELS, money } from './summary-tools.ts';
import { ALL, registerTools, type ToolDef, type ToolEnv } from './tools.ts';

// biome-ignore lint/suspicious/noExplicitAny: tool results are loosely typed JSON
type Json = Record<string, any>;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const dayTime = (v: unknown, timeZone: string) =>
  v
    ? new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(
        new Date(String(v)),
      )
    : '';

const myDayTool = {
  name: 'my_day',
  description:
    'ONE call for "what is my day / what needs me / prepare me for today / how is my team / how is the company today": the role card the dashboard shows (salesperson: leads to accept, tasks due, deals at risk, proposals viewed but not answered; manager: waiting and escalated leads, stalled deals by rep, approvals waiting, forecast vs last week; admin: pipeline, won this week, lead throughput, response times). Precomputed, instant.',
  tier: 'read',
  roles: ALL,
  input: z.object({}),
  async run(env: ToolEnv) {
    const d = (await homeData(env.ctx, env.actor)) as Json;
    const alias = (type: 'deal' | 'lead', id: string, label: string) => env.turn.aliases.alias(type, id, label);
    const base = { kind: d.kind, timeZone: env.settings.timeZone, currency: env.settings.currency };
    if (d.kind === 'my_day') {
      const risky = new Map<string, Json>();
      for (const x of d.dealsAtRisk as Json[]) {
        const r = risky.get(x.id) ?? { ref: alias('deal', x.id, x.name), name: x.name, amount: x.amount, risk: [] as string[] };
        r.risk.push(x.kind);
        risky.set(x.id, r);
      }
      return {
        data: {
          ...base,
          leadsToAccept: (d.leadsToAccept as Json[]).map((l) => ({
            ref: alias(l.recordType === 'deal' ? 'deal' : 'lead', l.recordId, l.label),
            name: l.label,
            due: l.due,
            overdue: l.overdue,
          })),
          tasksDue: (d.tasksDue as Json[]).map((t) => ({ title: t.title, due: t.due, overdue: t.overdue })),
          dealsAtRisk: [...risky.values()],
          proposalsViewedNotAnswered: (d.proposalsViewedNotAnswered as Json[]).map((p) => ({
            ref: alias('deal', p.dealId, p.dealName),
            deal: p.dealName,
            title: p.title,
          })),
        },
      };
    }
    if (d.kind === 'my_team')
      return {
        data: {
          ...base,
          counts: d.counts,
          approvalsWaiting: d.approvalsWaiting,
          forecast: d.forecast,
          stalledByRep: (d.stalledByRep as Json[]).map((r) => ({ owner: r.owner, deals: r.deals })),
          pending: (d.pendingAssignments as Json[]).map((a) => ({ name: a.label, assignee: a.assignee, due: a.due })),
          escalated: (d.escalatedAssignments as Json[]).map((a) => ({ name: a.label, assignee: a.assignee })),
        },
      };
    return {
      data: {
        ...base,
        pipeline: d.pipeline,
        wonThisWeek: d.wonThisWeek,
        throughput30Days: d.throughput30Days,
        responseTimes30Days: d.responseTimes30Days,
        salesBrief: d.salesBrief,
      },
    };
  },
  answer(d: Json) {
    const tz = String(d.timeZone ?? 'UTC');
    const cur = String(d.currency ?? 'USD');
    if (d.kind === 'my_day') {
      const leads = d.leadsToAccept as Json[];
      const tasks = d.tasksDue as Json[];
      const risks = d.dealsAtRisk as Json[];
      const viewed = d.proposalsViewedNotAnswered as Json[];
      if (!leads.length && !tasks.length && !risks.length && !viewed.length)
        return 'Nothing needs you right now: no leads to accept, no tasks due, no deals at risk and no proposals waiting for an answer.';
      return [
        `Your day: ${plural(leads.length, 'lead')} to accept, ${plural(tasks.length, 'task')} due, ${plural(risks.length, 'deal')} at risk, ${plural(viewed.length, 'proposal')} viewed but not answered.`,
        ...leads.map((l) => `- Accept ${l.name} [${l.ref}]${l.overdue ? ' (overdue)' : ` by ${dayTime(l.due, tz)}`}.`),
        ...tasks.map((t) => `- Task: ${t.title}${t.overdue ? ' (overdue)' : `, due ${dayTime(t.due, tz)}`}.`),
        ...risks.map((r) => `- ${r.name} [${r.ref}] (${money(cur, r.amount)}): ${(r.risk as string[]).map((k) => CRM_LABELS[k] ?? k).join('; ')}.`),
        ...viewed.map((p) => `- ${p.deal} [${p.ref}]: the proposal was viewed and not answered yet.`),
      ].join('\n');
    }
    if (d.kind === 'my_team') {
      const f = d.forecast as Json;
      const stalled = (d.stalledByRep as Json[]).map((r) => `${r.owner} ${r.deals}`).join(', ');
      return [
        `Your team: ${plural(Number(d.counts.pending), 'lead')} waiting for a rep, ${plural(Number(d.counts.escalated), 'lead')} escalated, ${plural(Number(d.counts.stalledDeals), 'stalled deal')}${stalled ? ` (${stalled})` : ''}, ${plural(Number(d.approvalsWaiting), 'card')} waiting for your OK.`,
        `Weighted forecast ${money(cur, f.weightedNow)} (a week ago ${money(cur, f.weightedLastWeek)}).`,
        ...(d.pending as Json[]).map((a) => `- ${a.name}: waiting for ${a.assignee}, due ${dayTime(a.due, tz)}.`),
        ...(d.escalated as Json[]).map((a) => `- ${a.name}: escalated (${a.assignee} did not accept in time).`),
      ].join('\n');
    }
    const p = d.pipeline as Json;
    const w = d.wonThisWeek as Json;
    const t = d.throughput30Days as Json;
    const rt = d.responseTimes30Days as Json;
    const b = d.salesBrief as Json | null;
    return [
      `Company: ${plural(Number(p.openDeals), 'open deal')} worth ${money(cur, p.openValue)} (weighted ${money(cur, p.weightedNow)}, a week ago ${money(cur, p.weightedLastWeek)}).`,
      `Won this week: ${plural(Number(w.deals), 'deal')}, ${money(cur, w.value)}.`,
      `Last 30 days: ${t.leads} leads, ${t.opportunities} new opportunities, ${t.won} won.`,
      rt.medianMinutesToAccept === null
        ? 'Lead response: no accepted assignments in the last 30 days.'
        : `Lead response: median ${rt.medianMinutesToAccept} min to accept, ${rt.acceptedWithinSlaPercent} % within the time limit.`,
      b ? `Sales Brief ${String(b.weekFrom).slice(0, 10)} to ${String(b.weekTo).slice(0, 10)}: ${b.approved ? 'approved' : b.status}.` : 'No Sales Brief yet.',
    ].join('\n');
  },
} as unknown as ToolDef;
registerTools([myDayTool]);
export const MY_DAY_TOOL = myDayTool;
