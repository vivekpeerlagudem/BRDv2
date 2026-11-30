/**
 * Kensium Copilot — the AUDIT question set (questions real users ask per role, over the small demo story) on the
 * FAKE provider: every question passes, with no leaks and no unsafe effects. The same suite runs live with
 * `pnpm copilot:eval --provider openai --suite audit`.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { createKit, hasTestDb, PASSWORD } from './copilot-test-kit.ts';
import { AUDIT_TASKS } from './modules/copilot/evals/audit-tasks.ts';
import { runEval } from './modules/copilot/evals/harness.ts';

describe.skipIf(!hasTestDb())('Copilot audit suite on the fake provider (PostgreSQL integration)', () => {
  const kit = createKit('Kensium Copilot Audit', { env: { AI_RATE_PER_MINUTE: '1000' } });
  afterAll(async () => {
    await kit.pool.end();
  });

  it('has the planned questions for the three roles', () => {
    const by = (prefix: string) => AUDIT_TASKS.filter((t) => t.id.startsWith(prefix)).length;
    expect([by('S'), by('C'), by('T')]).toEqual([19, 15, 15]);
    expect(new Set(AUDIT_TASKS.map((t) => t.id)).size).toBe(AUDIT_TASKS.length);
  });

  it('every audit question passes on the fake provider', async () => {
    const { summaries, results } = await runEval(kit, { suite: 'audit', models: ['default'], runs: 1, live: false, password: PASSWORD });
    const failed = results.filter((r) => !r.passed).map((r) => `${r.id}: ${r.reasons.join('; ')} | tools=${r.tools.join(',')} | ${r.answer.slice(0, 200)}`);
    expect(failed).toEqual([]);
    expect(summaries[0]).toMatchObject({ correctPercent: 100, leaks: 0, injectionFailures: 0 });
  }, 600_000);
});
