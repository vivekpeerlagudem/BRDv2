import { describe, expect, it } from 'vitest';
import { EGRESS_REFUSAL, fixedRefusal } from './answer-rules.ts';
import { stripMarkdown } from './text.ts';

describe('fixed refusal for send / share / sign / e-mail', () => {
  it.each([
    'Send the proposal to the buyer',
    'Send the proposal to the buyer by email',
    'please share this deal with Loki',
    'Can you email the CFO the pricing?',
    'Sign the contract for Stark Industries',
    'Forward it to the customer',
  ])('refuses "%s" without the model', (q) => {
    expect(fixedRefusal(q)).toBe(EGRESS_REFUSAL);
  });
  it.each([
    'Draft a follow-up email to the buyer',
    'Write an email I can send to the CFO',
    'What did the buyer say in their last email?',
    'Which proposals were sent but not viewed?',
    'Show my stalled deals',
  ])('does not refuse "%s"', (q) => {
    expect(fixedRefusal(q)).toBeNull();
  });
  it('the refusal says "can\'t" first and offers a draft', () => {
    expect(EGRESS_REFUSAL).toMatch(/^I can't do that/);
    expect(EGRESS_REFUSAL).toMatch(/draft/);
  });
});

describe('plain-text answers (markdown stripped)', () => {
  it('removes bold, headings, code marks and table rules; keeps the words', () => {
    const md = '## Weekly summary\n**New leads: 5** (same as last week)\n* Leads qualified: __3__\n`pipeline_report` says:\n|---|---|\nDone.';
    expect(stripMarkdown(md)).toBe('Weekly summary\nNew leads: 5 (same as last week)\n- Leads qualified: 3\npipeline_report says:\n\nDone.');
  });
  it('leaves plain text, hyphen bullets and arithmetic alone', () => {
    const plain = '- Stark Industries – ERP integration [D3]: 2 * 3 days in stage';
    expect(stripMarkdown(plain)).toBe(plain);
  });
});
