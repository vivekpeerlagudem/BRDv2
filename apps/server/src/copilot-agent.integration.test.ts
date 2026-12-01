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
