import { describe, expect, it } from 'vitest';
import { planFastPath } from './fast-paths.ts';

const ALL_TOOLS = [
  'my_day',
  'call_list',
  'lead_summary',
  'team_performance',
  'sales_brief_latest',
  'deal_risks',
  'list_deals',
  'list_proposals',
  'get_record',
  'search_records',
];
const plan = (question: string, open: { type: string; alias: string } | null = null, tools = ALL_TOOLS) => {
  const p = planFastPath({ question, open, tools });
  if (!p) return null;
  return { name: p.name, mode: p.mode, first: p.stages[0]?.([]) ?? null };
};

describe('fast paths (routing picks the tools for common questions)', () => {
  it('answers the common questions with a template tool', () => {
    expect(plan("What's my day?")).toMatchObject({ name: 'my_day', mode: 'template' });
    expect(plan('Who should I call first?')).toMatchObject({ name: 'call_list', mode: 'template' });
    expect(plan('How many new leads do I have?')).toMatchObject({ name: 'lead_summary', mode: 'template' });
    expect(plan('hows my teem doing')).toMatchObject({ name: 'team_performance', mode: 'template' });
    expect(plan('How did we do last week?')).toMatchObject({ name: 'sales_brief_latest', mode: 'template' });
    expect(plan('Which deals are at risk?')).toMatchObject({ name: 'deal_risks', mode: 'template' });
  });
  it('phrases lists and records with one fast-model step', () => {
    expect(plan('How many open deals do I have?')).toMatchObject({
      name: 'list_deals',
      mode: 'phrase',
      first: [{ name: 'list_deals', input: { status: 'open' } }],
    });
    expect(plan('how many stalled deals do I have')?.first).toEqual([{ name: 'list_deals', input: { flag: 'stalled' } }]);
    expect(plan('Which proposals were accepted?')?.first).toEqual([{ name: 'list_proposals', input: { status: 'accepted' } }]);
    expect(plan('Summarise this deal', { type: 'deal', alias: 'D1' })?.first).toEqual([{ name: 'get_record', input: { ref: 'D1' } }]);
    expect(plan('Tell me about "Stark Industries"')?.first).toEqual([{ name: 'search_records', input: { query: 'Stark Industries' } }]);
  });
  it('opens the company a search found, or nothing when the search found nothing', () => {
    const p = planFastPath({ question: 'Tell me about "S.H.I.E.L.D."', open: null, tools: ALL_TOOLS });
    const second = p?.stages[1];
    expect(
      second?.([
        {
          name: 'search_records',
          data: {
            matches: 2,
            rows: [
              { ref: 'C1', type: 'company' },
              { ref: 'D1', type: 'deal' },
            ],
            next: 'Open C1 with get_record now',
          },
        },
      ]),
    ).toEqual([{ name: 'get_record', input: { ref: 'C1' } }]);
    expect(second?.([{ name: 'search_records', data: { matches: 0, rows: [] } }])).toBeNull();
  });
  it('leaves actions, follow-ups and other questions to the main model', () => {
    expect(plan('Create follow-ups for my stalled deals')).toBeNull();
    expect(plan('Which of those is the biggest?')).toBeNull();
    expect(plan('And the week before?')).toBeNull();
    expect(plan('Draft a proposal for Stark')).toBeNull();
    expect(plan('Why was the Daily Bugle deal lost?')).toBeNull();
    expect(plan('status?')).toBeNull();
  });
  it('only uses tools the role has', () => {
    expect(plan('How did we do last week?', null, ['deal_risks'])).toBeNull();
  });
});
