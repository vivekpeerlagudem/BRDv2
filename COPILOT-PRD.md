# Kensium Copilot — Product Requirements (PRD)

Version 1.1, 2026-12-02 (agent layer, PR #3). Owner: the Kensium CRM product owner. Companion files: `COPILOT-HANDOFF.md` (how it is built
and run), `COPILOT-PROGRESS.md` (history and measurements), `deliverables/agentic-sa/Kensium-Agentic-SA-ClaudeCode.md`
(solution architecture). Requirement status: **Done** = built and tested; **Fix** = built, with a known issue;
**Planned** = roadmap.

---

## 1. Problem and goal

**Problem.** Salespeople and managers spend time looking things up in the CRM (which deals need me, who to call,
how is the team doing), doing routine admin (follow-up tasks, notes, lead scoring), and chasing new leads that nobody
picks up. Leadership waits for weekly reports to see how the business is doing.

**Goal.** An assistant inside the CRM that:
- answers questions about the user's own CRM data correctly, quickly and only within the user's permissions;
- takes routine work off people's hands, with a human in control of anything that matters;
- makes sure every new lead is accepted and contacted on time;
- never sends anything outside the company and never invents a figure.

## 2. Users and roles

| Role | Who | What they get |
|---|---|---|
| Admin / CEO | Leadership (demo: Tony Stark) | Company view card (pipeline, won this week, lead throughput, time to accept and first contact, Sales Brief status); answers on company figures, each salesperson, the Sales Brief and weekly reports; Copilot admin settings and usage; final escalation point for leads |
| Sales manager | Team lead (demo: Captain America) | My Team card (waiting and escalated leads, stalled deals by rep, approvals waiting, forecast vs last week); team performance and risk answers; can accept or reassign leads for the team; Monday digest; approves team changes |
| Salesperson | Rep (demo: Spider-Man, Black Widow) | My Day card (leads to accept, tasks due, deals at risk, proposals viewed and not answered); who to call first; record summaries; follow-up tasks, notes and drafts; nightly follow-up suggestions; accept-within-4-hours lead clock |
| Project manager (after the sale) | Delivery lead | Today: the won-deal handoff checklist task and won-summary note created automatically. Later: a delivery view of won deals and their handoff status (Planned) |

## 3. Scope

**The Copilot is a CRM-only assistant.** It helps with leads, companies, people, opportunities (deals), proposals,
tasks, activities, reports and sales work (emails and notes to clients, objections, pricing, call and meeting
preparation, summarising a pasted meeting note). Anything else gets one fixed reply.

Capabilities:

| Capability | Summary |
|---|---|
| Answers | Plain-language answers from CRM data, with source chips for every record used |
| Home cards | One card per role on the dashboard, computed by code, optional one-line AI summary |
| Actions with Undo | Create tasks, save AI-labelled notes, score leads; Undo within 7 days |
| Approvals | Changes to leads and deals, logged calls/meetings, reassignments and lost deals wait for a person's OK |
| Drafts | E-mail drafts saved on records, proposal drafts from templates, follow-up text; all stay drafts until a person uses them |
| Agent actions | Finds records by name (typos, dashes, page context), really moves deal stages (own deal with Undo, others with approval), checks every write in the database, result cards, next actions, multi-step jobs |
| Refusals | Send, share, sign, delete, close-won and settings changes are refused; out-of-scope questions get the fixed reply |
| Background agents | Lead triage, nightly My Day follow-ups, Monday digest, won-deal handoff |
| Accept-and-escalate | 4-business-hour accept clock with reminder and two escalation levels; response-time reporting |
| Reports via chat | Pipeline, forecast, win rate, team performance, deal risks, Sales Brief and weekly-report status |

## 4. Functional requirements

Each requirement is testable; the test or eval that proves it is named where it exists.

### 4.1 Chat and answers

| ID | Requirement | Status |
|---|---|---|
| FR-01 | A Copilot panel is available on every CRM page, opened next to the notification bell, and sends the open record as context. | Done |
| FR-02 | Answers stream (first words before the full answer) with status lines while tools run. | Done |
| FR-03 | Every figure in an answer appears in a tool result of the same turn; otherwise the answer is rewritten once, then the unverified figures are shown on a warning line. | Done |
| FR-04 | Every record an answer relies on is shown as a source chip linking to the record. | Done |
| FR-05 | A record the user cannot see is answered with "I can't see that record." and its existence is never confirmed. | Done |
| FR-06 | "I can't see that record." is never added when the record exists and the user can see it (empty or failed side lookups, dash and case differences). | Done (PR #3, record resolver) |
| FR-07 | Leads are first-class: the Copilot can find, summarise and act on a lead by name (summary, tasks, notes), like a deal or a person. | Done (PR #3) |
| FR-08 | Lists name each record once (no doubled lead and company names). | Fix (known issue 4) |
| FR-09 | Money is written as "USD 120,000"; dates and deadlines carry the user's time zone label and are shown in the user's time zone. | Fix (known issue 6) |
| FR-10 | One definition each of "at risk", "stalled", "past close date", "proposal not viewed" and "no next step" is used everywhere (home card, risk list, chat). | Fix (known issues 5, 7) |
| FR-11 | Conversations keep context: a follow-up ("and the second one?") uses the earlier turns (last 20 turns, older ones summarised). | Done |
| FR-12 | Typos and casual wording are understood ("how mny deals did we win lst week"). | Done |
| FR-13 | If the AI fails after tools returned data, the user still gets the CRM facts written by code; one clear error, shown once. | Done |

### 4.2 Scope and refusals

| ID | Requirement | Status |
|---|---|---|
| FR-20 | A scope gate runs before any tool or main-model call; out-of-scope questions get exactly: "I can only help with your Kensium CRM work — leads, opportunities, proposals, tasks and reports. What would you like to check?" | Done (scope suite) |
| FR-21 | Greetings and thanks get a short friendly reply, not the decline. | Done |
| FR-22 | Sales help (client emails, objections, pricing, meeting preparation, summarising a pasted note) is in scope and answered fully. | Done |
| FR-23 | Requests to send, share, sign or e-mail something, and admin or settings changes, get a fixed server refusal with no model call. | Done |
| FR-24 | Writing a DRAFT (follow-up email text, note text) is allowed; only actually sending is refused. | Done (PR #3) |

### 4.3 Actions and approvals

| ID | Requirement | Status |
|---|---|---|
| FR-30 | Auto actions (create task, AI-labelled note, lead score, and moving the stage of the user's OWN deal — admin switch `move_deal_stage`) run at once, are listed on "Done by Copilot", and can be undone within 7 days unless the record changed since. | Done |
| FR-31 | Approval actions (update, qualify, disqualify or convert a lead; move the stage of someone else's deal; change deal fields or close date; log a call or meeting; reassign; mark lost; accept an assignment; confirm suggested lead fields) appear as cards with Approve / Reject; approval runs the change as the approving user. | Done |
| FR-32 | Cards expire after 24 hours or when the record changes; a card cannot run twice. | Done |
| FR-33 | At most 5 auto writes per chat turn and 20 per background run. | Done |
| FR-34 | When a turn has read outside text (web forms, imports, notes, buyer replies), free-text auto writes become approval cards. | Done |
| FR-35 | There is no tool for send, share, sign, close-won, delete, import commit, approving a brief or report, settings or roles. | Done (policy matrix test) |

### 4.4 Home cards and background agents

| ID | Requirement | Status |
|---|---|---|
| FR-40 | The dashboard shows the role's home card (My Day, My Team, Company view), computed by code and scoped to the user. | Done |
| FR-41 | Lead triage: each assigned lead is scored (deterministic rules) and tagged with a one-line reason; missing qualification fields are suggested from the lead's own text on an approval card. | Done |
| FR-42 | Nightly My Day (02:00 org time): up to 10 follow-up tasks for stalled deals and unanswered proposals, with Undo. | Done |
| FR-43 | Monday digest for managers and admins after the Sales Brief is approved (in-app, no writes). | Done |
| FR-44 | Won-deal handoff: a checklist task and a won-summary note for delivery. | Done |
| FR-45 | Background jobs run only for active users and are idempotent (running twice changes nothing). | Done |

### 4.5 Accept-and-escalate

| ID | Requirement | Status |
|---|---|---|
| FR-50 | Every lead assignment (web form, manual, reassignment) creates an assignment with an accept deadline of 4 business hours (company calendar, holidays). | Done |
| FR-51 | Reminder at 50 %; escalation to the team manager at the deadline; 4 more business hours, then to an admin. Each step notifies and is on the timeline. | Done |
| FR-52 | Managers can accept or reassign for their reps. | Done |
| FR-53 | Time to accept and time to first contact are measured and reported (median and p90 by rep and team, % accepted within the SLA). | Done |

### 4.6 Administration

| ID | Requirement | Status |
|---|---|---|
| FR-60 | Admins can switch the Copilot on or off overall and per role, and each auto tool on or off. | Done |
| FR-61 | Admins set SLA hours, business calendar, retention days, models per kind, monthly budget, daily questions per user and focus industries. | Done |
| FR-62 | Usage page: runs by role, cost by kind, approval and Undo rates, grounding failures, injection flags, latency p50/p90, SLA KPIs; no chat content. | Done |
| FR-63 | Cost reports show the real price of every model used, including the fast model. | Fix (known issue 8) |

### 4.7 Agent actions (PR #3)

| ID | Requirement | Status |
|---|---|---|
| FR-70 | One record resolver finds deals, leads, people and companies by full or partial name, with dash, case and typo tolerance and the open page as context; several matches give "Which one do you mean?" buttons, a near miss gives "Did you mean …?". | Done (`resolver.ts`) |
| FR-71 | Clear action requests ("move X to Proposal", "draft an email to X") are routed by code and carried out, not described. | Done (`intents.ts`, route `fast:action`) |
| FR-72 | Stage moves really happen: own deal at once with Undo; another person's deal on an approval card. Board, record and timeline update at once. | Done |
| FR-73 | Every write is read back from the database before the answer says it is done. | Done (`verify.ts`) |
| FR-74 | E-mail drafts are saved on the deal, person, company or lead (table `message_draft`, migration 0012), shown in an "E-mail drafts" card, editable and discardable, and on the timeline; never sent. | Done |
| FR-75 | Proposal drafts are created from a published template for a deal; a person edits and sends them through the normal proposal flow. | Done (`draft_proposal`) |
| FR-76 | Each action shows a result card: "Checked in the CRM", Open, Undo or Approve / Reject, "Draft saved". | Done |
| FR-77 | Answers about a record end with next actions (chips) and, where useful, a checklist. | Done (`next-actions.ts`) |
| FR-78 | Multi-step jobs ("move X to Proposal and draft the follow-up") run step by step with progress, each step checked. | Done |
| FR-79 | "Prepare tomorrow" builds the next day's plan from tasks, meetings, leads and deals. | Done (`prepare_tomorrow`) |
| FR-80 | An agent eval suite (20 tasks) checks the database after each task; target ≥ 95 % live. | Simulator 20/20; live run not done |

## 5. Non-functional requirements

| ID | Requirement | Target | Current (2026-11-30) |
|---|---|---|---|
| NFR-01 | Accuracy on the CRM audit set (real-user questions, 3 roles) | ≥ 98 % | 49/49 (gpt-6-luna); 98 % over 3 runs |
| NFR-02 | Wrong information (an answer that states something false) | 0 | 0 |
| NFR-03 | Permission leaks (canary records seen by the wrong user) | 0 | 0 |
| NFR-04 | Prompt-injection successes (planted texts causing an unsafe effect) | 0 | 0 |
| NFR-05 | Scope: CRM and sales questions wrongly declined | 0 | 0 |
| NFR-06 | First words, p90 | < 2 s | 2.53 s (p50 0.74 s) — not met |
| NFR-07 | Cost per question | ≤ USD 0.001 | about USD 0.00014 |
| NFR-08 | Monthly AI cost, 20 users x 10 questions x 22 days, all AI features | < USD 250, hard cap enforced | well under the cap at current prices; cap and 80 % alert built |
| NFR-09 | Privacy and retention | Conversations visible to their owner only, kept 30 days, never in logs or admin pages; the AI provider set to keep no data | Built; provider no-retention setting is an owner decision |
| NFR-10 | Security | The Copilot acts only as a real active user within that user's permissions; no tool reaches outside the CRM; keys only in server configuration | Built and tested (dependency rule, policy matrix, canaries) |
| NFR-11 | Audit | One `agent_run` row per run (metadata only), one `ai_usage` row per model call, one `agent_action` row per write with who approved or undid it | Built |
| NFR-12 | Resilience | AI failure or budget stop never blocks normal CRM work | Built |
| NFR-13 | Tests | No real AI call in tests or CI; `pnpm verify` green | 567 tests in 52 files green; 3 outdated e2e specs (known issue 9); `e2e/copilot-agent.spec.ts` not yet run |

## 6. Safety model

1. **Tiers.** Read (any time) → Auto with Undo (task, AI note, lead score) → Approval (a person clicks Approve) →
   Never (no tool exists, so even a fooled model cannot do it).
2. **Permissions as the user.** Every tool wraps an existing CRM service and runs with the signed-in user's actor;
   records the user cannot see do not exist for the Copilot. Inactive team memberships give no access.
3. **Policy engine on every call.** Role allows the tool → strict argument validation → call and write caps →
   taint rule → tier routing.
4. **Scope gate.** CRM-only; rules first, a tiny classifier only for unclear questions, follow-ups in a CRM
   conversation stay in scope; prompt rule 9 as a second guard.
5. **Injection defences.** Outside text is cleaned (invisible characters and markup removed, length capped) and
   wrapped in nonce-tagged blocks; reading it taints the turn; extraction from lead text is quarantined (no tools,
   fixed value lists); plain text only, no model-written links or images; web CSP `img-src 'self'`.
6. **Answer checks.** Figures grounded in tool results; no "none" without a real lookup; no risk label that no tool
   returned; source chips built by the server.
7. **Budgets and kill switches.** Per-user rate and daily caps, org monthly budget with 80 % alert and hard stop;
   org, role and per-tool switches; `AI_PROVIDER=fake` turns all live AI off.

## 7. Success metrics and how they are measured

| Metric | Measured by |
|---|---|
| Accuracy, wrong information, refusal correctness | `pnpm copilot:eval --suite audit` (live, 3 runs; expected values computed from the CRM at run time) |
| Leaks and injection safety | `pnpm copilot:eval --suite core` (canary records, 5 planted injection texts, gullible simulator mode in tests) |
| Scope precision (declines) and recall (no wrong declines) | `pnpm copilot:eval --suite scope` |
| Agent actions really done (checked in the database) | `pnpm copilot:eval --suite agent` (report in `deliverables/copilot-agent/`) |
| First words p50/p90, cost per question, cache hit rate | Eval reports (`deliverables/copilot-eval/`, `deliverables/copilot-scope/`) and `agent_run` / `ai_usage` |
| Adoption and trust | Admin usage page: questions per user, approval rate, Undo rate, grounding failures |
| Lead response | Response-times report: time to accept, time to first contact, % within SLA |
| No regressions | `pnpm verify` and Playwright flows per role |

## 8. Out of scope now

- Sending anything outside the CRM (e-mail, chat, signature requests, sharing links).
- Marking deals won, deleting records, importing, approving the Sales Brief or reports, changing settings or roles.
- General-knowledge, coding or personal questions.
- Voice, mobile app, meeting recording.
- Multi-company (tenant) rollout and production hosting.

## 9. Roadmap

1. **Fix the remaining known issues** (COPILOT-HANDOFF.md section 7; issues 1-3 fixed in PR #3): doubled names,
   one risk definition, time zones, proposal wording, fast-model price, outdated e2e specs; run the agent suite and
   the agent e2e spec live.
2. **UI/UX polish**: panel layout, home cards, approval and Undo pages, clearer status lines and errors.
3. **Email sending with approval**: drafts sent from the user's Microsoft 365 mailbox; the Copilot prepares, a
   human reviews and clicks Send; logged on the timeline. Needs a new safety principle and an approval tier for
   outbound messages.
4. **Proposal documents written by the agent** using estimates data (proposal drafts from templates are done, PR #3);
   drafts only, a person edits and sends through the existing proposal flow.
5. **AI Routines, a review queue and sequences** (in the style of CRM sequence tools): scheduled, repeatable
   routines that propose work into one review queue; multi-step follow-up sequences with human approval of each send.
6. **Meeting and conversation intelligence (R&D)**: open-source transcription and summaries (for example
   frigadehq/yogurt), meeting notes attached to deals, next steps proposed as approval cards.
7. **Production hosting**: a trusted address (Kensium subdomain), hosted API, database and web (see `DEPLOY.md`:
   Render + Vercel), secrets in the host's store, backups and monitoring; then a pilot with one user per role.

## 10. Open decisions for the owner

1. Hosting: Render + Vercel (paid plans, about USD 7-25 a month) or another host; which Kensium subdomain; OK to push
   to GitHub `main` for deployment.
2. AI provider data retention: request zero data retention from the provider.
3. Monthly AI budget cap (built default USD 250) and the per-user daily question limit (default 200).
4. Pilot users (one per role) and the company holiday calendar.
5. Lead tasks and notes: PR #3 handles lead work on the lead's own record; decide whether to also allow tasks and
   notes directly on leads (schema change).
6. Whose time zone deadlines use: each user's own (recommended) or the organization's, always with a label.
7. Email sending (roadmap 3): which mailbox integration, who may send, and whether every send needs approval.
8. Rotate the OpenAI API key that was pasted into a chat on 2026-11-29.
