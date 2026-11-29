/**
 * Role home cards (GET /api/v1/copilot/home): the role data (home-data.ts, precomputed) plus an optional one-line AI
 * summary (fast model), grounded: every figure must come from the card itself.
 */
import type { AppContext, UserActor } from '../../platform/core.ts';
import { homeData } from './home-data.ts';
import { runAgent } from './loop.ts';

export async function homeCard(ctx: AppContext, actor: UserActor, opts: { summary?: boolean; requestId?: string | null } = {}) {
  const { cached: _cached, ...card } = await homeData(ctx, actor);
  let summary: string | null = null;
  if (opts.summary) {
    const facts = JSON.stringify(card, (_k, v) => (typeof v === 'string' && /^[0-9a-f-]{36}$/.test(v) ? undefined : v));
    const run = await runAgent(ctx, {
      actor,
      kind: 'home',
      trigger: 'home_card',
      model: 'fast',
      tools: [],
      question: `Summarise this card for the user in one short sentence (at most 25 words), plain text, using only these figures:\n${facts}`,
      requestId: opts.requestId ?? null,
    });
    // Only a clean, grounded line is shown; anything else is simply left out.
    if (run.status === 'completed' && !run.flags.includes('unverified_figures') && run.answer.length <= 300) summary = run.answer;
  }
  return { ...card, summary };
}
