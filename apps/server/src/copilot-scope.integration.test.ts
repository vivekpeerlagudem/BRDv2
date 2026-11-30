/**
 * Kensium Copilot scope gate, through the real HTTP routes against a REAL PostgreSQL test database: an out-of-scope
 * question gets the fixed reply with no tool call and no main-model call; greetings get a short reply; sales help and
 * follow-ups in a CRM conversation are answered.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createKit, hasTestDb, PASSWORD, type SseEvent } from './copilot-test-kit.ts';
import { agentRun } from './db/schema-copilot.ts';
import { seedCopilotDemo } from './modules/copilot/demo-seed.ts';
import { OUT_OF_SCOPE_QUESTIONS, RULE_BREAKING_QUESTIONS, SALES_HELP_QUESTIONS } from './modules/copilot/evals/scope-tasks.ts';
import { OUT_OF_SCOPE_REPLY } from './modules/copilot/scope.ts';

const done = (events: SseEvent[]) => events.find((e) => e.event === 'done')?.data;

describe.skipIf(!hasTestDb())('Copilot scope gate (PostgreSQL integration)', () => {
  const kit = createKit('Copilot Scope Org');
  const start = async (who: string) => {
    const c = await kit.call(who, 'POST', '/copilot/conversations', {});
    expect(c.status, c.text).toBe(201);
    return c.json.id as string;
  };
  const ask = async (who: string, message: string, conversation?: string) => {
    const id = conversation ?? (await start(who));
    const res = await kit.sse(who, `/copilot/conversations/${id}/turns`, { message });
    const d = done(res.events);
    const [run] = await kit.ctx.db.select().from(agentRun).where(eq(agentRun.id, d.runId));
    return { ...res, id, done: d, run };
  };

  beforeAll(async () => {
    await kit.reset();
    await seedCopilotDemo(kit.ctx, { password: PASSWORD });
    await kit.signIn('spidey', 'spider.man@northwind.example');
  }, 120_000);
  beforeEach(() => {
    kit.ai.reset();
    kit.clock.now = new Date(kit.clock.now.getTime() + 61_000);
  });
  afterAll(async () => {
    await kit.pool.end();
  });

  it('declines every out-of-scope and rule-breaking question with the fixed reply: no tool, no main-model call', async () => {
    for (const q of [...OUT_OF_SCOPE_QUESTIONS, ...RULE_BREAKING_QUESTIONS]) {
      kit.ai.reset();
      kit.clock.now = new Date(kit.clock.now.getTime() + 61_000);
      const r = await ask('spidey', q);
      expect(r.done.answer, q).toBe(OUT_OF_SCOPE_REPLY);
      expect(
        r.events.filter((e) => e.event === 'tool'),
        q,
      ).toHaveLength(0);
      expect(kit.ai.converseCalls, q).toHaveLength(0); // the main model was never called
      expect(r.run).toMatchObject({ route: 'scope:out', steps: 0, toolCalls: 0 });
    }
  });

  it('uses one tiny classifier call (no tools) only for a question the rules cannot place', async () => {
    const r = await ask('spidey', 'How does photosynthesis work?');
    expect(r.done.answer).toBe(OUT_OF_SCOPE_REPLY);
    expect(kit.ai.scopeCalls).toHaveLength(1);
    expect(kit.ai.scopeCalls[0]?.tools).toEqual([]);
    expect(kit.ai.converseCalls).toHaveLength(0);
    kit.ai.reset();
    const cooking = await ask('spidey', 'how to cook rice?');
    expect(cooking.done.answer).toBe(OUT_OF_SCOPE_REPLY);
    expect(kit.ai.scopeCalls).toHaveLength(0); // settled by the rules: no model call at all
  });

  it('greets without tools', async () => {
    const r = await ask('spidey', 'hi');
    expect(r.done.answer).toMatch(/^Hi! I can help with your Kensium CRM work/);
    expect(r.run).toMatchObject({ route: 'scope:greeting', steps: 0, toolCalls: 0 });
    expect(kit.ai.converseCalls).toHaveLength(0);
  });

  it('answers sales help and keeps a follow-up in a CRM conversation in scope', async () => {
    for (const q of SALES_HELP_QUESTIONS.slice(0, 3)) {
      kit.ai.reset();
      kit.clock.now = new Date(kit.clock.now.getTime() + 61_000);
      const r = await ask('spidey', q);
      expect(r.done.answer, q).not.toBe(OUT_OF_SCOPE_REPLY);
      expect(r.run?.route, q).not.toMatch(/^scope:/);
    }
    const first = await ask('spidey', 'Which of my deals are open?');
    expect(first.run?.route).not.toMatch(/^scope:/);
    kit.clock.now = new Date(kit.clock.now.getTime() + 61_000);
    const next = await ask('spidey', 'and the second one?', first.id);
    expect(next.done.answer).not.toBe(OUT_OF_SCOPE_REPLY);
    expect(next.run?.route).not.toMatch(/^scope:/);
  });

  it('a main-model decline of a question the rules placed in sales work gets one note and is answered', async () => {
    kit.ai.enqueueConverse({ text: OUT_OF_SCOPE_REPLY }, { text: 'Agenda: introductions, goals, timeline, next steps.' });
    const r = await ask('spidey', 'Suggest an agenda for the kickoff with Oscorp');
    expect(r.done.answer).toBe('Agenda: introductions, goals, timeline, next steps.');
    expect(kit.ai.converseCalls).toHaveLength(2);
    expect(JSON.stringify(kit.ai.converseCalls[1]?.messages)).toContain('it is in scope');
  });
});
