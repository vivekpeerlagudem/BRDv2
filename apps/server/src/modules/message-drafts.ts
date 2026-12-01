/**
 * Saved e-mail drafts on a record (deal, lead, person or company). A draft is written by a person or by the Copilot
 * ("Draft (AI)"), shows on the record and its timeline, can be edited, copied, or opened in the user's own mail
 * program (a mailto link built by the web app). The CRM NEVER sends a draft: there is no send function here.
 */
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import type { MessageTemplate } from '../db/schema.ts';
import { type AppContext, conflict, notFound, schema, type Tx, type UserActor, unitOfWork } from '../platform/core.ts';
import { anchorsOf, assertRelated } from './crm.ts';

type RelatedType = 'deal' | 'lead' | 'contact' | 'company';
export interface DraftInput {
  relatedType: RelatedType;
  relatedId: string;
  toContactId?: string | null;
  toName?: string | null;
  toEmail?: string | null;
  subject: string;
  body: string;
  template: MessageTemplate;
  source: 'ai' | 'user';
}
const { messageDraft } = schema;
const personName = (p: { firstName?: string | null; lastName?: string | null }) => [p.firstName, p.lastName].filter(Boolean).join(' ').trim();

/** Who a draft on this record goes to, from the CRM: a deal's primary contact, a lead itself, a person, a company's first person. */
export async function defaultRecipient(
  ctx: AppContext,
  actor: UserActor,
  r: { relatedType: RelatedType; relatedId: string },
): Promise<{ contactId: string | null; name: string | null; email: string | null; firstName: string | null }> {
  await assertRelated(ctx, ctx.db as unknown as Tx, actor, r, 'read');
  const db = ctx.db;
  const fromContact = (c: { id: string; firstName: string | null; lastName: string | null; email: string | null } | undefined) =>
    c
      ? { contactId: c.id, name: personName(c) || null, email: c.email, firstName: c.firstName }
      : { contactId: null, name: null, email: null, firstName: null };
  const cols = { id: schema.contact.id, firstName: schema.contact.firstName, lastName: schema.contact.lastName, email: schema.contact.email };
  if (r.relatedType === 'deal') {
    const [c] = await db
      .select(cols)
      .from(schema.dealContact)
      .innerJoin(schema.contact, eq(schema.contact.id, schema.dealContact.contactId))
      .where(eq(schema.dealContact.dealId, r.relatedId))
      .orderBy(desc(schema.dealContact.isPrimary))
      .limit(1);
    return fromContact(c);
  }
  if (r.relatedType === 'contact') return fromContact((await db.select(cols).from(schema.contact).where(eq(schema.contact.id, r.relatedId)))[0]);
  if (r.relatedType === 'company') {
    const [c] = await db.select(cols).from(schema.contact).where(eq(schema.contact.companyId, r.relatedId)).orderBy(asc(schema.contact.createdAt)).limit(1);
    return fromContact(c);
  }
  const [l] = await db.select({ name: schema.lead.name, email: schema.lead.email }).from(schema.lead).where(eq(schema.lead.id, r.relatedId));
  return { contactId: null, name: l?.name ?? null, email: l?.email ?? null, firstName: l?.name?.split(/\s+/)[0] ?? null };
}

export async function createDraft(ctx: AppContext, actor: UserActor, input: DraftInput) {
  return unitOfWork(ctx, actor, async (u) => {
    const a = await assertRelated(ctx, u.tx, actor, input, 'write');
    const [row] = await u.tx
      .insert(messageDraft)
      .values({
        relatedType: input.relatedType,
        relatedId: input.relatedId,
        toContactId: input.toContactId ?? null,
        toName: input.toName ?? null,
        toEmail: input.toEmail ?? null,
        subject: input.subject,
        body: input.body,
        template: input.template,
        source: input.source,
        createdBy: actor.userId,
      })
      .returning();
    await u.timeline({
      eventType: 'email_draft',
      source: { type: 'message_draft', id: row!.id },
      summary: `${input.source === 'ai' ? 'Draft (AI)' : 'Draft'}: ${row!.subject}${row!.toName ? ` — to ${row!.toName}` : ''}`,
      anchors: anchorsOf(a),
    });
    return row!;
  });
}

export async function listDrafts(ctx: AppContext, actor: UserActor, r: { relatedType: RelatedType; relatedId: string }) {
  await assertRelated(ctx, ctx.db as unknown as Tx, actor, r, 'read');
  return ctx.db
    .select()
    .from(messageDraft)
    .where(and(eq(messageDraft.relatedType, r.relatedType), eq(messageDraft.relatedId, r.relatedId), eq(messageDraft.status, 'draft')))
    .orderBy(desc(messageDraft.createdAt))
    .limit(50);
}

async function loadForWrite(ctx: AppContext, tx: Tx, actor: UserActor, id: string) {
  const [row] = await tx.select().from(messageDraft).where(eq(messageDraft.id, id)).for('update');
  if (!row) throw notFound('Draft');
  await assertRelated(ctx, tx, actor, row, 'write');
  return row;
}

export async function updateDraft(
  ctx: AppContext,
  actor: UserActor,
  id: string,
  patch: { subject?: string; body?: string; toName?: string | null; toEmail?: string | null; rowVersion: number },
) {
  return unitOfWork(ctx, actor, async (u) => {
    const row = await loadForWrite(ctx, u.tx, actor, id);
    if (row.status !== 'draft') throw conflict('DRAFT_DISCARDED', 'This draft was discarded.');
    if (row.rowVersion !== patch.rowVersion) throw conflict('CONCURRENT_MODIFICATION', 'This draft was changed elsewhere. Reload and try again.');
    const [updated] = await u.tx
      .update(messageDraft)
      .set({
        ...(patch.subject !== undefined ? { subject: patch.subject } : {}),
        ...(patch.body !== undefined ? { body: patch.body } : {}),
        ...(patch.toName !== undefined ? { toName: patch.toName } : {}),
        ...(patch.toEmail !== undefined ? { toEmail: patch.toEmail } : {}),
        updatedAt: ctx.now(),
        updatedBy: actor.userId,
        rowVersion: sql`${messageDraft.rowVersion} + 1`,
      })
      .where(eq(messageDraft.id, id))
      .returning();
    return updated!;
  });
}

export async function discardDraft(ctx: AppContext, actor: UserActor, id: string) {
  return unitOfWork(ctx, actor, async (u) => {
    const row = await loadForWrite(ctx, u.tx, actor, id);
    if (row.status === 'discarded') return { id };
    await u.tx
      .update(messageDraft)
      .set({ status: 'discarded', updatedAt: ctx.now(), updatedBy: actor.userId, rowVersion: sql`${messageDraft.rowVersion} + 1` })
      .where(eq(messageDraft.id, id));
    return { id };
  });
}
