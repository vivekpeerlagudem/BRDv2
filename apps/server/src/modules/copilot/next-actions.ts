/**
 * One-click next actions after an answer (1–3 buttons): chosen by code from what was just done, or from the record the
 * answer was about. A button either sends a prompt to the Copilot ("Write a follow-up email for X") or opens a page.
 */
import { asc, eq } from 'drizzle-orm';
import { type AppContext, schema } from '../../platform/core.ts';
import type { ActionEvent } from './policy.ts';
import { hrefFor } from './verify.ts';

export interface NextAction {
  label: string;
  prompt?: string;
  href?: string;
}
interface Source {
  type: string;
  id: string;
  label: string;
}

async function nextStageName(ctx: AppContext, dealId: string): Promise<string | null> {
  const [d] = await ctx.db
    .select({ stageId: schema.deal.stageId, status: schema.deal.status, pipelineId: schema.deal.pipelineId })
    .from(schema.deal)
    .where(eq(schema.deal.id, dealId));
  if (d?.status !== 'open') return null;
  const stages = await ctx.db
    .select({ id: schema.pipelineStage.id, name: schema.pipelineStage.name, kind: schema.pipelineStage.kind })
    .from(schema.pipelineStage)
    .where(eq(schema.pipelineStage.pipelineId, d.pipelineId))
    .orderBy(asc(schema.pipelineStage.sortOrder));
  const open = stages.filter((s) => s.kind === 'open');
  const at = open.findIndex((s) => s.id === d.stageId);
  return at >= 0 && at < open.length - 1 ? (open[at + 1]?.name ?? null) : null;
}

export async function nextActions(
  ctx: AppContext,
  input: { actions: ActionEvent[]; sources: Source[]; labelOf: (type: string, id: string) => string | null },
): Promise<NextAction[]> {
  const last = [...input.actions].reverse().find((a) => ['executed', 'proposed', 'approved'].includes(a.status));
  if (last) {
    const label = last.target ? (input.labelOf(last.target.type, last.target.id) ?? 'it') : 'it';
    const open = last.href
      ? [{ label: last.tool === 'draft_proposal' ? 'Open the proposal' : last.tool === 'draft_message' ? 'Open the draft' : 'Open', href: last.href }]
      : [];
    if (last.tool === 'move_deal_stage') return [{ label: 'Write a follow-up e-mail', prompt: `Write a follow-up email for ${label}` }, ...open].slice(0, 3);
    if (last.tool === 'draft_message')
      return [...open, { label: 'Create a follow-up task', prompt: `Create a task to follow up with ${label} in 2 days` }].slice(0, 3);
    if (last.tool === 'draft_proposal') return [...open, { label: 'Write a follow-up e-mail', prompt: `Write a follow-up email for ${label}` }].slice(0, 3);
    return open;
  }
  const primary = input.sources.find((s) => ['deal', 'lead', 'contact', 'company'].includes(s.type));
  if (!primary) return [];
  const href = hrefFor({ type: primary.type, id: primary.id }) ?? undefined;
  const open: NextAction = { label: 'Open', ...(href ? { href } : {}) };
  if (primary.type === 'deal') {
    const next = await nextStageName(ctx, primary.id).catch(() => null);
    return [
      ...(next ? [{ label: `Move to ${next}`, prompt: `Move ${primary.label} to ${next}` }] : []),
      { label: 'Draft a follow-up e-mail', prompt: `Write a follow-up email for ${primary.label}` },
      { label: 'Create a task', prompt: `Create a task to follow up on ${primary.label} tomorrow` },
      open,
    ].slice(0, 3);
  }
  if (primary.type === 'lead')
    return [
      { label: 'Draft an intro e-mail', prompt: `Write an intro email to ${primary.label}` },
      { label: 'Convert to a deal', prompt: `Convert ${primary.label}` },
      open,
    ];
  return [
    { label: 'Draft a follow-up e-mail', prompt: `Write a follow-up email for ${primary.label}` },
    { label: 'Create a task', prompt: `Create a task to call ${primary.label} tomorrow` },
    open,
  ];
}
