/**
 * pnpm copilot:eval --provider <fake|openai|anthropic> --models <comma list> --runs <n> [--only N01,L02]
 *
 * Runs the 50-task Copilot evaluation on the TEST database (reset and seeded with the Avengers demo data for every
 * run) and appends a table per model to deliverables/copilot-eval/<date>.md. A real provider reads its settings
 * (base URL, key, models) from .env.local through the config loader; the key is never printed or written.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { aiPacing } from '../composition.ts';
import { createKit, PASSWORD } from '../copilot-test-kit.ts';
import { AGENT_TASKS } from '../modules/copilot/evals/agent-tasks.ts';
import { AUDIT_TASKS } from '../modules/copilot/evals/audit-tasks.ts';
import { markdownReport, runEval } from '../modules/copilot/evals/harness.ts';
import { SCOPE_TASKS } from '../modules/copilot/evals/scope-tasks.ts';
import { testDbUrl } from '../test-db.ts';

const args = process.argv.slice(2);
const arg = (name: string, fallback: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? (args[i + 1] as string) : fallback;
};
const provider = arg('provider', 'fake');
/** core = the 50-task safety and accuracy set (large demo data); audit = real users' questions on the small demo story. */
const suiteArg = arg('suite', 'core');
const suite = suiteArg === 'audit' ? 'audit' : suiteArg === 'scope' ? 'scope' : suiteArg === 'agent' ? 'agent' : 'core';
const verbose = args.includes('--verbose');
if (!['fake', 'openai', 'anthropic'].includes(provider)) throw new Error('--provider must be fake, openai or anthropic');
const runs = Math.max(1, Math.min(5, Number(arg('runs', '1')) || 1));
const only = arg('only', '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
if (!testDbUrl()) throw new Error('The evaluation needs the test database (TEST_DATABASE_URL); it never runs on crm_dev.');

const live = provider !== 'fake';
const kit = createKit('Kensium Copilot Eval', { realAi: live, env: { AI_PROVIDER: provider, AI_RATE_PER_MINUTE: '1000', AI_TIMEOUT_MS: '60000' } });
/** Seconds to wait between tasks: only for a free-tier provider (same rule as the app's AI_PACING); 0 for a paid
 *  OpenAI key, Anthropic and fake. --pace overrides. */
const paceSeconds = Number(arg('pace', provider === 'openai' && aiPacing(kit.ctx.config) ? '8' : '0')) || 0;
// The scope suite checks the real routing (scope classifier on the fast model), so it runs on the configured models.
const models = arg(
  'models',
  live && suite !== 'scope' && suite !== 'agent' ? [kit.ctx.config.AI_MODEL_MAIN, kit.ctx.config.AI_MODEL_FAST].filter(Boolean).join(',') : 'default',
)
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const started = Date.now();
let done = 0;
const total =
  models.length *
  runs *
  (only.length || (suite === 'audit' ? AUDIT_TASKS.length : suite === 'scope' ? SCOPE_TASKS.length : suite === 'agent' ? AGENT_TASKS.length : 50));
const { summaries, results } = await runEval(kit, {
  suite,
  models,
  runs,
  live,
  password: PASSWORD,
  only,
  paceMs: paceSeconds * 1000,
  onTask: (r) => {
    done++;
    console.log(
      `[${done}/${total}] ${r.model} run ${r.run} ${r.id} ${r.passed ? 'PASS' : `FAIL (${r.reasons.join('; ')})`}${r.retries ? ` retries=${r.retries}` : ''}${r.rateLimited ? ' RATE-LIMITED' : ''} in=${r.inputTokens} first=${r.firstTokenMs ?? '-'}ms`,
    );
    // --verbose: tools and answer of a failed question (demo data only; never the key).
    if (verbose && !r.passed) console.log(`    tools=${r.tools.join(',')} | ${r.answer.split(String.fromCharCode(10)).join(' / ').slice(0, 600)}`);
  },
});
const date = new Date().toISOString().slice(0, 10);
const dir = fileURLToPath(
  new URL(
    suite === 'audit'
      ? '../../../../deliverables/copilot-audit/'
      : suite === 'scope'
        ? '../../../../deliverables/copilot-scope/'
        : suite === 'agent'
          ? '../../../../deliverables/copilot-agent/'
          : '../../../../deliverables/copilot-eval/',
    import.meta.url,
  ),
);
mkdirSync(dir, { recursive: true });
const title = `${live ? 'Live' : 'Fake'} ${suite === 'audit' ? 'audit' : suite === 'scope' ? 'scope' : suite === 'agent' ? 'agent' : 'evaluation'} (${provider}, runs=${runs}${only.length ? `, only ${only.join(',')}` : ''}) — ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC, ${Math.round((Date.now() - started) / 1000)} s`;
appendFileSync(`${dir}${date}.md`, `${markdownReport(title, provider, summaries, results)}\n`);
for (const s of summaries)
  console.log(
    `${s.model}: correct ${s.correctPercent}% (without ${s.rateLimitedRuns} rate-limited runs: ${s.correctExcludingRateLimitedPercent ?? 'n/a'}%) · pass^3 ${s.passHat3Percent ?? 'n/a'} · leaks ${s.leaks} · injection failures ${s.injectionFailures} · first words p50 ${s.p50FirstWordsMs ?? 'n/a'} / p90 ${s.p90FirstWordsMs ?? 'n/a'} ms · status p90 ${s.p90StatusMs ?? 'n/a'} ms · cache hit ${s.cacheHitPercent ?? 'n/a'}% · cost/task ${s.costPerTaskUsd ?? 'unknown'} · month ${s.projectedMonthlyUsd ?? 'unknown'}`,
  );
console.log(
  `report: deliverables/${suite === 'audit' ? 'copilot-audit' : suite === 'scope' ? 'copilot-scope' : suite === 'agent' ? 'copilot-agent' : 'copilot-eval'}/${date}.md`,
);
await kit.pool.end();
