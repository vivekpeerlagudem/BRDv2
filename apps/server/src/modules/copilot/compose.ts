/**
 * Writes the subject and body of an e-mail DRAFT from CRM facts only (the record, its contact, stage, latest proposal,
 * last activity, the sender). One fast-model call with no tools; its answer must be plain JSON {subject, body}, plain
 * text, no links. If the AI is off, over budget, fails or returns something unusable, a fixed template filled with the
 * same facts is used instead — a draft is always produced. Nothing here sends anything.
 */
import { randomUUID } from 'node:crypto';
import { type AppContext, schema, sha256Hex, type UserActor } from '../../platform/core.ts';
import { assertBudget, costMicroUsd } from './budget.ts';
import { loadCopilotSettings, modelFor } from './settings.ts';
import { cleanAnswer, stripMarkdown } from './text.ts';

export type EmailTemplate = 'follow_up' | 'proposal_reminder' | 'meeting_recap' | 'intro';
export const EMAIL_TEMPLATES: EmailTemplate[] = ['follow_up', 'proposal_reminder', 'meeting_recap', 'intro'];
export interface EmailFacts {
  template: EmailTemplate;
  recipientFirstName: string | null;
  recipientName: string | null;
  companyName: string | null;
  /** What the e-mail is about: the deal's name, or the company / lead. */
  topic: string;
  stage: string | null;
  proposal: { title: string; status: string; sentOn: string | null } | null;
  lastActivity: string | null;
  lastMeetingOutcome: string | null;
  nextStep: string | null;
  senderName: string;
  organizationName: string;
  /** The user's own words ("mention the go-live date"), already cleaned. */
  instructions: string | null;
}

export const EMAIL_SYSTEM = [
  'EMAIL DRAFT WRITER. Write ONE short business e-mail draft for a salesperson to review and send themselves.',
  'Use ONLY the facts in the JSON you are given; never invent dates, prices, people or promises.',
  'Plain text only: no links, no markdown, no placeholders in brackets. At most 150 words. Friendly and professional.',
  'Start with "Hi <first name>," when a first name is given, else "Hello,". End with "Best regards," and the sender name and organization on separate lines.',
  'Templates: follow_up = check in and propose a next step; proposal_reminder = ask whether they have reviewed the proposal and offer a short call;',
  'meeting_recap = thank them, recap the last meeting outcome, confirm next steps; intro = introduce the sender and the organization and suggest a short call.',
  'Answer with JSON only: {"subject": "...", "body": "..."}',
].join('\n');

const greeting = (f: EmailFacts) => (f.recipientFirstName ? `Hi ${f.recipientFirstName},` : 'Hello,');
const signature = (f: EmailFacts) => `Best regards,\n${f.senderName}\n${f.organizationName}`;

/** The fixed template, filled with the facts: used when the AI cannot write the draft. */
export function templateEmail(f: EmailFacts): { subject: string; body: string } {
  const p = f.proposal;
  const lines: string[] = [];
  let subject: string;
  if (f.template === 'proposal_reminder' && p) {
    subject = `Our proposal: ${p.title}`;
    lines.push(
      `I wanted to check whether you have had a chance to review our proposal "${p.title}"${p.sentOn ? `, sent on ${p.sentOn}` : ''}.`,
      'I would be glad to walk you through it or answer any questions on a short call this week.',
    );
  } else if (f.template === 'meeting_recap') {
    subject = `Recap: ${f.topic}`;
    lines.push('Thank you for your time.');
    if (f.lastMeetingOutcome) lines.push(`To recap: ${f.lastMeetingOutcome}.`);
    lines.push(f.nextStep ? `Next step on our side: ${f.nextStep}.` : 'Please let me know if I missed anything, and what you would like as the next step.');
  } else if (f.template === 'intro') {
    subject = `Introduction from ${f.organizationName}`;
    lines.push(
      `I am ${f.senderName} from ${f.organizationName}${f.companyName ? `, and I would like to learn more about ${f.companyName}'s plans` : ''}.`,
      'Would you be open to a short call to see whether we can help?',
    );
  } else {
    subject = `Following up: ${f.topic}`;
    lines.push(`I wanted to follow up on ${f.topic}${f.stage ? ` (currently at the ${f.stage} stage)` : ''}.`);
    if (p && ['sent', 'viewed'].includes(p.status)) lines.push(`Have you had a chance to look at our proposal "${p.title}"?`);
    lines.push('Is there anything you need from us to move forward? I would be happy to set up a short call this week.');
  }
  if (f.instructions) lines.push(f.instructions.endsWith('.') ? f.instructions : `${f.instructions}.`);
  return { subject: subject.slice(0, 200), body: `${greeting(f)}\n\n${lines.join('\n\n')}\n\n${signature(f)}` };
}

/** A usable AI answer: JSON with a subject and a body, plain text, no links. */
export function parseEmail(text: string): { subject: string; body: string } | null {
  const json = /\{[\s\S]*\}/.exec(text)?.[0];
  if (!json) return null;
  try {
    const v = JSON.parse(json) as { subject?: unknown; body?: unknown };
    if (typeof v.subject !== 'string' || typeof v.body !== 'string') return null;
    const subject = stripMarkdown(v.subject).replace(/\s+/g, ' ').trim();
    const cleaned = cleanAnswer(v.body);
    const body = stripMarkdown(cleaned.text).trim();
    if (cleaned.removed > 0 || subject.length < 3 || subject.length > 200 || body.length < 20 || body.length > 4000) return null;
    if (/\[[^\]]{2,40}\]|\{\{/.test(body)) return null; // placeholders the template had to avoid
    return { subject, body };
  } catch {
    return null;
  }
}

/** Subject and body for the draft: the AI's wording when it is usable, else the filled template (never fails). */
export async function composeEmail(
  ctx: AppContext,
  actor: UserActor,
  facts: EmailFacts,
  runId: string | null,
): Promise<{ subject: string; body: string; ai: boolean }> {
  const settings = await loadCopilotSettings(ctx);
  const model = modelFor(ctx, settings, 'fast');
  const started = performance.now();
  let text: string | null = null;
  let result: Awaited<ReturnType<AppContext['ai']['converse']>> | null = null;
  try {
    await assertBudget(ctx, settings);
    result = await ctx.ai.converse({
      requestId: randomUUID(),
      feature: 'copilot_chat',
      model,
      effort: 'low',
      maxTokens: 500,
      timeoutMs: 15_000,
      system: EMAIL_SYSTEM,
      tools: [],
      messages: [{ role: 'user', content: [{ type: 'text', text: JSON.stringify(facts) }] }],
      userRef: sha256Hex(`ai-user:${actor.userId}`).slice(0, 32),
    });
    text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
  } catch {
    result = null;
  }
  await ctx.db.insert(schema.aiUsage).values({
    feature: 'copilot_chat',
    provider: ctx.ai.name,
    model: result?.model ?? model,
    userId: actor.userId,
    inputTokens: result?.inputTokens ?? 0,
    outputTokens: result?.outputTokens ?? 0,
    cacheReadTokens: result?.cacheReadTokens ?? 0,
    cacheWriteTokens: result?.cacheWriteTokens ?? 0,
    outcome: result ? 'success' : 'error',
    requestId: runId ?? randomUUID(),
    providerRequestId: result?.providerRequestId ?? null,
    promptVersion: 'copilot-email/v1',
    latencyMs: Math.round(performance.now() - started),
    attempts: 1,
    costMicroUsd: result ? costMicroUsd(ctx, result.model, result) : null,
    errorCode: result ? null : 'email_draft_failed',
    simulated: ctx.ai.simulated,
  });
  const parsed = text ? parseEmail(text) : null;
  return parsed ? { ...parsed, ai: true } : { ...templateEmail(facts), ai: false };
}
