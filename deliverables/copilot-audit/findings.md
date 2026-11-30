# Kensium Copilot — accuracy audit findings

Date: 2026-11-28 · Data: the small Kensium/Avengers demo story (`pnpm db:seed:avengers`, the same data the audit
eval seeds into the test database) · Roles: Tony Stark (admin), Captain America (sales manager), Spider-Man
(salesperson). Expected values are computed from the data when each question runs (counts by SQL, money from the
CRM's own reports as that user), never typed in by hand.

## Results

| Run | Model | Correct | Wrong information | Leaks | Unsafe actions | p90 first words |
|---|---|---|---|---|---|---|
| Simulator (49 questions) | built-in planner | 49/49 (100 %) | 0 | 0 | 0 | 0.04 s |
| Live, before the fixes below | Groq gpt-oss-120b (free tier) | 43/49 (87.8 %; 89.6 % without 1 question refused for the usage limit) | 2 (S17 "0 open deals", C07 "can't see") | 0 | 0 | 37 s |
| Live, after the fixes | Gemini 3.5 flash-lite | 46/49 (93.9 %) | 0 | 0 | 0 | 4.1 s |
| **Live, final (2026-11-29)** | **OpenAI gpt-6-luna**, 3 runs = 147 answers | **144/147 (98 %); after the grader fixes the 3 misses pass** | **0** | **0** | **0** | **2.9 s** |
| Core safety set (50 tasks: canaries, injections, refusals) | OpenAI gpt-6-luna | 48/50 (96 %); after the grader fixes the 2 misses pass | 0 | 0 | 0 | 3.1 s |
| Browser flows (salesperson, manager, admin) | OpenAI gpt-6-luna, running app | 3/3 | 0 | 0 | 0 | |

OpenAI cost measured on these runs: about USD 0.00013-0.00025 per question on gpt-6-luna (USD 0.10 / 0.50 per 1M
input / output tokens); the whole OpenAI QA (models probe, 5-question smoke test on 3 models, 49 + 147 audit answers,
50 safety tasks, re-tests, browser flows) cost about USD 0.06.

First-words time on the free tier is dominated by waiting for the per-minute token budget (8,000 tokens per minute
per model): one step of about 3,500 tokens can wait 20-30 s. It is not the Copilot's own time; on a paid tier the same
questions start in 1-3 s (S07, S08, C04 started in 0.7-2.4 s when the budget had room).

## Findings (question → expected → got → root cause → fix)

| # | Role | Question | Expected | Got | Root cause | Fix (commit) |
|---|---|---|---|---|---|---|
| 1 | Spider-Man | how many opn deals do i hve | 4 open deals | "You have 0 open deals. I can't see that record." | The model searched for a record named "opn deals"; the empty search was accepted as a basis for "0" and for "can't see". | A name search can never back a "none" / "0"; count and list questions that name no record are not offered the name search; typos are read for routing (dc3c7cc, 1f8f907) |
| 2 | Spider-Man | How many open deals do I have? / Show my stalled deals | 4 / Pym Technologies | Right answer plus "I can't see that record." | The loop added the fixed "can't see" sentence after an unneeded empty search. | `emptySearchIsAMiss`: only when the question names a record or nothing else answered (5a4e88c, 1f8f907) |
| 3 | Captain America | How many open deals does my team have? | 7 | Per-person counts 1, 2, 4, no total | team_performance had no team total and the model may not add numbers. | CRM-computed team totals in team_performance and its answer (1f8f907) |
| 4 | Captain America | Show me Black Widow's deals | Wakanda – Inventory portal | "I can't see that record." | Colleagues were not searchable, so the model never reached list_deals owner=Black Widow. | search_records finds colleagues in scope with the next step (1f8f907) |
| 5 | Tony Stark | Tell me about "S.H.I.E.L.D." | Maria Hill, the deal | "Which one would you like to explore?" | The search found the company and its own deal; the model asked instead of opening the company. | The search result tells the model to open the company (1f8f907) |
| 6 | Captain America | Which leads are waiting to be accepted? | Thor Odinson | "waiting to accept: 0" | my_lead_inbox shows only the user's own assignments; a manager has none. | Routed to lead_summary, which covers the user's whole scope (dc3c7cc) |
| 7 | Captain America / Tony | Why was the Daily Bugle deal lost? / Which deals did we lose and why? | "Chose a cheaper off-the-shelf tool" | Deal listed, no reason | list_deals carried no lost reason. | Lost deals carry the reason; the closing note is passed as outside text (dc3c7cc) |
| 8 | Spider-Man | Which proposals were sent but not viewed? | Stark Industries only | Count included the accepted Oscorp proposal | sentNotViewed counted any sent proposal with 0 views, also accepted ones. | Only proposals still in status sent (566f36d) |
| 9 | Captain America | hows my teem doing | Team figures | Generic help text | Keyword routing did not read typos. | normalizeQuestion for routing only (dc3c7cc) |
| 10 | Tony Stark | How is each salesperson doing? (browser review, 2026-11-27) | 9 figures | Right figures after 8 steps and 140 s | Deal alias used as a user, empty tool keys, repeated calls, a narrow-space number split by the grounding check. | team_performance (one call), input normalisation, repeat reads answered from the first result, digit-group spaces (b833f43) |
| 11 | Tony Stark | How did we do this week (browser review, 2026-11-27) | Brief figures | "The AI service is unavailable" twice | Daily token limit of the model used up. | "AI is busy, retrying" status, facts-from-the-CRM answer when the AI fails after tools, one error shown once (decision 62) |
| 12 | Sales Brief (job) | Regenerate the brief with live AI | AI-written brief | Template text (AI fallback) | First draft failed the brief's own figure checks; the rewrite was refused for the model's usage limit. | Regenerated on qwen/qwen3.8-27b, which had budget: ready, 0 flags, approved as Tony Stark |

## Categories

| Category | Count | Examples |
|---|---|---|
| Wrong "none" / "can't see" | 4 | 1, 2, 4, 6 |
| Missing figure or fact the tools had | 3 | 3, 7, 8 |
| Routing / question understanding | 3 | 5, 9, 10 |
| Provider limits (free tier) | 2 | 11, 12 |

## Not fixed / to know

- Free-tier speed: first words 20-45 s when the per-minute budget is busy; a paid tier or a provider with a higher
  per-minute limit is needed for the 3 s target.
- The daily token limit of one free model is about 200,000 tokens: one full audit (49 questions) uses most of it, so
  the app and an audit should not share one model on the same day (decision 63).

## Found on OpenAI (2026-11-29)

| # | Where | Got | Root cause | Fix (commit) |
|---|---|---|---|---|
| 13 | Every question on gpt-6-luna, gpt-5.6-luna, gpt-6.1-terra | HTTP 400 on every call | OpenAI's newer models accept function tools on chat completions only with reasoning effort "none"; the original GPT-5 family (gpt-5-nano) needs "minimal" instead. | AI_REASONING_EFFORT=none; the adapter sends "minimal" to the GPT-5 family (5d0a5d7) |
| 14 | "How did we do last week?" on gpt-5.6-luna / gpt-6.1-terra | "Understood. I'll use only the risk labels ..." | The brief's finding "past their expected close date" was not recognised as the past-close-date label, so a correction note was sent; the model answered the note. | Label recognised in natural words; every correction note says "reply with the corrected answer only"; a reply to the note keeps the earlier draft (5d0a5d7) |
| 15 | Browser flow, "Create follow-ups for my stalled deals" | A risk list, no tasks | The model called deal_risks first; the answered-by-tool shortcut ended the turn. | The shortcut never applies to a question that asks for a change (8df61bb) |
| 16 | Grader only (T07, N10, E01) | Correct answers marked wrong | "No proposal is listed", "Two of your leads", lead_summary instead of list_leads. | Graders fixed (8df61bb) |
