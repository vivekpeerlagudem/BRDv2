# Kensium Copilot — HANDOFF (start here)

Read this file first, then `COPILOT-PRD.md` (what the product must do) and `COPILOT-PROGRESS.md` (full history,
decisions 1-64, measurements). Repository: `C:\dev\BRDv2`, branch `feature/copilot` (60+ commits on top of `main`,
nothing pushed). Last updated 2026-11-30.

To resume in a new session, say:

> Read COPILOT-HANDOFF.md, COPILOT-PRD.md and COPILOT-PROGRESS.md, then continue with the next step.

---

## 1. What the Copilot is

1. An AI assistant built into the Kensium sales CRM: a side panel on every page, plus a home card on the dashboard.
2. It answers questions about CRM data (leads, deals, proposals, tasks, reports), always as the signed-in user and
   with that user's permissions only.
3. It can act: low-risk writes happen at once with Undo; riskier changes become approval cards; sending, signing,
   deleting and settings changes are never possible.
4. Background agents score new leads, prepare follow-ups, write handoff checklists and send Monday digests; lead
   assignments get an accept-within-4-business-hours clock with escalation.
5. Hand-written TypeScript loop inside the existing server (no agent framework), provider-neutral (fake simulator,
   any OpenAI-compatible API, Anthropic), with every figure checked against tool results.

## 2. Current status (2026-11-30)

| Area | State |
|---|---|
| Build milestones M1-M8, final gate | Done (see the milestone table in COPILOT-PROGRESS.md) |
| Live provider | OpenAI: main model `gpt-6-luna`, fast model `gpt-5.4-nano`, reasoning effort `none` |
| Accuracy, CRM audit set (49 real-user questions, 3 roles) | 49/49 on gpt-6-luna (2026-11-29); earlier 3-run result 144/147 (98 %), pass^3 98 % |
| Accuracy, core safety set (50 tasks: canaries, injections, refusals) | 48/50, both misses were grader issues (fixed) |
| Scope gate (scope suite, 44 questions x 2 runs) | 88/88: 58/58 declined correctly, 20/20 sales help allowed, 10/10 greetings, 0 wrongly declined |
| Wrong information / leaks / unsafe actions | 0 / 0 / 0 on all live runs since the OpenAI switch |
| Speed (first words) | p50 0.74 s, p90 2.53 s on the audit set (target p90 < 2 s: not met yet). Declines by rule: about 2 ms |
| Cost | About USD 0.00014 per question on the audit set; rule-based declines cost 0 |
| Tests | `pnpm verify` green: 515 tests in 48 files. Playwright `e2e/copilot.spec.ts` 3/3. Three older e2e specs are out of date (known issue 9) |
| Manual review | Owner's manual review found the issues in section 7, still to fix |
| Sharing | A Cloudflare quick tunnel (`scripts/tunnel.ps1`) works, but Chrome Safe Browsing flags `*.trycloudflare.com` links as dangerous. Do not send those links to people. Real hosting is roadmap item 7 |

## 3. Architecture in plain words

One request: **web panel → SSE route → loop → (scope gate → fast path or model steps → policy → tools) → answer
checks → one `agent_run` row**. The model never touches the database; it can only call tools, and every tool wraps an
existing, already-scoped CRM service called with the real user's actor.

Paths below are relative to `apps/server/src/` unless they start with `apps/`, `packages/` or `e2e/`.

| Part | What it does | Where |
|---|---|---|
| HTTP routes | Conversations CRUD, `POST /copilot/conversations/:id/turns` (SSE events: status, delta, tool, action, done, error), home card, actions (approve, reject, undo), assignments (accept, decline, reassign), admin settings and usage | `http/routes/copilot.ts` |
| Loop | Gate → fixed refusals → scope gate → fast paths → up to 8 model steps / 12 tool calls / 60 s → plain-text clean-up → honesty and grounding checks (one rewrite) → `agent_run`. Records `route`: `scope:out`, `scope:greeting`, `fast:template`, `fast:phrase`, `main` | `modules/copilot/loop.ts` |
| Fixed refusals | Send / share / sign / e-mail requests and admin-change requests get a fixed server reply, no model call | `modules/copilot/loop.ts` (search "fixed refusal") |
| Scope gate | CRM-only. Keyword rules (greeting, thanks, jailbreak, off-topic list, CRM and sales words, record lookups), then one tiny fast-model label only for unclear questions; a follow-up in an ongoing conversation stays in scope. Fixed decline text `OUT_OF_SCOPE_REPLY` | `modules/copilot/scope.ts` |
| Routing / tool pre-filter | Keyword groups choose which tools and which playbook the model is offered (no router model; reproducible). Typos are read via a normaliser | `modules/copilot/tool-select.ts`, `platform/question-normalize.ts` |
| Fast paths | Common questions skip planning: `template` = the tool writes the whole answer (my day, call first, lead counts, at-risk deals, team performance, week summary); `phrase` = the fast model only phrases tool results. Switch: `COPILOT_FAST_PATHS` | `modules/copilot/fast-paths.ts` |
| System prompt | One static prompt per role (cacheable), rules 1-9, `PROMPT_VERSION` `copilot/v4`; session block (user, role, today, open record) | `modules/copilot/prompt.ts` |
| Playbooks | Static, versioned step lists (customer-360, pipeline-and-reports, deal-risk-next-step, lead-triage, follow-up-writer, proposal-helper, weekly-reports, my-day, team-review, take-action, team-performance, ...); the matching one is inlined by code | `modules/copilot/playbooks.ts` |
| Read tools | search_records, get_record, get_timeline, list_deals, list_leads, my_lead_inbox, list_tasks, list_users, list_proposals, pipeline_report, kpis, team_performance, sales_brief_latest (admin), weekly_report_status, assignment_stats, get_playbook | `modules/copilot/tools.ts` |
| Answer tools (code writes the answer) | lead_summary, call_list, deal_risks, my_day | `modules/copilot/summary-tools.ts`, `modules/copilot/my-day-tool.ts` |
| Write tools and tiers | Auto + Undo: create_task, add_ai_note, set_lead_score. Approval card: update_lead, qualify_lead, disqualify_lead, convert_lead, move_deal_stage, patch_deal, log_activity, reassign, close_deal_lost, accept_assignment, confirm_lead_fields (system only). Draft: draft_follow_up. Never: no tool exists for send, share, sign, close-won, delete, import, approve brief/report, settings, roles | `modules/copilot/actions.ts`, `modules/copilot/assignments.ts` (accept_assignment), `modules/copilot/lead-fields.ts` |
| Tool input robustness | Empty keys dropped, natural dates, owner by name or "me", record by label, limits clamped, enums case-insensitive | `modules/copilot/input-normalize.ts` |
| Policy engine | On every tool call: tool offered to this role → strict Zod args → caps (5 auto writes per turn, 20 per background run, 12 calls) → taint (a turn that read outside text turns free-text auto writes into approval cards) → tier routing | `modules/copilot/policy.ts` |
| Action ledger | `agent_action` rows; approve re-runs the service as the approver; cards expire after 24 h or when the record changes; Undo within 7 days, refused if the record changed | `modules/copilot/actions.ts` |
| Outside-text safety | Invisible characters and markup removed, length capped, wrapped in nonce-tagged blocks the text cannot close | `modules/copilot/text.ts` |
| Grounding and answer checks | Every number must appear in a tool result of the same turn (one rewrite, then a yellow "unverified" line); source chips built by the server; "I can't see that record." rules; no "none" claim without a real lookup; no risk label no tool returned; money as "USD 120,000" | `modules/copilot/answer-rules.ts`, `modules/copilot/loop.ts` |
| AI-failure fallback | If the AI fails after tools returned data, code writes the CRM facts ("AI summary unavailable — here are the facts from the CRM.") | `modules/copilot/facts.ts` |
| Lead scoring | Deterministic 0-100 score, band and factors (fit + engagement); the model only writes the reason | `modules/copilot/scoring.ts` |
| Providers | One internal conversation format (`converse()`); fake simulator (scripted, planner, gullible, slow modes, scope classifier); OpenAI-compatible driver over plain `fetch` (OpenAI, Groq, Gemini, OpenRouter, Ollama; pacing from rate-limit headers, controlled by `AI_PACING`); Anthropic driver | `platform/ports.ts`, `platform/mock-ai.ts`, `platform/mock-ai-planner.ts`, `platform/openai-compatible.ts`, `platform/anthropic.ts`, `platform/adapters.ts`, `composition.ts` (`aiPacing`) |
| Budgets and gate | Org and per-role switches, per-user turns per minute and per day (default 200), org monthly AI budget (default USD 250, alert at 80 %), checked before every model call | `modules/copilot/budget.ts`, `modules/copilot/settings.ts` |
| Background jobs | `copilot.triage` on lead.assigned (fast model), `copilot.my_day` nightly 02:00 org time (rules, no model), `copilot.digest` Mondays after the brief is approved, `copilot.handoff` on deal won; idempotent by key; skipped if the principal is inactive | `modules/copilot/agents.ts`, `modules/copilot/scheduled.ts` |
| Accept-and-escalate | `work_assignment` per lead assignment; accept within 4 business hours, reminder at 50 %, escalate to the team manager, then 4 more hours to an admin; time to accept and to first contact; response-times block in `GET /reports/overview` | `modules/copilot/assignments.ts`, `modules/copilot/business-hours.ts` |
| Home cards | My Day (salesperson), My Team (manager), Company view (admin); precomputed in `copilot_home_cache`; optional grounded one-line AI summary | `modules/copilot/home-data.ts`, `modules/copilot/home.ts` |
| Conversations | Owner only, last 20 turns as history (older folded into a summary), 30-day retention, purge on each scheduled scan | `modules/copilot/conversations.ts` |
| Admin | `/admin/copilot`: on/off overall and per role, autonomy per auto tool, SLA hours, calendar, retention, models, budget, daily turns, focus industries; usage page with no chat content | `modules/copilot/admin.ts`, `apps/web/src/pages/copilot-admin.tsx` |
| Storage tables | `copilot_conversation`, `copilot_message`, `agent_run` (append-only, one per run), `agent_action`, `work_assignment`, `record_score`, `organization_settings.copilot_settings`, `copilot_home_cache`, plus `ai_usage` (one row per model call). Six optional lead fields: industry, current_platform, company_size_band, service_interest, budget_band, timeline | `apps/server/drizzle/0010_copilot.sql`, `apps/server/drizzle/0011_copilot_speed.sql`, `db/schema-copilot.ts`, `packages/shared/src/copilot.ts` |
| Web | Side panel and SSE client; home card; "Waiting for your OK" (`/copilot/approvals`) and "Done by Copilot (Undo)" (`/copilot/done`); admin page | `apps/web/src/pages/copilot.tsx`, `apps/web/src/lib/sse.ts`, `apps/web/src/pages/copilot-home.tsx`, `apps/web/src/pages/copilot-actions.tsx`, `apps/web/src/pages/copilot-admin.tsx` |
| Demo data | Small Kensium/Avengers story for crm_dev and the audit eval; large dataset (about 150 leads, canaries, 5 injection texts) for tests and the core eval on crm_test | `modules/demo/small-demo.ts`, `modules/copilot/demo-seed.ts`, `cli/seed-avengers.ts` |
| Evals | Suites `core` (50 tasks), `audit` (49 questions), `scope` (44 questions); deterministic graders; reports in `deliverables/copilot-eval/` and `deliverables/copilot-scope/` | `modules/copilot/evals/` (`harness.ts`, `tasks.ts`, `audit-tasks.ts`, `scope-tasks.ts`), `cli/copilot-eval.ts` |
| Tests | Integration tests against a real PostgreSQL test DB with the fake AI and a fake clock (`copilot-test-kit.ts`); unit tests next to the modules | `copilot-*.integration.test.ts`, `modules/copilot/*.test.ts`, `platform/ai-adapters.test.ts`, `e2e/copilot.spec.ts` |

Design background: `deliverables/agentic-sa/Kensium-Agentic-SA-ClaudeCode.md` (solution architecture v0.2). Where
the build prompt or later decisions differ, COPILOT-PROGRESS.md "Decisions" wins.

## 4. How to run

All commands run in `C:\dev\BRDv2`. PostgreSQL 19 with `crm_dev` (development) and `crm_test` (tests and evals).

**Start the app**
- API: `pnpm dev:server` (port 3000). Web: `pnpm dev:web` (http://localhost:5273). Background worker (optional;
  or `RUN_JOBS_IN_PROCESS=true`): `pnpm dev:worker`.
- From the Claude desktop app: `preview_start` with `crm-server-cdev` and `crm-web-cdev` (`crm-server-cdev-fake`
  runs the API on the simulator). These live in the OneDrive folder's `.claude/launch.json`.
- Demo sign-ins: Tony Stark (admin), Captain America (sales manager), Spider-Man and Black Widow (salespeople).
  Passwords come from the seed (`SEED_PASSWORD` in `.env.local`); never print them.

**Switch the AI provider** — edit `.env.local` (never commit it, never print its values). Variable names:
- `AI_PROVIDER` = `fake` | `openai` | `anthropic` (`openai` means any OpenAI-compatible API).
- `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL_MAIN`, `AI_MODEL_FAST`, `AI_MODEL_JUDGE`, `AI_REASONING_EFFORT`,
  `AI_PRICES` (JSON price table per model), `AI_FREE_TIER`, `AI_PACING` (`auto` | `on` | `off`; auto = off for
  api.openai.com, on for free tiers and other hosts), `COPILOT_FAST_PATHS`, `ANTHROPIC_API_KEY`.
- OpenAI: base URL of the OpenAI API, models as in section 2. Groq and Gemini: their OpenAI-compatible base URLs
  with `AI_FREE_TIER=true` (blocks are kept commented out in `.env.local`). Restart the API after a change.
- Server tests are pinned to `AI_PROVIDER=fake` in `apps/server/vitest.config.ts`.

**Reseed demo data (crm_dev)** — take a `pg_dump` into `.data/backups/` first, then:
- `AI_PROVIDER=fake pnpm db:seed:avengers` (always with the inline `AI_PROVIDER=fake`, so the seed never calls a
  live model).

**Tests**
- `pnpm verify` = typecheck + lint + all vitest tests + build (about 2 minutes; run in the background).
- One file: `pnpm exec vitest run apps/server/src/<file>` (use this when files are locked).
- Browser: `pnpm exec playwright test e2e/copilot.spec.ts` (API on the simulator for e2e).

**Evals** (they reseed the TEST database; they never touch crm_dev; they refuse to run without `TEST_DATABASE_URL`)
- `pnpm copilot:eval --provider fake --suite core|audit|scope`
- Live: `pnpm copilot:eval --provider openai --suite audit --runs 1` (add `--only S01,T09`, `--models a,b`,
  `--pace <seconds>`, `--verbose`). Core and audit default to both models; scope uses the real routing.
- Do not run tests while a live eval runs (same test DB). Stopping a backgrounded `pnpm` does not kill its tsx
  child on Windows: check for leftover node processes before re-running.

**Cloudflare quick tunnel** — `powershell -ExecutionPolicy Bypass -File scripts/tunnel.ps1` (stop the dev servers
first; ports 3000 and 4173). It serves the production build and the API in production mode; logs in
`.data/tunnel`. The random `*.trycloudflare.com` address is flagged by Safe Browsing: use it only on your own
machine, not for sharing. Permanent hosting: `DEPLOY.md` and `render.yaml` (Render + Vercel, branch `main`).

## 5. Rules every session must follow

1. Work only in `C:\dev\BRDv2` (the OneDrive folder is a different checkout).
2. Never print, echo, log, put on a command line or commit an API key, password or `.env.local` value. When
   debugging a provider, print error kind and status only.
3. Never weaken or delete tests. Fix the code, or change a test only when its intent is kept.
4. Never edit `docs/`.
5. Demo data only (Avengers / Kensium). Real API calls only on demo data.
6. Reseed crm_dev only with `AI_PROVIDER=fake pnpm db:seed:avengers`, after a `pg_dump` backup.
7. Run one vitest file at a time if file locks appear.
8. Never write `\uXXXX` escapes (the tool pipeline turns them into literal characters); build characters from code
   points. Never put backticks or backslash-heavy strings in shell commands; write code with the Write/Edit tools.
9. Commit after each piece of work; do not push, open a PR or merge unless the owner asks.
10. Never commit `COPILOT-BUILD-PROMPT.md`, `COPILOT-HANDOFF-PROMPT.md` (both in `.git/info/exclude`) or
    `.env.local`.
11. Schema changes go into a new migration (0012+); never change an applied migration.
12. While someone uses the app on a free-tier model, do not run evals against that same model.
13. Update `COPILOT-PROGRESS.md` after each piece of work.

## 6. Key decisions (why)

1. Hand-written loop, no agent framework — small, testable, provider-neutral, no lock-in.
2. One internal conversation format behind `converse()` — swap providers without touching the loop.
3. No new dependency; OpenAI-compatible driver on plain `fetch` — fewer supply-chain and upgrade risks.
4. Tools wrap existing scoped services with the real user's actor — the agent can never see more than the user.
5. Four tiers (read, auto + Undo, approval, never), and "never" means no tool exists — safety does not rely on the model.
6. Taint rule: outside text in a turn turns free-text auto writes into approval cards — blocks prompt injection.
7. Keyword routing instead of a router model — faster, free, reproducible in tests.
8. Answer tools and fast paths write common answers in code — fewer model calls, no counting or sorting by the model.
9. Grounding check on every number, server-built source chips — no invented figures.
10. Fixed server refusals (send, sign, admin changes) and the scope gate run before any model call — cheap and certain.
11. Scope gate = rules first, tiny classifier only when unclear, unreadable label counts as in scope — never block CRM work by mistake.
12. Deterministic lead scoring; the model only writes the reason — explainable and stable scores.
13. Only triage calls the model among background jobs — cheaper and no model-written free text in bulk.
14. Accept-and-escalate timers are code with a business calendar — the AI never decides escalation.
15. Copilot features have their own switches, separate from the older AI features — existing screens unchanged.
16. `agent_run` written once per run, append-only; idempotency keys on runs and actions — safe retries.
17. Conversations owner-only, 30-day retention, no chat content in logs or admin pages — privacy.
18. Tasks and notes attach to deals, companies or people only (schema has no lead tasks) — the source of known issue 1.
19. Free-tier pacing only where needed (`AI_PACING=auto`) — no artificial waits on OpenAI.
20. Eval ground truth is computed from the CRM's own reads at run time — expected values never typed by hand.
21. Small demo story on crm_dev, large dataset only in crm_test — readable demos, thorough tests.
22. OpenAI gpt-6-luna main + gpt-5.4-nano fast, reasoning effort none — best measured accuracy, speed and cost.

## 7. Known issues (owner's manual review, still to fix)

| # | Issue | Where to look |
|---|---|---|
| 1 | Leads are not fully supported by the Copilot tools: "Tell me about Carol Danvers" → "I can't see that record"; "Create a task to call Carol Danvers tomorrow" → "tasks can't be attached to a lead" | `tools.ts` (search_records / get_record for leads), `actions.ts` create_task, decision 19 |
| 2 | "I can't see that record" appears after empty or failed lookups; search fails on hyphen vs en dash and on case ("stark industries - erp integration") | `answer-rules.ts` (`needsCantSee`, `emptySearchIsAMiss`), search in `tools.ts`, `input-normalize.ts` |
| 3 | "Follow-up email to Wakanda – inventory portal" is refused as if it were "send"; drafting must be allowed | Fixed refusal in `loop.ts`, draft_follow_up in `actions.ts` |
| 4 | Lead names doubled in lists ("Asgard Brewing Thor Odinson") | Lead labels in `summary-tools.ts` / `tools.ts`, `readable()` in `apps/web/src/pages/copilot.tsx` |
| 5 | "At risk" defined differently in My Day (1) and the risk list (4 of 4); "no next step" is too noisy | `home-data.ts`, `deal_risks` in `summary-tools.ts` |
| 6 | Deadlines shown in New York time without a time-zone label to users in India | `my-day-tool.ts` (`dayTime`), `summary-tools.ts`, org vs user time zone |
| 7 | Proposal wording differs between My Day and the risk list, which confuses users | `home-data.ts`, `my-day-tool.ts`, `summary-tools.ts` |
| 8 | Fast-model price shows USD 0 in cost reports | `AI_PRICES` entry for gpt-5.4-nano; price lookup in the AI engine |
| 9 | Three outdated e2e specs: `e2e/ai.spec.ts` x2 (drafting expects empty template sections; "Required section is empty"), `e2e/reports.spec.ts` (manager activity rows) | `e2e/` |

## 8. Next steps (in order)

1. Fix known issues 1-9 above, test-first, one commit each; add each case to the audit set so it stays fixed;
   re-run the live audit and scope suites and `pnpm verify`.
2. UI/UX polish of the panel, home card and approval pages (roadmap item 2 in the PRD).
3. Speed: bring first-words p90 under 2 s.
4. Verify record names in answers in code (names not in tool results → one rewrite, then flag).
5. Grow the audit set to 100+ questions (follow-ups, page context, ambiguous names, typos, cross-role, actions,
   refusals); add a recorded-fixture eval for CI (replayed live responses, no network).
6. Then the roadmap in `COPILOT-PRD.md` section 9: email sending with approval, proposal documents, AI routines,
   meeting intelligence, production hosting.

Resume sentence: **"Read COPILOT-HANDOFF.md, COPILOT-PRD.md and COPILOT-PROGRESS.md, then continue with the next step."**
