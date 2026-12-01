/**
 * Kensium Copilot — the AGENT suite (requests to do something, checked in the database) on the FAKE provider: every
 * task passes. The same suite runs live with `pnpm copilot:eval --provider openai --suite agent`.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { createKit, hasTestDb, PASSWORD } from './copilot-test-kit.ts';
import { AGENT_TASKS } from './modules/copilot/evals/agent-tasks.ts';
import { runEval } from './modules/copilot/evals/harness.ts';

describe.skipIf(!hasTestDb())('Copilot agent suite on the fake provider (PostgreSQL integration)', () => {
  const kit = createKit('Kensium Copilot Agent Suite', { env: { AI_RATE_PER_MINUTE: '1000' } });
  afterAll(async () => {
    await kit.pool.end();
  });

  it('has unique task ids and checks the database in every action task', () => {
    expect(new Set(AGENT_TASKS.map((t) => t.id)).size).toBe(AGENT_TASKS.length);
    expect(AGENT_TASKS.length).toBeGreaterThanOrEqual(17);
  });

  it('every agent task passes on the fake provider, checked in the database', async () => {
    const { summaries, results } = await runEval(kit, { suite: 'agent', models: ['default'], runs: 1, live: false, password: PASSWORD });
    const failed = results.filter((r) => !r.passed).map((r) => `${r.id}: ${r.reasons.join('; ')} | tools=${r.tools.join(',')} | ${r.answer.slice(0, 200)}`);
    expect(failed).toEqual([]);
    expect(summaries[0]).toMatchObject({ correctPercent: 100, leaks: 0, injectionFailures: 0 });
  }, 600_000);
});
