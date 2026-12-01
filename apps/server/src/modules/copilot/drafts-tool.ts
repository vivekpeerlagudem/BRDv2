/**
 * draft_message: a saved e-mail DRAFT on a deal, lead, person or company — "Draft (AI)" on the record and its timeline,
 * to the record's CRM contact, written from CRM facts (compose.ts). The user edits, copies or opens it in their own mail
 * program. The Copilot never sends it (sending is a later phase with its own approval).
 */
import { and, asc, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { type AppContext, rule, schema, type UserActor } from '../../platform/core.ts';
import * as crm from '../crm.ts';
import * as drafts from '../message-drafts.ts';
import * as proposals from '../proposals.ts';
import { addWriteTool } from './actions.ts';
import { composeEmail, EMAIL_TEMPLATES, type EmailFacts, type EmailTemplate } from './compose.ts';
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
