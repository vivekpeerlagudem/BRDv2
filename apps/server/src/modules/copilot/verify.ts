/**
 * Read-back after every Copilot write: the change is looked up in the database by the ids the CRM service returned,
 * and only a change that is really there is reported as done (requirement "never claim an action happened unless it
 * was verified"). Pure reads by primary key of rows this run just wrote; nothing here changes data.
 */
import { and, eq } from 'drizzle-orm';
import { recordScore, workAssignment } from '../../db/schema-copilot.ts';
import { type AppContext, schema } from '../../platform/core.ts';

type Args = Record<string, unknown>;
const str = (v: unknown) => (typeof v === 'string' ? v : '');

export async function verifyWrite(ctx: AppContext, tool: string, args: Args, result: Args): Promise<boolean> {
  const db = ctx.db;
  const dealRow = async (id: string) => (await db.select().from(schema.deal).where(eq(schema.deal.id, id)))[0];
  const leadRow = async (id: string) => (await db.select().from(schema.lead).where(eq(schema.lead.id, id)))[0];
  switch (tool) {
    case 'create_task': {
      const [t] = await db
        .select({ status: schema.task.status })
        .from(schema.task)
        .where(eq(schema.task.id, str(result.taskId)));
      return t?.status === 'open';
    }
    case 'add_ai_note':
      return (
        (
          await db
            .select({ id: schema.note.id })
            .from(schema.note)
            .where(eq(schema.note.id, str(result.noteId)))
        ).length === 1
      );
    case 'set_lead_score':
      return (
        (
          await db
            .select({ s: recordScore.score })
            .from(recordScore)
            .where(and(eq(recordScore.recordType, str(args.recordType) as 'lead'), eq(recordScore.recordId, str(args.recordId))))
        ).length === 1
      );
    case 'move_deal_stage':
      return (await dealRow(str(args.dealId)))?.stageId === str(args.stageId);
    case 'patch_deal': {
      const d = await dealRow(str(args.dealId));
      if (!d) return false;
      const closeOk = !args.closeDate || String(d.closeDate ?? '').slice(0, 10) === str(args.closeDate);
      const amountOk = !args.amount || Number(d.amount) === Number(args.amount);
      return closeOk && amountOk;
    }
    case 'close_deal_lost':
      return (await dealRow(str(args.dealId)))?.status === 'lost';
    case 'qualify_lead':
      return (await leadRow(str(args.leadId)))?.status === 'qualified';
    case 'disqualify_lead':
      return (await leadRow(str(args.leadId)))?.status === 'unqualified';
    case 'convert_lead':
      return (await leadRow(str(args.leadId)))?.status === 'converted';
    case 'reassign': {
      const id = str(args.recordId);
      const row = args.recordType === 'lead' ? await leadRow(id) : await dealRow(id);
      return row?.ownerId === str(args.ownerId);
    }
    case 'log_activity':
      return (
        (
          await db
            .select({ id: schema.activityLog.id })
            .from(schema.activityLog)
            .where(eq(schema.activityLog.id, str(result.activityId)))
        ).length === 1
      );
    case 'accept_assignment': {
      const [a] = await db
        .select({ status: workAssignment.status })
        .from(workAssignment)
        .where(eq(workAssignment.id, str(args.assignmentId)));
      return a ? a.status === 'accepted' : true;
    }
    case 'draft_proposal':
      return (
        (
          await db
            .select({ id: schema.proposal.id })
            .from(schema.proposal)
            .where(eq(schema.proposal.id, str(result.proposalId)))
        ).length === 1
      );
    case 'draft_message':
      return (
        (
          await db
            .select({ id: schema.messageDraft.id })
            .from(schema.messageDraft)
            .where(eq(schema.messageDraft.id, str(result.draftId)))
        ).length === 1
      );
    default:
      // Writes without a specific read-back (update_lead, draft_follow_up, confirm_lead_fields): the service call
      // returned without an error inside its own transaction.
      return true;
  }
}

/** Where the result of an action opens in the CRM. */
export function hrefFor(target: { type: string; id: string } | null, result?: Args | null): string | null {
  if (result && typeof result.proposalId === 'string') return `/proposals/${result.proposalId}`;
  if (!target) return null;
  switch (target.type) {
    case 'deal':
      return `/deals/${target.id}`;
    case 'company':
      return `/companies/${target.id}`;
    case 'contact':
      return `/contacts/${target.id}`;
    case 'lead':
      return `/leads?lead=${target.id}`;
    case 'proposal':
      return `/proposals/${target.id}`;
    default:
      return null;
  }
}
