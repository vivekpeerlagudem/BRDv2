/**
 * Deterministic answer tools for the questions people ask most. Each is ONE call, computed by code and scoped to the
 * user, and each writes its own answer (`answer`), so the model neither counts, sorts nor judges:
 *  - lead_summary: counts by status, created today / this week, assigned today, leads waiting for acceptance;
 *  - call_list: who to call first, ranked by the CRM's own rules (accept deadline → qualified → new by source → score
 *    → newest), each with its reason;
 *  - deal_risks: open deals with a CRM risk flag only (stalled, past close date, proposal not viewed, no next step).
 * Money is written "USD 120,000"; names come with their alias so the panel shows chips.
 */
import { and, asc, desc, eq, gte, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { recordScore, workAssignment } from '../../db/schema-copilot.ts';
import { type AppContext, ownerScope, schema, type UserActor } from '../../platform/core.ts';
import * as reporting from '../reporting.ts';
import { ALL, registerTools, type ToolDef } from './tools.ts';

// biome-ignore lint/suspicious/noExplicitAny: tool results are loosely typed JSON
type Json = Record<string, any>;
const tool = <S extends z.ZodObject>(def: ToolDef<S>): ToolDef => def as unknown as ToolDef;
const OPEN_ASSIGNMENT = ['pending', 'escalated_manager', 'escalated_admin'] as const;

/** Start of today / Monday of this week / first of this month, in the organisation's time zone, as instants. */
export function periodStarts(now: Date, timeZone: string): { today: Date; week: Date; month: Date; todayIso: string } {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const todayIso = `${get('year')}-${get('month')}-${get('day')}`;
  const weekday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(get('weekday'));
  const midnight = (iso: string) => {
    // The instant of local midnight: start from UTC midnight and shift by the zone's offset at that moment.
    const utc = new Date(`${iso}T00:00:00Z`);
    const local = new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', hour12: false, minute: 'numeric' }).formatToParts(utc);
    const h = Number(local.find((p) => p.type === 'hour')?.value ?? 0) % 24;
    const m = Number(local.find((p) => p.type === 'minute')?.value ?? 0);
    return new Date(utc.getTime() - (h * 60 + m) * 60_000 + (h > 12 ? 24 * 3_600_000 : 0));
  };
  const today = midnight(todayIso);
  const week = new Date(today.getTime() - Math.max(0, weekday) * 86_400_000);
  const month = midnight(`${todayIso.slice(0, 8)}01`);
  return { today, week, month, todayIso };
}

export const money = (currency: string, v: string | number | null | undefined): string => {
  const n = Number(v ?? 0);
  const cents = Math.round(n * 100) % 100 !== 0;
  return `${currency} ${n.toLocaleString('en-US', { minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: 2 })}`;
};
const possessive = (actor: UserActor) => (actor.role === 'admin' ? "the company's" : actor.role === 'sales_manager' ? "your team's" : 'your');
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const timeLeft = (due: Date, now: Date): string => {
  const mins = Math.round((due.getTime() - now.getTime()) / 60_000);
  const abs = Math.abs(mins);
  const text = abs >= 60 ? `${Math.floor(abs / 60)} h ${abs % 60} min` : `${abs} min`;
  return mins >= 0 ? `${text} left` : `overdue by ${text}`;
};
const leadVisible = (actor: UserActor) => ownerScope(actor, schema.lead.ownerId, 'deals', 'lead.view');

async function assignmentsWaiting(ctx: AppContext, actor: UserActor) {
  const mine = actor.role === 'salesperson';
  return ctx.db
    .select({
      id: workAssignment.id,
      recordType: workAssignment.recordType,
      recordId: workAssignment.recordId,
      label: workAssignment.recordLabel,
      assigneeId: workAssignment.assigneeId,
      assignee: schema.appUserProfile.fullName,
      dueAt: workAssignment.acceptDueAt,
      assignedAt: workAssignment.assignedAt,
      status: workAssignment.status,
    })
    .from(workAssignment)
    .innerJoin(schema.appUserProfile, eq(schema.appUserProfile.userId, workAssignment.assigneeId))
    .where(
      and(
        inArray(workAssignment.status, [...OPEN_ASSIGNMENT]),
        mine ? eq(workAssignment.assigneeId, actor.userId) : actor.role === 'admin' ? sql`true` : inArray(workAssignment.assigneeId, actor.teamScopeIds),
      ),
    )
    .orderBy(asc(workAssignment.acceptDueAt));
}

// ───────────────────────── lead_summary ─────────────────────────
const leadSummary = tool({
  name: 'lead_summary',
  description:
    'ONE call for lead counts in the user\'s scope: total and by status (new, working, qualified, unqualified, converted), created today and this week, assigned today, and the leads still waiting to be accepted with the time left. Use it for "how many leads", "leads today / this week", "new leads".',
  tier: 'read',
  roles: ALL,
  input: z.object({}),
  async run(env) {
    const { ctx, actor, turn } = env;
    const now = ctx.now();
    const { today, week, todayIso } = periodStarts(now, env.settings.timeZone);
    const live = and(isNull(schema.lead.archivedAt), leadVisible(actor));
    const [counts] = await ctx.db
      .select({
        total: sql<number>`count(*)::int`,
        new: sql<number>`count(*) filter (where ${schema.lead.status} = 'new')::int`,
        working: sql<number>`count(*) filter (where ${schema.lead.status} = 'working')::int`,
        qualified: sql<number>`count(*) filter (where ${schema.lead.status} = 'qualified')::int`,
        unqualified: sql<number>`count(*) filter (where ${schema.lead.status} = 'unqualified')::int`,
        converted: sql<number>`count(*) filter (where ${schema.lead.status} = 'converted')::int`,
        createdToday: sql<number>`count(*) filter (where ${schema.lead.createdAt} >= ${today.toISOString()}::timestamptz)::int`,
        createdThisWeek: sql<number>`count(*) filter (where ${schema.lead.createdAt} >= ${week.toISOString()}::timestamptz)::int`,
      })
      .from(schema.lead)
      .where(live);
    const waiting = (await assignmentsWaiting(ctx, actor)).filter((a) => a.recordType === 'lead');
    const assignedToday = waiting.filter((a) => a.assignedAt >= today).length;
    const [assignedTodayAll] = await ctx.db
      .select({ n: sql<number>`count(*)::int` })
      .from(workAssignment)
      .where(
        and(
          eq(workAssignment.recordType, 'lead'),
          gte(workAssignment.assignedAt, today),
          actor.role === 'salesperson'
            ? eq(workAssignment.assigneeId, actor.userId)
            : actor.role === 'admin'
              ? sql`true`
              : inArray(workAssignment.assigneeId, actor.teamScopeIds),
        ),
      );
    return {
      data: {
        scope: possessive(actor),
        today: todayIso,
        total: counts?.total ?? 0,
        byStatus: {
          new: counts?.new ?? 0,
          working: counts?.working ?? 0,
          qualified: counts?.qualified ?? 0,
          unqualified: counts?.unqualified ?? 0,
          converted: counts?.converted ?? 0,
        },
        createdToday: counts?.createdToday ?? 0,
        createdThisWeek: counts?.createdThisWeek ?? 0,
        assignedToday: assignedTodayAll?.n ?? assignedToday,
        waitingForAcceptance: waiting.map((a) => ({
          ref: turn.aliases.alias('lead', a.recordId, a.label),
          name: a.label,
          assignee: a.assignee,
          timeLeft: timeLeft(a.dueAt, now),
          status: a.status,
        })),
      },
    };
  },
  answer(d: Json) {
    const s = d.byStatus ?? {};
    const lines = [
      `${d.scope === 'your' ? 'You have' : `${d.scope[0].toUpperCase()}${d.scope.slice(1)} leads:`} ${plural(d.total, 'lead')} in total: ${s.new} new, ${s.working} working, ${s.qualified} qualified, ${s.unqualified} unqualified, ${s.converted} converted.`,
      `Created today: ${d.createdToday}. Created this week: ${d.createdThisWeek}. Assigned today: ${d.assignedToday}.`,
    ];
    const w = (d.waitingForAcceptance ?? []) as Json[];
    lines.push(
      w.length
        ? `Waiting for acceptance: ${w.map((a) => `${a.name} [${a.ref}] (${d.scope === 'your' ? '' : `${a.assignee}, `}${a.timeLeft})`).join('; ')}.`
        : 'No lead is waiting for acceptance.',
    );
    return lines.join('\n');
  },
});

// ───────────────────────── call_list ─────────────────────────
const SOURCE_RANK: Record<string, number> = { referral: 1, 'web form': 2, web_form: 2, website: 2, event: 3 };
const callList = tool({
  name: 'call_list',
  description:
    'ONE call for "who should I call first": the user\'s leads ranked by the CRM\'s rules — a lead waiting for acceptance (closest deadline first), then qualified leads, then new leads by source (referral, web form, event), lead score and newest — each with its reason. Never rank leads yourself.',
  tier: 'read',
  roles: ALL,
  input: z.object({ limit: z.number().int().min(1).max(10).optional() }),
  async run(env, input) {
    const { ctx, actor, turn } = env;
    const now = ctx.now();
    // At least the top 3: "who first" needs the runners-up too (a model often asks for limit 1).
    const limit = Math.max(3, input.limit ?? 10);
    const waiting = (await assignmentsWaiting(ctx, actor)).filter((a) => a.recordType === 'lead');
    const waitingIds = new Set(waiting.map((a) => a.recordId));
    // Salespeople: their own leads. Managers and admins: their own leads when they have any, else the whole scope.
    const ownRows = await ctx.db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.lead)
      .where(and(isNull(schema.lead.archivedAt), eq(schema.lead.ownerId, actor.userId), inArray(schema.lead.status, ['new', 'working', 'qualified'])));
    const own = actor.role === 'salesperson' || (ownRows[0]?.n ?? 0) > 0;
    const leads = await ctx.db
      .select({
        id: schema.lead.id,
        name: schema.lead.name,
        company: schema.lead.companyName,
        status: schema.lead.status,
        source: schema.lead.source,
        createdAt: schema.lead.createdAt,
        owner: schema.appUserProfile.fullName,
        score: recordScore.score,
        band: recordScore.band,
      })
      .from(schema.lead)
      .innerJoin(schema.appUserProfile, eq(schema.appUserProfile.userId, schema.lead.ownerId))
      .leftJoin(recordScore, and(eq(recordScore.recordType, 'lead'), eq(recordScore.recordId, schema.lead.id)))
      .where(
        and(
          isNull(schema.lead.archivedAt),
          own ? eq(schema.lead.ownerId, actor.userId) : leadVisible(actor),
          inArray(schema.lead.status, ['new', 'working', 'qualified']),
        ),
      )
      .orderBy(desc(schema.lead.createdAt));
    const rank = (l: (typeof leads)[number]) => {
      if (waitingIds.has(l.id)) return 0;
      if (l.status === 'qualified') return 1;
      if (l.status === 'working') return 2;
      return 3;
    };
    const sorted = [...leads].sort((a, b) => {
      const r = rank(a) - rank(b);
      if (r) return r;
      if (rank(a) === 0) {
        const da = waiting.find((w) => w.recordId === a.id)?.dueAt.getTime() ?? 0;
        const db = waiting.find((w) => w.recordId === b.id)?.dueAt.getTime() ?? 0;
        return da - db;
      }
      const sa = SOURCE_RANK[(a.source ?? '').toLowerCase()] ?? 9;
      const sb = SOURCE_RANK[(b.source ?? '').toLowerCase()] ?? 9;
      if (sa !== sb) return sa - sb;
      if ((b.score ?? -1) !== (a.score ?? -1)) return (b.score ?? -1) - (a.score ?? -1);
      return b.createdAt.getTime() - a.createdAt.getTime();
    });
    const rows = sorted.slice(0, limit).map((l, i) => {
      const w = waiting.find((x) => x.recordId === l.id);
      const reasons: string[] = [];
      if (w) reasons.push(`waiting for acceptance, ${timeLeft(w.dueAt, now)}`);
      else if (l.status === 'qualified') reasons.push('qualified');
      else if (l.status === 'working') reasons.push('being worked');
      else reasons.push(`new lead${l.source ? ` from ${l.source}` : ''}`);
      if (l.score !== null && l.score !== undefined) reasons.push(`score ${l.score} (${l.band})`);
      return {
        rank: i + 1,
        ref: turn.aliases.alias('lead', l.id, l.name),
        name: l.name,
        company: l.company,
        status: l.status,
        owner: l.owner,
        reason: reasons.join(', '),
      };
    });
    return { data: { scope: own ? 'own' : possessive(actor), openLeads: leads.length, listed: rows.length, rows } };
  },
  answer(d: Json) {
    const rows = (d.rows ?? []) as Json[];
    if (!rows.length)
      return `${d.scope === 'own' ? 'You have' : `${d.scope[0].toUpperCase()}${d.scope.slice(1)} team has`} no open leads to call: none waiting for acceptance, and no new, working or qualified leads.`;
    const first = rows[0] as Json;
    const lines = rows.map(
      (r) => `${r.rank}. ${r.name}${r.company ? ` – ${r.company}` : ''} [${r.ref}]${d.scope === 'own' ? '' : ` (${r.owner})`}: ${r.reason}.`,
    );
    return `Call ${first.name} first.\n${lines.join('\n')}${d.openLeads > rows.length ? `\n(${d.openLeads - rows.length} more open leads not listed.)` : ''}`;
  },
});

// ───────────────────────── deal_risks ─────────────────────────
const RISK_TEXT: Record<string, string> = {
  stalled: 'stalled',
  overdue: 'past its close date',
  unviewed_proposal: 'proposal sent but not viewed',
  no_next_step: 'no next step (no open task)',
};
const dealRisks = tool({
  name: 'deal_risks',
  description:
    'ONE call for deals at risk in the user\'s scope, from the CRM\'s own flags only: stalled, past close date, proposal sent but not viewed, no next step (no open task). Use it for "which deals are at risk / need attention / stalled". Never judge risk yourself.',
  tier: 'read',
  roles: ALL,
  input: z.object({}),
  async run(env) {
    const { ctx, actor, turn } = env;
    const r = await reporting.reportOverview(ctx, actor, reporting.reportQuery.parse({}));
    const openDeals = await ctx.db
      .select({ id: schema.deal.id, name: schema.deal.name, amount: schema.deal.amount, ownerId: schema.deal.ownerId })
      .from(schema.deal)
      .where(and(eq(schema.deal.status, 'open'), isNull(schema.deal.archivedAt), ownerScope(actor, schema.deal.ownerId, 'deals')));
    const withTask = new Set(
      (
        await ctx.db
          .select({ id: schema.task.relatedId })
          .from(schema.task)
          .where(
            and(
              eq(schema.task.relatedType, 'deal'),
              eq(schema.task.status, 'open'),
              inArray(schema.task.relatedId, openDeals.map((d) => d.id).concat(['00000000-0000-0000-0000-000000000000'])),
            ),
          )
      ).map((t) => t.id),
    );
    const rows = new Map<string, Json>();
    for (const a of r.attention as {
      dealId: string;
      name: string;
      owner: string;
      stage: string;
      amount: string | null;
      reasons: string[];
      daysSinceActivity: number;
    }[]) {
      rows.set(a.dealId, {
        ref: turn.aliases.alias('deal', a.dealId, a.name),
        name: a.name,
        owner: a.owner,
        stage: a.stage,
        amount: a.amount,
        risks: [...a.reasons],
        daysSinceActivity: a.daysSinceActivity,
      });
    }
    for (const d of openDeals) {
      if (withTask.has(d.id)) continue;
      const row = rows.get(d.id);
      if (row) row.risks.push('no_next_step');
      else {
        const [full] = await ctx.db
          .select({ stage: schema.pipelineStage.name, owner: schema.appUserProfile.fullName, last: schema.deal.lastActivityAt, created: schema.deal.createdAt })
          .from(schema.deal)
          .innerJoin(schema.pipelineStage, eq(schema.pipelineStage.id, schema.deal.stageId))
          .innerJoin(schema.appUserProfile, eq(schema.appUserProfile.userId, schema.deal.ownerId))
          .where(eq(schema.deal.id, d.id));
        rows.set(d.id, {
          ref: turn.aliases.alias('deal', d.id, d.name),
          name: d.name,
          owner: full?.owner ?? '',
          stage: full?.stage ?? '',
          amount: d.amount,
          risks: ['no_next_step'],
          daysSinceActivity: Math.floor((ctx.now().getTime() - new Date(full?.last ?? full?.created ?? ctx.now()).getTime()) / 86_400_000),
        });
      }
    }
    const list = [...rows.values()].sort((a, b) => Number(b.amount ?? 0) - Number(a.amount ?? 0));
    return { data: { scope: possessive(actor), currency: r.currency, openDeals: openDeals.length, atRisk: list.length, rows: list } };
  },
  answer(d: Json) {
    const rows = (d.rows ?? []) as Json[];
    const who = d.scope[0].toUpperCase() + d.scope.slice(1);
    if (!rows.length)
      return `None of ${d.scope} ${plural(d.openDeals, 'open deal')} has a risk flag (stalled, past close date, proposal not viewed, or no next step).`;
    const lines = rows.map(
      (r) =>
        `- ${r.name} [${r.ref}] (${r.owner}, ${r.stage}, ${money(d.currency, r.amount)}): ${(r.risks as string[]).map((k) => RISK_TEXT[k] ?? k).join('; ')}${(r.risks as string[]).includes('stalled') ? `, ${r.daysSinceActivity} days without activity` : ''}.`,
    );
    return `${who} deals at risk: ${rows.length} of ${plural(d.openDeals, 'open deal')}.\n${lines.join('\n')}`;
  },
});

registerTools([leadSummary, callList, dealRisks]);
export const SUMMARY_TOOLS = [leadSummary, callList, dealRisks];
/** The small set of risk / priority labels the model may use only when a tool result carries them. */
export const CRM_LABELS = RISK_TEXT;
