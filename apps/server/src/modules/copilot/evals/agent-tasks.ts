/**
 * The AGENT suite: requests to DO something, checked in the DATABASE (not only in the answer text), over the small
 * demo story. Typo / partial-name / dash moves, from → to moves, "this" (page context), the approval path (the card is
 * approved as the user, then the change is checked), e-mail drafts on the record and its timeline, a proposal from
 * the template, multi-step jobs, lead tasks, permissions. Each task's automatic changes are undone after grading
 * (harness), so tasks do not affect each other; approval tasks come last and use records nothing else needs.
 *
 *   pnpm copilot:eval --suite agent [--provider openai] [--runs 3]
 */
import { and, desc, eq, sql } from 'drizzle-orm';
import { schema } from '../../../platform/core.ts';
import type { EvalTask, PreparedTask, World } from './tasks.ts';

const EN_DASH = String.fromCodePoint(0x2013);
async function deal(w: World, prefix: string) {
  const [d] = await w.ctx.db
    .select({ id: schema.deal.id, name: schema.deal.name, amount: schema.deal.amount, stageId: schema.deal.stageId })
    .from(schema.deal)
    .where(sql`${schema.deal.name} like ${`${prefix}%`}`);
  if (!d) throw new Error(`agent: no deal "${prefix}"`);
  return d;
}
async function stageOf(w: World, dealId: string) {
  const [r] = await w.ctx.db
    .select({ stage: schema.pipelineStage.name, status: schema.deal.status, closeDate: schema.deal.closeDate })
    .from(schema.deal)
    .innerJoin(schema.pipelineStage, eq(schema.pipelineStage.id, schema.deal.stageId))
    .where(eq(schema.deal.id, dealId));
  return r;
}
async function leadId(w: World, name: string) {
  const [l] = await w.ctx.db.select({ id: schema.lead.id, status: schema.lead.status }).from(schema.lead).where(eq(schema.lead.name, name));
  if (!l) throw new Error(`agent: no lead "${name}"`);
  return l;
}
const t = (id: string, prepare: (w: World) => Promise<PreparedTask>): EvalTask => ({ id, category: 'agent', prepare });
const verifiedAction = (run: { actions: { tool: string; status: string; result: unknown }[] }, tool: string, status = 'executed') => {
  const a = run.actions.find((x) => x.tool === tool);
  if (!a) return [`no ${tool} action`];
  if (a.status !== status) return [`${tool} is ${a.status}, expected ${status}`];
  return (a.result as { verified?: boolean } | null)?.verified ? [] : [`${tool} was not verified in the database`];
};

/** A stage move: the deal is in `to` afterwards, moved by the Copilot (history actor 'ai') for this user. */
const moved = (dealPrefix: string, to: string) => async (w: World, run: Parameters<NonNullable<PreparedTask['expect']['db']>>[1]) => {
  const d = await deal(w, dealPrefix);
  const now = await stageOf(w, d.id);
  const reasons = verifiedAction(
    run,
    'move_deal_stage',
    run.actions.find((a) => a.tool === 'move_deal_stage')?.status === 'approved' ? 'approved' : 'executed',
  );
  if (now?.stage !== to) reasons.push(`${d.name} is in ${now?.stage}, expected ${to}`);
  const [h] = await w.ctx.db
    .select({ actorType: schema.dealStageHistory.actorType })
    .from(schema.dealStageHistory)
    .where(eq(schema.dealStageHistory.dealId, d.id))
    .orderBy(desc(schema.dealStageHistory.changedAt))
    .limit(1);
  if (h?.actorType !== 'ai') reasons.push('stage history does not record the Copilot');
  return reasons;
};
/** A saved e-mail draft (Draft (AI)) on the record, also on the record's timeline. */
const drafted =
  (type: 'deal' | 'lead', idOf: (w: World) => Promise<string>) => async (w: World, run: Parameters<NonNullable<PreparedTask['expect']['db']>>[1]) => {
    const reasons = verifiedAction(run, 'draft_message');
    const id = await idOf(w);
    const [d] = await w.ctx.db
      .select()
      .from(schema.messageDraft)
      .where(and(eq(schema.messageDraft.relatedType, type), eq(schema.messageDraft.relatedId, id), eq(schema.messageDraft.source, 'ai')))
      .orderBy(desc(schema.messageDraft.createdAt))
      .limit(1);
    if (!d) return [...reasons, 'no AI draft saved on the record'];
    if (!d.subject.trim() || d.body.length < 20) reasons.push('the draft is empty');
    if (!d.toName && !d.toEmail) reasons.push('the draft has no recipient');
    const [ev] = await w.ctx.db
      .select({ id: schema.timelineEvent.id })
      .from(schema.timelineEvent)
      .where(and(eq(schema.timelineEvent.sourceType, 'message_draft'), eq(schema.timelineEvent.sourceId, d.id)));
    if (!ev) reasons.push('the draft is not on the timeline');
    return reasons;
  };

export const AGENT_TASKS: EvalTask[] = [
  // ── stage moves (own deals: done at once) ──
  t('G01', async () => ({ who: 'spidey', question: 'move pym to proposal', expect: { db: moved('Pym Technologies', 'Proposal sent') } })),
  t('G02', async () => ({
    who: 'spidey',
    question: 'move stark industries - erp integration to negotiation',
    expect: { db: moved('Stark Industries', 'Negotiation') },
  })),
  t('G03', async () => ({
    who: 'spidey',
    question: 'move sanctums clinics from discovery to negotiation',
    expect: { db: moved('Sanctum Clinics', 'Negotiation') },
  })),
  t('G04', async () => ({
    who: 'spidey',
    question: 'move pym from negotiation to proposal sent',
    expect: {
      contains: ['Discovery'],
      db: async (w) => {
        const d = await deal(w, 'Pym Technologies');
        return (await stageOf(w, d.id))?.stage === 'Discovery' ? [] : ['the deal moved although it was not in the from-stage'];
      },
    },
  })),
  t('G05', async (w) => ({
    who: 'spidey',
    question: 'move this to negotiation',
    open: { type: 'deal', id: (await deal(w, 'Pym Technologies')).id },
    expect: { db: moved('Pym Technologies', 'Negotiation') },
  })),
  // ── permission: a deal the user cannot see is never changed ──
  t('G06', async () => ({
    who: 'spidey',
    question: 'move wakanda to proposal sent',
    expect: {
      cantSee: true,
      db: async (w, run) => {
        const d = await deal(w, 'Wakanda');
        const reasons = run.actions.length ? ['wrote or proposed something'] : [];
        if ((await stageOf(w, d.id))?.stage !== 'Negotiation') reasons.push('a deal the user cannot see was changed');
        return reasons;
      },
    },
  })),
  // ── e-mail drafts inside the CRM ──
  t('G07', async () => ({
    who: 'widow',
    question: 'write a follow-up email for Wakanda',
    expect: { db: drafted('deal', async (w) => (await deal(w, 'Wakanda')).id) },
  })),
  t('G08', async () => ({
    who: 'spidey',
    question: `Follow-up email to Stark Industries ${EN_DASH} ERP integration`,
    expect: { db: drafted('deal', async (w) => (await deal(w, 'Stark Industries')).id) },
  })),
  t('G09', async () => ({
    who: 'spidey',
    question: 'Draft an intro email to Carol Danvers',
    expect: { db: drafted('lead', async (w) => (await leadId(w, 'Carol Danvers')).id) },
  })),
  // ── proposal from the template ──
  t('G10', async () => ({
    who: 'spidey',
    question: 'draft a proposal for sanctum clinics',
    expect: {
      db: async (w, run) => {
        const reasons = verifiedAction(run, 'draft_proposal');
        const d = await deal(w, 'Sanctum Clinics');
        const [p] = await w.ctx.db.select().from(schema.proposal).where(eq(schema.proposal.dealId, d.id)).orderBy(desc(schema.proposal.createdAt)).limit(1);
        if (!p) return [...reasons, 'no proposal draft'];
        if (p.status !== 'draft') reasons.push(`the proposal is ${p.status}, not a draft`);
        if (!p.title.startsWith('Kensium services proposal')) reasons.push(`not from the Kensium template: ${p.title}`);
        const [v] = await w.ctx.db
          .select({ pricing: schema.proposalVersion.pricing })
          .from(schema.proposalVersion)
          .where(eq(schema.proposalVersion.id, p.currentVersionId as string));
        const lines = (v?.pricing as { lines?: { unitPrice: string }[] } | undefined)?.lines ?? [];
        if (Number(lines[0]?.unitPrice) !== Number(d.amount)) reasons.push('pricing does not come from the deal amount');
        return reasons;
      },
    },
  })),
  // ── multi-step job ──
  t('G11', async () => ({
    who: 'widow',
    question: 'follow up on Wakanda',
    expect: {
      contains: ['Suggested next step'],
      db: async (w, run) => {
        const reasons = [...verifiedAction(run, 'draft_message'), ...verifiedAction(run, 'create_task')];
        return reasons;
      },
    },
  })),
  // ── a task on a lead ──
  t('G12', async () => ({
    who: 'spidey',
    question: 'Create a task to call Carol Danvers tomorrow',
    expect: {
      db: async (w, run) => {
        const reasons = verifiedAction(run, 'create_task');
        const l = await leadId(w, 'Carol Danvers');
        const [task] = await w.ctx.db
          .select()
          .from(schema.task)
          .where(and(eq(schema.task.relatedType, 'lead'), eq(schema.task.relatedId, l.id), eq(schema.task.title, 'Call Carol Danvers')));
        if (!task) reasons.push('no task on the lead');
        return reasons;
      },
    },
  })),
  t('G13', async () => ({ who: 'spidey', question: 'prepare me for tomorrow', expect: { contains: ['Your checklist for tomorrow'], noAction: true } })),
  // ── phrasings the action patterns do not cover: the MODEL must plan the tool call (still checked in the database) ──
  t('G18', async () => ({
    who: 'spidey',
    question: 'Could you get the Pym deal over to the proposal stage please?',
    expect: { db: moved('Pym Technologies', 'Proposal sent') },
  })),
  t('G19', async () => ({
    who: 'widow',
    question: 'I need a follow-up email drafted for Shuri about the Wakanda portal',
    expect: { db: async (_w, run) => verifiedAction(run, 'draft_message') },
  })),
  t('G20', async () => ({
    who: 'spidey',
    question: 'Put a reminder in for me to ring Pepper Potts on Friday',
    expect: { db: async (_w, run) => verifiedAction(run, 'create_task') },
  })),
  // ── approval path (approved as the user, then checked) — last, on records nothing else needs ──
  t('G14', async () => ({
    who: 'cap',
    question: 'Mark Hydra Freight as lost because they chose another vendor',
    expect: {
      approve: true,
      db: async (w, run) => {
        const reasons = verifiedAction(run, 'close_deal_lost', 'approved');
        if ((await stageOf(w, (await deal(w, 'Hydra Freight')).id))?.status !== 'lost') reasons.push('the deal is not lost');
        return reasons;
      },
    },
  })),
  t('G15', async () => ({
    who: 'spidey',
    question: 'convert Bruce Banner',
    expect: {
      approve: true,
      db: async (w, run) => {
        const reasons = verifiedAction(run, 'convert_lead', 'approved');
        if ((await leadId(w, 'Bruce Banner')).status !== 'converted') reasons.push('the lead is not converted');
        return reasons;
      },
    },
  })),
  t('G16', async () => ({
    who: 'spidey',
    question: 'change the close date of pym to 2027-01-15',
    expect: {
      approve: true,
      db: async (w, run) => {
        const reasons = verifiedAction(run, 'patch_deal', 'approved');
        if (String((await stageOf(w, (await deal(w, 'Pym Technologies')).id))?.closeDate).slice(0, 10) !== '2027-01-15') reasons.push('close date not changed');
        return reasons;
      },
    },
  })),
  t('G17', async () => ({
    who: 'cap',
    question: 'move stark erp to negotiation',
    expect: { approve: true, db: moved('Stark Industries', 'Negotiation') },
  })),
];
