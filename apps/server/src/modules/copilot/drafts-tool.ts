/**
 * draft_message: a saved e-mail DRAFT on a deal, lead, person or company — "Draft (AI)" on the record and its timeline,
 * to the record's CRM contact, written from CRM facts (compose.ts). The user edits, copies or opens it in their own mail
 * program. The Copilot never sends it (sending is a later phase with its own approval).
 */
import { and, asc, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { type AppContext, rule, schema, type UserActor } from '../../platform/core.ts';
import * as ai from '../ai.ts';
import * as crm from '../crm.ts';
import * as drafts from '../message-drafts.ts';
import * as proposals from '../proposals.ts';
import { latestEstimates } from '../weekly-reports/estimates.ts';
import { addWriteTool } from './actions.ts';
import { composeEmail, EMAIL_TEMPLATES, type EmailFacts, type EmailTemplate } from './compose.ts';
import { normalizeName, similarity } from './resolver.ts';
import { cleanAnswer } from './text.ts';
import { ALL, refInput, type ToolEnv } from './tools.ts';

type Target = 'deal' | 'lead' | 'contact' | 'company';
const day = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString().slice(0, 10) : null);
const LABEL: Record<EmailTemplate, string> = {
  follow_up: 'follow-up',
  proposal_reminder: 'proposal reminder',
  meeting_recap: 'meeting recap',
  intro: 'introduction',
};

/** Facts for the e-mail, read through the scoped services as the user. */
async function factsFor(
  ctx: AppContext,
  actor: UserActor,
  target: { type: Target; id: string },
  template: EmailTemplate | null,
  instructions: string | null,
): Promise<EmailFacts> {
  const [me] = await ctx.db.select({ name: schema.appUserProfile.fullName }).from(schema.appUserProfile).where(eq(schema.appUserProfile.userId, actor.userId));
  const [org] = await ctx.db.select({ name: schema.organizationSettings.organizationName }).from(schema.organizationSettings);
  const to = await drafts.defaultRecipient(ctx, actor, { relatedType: target.type, relatedId: target.id });
  const base = {
    recipientFirstName: to.firstName,
    recipientName: to.name,
    senderName: me?.name ?? 'Your account manager',
    organizationName: org?.name ?? 'Kensium',
    instructions,
    stage: null as string | null,
    proposal: null as EmailFacts['proposal'],
    lastActivity: null as string | null,
    lastMeetingOutcome: null as string | null,
    nextStep: null as string | null,
  };
  if (target.type === 'deal') {
    const d = await crm.getDeal(ctx, actor, target.id);
    const list = await proposals.listProposals(ctx, actor, target.id).catch(() => []);
    const latest = (list as { title: string; status: string; updatedAt?: Date | string }[])[0] ?? null;
    const [meeting] = await ctx.db
      .select({ outcome: schema.activityLog.outcome })
      .from(schema.activityLog)
      .where(and(eq(schema.activityLog.relatedType, 'deal'), eq(schema.activityLog.relatedId, target.id)))
      .orderBy(desc(schema.activityLog.occurredAt))
      .limit(1);
    const [next] = await ctx.db
      .select({ title: schema.task.title })
      .from(schema.task)
      .where(and(eq(schema.task.relatedType, 'deal'), eq(schema.task.relatedId, target.id), eq(schema.task.status, 'open')))
      .orderBy(asc(schema.task.dueAt))
      .limit(1);
    const proposal = latest ? { title: latest.title, status: latest.status, sentOn: latest.status !== 'draft' ? day(latest.updatedAt) : null } : null;
    const auto: EmailTemplate = proposal && ['sent', 'viewed'].includes(proposal.status) ? 'proposal_reminder' : 'follow_up';
    return {
      ...base,
      template: template ?? auto,
      companyName: d.company?.name ?? null,
      topic: d.name,
      stage: d.stage?.name ?? null,
      proposal,
      lastActivity: day(d.lastActivityAt),
      lastMeetingOutcome: meeting?.outcome ? cleanAnswer(meeting.outcome).text.slice(0, 200) : null,
      nextStep: next?.title ?? null,
    };
  }
  if (target.type === 'lead') {
    const l = await crm.getLead(ctx, actor, target.id);
    return { ...base, template: template ?? 'intro', companyName: l.companyName, topic: l.companyName ? `${l.companyName}'s plans` : 'your plans' };
  }
  if (target.type === 'contact') {
    const p = await crm.getContact(ctx, actor, target.id);
    const company = (p as { company?: { name?: string } | null }).company?.name ?? null;
    return { ...base, template: template ?? 'follow_up', companyName: company, topic: company ? `our work with ${company}` : 'our last conversation' };
  }
  const c = await crm.getCompany(ctx, actor, target.id);
  return { ...base, template: template ?? 'follow_up', companyName: c.name, topic: `our work with ${c.name}` };
}

export const draftEmailTool = addWriteTool(
  {
    name: 'draft_message',
    description:
      'Write and SAVE an e-mail draft on a deal, lead, person or company, to its CRM contact, from CRM facts: follow-up, proposal reminder, meeting recap or introduction (DRAFT: saved on the record as "Draft (AI)" for the user to edit, copy or open in Outlook; nothing is sent). Use it for every request to write, draft or prepare an e-mail.',
    tier: 'draft',
    roles: ALL,
    input: z.object({
      record: refInput('the deal, lead, person or company'),
      template: z.enum(EMAIL_TEMPLATES as [EmailTemplate, ...EmailTemplate[]]).optional(),
      instructions: z.string().trim().max(300).optional().describe("Anything the user asked to mention, in the user's words"),
    }),
  },
  async (env: ToolEnv, input) => {
    const ref = env.turn.aliases.resolve(input.record, 'deal', 'lead', 'contact', 'company');
    const type = ref.type as Target;
    const to = await drafts.defaultRecipient(env.ctx, env.actor, { relatedType: type, relatedId: ref.id });
    if (!to.email && !to.name) throw rule('NO_RECIPIENT', `${ref.label} has no contact to write to. Add a person to it first.`);
    const instructions = input.instructions ? cleanAnswer(input.instructions).text.replace(/\s+/g, ' ').trim().slice(0, 300) : null;
    return {
      args: { relatedType: type, relatedId: ref.id, template: input.template ?? null, instructions },
      target: { type, id: ref.id },
      rowVersion: null,
      summary: `Save a ${input.template ? LABEL[input.template] : 'follow-up'} e-mail draft to ${to.name ?? to.email} on ${ref.label} (not sent)`,
      freeText: Boolean(instructions),
    };
  },
  async (ctx, actor, a, meta) => {
    const target = { type: a.relatedType as Target, id: a.relatedId as string };
    const facts = await factsFor(ctx, actor, target, (a.template as EmailTemplate | null) ?? null, (a.instructions as string | null) ?? null);
    const to = await drafts.defaultRecipient(ctx, actor, { relatedType: target.type, relatedId: target.id });
    const text = await composeEmail(ctx, actor, facts, meta.runId);
    const row = await drafts.createDraft(ctx, actor, {
      relatedType: target.type,
      relatedId: target.id,
      toContactId: to.contactId,
      toName: to.name,
      toEmail: to.email,
      subject: text.subject,
      body: text.body,
      template: facts.template,
      source: 'ai',
    });
    return {
      result: { draftId: row.id, subject: row.subject, to: row.toName ?? row.toEmail, template: facts.template },
      note: {
        draft: { to: row.toName ?? row.toEmail, subject: row.subject, body: row.body },
        where: 'Saved on the record as "Draft (AI)" (also on its timeline). The user can edit it, copy it or open it in Outlook. Nothing was sent.',
      },
    };
  },
);

// ───────────────────────── draft_proposal ─────────────────────────
const DEFAULT_TEMPLATE = 'Kensium services proposal';
type ProposalDoc = { sections: { id: string; title: string; kind: string; body: string; locked?: boolean }[] };

/**
 * draft_proposal: a real proposal DRAFT in Proposals, on an open deal, from a published template (default: the
 * Kensium services proposal). Filled by the CRM: placeholders from the deal, one pricing line at the deal amount, the
 * company's project estimate items in the scope section; then the existing proposal AI drafts the empty sections as
 * suggestions the user accepts or rejects in the editor. A person reviews and sends it — the Copilot never does.
 */
export const draftProposalTool = addWriteTool(
  {
    name: 'draft_proposal',
    description:
      'Create a proposal DRAFT in Proposals for an open deal from a template (default "Kensium services proposal"), filled with CRM data, pricing from the deal amount and the project estimate, with sections drafted by the proposal AI as suggestions (DRAFT: a person reviews and sends it; nothing is sent).',
    tier: 'draft',
    roles: ALL,
    input: z.object({
      deal: refInput('the deal'),
      template: z.string().trim().min(2).max(120).optional().describe('Template name, when the user names one'),
    }),
  },
  async (env: ToolEnv, input) => {
    const ref = env.turn.aliases.resolve(input.deal, 'deal');
    const deal = await crm.getDeal(env.ctx, env.actor, ref.id);
    if (deal.status !== 'open') throw rule('DEAL_CLOSED', `${ref.label} is ${deal.status}: proposals are made for open deals only.`);
    if (!deal.permissions.manageProposals) throw rule('VIEW_ONLY', `You can view ${ref.label} but not create proposals on it.`);
    const published = (await proposals.listTemplates(env.ctx, env.actor)).filter((t) => t.published);
    if (!published.length) throw rule('NO_TEMPLATE', 'There is no published proposal template yet. Publish one in Settings > Templates first.');
    const wanted = input.template ?? DEFAULT_TEMPLATE;
    const ranked = published.map((t) => ({ t, s: normalizeName(t.name) === normalizeName(wanted) ? 1 : similarity(wanted, t.name) })).sort((a, b) => b.s - a.s);
    const chosen = ranked[0] && ranked[0].s >= 0.6 ? ranked[0].t : input.template ? null : published[0];
    if (!chosen) throw rule('TEMPLATE_NOT_FOUND', `No published template is named "${input.template}". Templates: ${published.map((t) => t.name).join(', ')}`);
    return {
      args: { dealId: ref.id, templateId: chosen.id },
      target: { type: 'deal', id: ref.id },
      rowVersion: null,
      summary: `Create a proposal draft for ${ref.label} from "${chosen.name}" (not sent)`,
      freeText: false,
    };
  },
  async (ctx, actor, a) => {
    const dealId = a.dealId as string;
    const created = await proposals.createProposal(ctx, actor, dealId, { templateId: a.templateId as string, signatureRequired: false });
    const p = await proposals.getProposal(ctx, actor, created.id);
    const deal = await crm.getDeal(ctx, actor, dealId);
    const doc = structuredClone(p.currentVersion.content) as ProposalDoc;
    const locked = new Set(p.lockedSectionIds);
    // The company's latest project estimate, as the planned work in the scope section (CRM data, no AI).
    const estimate = await latestEstimates(ctx.db, deal.companyId);
    const scope = doc.sections.find((s) => s.id === 'scope' && !locked.has(s.id) && !s.body.trim());
    let estimateItems = 0;
    if (scope && estimate?.items.length) {
      const lines = estimate.items.slice(0, 20).map((i) => `- ${i.title}${i.phase ? ` (${i.phase})` : ''}: ${Number(i.estimateHours)} hours`);
      scope.body = `Planned work, from the current project estimate:\n${lines.join('\n')}`;
      estimateItems = lines.length;
    }
    // Pricing from the deal amount (the proposal total then matches the deal).
    const amount = Number(deal.amount ?? 0);
    const pricingLines =
      amount > 0
        ? [
            {
              lineKey: 'services',
              name: 'Implementation services',
              unit: 'package',
              quantity: '1',
              unitPrice: amount.toFixed(2),
              taxRatePercent: '0',
              billingType: 'one_time' as const,
            },
          ]
        : [];
    await proposals.saveDraft(ctx, actor, created.id, {
      content: doc as Parameters<typeof proposals.saveDraft>[3]['content'],
      pricing: { lines: pricingLines },
      termMonths: p.currentVersion.termMonths,
      rowVersion: p.currentVersion.rowVersion,
    });
    // The existing proposal AI drafts the empty sections as suggestions (accepted or rejected in the editor).
    // Template text sections the AI may draft are tailored to this deal (prefilled template wording included); the
    // estimate-filled scope keeps its CRM text.
    let drafted = 0;
    const draftable = (doc.sections as (ProposalDoc['sections'][number] & { aiDraftable?: boolean })[])
      .filter((s) => s.kind === 'text' && s.aiDraftable && !locked.has(s.id) && !(s.id === 'scope' && estimateItems > 0))
      .map((s) => s.id)
      .slice(0, 8);
    try {
      if (draftable.length) drafted = (await ai.draftSections(ctx, actor, { proposalId: created.id, sectionIds: draftable })).generations.length;
    } catch {
      drafted = 0;
    }
    return {
      result: { proposalId: created.id, title: p.title, pricingLines: pricingLines.length, estimateItems, sectionsDrafted: drafted },
      note: {
        proposal: p.title,
        filled: [
          pricingLines.length ? 'pricing from the deal amount' : 'no pricing (the deal has no amount)',
          estimateItems ? `${estimateItems} estimate items in the scope` : null,
          drafted ? `${drafted} sections drafted as AI suggestions to accept or reject` : 'no AI section suggestions',
        ].filter(Boolean),
        where: 'A draft in Proposals; the user reviews it and sends it from the proposal page. Nothing was sent.',
      },
    };
  },
);
