/**
 * `pnpm db:seed:avengers` — a clean, simple demo dataset for the DEVELOPMENT database (Avengers theme, company Kensium).
 *
 * It WIPES all business data (companies, people, opportunities, leads, tasks, proposals, estimates, weekly reports,
 * audit and timeline history, catalogue and templates — the same tables as `db:reset:dev --demo`), keeps users,
 * organization settings and the pipeline, and then creates:
 *   - users: Tony Stark (admin), Captain America (sales manager of team "Avengers"), Spider-Man and Black Widow
 *     (salespeople in Avengers; Black Widow is the former "Jordan Patel"); every other user is deactivated. Passwords
 *     are not touched;
 *   - organization "Kensium", footer "Kensium — Confidential", weekly schedule Monday 09:00, AI and the weekly
 *     report switch on;
 *   - 3 products and one published template "Kensium services proposal";
 *   - 3 clients, each with contacts, one opportunity, an estimates sheet (e2e/fixtures/estimates-*.csv), scope tasks
 *     ([S-001], [S-002] completed last week, [S-004] overdue) and a meeting last week; one plain task for Spider-Man;
 *   - 10 leads over two weeks (qualified, converted, disqualified; one with all six qualification fields; one handed
 *     to Spider-Man and waiting to be accepted), 4 more opportunities (one won with an accepted proposal, one lost
 *     with a reason, one stalled), one proposal sent and not viewed, one deal past its close date;
 *   - one weekly report per client, generated as the client's owner, and the weekly sales brief.
 *
 * SMALL on purpose: at most 10 records of each kind and 4 active users, so every screen is easy to demo. The large
 * Copilot evaluation dataset (about 150 leads, canary records, planted injection texts) is NOT loaded here: it is only
 * for the test database (seedCopilotDemo, used by the Copilot tests and `pnpm copilot:eval`). Idempotent: business
 * data is wiped first, so running it twice gives the same counts.
 *
 * SAFETY: refuses NODE_ENV=production and any database whose name does not end in `_dev`.
 */
import { buildContext } from '../composition.ts';
import { loadConfig } from '../config/env.ts';
import { seedSmallDemo } from '../modules/demo/small-demo.ts';
import { BrowserPdfRenderer } from '../platform/adapters.ts';

const config = loadConfig();
if (config.NODE_ENV === 'production') throw new Error('db:seed:avengers must not run in production.');
const dbName = (url: string | undefined) => (url ? decodeURIComponent(new URL(url).pathname.replace(/^\//, '')) : '');
const migratorUrl = process.env.DATABASE_URL_MIGRATOR;
if (!migratorUrl) throw new Error('DATABASE_URL_MIGRATOR is not set (needed to clear append-only history).');
for (const name of [dbName(config.DATABASE_URL), dbName(migratorUrl)])
  if (!name.endsWith('_dev')) throw new Error(`Refusing: database "${name}" does not end in _dev. This seed only runs on the development database.`);

const pdf = new BrowserPdfRenderer(config.PDF_BROWSER_CHANNEL);
const { ctx, pool } = buildContext({ ...config, LOG_LEVEL: 'warn' }, { pdf });
try {
  const { week, deactivated, briefDemo, reports, brief, counts } = await seedSmallDemo(ctx, { migratorUrl });
  // ── j. Summary ──────────────────────────────────────────────────────────────────────────────────────────────────
  const origin = config.APP_ORIGIN.replace(/\/$/, '');
  const HEALTH_WORDS: Record<string, string> = { green: 'on track', amber: 'needs attention', red: 'at risk' };
  console.log(
    [
      `Avengers demo data for Kensium (database ${dbName(config.DATABASE_URL)}, week ${week.periodStart} to ${week.periodEnd})`,
      '',
      'Users: Tony Stark (admin) · Captain America (sales manager, team Avengers) · Spider-Man, Black Widow (salespeople, team Avengers)' +
        (deactivated ? ` · ${deactivated} other user(s) deactivated` : ''),
      'Catalogue: Implementation package, Platform subscription, Support plan · Template: Kensium services proposal (published)',
      `Sales activity (last two weeks): ${briefDemo.leads} leads (5 qualified, 3 converted, 1 disqualified, 1 with all six qualification fields, 1 waiting for Spider-Man to accept), ${briefDemo.deals} more opportunities, 2 won (Oscorp with an accepted proposal), 1 lost, ${briefDemo.proposals} proposals (Stark sent and not viewed)`,
      '',
      ...reports.flatMap((r) => [
        `${r.client.company} — owner ${r.client.owner}`,
        `  Opportunity  ${r.client.deal}, ${Number(r.client.amount).toLocaleString('en-US')}, stage ${r.client.stage}`,
        `  Estimates    ${Number(r.hours)} h · ${r.pct} complete by estimate`,
        `  Health       ${r.health} (${HEALTH_WORDS[r.health] ?? r.health})${r.reasons.length ? ` — ${r.reasons.join(', ').toLowerCase().replace(/_/g, ' ')}` : ''}`,
        `  Report       ${origin}/weekly-reports/${r.id} [${r.status}]`,
        '',
      ]),
      `Weekly sales brief — ${brief.status}, ${brief.signals.length} findings`,
      ...(brief.metrics?.metrics ?? []).map(
        (m) =>
          `  ${m.id}  ${m.label.padEnd(30)} ${String(m.value ?? '–').padStart(12)}   last week ${m.lastWeek ?? '–'}${m.mtd !== undefined ? ` · MTD ${m.mtd ?? '–'} · QTD ${m.qtd ?? '–'}` : ''}`,
      ),
      ...brief.signals.map((x) => `  [${x.severity}/${x.kind}] ${x.title}`),
      `  Brief        ${origin}/sales-brief/${brief.id}`,
      '',
      `Counts: ${counts.join(' · ')}`,
    ].join('\n'),
  );
} finally {
  await pdf.close();
  await pool.end();
}
