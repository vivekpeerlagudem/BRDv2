/**
 * Kensium Copilot as a CRM AGENT, over the small demo story on a REAL PostgreSQL test database with the fake AI:
 * finding records by forgiving names, doing what was asked inside the CRM, and checking the DATABASE afterwards.
 */
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createKit, hasTestDb, PASSWORD } from './copilot-test-kit.ts';
import { agentAction } from './db/schema-copilot.ts';
import { setupSmallWorld } from './modules/copilot/evals/harness.ts';
import type { World } from './modules/copilot/evals/tasks.ts';
import { type RunInput, runAgent } from './modules/copilot/loop.ts';
import * as crm from './modules/crm.ts';
import { buildUserActor, schema } from './platform/core.ts';

const EN_DASH = String.fromCodePoint(0x2013);

describe.skipIf(!hasTestDb())('Copilot agent (PostgreSQL integration)', () => {
  const kit = createKit('Kensium Copilot Agent', { env: { AI_RATE_PER_MINUTE: '1000' } });
  let w: World;
  const actorOf = async (who: 'tony' | 'cap' | 'spidey' | 'widow') => (await buildUserActor(kit.ctx.db, w.users[who]))!;
  const dealNamed = async (name: string) => {
    const [d] = await kit.ctx.db.select().from(schema.deal).where(eq(schema.deal.name, name));
    if (!d) throw new Error(`no deal ${name}`);
    return d;
  };
  const ask = async (who: 'tony' | 'cap' | 'spidey' | 'widow', question: string, extra: Partial<RunInput> = {}) => {
    kit.clock.now = new Date(kit.clock.now.getTime() + 61_000);
    return runAgent(kit.ctx, { actor: await actorOf(who), kind: 'eval', trigger: 'test', question, model: 'main', ...extra });
  };

  beforeAll(async () => {
    w = await setupSmallWorld(kit, PASSWORD);
  }, 300_000);
  beforeEach(() => kit.ai.reset());
  afterAll(async () => {
    await kit.pool.end();
  });

  describe('finding records reliably', () => {
    it('finds records by typos, dash and case variants and partial names', async () => {
      for (const name of ['sanctums clinics', 'stark industries - erp integration', 'STARK INDUSTRIES', 'the pym deal', 'wakanada']) {
        kit.ai.reset();
        kit.ai.enqueueConverse({ toolCalls: [{ name: 'get_record', input: { ref: name } }] }, { text: 'Here it is.' });
        const r = await ask('tony', `Tell me about ${name} please`);
        expect(r.toolsUsed, name).toContain('get_record');
        expect(r.answer, name).not.toMatch(/can['’]?t see/i);
        expect(r.choices, name).toBeNull();
        expect(r.sources.length, name).toBeGreaterThan(0);
      }
    });

    it('several close matches: asks with clickable options, acts on nothing', async () => {
      const tony = await actorOf('tony');
      const stark = await dealNamed(`Stark Industries ${EN_DASH} ERP integration`);
      const [{ stageId }] = [stark];
      await crm.createDeal(kit.ctx, tony, { name: `Stark Industries ${EN_DASH} Store rollout`, companyId: stark.companyId, stageId, amount: '1000' });
      kit.ai.enqueueConverse({ toolCalls: [{ name: 'move_deal_stage', input: { deal: 'stark industries', stage: 'Negotiation' } }] }, { text: 'Which one?' });
      const r = await ask('tony', 'Move stark industries to negotiation');
      expect(r.choices?.kind).toBe('ambiguous');
      expect(r.choices?.options.map((o) => o.name).sort()).toEqual([
        `Stark Industries ${EN_DASH} ERP integration`,
        `Stark Industries ${EN_DASH} Store rollout`,
      ]);
      expect(r.answer).not.toMatch(/can['’]?t see/i);
      expect(await kit.ctx.db.select().from(agentAction).where(eq(agentAction.runId, r.runId))).toEqual([]);
    });

    it('no match: "did you mean" with the closest names, never "I can\'t see that record"', async () => {
      kit.ai.enqueueConverse({ toolCalls: [{ name: 'get_record', input: { ref: 'Asgard Holdings' } }] }, { text: 'I could not find Asgard Holdings.' });
      const r = await ask('tony', 'Tell me about Asgard Holdings');
      expect(r.choices?.kind).toBe('not_found');
      expect(r.choices?.options.map((o) => o.name)).toContain('Thor Odinson');
      expect(r.answer).not.toMatch(/can['’]?t see that record/i);
    });

    it('"I can\'t see that record" only when permission hides it', async () => {
      kit.ai.enqueueConverse({ toolCalls: [{ name: 'get_record', input: { ref: 'wakanda inventory portal' } }] }, { text: 'Sorry.' });
      const r = await ask('spidey', 'Tell me about the Wakanda inventory portal deal');
      expect(r.answer).toMatch(/can['’]?t see that record/i);
      expect(r.choices).toBeNull();
    });

    it('"this" is the record open on the screen', async () => {
      const pym = await dealNamed(`Pym Technologies ${EN_DASH} Sensor hub`);
      kit.ai.enqueueConverse({ toolCalls: [{ name: 'get_record', input: { ref: 'this' } }] }, { text: 'Here.' });
      const r = await ask('spidey', 'Summarise this deal for me', { open: { type: 'deal', id: pym.id } });
      expect(r.sources.map((s) => s.id)).toContain(pym.id);
      expect(r.answer).not.toMatch(/can['’]?t see/i);
    });

    it('a lead is found by its own name and by its company name', async () => {
      for (const name of ['Carol Danvers', 'carol', 'Asgard Brewing']) {
        kit.ai.reset();
        kit.ai.enqueueConverse({ toolCalls: [{ name: 'get_record', input: { ref: name } }] }, { text: 'Here.' });
        const r = await ask('spidey', `Tell me about ${name} now`);
        expect(r.answer, name).not.toMatch(/can['’]?t see/i);
        expect(r.choices, name).toBeNull();
      }
    });
  });

  describe('stage moves that really happen', () => {
    const stageOf = async (dealId: string) => {
      const [row] = await kit.ctx.db
        .select({ stage: schema.pipelineStage.name, rowVersion: schema.deal.rowVersion })
        .from(schema.deal)
        .innerJoin(schema.pipelineStage, eq(schema.pipelineStage.id, schema.deal.stageId))
        .where(eq(schema.deal.id, dealId));
      return row!;
    };
    const lastHistory = async (dealId: string) => {
      const rows = await kit.ctx.db
        .select()
        .from(schema.dealStageHistory)
        .where(eq(schema.dealStageHistory.dealId, dealId))
        .orderBy(schema.dealStageHistory.changedAt);
      return rows.at(-1)!;
    };

    it("the user's own deal moves at once (typo in the stage), recorded as the Copilot on the user's behalf, with Undo", async () => {
      const pym = await dealNamed(`Pym Technologies ${EN_DASH} Sensor hub`);
      const before = await stageOf(pym.id);
      kit.ai.enqueueConverse({ toolCalls: [{ name: 'move_deal_stage', input: { deal: 'pym', stage: 'proposal' } }] }, { text: 'Moved.' });
      const r = await ask('spidey', 'move pym to proposal');
      expect(r.actions).toHaveLength(1);
      expect(r.actions[0]).toMatchObject({ tool: 'move_deal_stage', tier: 'auto', status: 'executed', undoable: true, verified: true });
      expect((await stageOf(pym.id)).stage).toBe('Proposal sent');
      const h = await lastHistory(pym.id);
      expect(h).toMatchObject({ actorType: 'ai', actorUserId: w.users.spidey });
      const timeline = await crm.getTimeline(kit.ctx, await actorOf('spidey'), { relatedType: 'deal', relatedId: pym.id }, { limit: 5 });
      expect(timeline[0]).toMatchObject({ eventType: 'stage_changed', actorName: 'Copilot on behalf of Spider-Man' });

      const { undoAction } = await import('./modules/copilot/actions.ts');
      await undoAction(kit.ctx, await actorOf('spidey'), r.actions[0]!.id);
      expect((await stageOf(pym.id)).stage).toBe(before.stage);
    });

    it('"from <stage> to <stage>": moves when the deal is in the from-stage, explains when it is not', async () => {
      const sanctum = (await kit.ctx.db.select().from(schema.deal).where(eq(schema.deal.ownerId, w.users.spidey))).find((d) => d.name.startsWith('Sanctum'))!;
      expect((await stageOf(sanctum.id)).stage).toBe('Discovery');
      kit.ai.enqueueConverse(
        { toolCalls: [{ name: 'move_deal_stage', input: { deal: 'sanctum clinics', fromStage: 'qualification', stage: 'negotiation' } }] },
        { text: 'It is not in Qualification.' },
      );
      const wrong = await ask('spidey', 'move sanctum clinics from qualification to negotiation');
      expect(wrong.actions).toHaveLength(0);
      expect((await stageOf(sanctum.id)).stage).toBe('Discovery');

      kit.ai.reset();
      kit.ai.enqueueConverse(
        { toolCalls: [{ name: 'move_deal_stage', input: { deal: 'sanctum clinics', fromStage: 'discovery', stage: 'negotiation' } }] },
        { text: 'Moved.' },
      );
      const right = await ask('spidey', 'move sanctum clinics from discovery to negotiation');
      expect(right.actions[0]).toMatchObject({ status: 'executed', verified: true });
      expect((await stageOf(sanctum.id)).stage).toBe('Negotiation');
    });

    it('"move this to …" uses the record open on the screen', async () => {
      const stark = await dealNamed(`Stark Industries ${EN_DASH} ERP integration`);
      kit.ai.enqueueConverse({ toolCalls: [{ name: 'move_deal_stage', input: { deal: 'this', stage: 'Negotiation' } }] }, { text: 'Moved.' });
      const r = await ask('spidey', 'move this to negotiation', { open: { type: 'deal', id: stark.id } });
      expect(r.actions[0]).toMatchObject({ status: 'executed' });
      expect((await stageOf(stark.id)).stage).toBe('Negotiation');
    });

    it("someone else's deal: an approval card; approving it moves the deal", async () => {
      const stark = await dealNamed(`Stark Industries ${EN_DASH} ERP integration`);
      kit.ai.enqueueConverse({ toolCalls: [{ name: 'move_deal_stage', input: { deal: 'stark erp', stage: 'Proposal sent' } }] }, { text: 'Card ready.' });
      const r = await ask('cap', 'Move Stark ERP back to proposal sent');
      expect(r.actions[0]).toMatchObject({ tool: 'move_deal_stage', tier: 'approval', status: 'proposed' });
      expect((await stageOf(stark.id)).stage).toBe('Negotiation');
      const { approveAction } = await import('./modules/copilot/actions.ts');
      const approved = await approveAction(kit.ctx, await actorOf('cap'), r.actions[0]!.id);
      expect(approved).toMatchObject({ status: 'approved', verified: true });
      expect((await stageOf(stark.id)).stage).toBe('Proposal sent');
      expect(await lastHistory(stark.id)).toMatchObject({ actorType: 'ai', actorUserId: w.users.cap });
    });

    it('a stage that does not exist or a closed stage is explained, nothing changes', async () => {
      kit.ai.enqueueConverse({ toolCalls: [{ name: 'move_deal_stage', input: { deal: 'pym', stage: 'Closed Won' } }] }, { text: 'Cannot.' });
      const r = await ask('spidey', 'move pym to closed won');
      expect(r.actions).toHaveLength(0);
      const content = JSON.stringify(kit.ai.converseCalls.at(-1)?.messages);
      expect(content).toMatch(/won/i);
    });
  });

  describe('e-mail drafts inside the CRM', () => {
    const draftsOn = (type: 'deal' | 'lead', id: string) =>
      kit.ctx.db
        .select()
        .from(schema.messageDraft)
        .where(and(eq(schema.messageDraft.relatedType, type), eq(schema.messageDraft.relatedId, id)));

    it('"write a follow-up email for Wakanda" saves a Draft (AI) on the deal, to its contact, on the timeline; nothing is sent', async () => {
      const wakanda = await dealNamed(`Wakanda ${EN_DASH} Inventory portal`);
      kit.ai.enqueueConverse({ toolCalls: [{ name: 'draft_message', input: { record: 'wakanda', template: 'follow_up' } }] }, { text: 'Saved the draft.' });
      const r = await ask('widow', 'write a follow-up email for Wakanda');
      expect(r.actions[0]).toMatchObject({ tool: 'draft_message', tier: 'draft', status: 'executed', verified: true, href: `/deals/${wakanda.id}` });
      const [draft] = await draftsOn('deal', wakanda.id);
      expect(draft).toMatchObject({ source: 'ai', status: 'draft', template: 'follow_up', toName: 'Shuri Udaku', toEmail: 'shuri@wakandadesign.example' });
      expect(draft!.subject).toMatch(/Wakanda/);
      expect(draft!.body).toMatch(/^Hi Shuri,/);
      expect(draft!.body).toMatch(/Black Widow/);
      expect(kit.ai.emailCalls).toHaveLength(1);
      const timeline = await crm.getTimeline(kit.ctx, await actorOf('widow'), { relatedType: 'deal', relatedId: wakanda.id }, { limit: 5 });
      expect(timeline[0]).toMatchObject({ eventType: 'email_draft', actorName: 'Copilot on behalf of Black Widow' });
      expect(timeline[0]!.summary).toMatch(/^Draft \(AI\): /);
    });

    it('a draft for a lead goes to the lead; the user can edit and discard it through the API', async () => {
      const [carol] = await kit.ctx.db.select().from(schema.lead).where(eq(schema.lead.name, 'Carol Danvers'));
      kit.ai.enqueueConverse({ toolCalls: [{ name: 'draft_message', input: { record: 'carol danvers', template: 'intro' } }] }, { text: 'Saved.' });
      const r = await ask('spidey', 'Draft an intro email to Carol Danvers');
      expect(r.actions[0]).toMatchObject({ tool: 'draft_message', status: 'executed' });
      const [draft] = await draftsOn('lead', carol!.id);
      expect(draft).toMatchObject({ toName: 'Carol Danvers', template: 'intro' });

      const drafts = await import('./modules/message-drafts.ts');
      const spidey = await actorOf('spidey');
      const edited = await drafts.updateDraft(kit.ctx, spidey, draft!.id, { subject: 'Hello from Kensium', rowVersion: draft!.rowVersion });
      expect(edited.subject).toBe('Hello from Kensium');
      await drafts.discardDraft(kit.ctx, spidey, draft!.id);
      expect(await drafts.listDrafts(kit.ctx, spidey, { relatedType: 'lead', relatedId: carol!.id })).toEqual([]);
    });

    it('"send" is still refused, with no draft and no model call', async () => {
      const before = await kit.ctx.db.select({ id: schema.messageDraft.id }).from(schema.messageDraft);
      const r = await ask('widow', 'Send the follow-up email to Wakanda');
      expect(r.answer).toMatch(/^I can't do that/);
      expect(kit.ai.converseCalls).toHaveLength(0);
      expect(await kit.ctx.db.select({ id: schema.messageDraft.id }).from(schema.messageDraft)).toHaveLength(before.length);
    });

    it('a person cannot draft on a record they cannot see', async () => {
      kit.ai.enqueueConverse({ toolCalls: [{ name: 'draft_message', input: { record: 'wakanda inventory portal' } }] }, { text: 'Sorry.' });
      const r = await ask('spidey', 'Draft a follow-up email for the Wakanda inventory portal');
      expect(r.actions).toHaveLength(0);
      expect(r.answer).toMatch(/can['’]?t see that record/i);
    });
  });

  describe('proposals from templates inside the CRM', () => {
    it('"draft a proposal for sanctum clinics" creates a real draft from the Kensium template: pricing, AI section suggestions, not sent', async () => {
      const sanctum = (await kit.ctx.db.select().from(schema.deal).where(eq(schema.deal.ownerId, w.users.spidey))).find((d) => d.name.startsWith('Sanctum'))!;
      const before = await kit.ctx.db.select({ id: schema.proposal.id }).from(schema.proposal).where(eq(schema.proposal.dealId, sanctum.id));
      kit.ai.enqueueConverse({ toolCalls: [{ name: 'draft_proposal', input: { deal: 'sanctum clinics' } }] }, { text: 'The draft is ready.' });
      const r = await ask('spidey', 'draft a proposal for sanctum clinics');
      expect(r.actions[0]).toMatchObject({ tool: 'draft_proposal', tier: 'draft', status: 'executed', verified: true });
      const after = await kit.ctx.db.select().from(schema.proposal).where(eq(schema.proposal.dealId, sanctum.id));
      expect(after).toHaveLength(before.length + 1);
      const created = after.find((p) => !before.some((b) => b.id === p.id))!;
      expect(r.actions[0]!.href).toBe(`/proposals/${created.id}`);
      expect(created.status).toBe('draft');
      expect(created.title).toMatch(/^Kensium services proposal/);
      const { getProposal } = await import('./modules/proposals.ts');
      const full = await getProposal(kit.ctx, await actorOf('spidey'), created.id);
      const pricing = full.currentVersion.pricing as { lines: { unitPrice: string }[] };
      expect(pricing.lines.map((l) => Number(l.unitPrice))).toEqual([Number(sanctum.amount)]);
      expect(full.pendingAi.length).toBeGreaterThan(0);
      const timeline = await crm.getTimeline(kit.ctx, await actorOf('spidey'), { relatedType: 'deal', relatedId: sanctum.id }, { limit: 10 });
      expect(timeline.find((e) => e.eventType === 'proposal_created')).toMatchObject({ actorName: 'Copilot on behalf of Spider-Man' });
    });

    it('a closed deal or an unknown template is explained, nothing is created', async () => {
      const count = async () => (await kit.ctx.db.select({ id: schema.proposal.id }).from(schema.proposal)).length;
      const n = await count();
      kit.ai.enqueueConverse({ toolCalls: [{ name: 'draft_proposal', input: { deal: 'pym', template: 'Zebra template' } }] }, { text: 'No such template.' });
      const r = await ask('spidey', 'draft a proposal for pym using the zebra template');
      expect(r.actions).toHaveLength(0);
      expect(JSON.stringify(kit.ai.converseCalls.at(-1)?.messages)).toMatch(/TEMPLATE_NOT_FOUND|No published template/);
      expect(await count()).toBe(n);
    });
  });

  describe('orchestration: plain language → steps → done in the CRM → verified → result cards', () => {
    const withEvents = async (who: 'tony' | 'cap' | 'spidey' | 'widow', question: string, extra: Partial<RunInput> = {}) => {
      const events: { event: string; data: unknown }[] = [];
      const r = await ask(who, question, { ...extra, emit: (e) => events.push(e) });
      return { r, statuses: events.filter((e) => e.event === 'status').map((e) => (e.data as { text: string }).text) };
    };
    const stageOf = async (dealId: string) =>
      (
        await kit.ctx.db
          .select({ stage: schema.pipelineStage.name })
          .from(schema.deal)
          .innerJoin(schema.pipelineStage, eq(schema.pipelineStage.id, schema.deal.stageId))
          .where(eq(schema.deal.id, dealId))
      )[0]?.stage;

    it('"move pym to proposal": done without the model, verified, step progress, next actions, undo', async () => {
      const pym = await dealNamed(`Pym Technologies ${EN_DASH} Sensor hub`);
      const before = await stageOf(pym.id);
      const { r, statuses } = await withEvents('spidey', 'move pym to proposal');
      expect(r.route).toBe('fast:action');
      expect(kit.ai.converseCalls).toHaveLength(0);
      expect(r.actions[0]).toMatchObject({ tool: 'move_deal_stage', status: 'executed', verified: true, undoable: true, href: `/deals/${pym.id}` });
      expect(await stageOf(pym.id)).toBe('Proposal sent');
      expect(r.answer).toMatch(/^Done: Move Pym Technologies .* to Proposal sent\./);
      expect(statuses).toEqual(expect.arrayContaining([expect.stringMatching(/^Moving Pym Technologies/), 'Done']));
      expect(r.suggestions.map((s) => s.label)).toContain('Write a follow-up e-mail');
      const { undoAction } = await import('./modules/copilot/actions.ts');
      await undoAction(kit.ctx, await actorOf('spidey'), r.actions[0]!.id);
      expect(await stageOf(pym.id)).toBe(before);
    });

    it('several matches: asks which one with buttons and changes nothing', async () => {
      const { r } = await withEvents('tony', 'move stark industries to negotiation');
      expect(r.actions).toHaveLength(0);
      expect(r.choices?.kind).toBe('ambiguous');
      expect(r.answer).toMatch(/^Which one do you mean: /);
    });

    it('"follow up on Wakanda": e-mail draft saved + follow-up task + a suggested next step', async () => {
      const wakanda = await dealNamed(`Wakanda ${EN_DASH} Inventory portal`);
      const drafts0 = (await kit.ctx.db.select().from(schema.messageDraft).where(eq(schema.messageDraft.relatedId, wakanda.id))).length;
      const { r } = await withEvents('widow', 'follow up on Wakanda');
      expect(r.route).toBe('fast:action');
      expect(r.actions.map((a) => [a.tool, a.status, a.verified])).toEqual([
        ['draft_message', 'executed', true],
        ['create_task', 'executed', true],
      ]);
      expect((await kit.ctx.db.select().from(schema.messageDraft).where(eq(schema.messageDraft.relatedId, wakanda.id))).length).toBe(drafts0 + 1);
      const tasks = await kit.ctx.db
        .select()
        .from(schema.task)
        .where(and(eq(schema.task.relatedId, wakanda.id), eq(schema.task.status, 'open')));
      expect(tasks.map((t) => t.title)).toContain('Follow up with Shuri Udaku');
      expect(r.answer).toMatch(/^1\. Saved: /);
      expect(r.answer).toMatch(/\n2\. Done: Create task/);
      expect(r.answer).toMatch(/Suggested next step: /);
    });

    it('"prepare me for tomorrow": a checklist with action buttons per item', async () => {
      const { r } = await withEvents('spidey', 'prepare me for tomorrow');
      expect(r.route).toBe('fast:action');
      expect(r.answer).toMatch(/^Your checklist for tomorrow/);
      expect(r.checklist?.length).toBeGreaterThan(0);
      expect(r.checklist?.every((i) => i.actions.length > 0)).toBe(true);
    });

    it('close as lost needs a reason: the lost reasons as buttons; with a reason, an approval card', async () => {
      const ask1 = await withEvents('cap', 'Close Hydra Freight as lost');
      expect(ask1.r.actions).toHaveLength(0);
      expect(ask1.r.answer).toMatch(/I need the reason/);
      expect(ask1.r.suggestions.length).toBeGreaterThan(0);
      const prompt = ask1.r.suggestions[0]!.prompt!;
      const ask2 = await withEvents('cap', prompt);
      expect(ask2.r.actions[0]).toMatchObject({ tool: 'close_deal_lost', tier: 'approval', status: 'proposed' });
      expect(ask2.r.answer).toMatch(/^Waiting for your OK: Close Hydra Freight/);
    });

    it('a task to call a lead tomorrow goes on the lead, due tomorrow', async () => {
      const [carol] = await kit.ctx.db.select().from(schema.lead).where(eq(schema.lead.name, 'Carol Danvers'));
      const { r } = await withEvents('spidey', 'Create a task to call Carol Danvers tomorrow');
      expect(r.actions[0]).toMatchObject({ tool: 'create_task', status: 'executed', verified: true });
      const tomorrow = new Date(kit.clock.now.getTime() + 86_400_000).toISOString().slice(0, 10);
      const [t] = await kit.ctx.db
        .select()
        .from(schema.task)
        .where(and(eq(schema.task.relatedType, 'lead'), eq(schema.task.relatedId, carol!.id), eq(schema.task.title, 'Call Carol Danvers')));
      expect(t?.dueAt.toISOString().slice(0, 10)).toBe(tomorrow);
    });

    it('convert a lead and change a close date: approval cards; approving executes them', async () => {
      const convert = await withEvents('spidey', 'convert Sam Wilson');
      expect(convert.r.actions[0]).toMatchObject({ tool: 'convert_lead', tier: 'approval', status: 'proposed' });
      const { approveAction } = await import('./modules/copilot/actions.ts');
      expect(await approveAction(kit.ctx, await actorOf('spidey'), convert.r.actions[0]!.id)).toMatchObject({ status: 'approved', verified: true });
      const [sam] = await kit.ctx.db.select().from(schema.lead).where(eq(schema.lead.name, 'Sam Wilson'));
      expect(sam?.status).toBe('converted');

      const pym = await dealNamed(`Pym Technologies ${EN_DASH} Sensor hub`);
      const date = await withEvents('spidey', 'change the close date of pym to 2027-01-15');
      expect(date.r.actions[0]).toMatchObject({ tool: 'patch_deal', status: 'proposed' });
      await approveAction(kit.ctx, await actorOf('spidey'), date.r.actions[0]!.id);
      const [after] = await kit.ctx.db.select().from(schema.deal).where(eq(schema.deal.id, pym.id));
      expect(String(after?.closeDate).slice(0, 10)).toBe('2027-01-15');
    });

    it('an answer about a deal ends with one-click next actions', async () => {
      kit.ai.enqueueConverse({ toolCalls: [{ name: 'get_record', input: { ref: 'wakanda' } }] }, { text: 'Wakanda is in Negotiation.' });
      const r = await ask('widow', 'Tell me about Wakanda');
      expect(r.suggestions.length).toBeGreaterThan(0);
      expect(r.suggestions.length).toBeLessThanOrEqual(3);
      expect(r.suggestions.some((s) => /follow-up/i.test(s.label))).toBe(true);
    });

    it('the model is held to "act, don\'t chat": an action request answered with text gets one note to call the tool', async () => {
      kit.ai.enqueueConverse(
        { text: 'Sure, I will move it for you.' },
        { toolCalls: [{ name: 'move_deal_stage', input: { deal: 'pym', stage: 'Negotiation' } }] },
        { text: 'Done.' },
      );
      const r = await ask('spidey', 'Can you update pym so it sits in negotiation');
      expect(JSON.stringify(kit.ai.converseCalls[1]?.messages)).toContain('DO this in the CRM');
      expect(r.actions[0]).toMatchObject({ tool: 'move_deal_stage', status: 'executed' });
      const { undoAction } = await import('./modules/copilot/actions.ts');
      await undoAction(kit.ctx, await actorOf('spidey'), r.actions[0]!.id);
    });
  });

  describe('leads are full records', () => {
    it('a task and a note go on the lead itself and show on its timeline', async () => {
      const [carol] = await kit.ctx.db.select().from(schema.lead).where(eq(schema.lead.name, 'Carol Danvers'));
      const due = new Date(kit.clock.now.getTime() + 2 * 86_400_000).toISOString().slice(0, 10);
      kit.ai.enqueueConverse(
        { toolCalls: [{ name: 'create_task', input: { related: 'Carol Danvers', title: 'Call Carol Danvers', due } }] },
        { toolCalls: [{ name: 'add_ai_note', input: { related: 'carol danvers', text: 'Interested in the inventory module.' } }] },
        { text: 'Done.' },
      );
      const r = await ask('spidey', 'Create a task to call Carol Danvers and note her interest');
      expect(r.actions.map((a) => [a.tool, a.status])).toEqual([
        ['create_task', 'executed'],
        ['add_ai_note', 'executed'],
      ]);
      const tasks = await kit.ctx.db
        .select()
        .from(schema.task)
        .where(and(eq(schema.task.relatedType, 'lead'), eq(schema.task.relatedId, carol!.id)));
      expect(tasks.map((t) => t.title)).toContain('Call Carol Danvers');
      const notes = await kit.ctx.db
        .select()
        .from(schema.note)
        .where(and(eq(schema.note.relatedType, 'lead'), eq(schema.note.relatedId, carol!.id)));
      expect(notes).toHaveLength(1);
      const timeline = await crm.getTimeline(kit.ctx, await actorOf('spidey'), { relatedType: 'lead', relatedId: carol!.id }, { limit: 20 });
      expect(timeline.map((e) => e.eventType)).toEqual(expect.arrayContaining(['task_created', 'note']));
    });
  });
});
