/**
 * prepare_tomorrow: "prepare me for tomorrow" as ONE code-written checklist of the user's own work, each item with a
 * one-click action the panel shows as a button (draft the reminder, follow up, accept the lead, open the record):
 *   tasks due by the end of tomorrow (overdue first) · own deals closing within 7 days or past their close date ·
 *   proposals sent and not answered · stalled deals · leads waiting for the user to accept them.
 */
import { and, asc, eq, inArray, isNull, lte } from 'drizzle-orm';
import { z } from 'zod';
import { workAssignment } from '../../db/schema-copilot.ts';
import { schema } from '../../platform/core.ts';
import { ALL, registerTools, type ToolDef } from './tools.ts';

// biome-ignore lint/suspicious/noExplicitAny: tool results are loosely typed JSON
type Json = Record<string, any>;
const DAY = 86_400_000;
const isoIn = (d: Date, tz: string) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);

export interface ChecklistItem {
  text: string;
  ref: string | null;
  actions: { label: string; prompt?: string; href?: string }[];
}

const prepareTomorrow = {
  name: 'prepare_tomorrow',
  description:
    'ONE call for "prepare me for tomorrow": the user\'s own checklist (tasks due, deals closing soon or stalled, proposals waiting for an answer, leads to accept), each item with a one-click next action.',
  tier: 'read',
  roles: ALL,
  input: z.object({}),
  async run(env) {
    const { ctx, actor, turn, settings } = env;
    const tz = settings.timeZone;
    const now = ctx.now();
    const tomorrow = isoIn(new Date(now.getTime() + DAY), tz);
    const endOfTomorrow = new Date(`${tomorrow}T23:59:59Z`);
    const weekAhead = isoIn(new Date(now.getTime() + 7 * DAY), tz);
    const items: ChecklistItem[] = [];
    const dealPath = (id: string) => `/deals/${id}`;

    const tasks = await ctx.db
      .select({
        id: schema.task.id,
        title: schema.task.title,
        dueAt: schema.task.dueAt,
        relatedType: schema.task.relatedType,
        relatedId: schema.task.relatedId,
      })
      .from(schema.task)
      .where(and(eq(schema.task.assigneeId, actor.userId), eq(schema.task.status, 'open'), lte(schema.task.dueAt, endOfTomorrow)))
      .orderBy(asc(schema.task.dueAt))
      .limit(10);
    for (const t of tasks) {
      const overdue = t.dueAt < now && isoIn(t.dueAt, tz) < isoIn(now, tz);
      const href =
        t.relatedType === 'lead'
          ? `/leads?lead=${t.relatedId}`
          : `/${{ deal: 'deals', company: 'companies', contact: 'contacts' }[t.relatedType]}/${t.relatedId}`;
      items.push({ text: `${overdue ? 'Overdue task' : 'Task'}: ${t.title} (due ${isoIn(t.dueAt, tz)})`, ref: null, actions: [{ label: 'Open', href }] });
    }

    const deals = await ctx.db
      .select({
        id: schema.deal.id,
        name: schema.deal.name,
        closeDate: schema.deal.closeDate,
        stage: schema.pipelineStage.name,
      })
      .from(schema.deal)
      .innerJoin(schema.pipelineStage, eq(schema.pipelineStage.id, schema.deal.stageId))
      .where(and(eq(schema.deal.ownerId, actor.userId), eq(schema.deal.status, 'open'), isNull(schema.deal.archivedAt)));
    const ids = deals.map((d) => d.id).concat(['00000000-0000-0000-0000-000000000000']);
    const stalled = new Set(
      (
        await ctx.db
          .select({ id: schema.dealFlag.dealId })
          .from(schema.dealFlag)
          .where(and(inArray(schema.dealFlag.dealId, ids), eq(schema.dealFlag.kind, 'stalled'), isNull(schema.dealFlag.clearedAt)))
      ).map((f) => f.id),
    );
    const waiting = await ctx.db
      .select({ dealId: schema.proposal.dealId, title: schema.proposal.title, status: schema.proposal.status })
      .from(schema.proposal)
      .where(and(inArray(schema.proposal.dealId, ids), inArray(schema.proposal.status, ['sent', 'viewed'])));
    for (const d of deals) {
      const ref = turn.aliases.alias('deal', d.id, d.name);
      const close = d.closeDate ? String(d.closeDate).slice(0, 10) : null;
      const p = waiting.find((w) => w.dealId === d.id);
      if (p)
        items.push({
          text: `${d.name}: proposal "${p.title}" ${p.status === 'viewed' ? 'viewed but not answered' : 'sent, not viewed yet'}`,
          ref,
          actions: [
            { label: 'Draft a proposal reminder', prompt: `Write a proposal reminder email for ${d.name}` },
            { label: 'Open', href: dealPath(d.id) },
          ],
        });
      if (stalled.has(d.id))
        items.push({
          text: `${d.name}: stalled in ${d.stage}`,
          ref,
          actions: [
            { label: 'Follow up', prompt: `Follow up on ${d.name}` },
            { label: 'Open', href: dealPath(d.id) },
          ],
        });
      if (close && close <= weekAhead)
        items.push({
          text: `${d.name}: ${close < isoIn(now, tz) ? `past its expected close date (${close})` : `expected to close on ${close}`}`,
          ref,
          actions: [
            { label: 'Move the close date', prompt: `Change the close date of ${d.name} to next friday` },
            { label: 'Open', href: dealPath(d.id) },
          ],
        });
    }

    const leads = await ctx.db
      .select({ id: workAssignment.recordId, type: workAssignment.recordType, label: workAssignment.recordLabel })
      .from(workAssignment)
      .where(and(eq(workAssignment.assigneeId, actor.userId), eq(workAssignment.status, 'pending')))
      .limit(5);
    for (const l of leads)
      items.push({
        text: `New lead waiting for you to accept it: ${l.label}`,
        ref: l.type === 'lead' ? turn.aliases.alias('lead', l.id, l.label) : null,
        actions: [{ label: 'Accept it', prompt: `Accept the lead ${l.label}` }],
      });

    return { data: { tomorrow, items: items.slice(0, 15), more: Math.max(0, items.length - 15) } };
  },
  answer(d: Json) {
    const items = (d.items ?? []) as ChecklistItem[];
    if (!items.length)
      return `Nothing is waiting for you for tomorrow (${d.tomorrow}): no tasks due, no proposals waiting, no stalled deals, no leads to accept.`;
    const lines = items.map((i) => `- ${i.text}${i.ref ? ` [${i.ref}]` : ''}`);
    return `Your checklist for tomorrow (${d.tomorrow}), ${items.length} item${items.length === 1 ? '' : 's'}:\n${lines.join('\n')}${d.more ? `\n…and ${d.more} more.` : ''}`;
  },
} as ToolDef<z.ZodObject>;

registerTools([prepareTomorrow as unknown as ToolDef]);
