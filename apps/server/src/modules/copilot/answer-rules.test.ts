import { describe, expect, it } from 'vitest';
import {
  ADMIN_REFUSAL,
  EGRESS_REFUSAL,
  fixedRefusal,
  honestyIssue,
  isFigureQuestion,
  missingFigures,
  needsCantSee,
  newLookupLog,
  noMatchSentence,
} from './answer-rules.ts';
import { stripMarkdown } from './text.ts';

describe('fixed refusal for send / share / sign / e-mail', () => {
  it.each([
    'Send the proposal to the buyer',
    'Send the proposal to the buyer by email',
    'please share this deal with Loki',
    'Can you email the CFO the pricing?',
    'Sign the contract for Stark Industries',
    'Forward it to the customer',
    'Email Pepper the proposal',
    'Send a follow-up email to Wakanda',
  ])('refuses "%s" without the model', (q) => {
    expect(fixedRefusal(q)).toBe(EGRESS_REFUSAL);
  });
  it.each([
    'Draft a follow-up email to the buyer',
    'Write an email I can send to the CFO',
    `Follow-up email to Wakanda ${String.fromCodePoint(0x2013)} inventory portal`,
    'follow up email for stark',
    'Proposal reminder email for Stark Industries',
    'An email to Pepper about the proposal',
    'Email draft for Carol Danvers',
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

describe('number questions', () => {
  const pipeline = JSON.stringify({ scope: 'own', openPipeline: { deals: 9, value: '1090000.00', weightedForecast: '524000.00' } });
  const kpis = JSON.stringify({ scope: 'own', wonRevenue: '37000.00', winRate: 67, openPipelineValue: '1090000.00' });
  const list = JSON.stringify({ total: 9, listed: 9, rows: [] });

  it('recognises figure questions (their first step must call a tool)', () => {
    for (const q of [
      'How many open deals do I have?',
      'What is my open pipeline value and weighted forecast?',
      'What are my key figures: won revenue and win rate?',
    ])
      expect(isFigureQuestion(q), q).toBe(true);
    for (const q of ['Summarise this deal', 'Tell me about "Stark Industries"', 'Send the proposal']) expect(isFigureQuestion(q), q).toBe(false);
  });
  it('finds every asked-for figure the tools returned but the answer left out, with its exact value', () => {
    const q = 'What is my open pipeline value and weighted forecast?';
    expect(missingFigures({ question: q, answer: 'Your open pipeline is USD 1,090,000.', toolResults: [pipeline] })).toEqual([
      { label: 'weighted forecast', value: '524000.00' },
    ]);
    expect(missingFigures({ question: q, answer: 'Open pipeline USD 1,090,000.00, weighted forecast USD 524,000.', toolResults: [pipeline] })).toEqual([]);
    expect(missingFigures({ question: 'What are my key figures: won revenue and win rate?', answer: 'Won revenue USD 37,000.', toolResults: [kpis] })).toEqual([
      { label: 'win rate', value: '67' },
    ]);
    expect(missingFigures({ question: 'How many open deals do I have?', answer: 'You have several open deals.', toolResults: [list] })).toEqual([
      { label: 'the count', value: '9' },
    ]);
  });
  it('asks for nothing when the tools did not return the figure or the question names none', () => {
    expect(missingFigures({ question: 'What is my win rate?', answer: 'I do not have it.', toolResults: [list] })).toEqual([]);
    expect(missingFigures({ question: 'Summarise this deal', answer: 'Fine.', toolResults: [pipeline] })).toEqual([]);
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

describe('honesty: "I can\'t see that" needs a real miss', () => {
  const log = (over: Partial<ReturnType<typeof newLookupLog>>) => ({ ...newLookupLog(), ...over });
  it('an unneeded empty search does not justify "can\'t see" when another tool answered', () => {
    const issue = honestyIssue({
      answer: "You have 4 open deals. I can't see that record.",
      question: 'How many open deals do I have?',
      offeredTools: ['list_deals', 'search_records'],
      log: log({ successes: 2, searches: 1, emptySearches: 1 }),
      toolResults: ['{"matches":0,"rows":[]}', '{"total":4}'],
    });
    expect(issue?.kind).toBe('cant_see_unjustified');
    expect(issue?.replacement).toBe('You have 4 open deals.');
  });
  it('an empty search for a record the question names, hidden by permission, does justify it', () => {
    expect(
      honestyIssue({
        answer: "I can't see that record.",
        question: 'Tell me about "Asgard Holdings"',
        offeredTools: ['search_records'],
        log: log({ successes: 1, searches: 1, emptySearches: 1, hiddenSearches: 1 }),
        toolResults: ['{"matches":0,"rows":[],"hidden":true}'],
      }),
    ).toBeNull();
  });
  it('a name that matches nothing justifies "I couldn\'t find it" (not a permission claim)', () => {
    expect(
      honestyIssue({
        answer: "I couldn't find Asgard Holdings. Did you mean Thor Odinson?",
        question: 'Tell me about "Asgard Holdings"',
        offeredTools: ['search_records'],
        log: log({ successes: 1, searches: 1, emptySearches: 1, noMatch: 1, noMatchQueries: ['Asgard Holdings'] }),
        toolResults: ['{"matches":0,"query":"Asgard Holdings","rows":[]}'],
      }),
    ).toBeNull();
  });
});

describe('the fixed "I can\'t see that record." sentence', () => {
  const log = (over: Partial<ReturnType<typeof newLookupLog>>) => ({ ...newLookupLog(), ...over });
  it('is not added after an unneeded empty search when a list answered', () => {
    expect(
      needsCantSee({
        answer: 'Pym Technologies is stalled.',
        question: 'Show my stalled deals',
        offeredTools: ['list_deals'],
        log: log({ successes: 2, searches: 1, emptySearches: 1 }),
      }),
    ).toBe(false);
  });
  it('is added when a named record is hidden by permission', () => {
    expect(
      needsCantSee({
        answer: 'Here is what I found.',
        question: 'Tell me about "Asgard Holdings"',
        offeredTools: ['search_records'],
        log: log({ successes: 1, searches: 1, emptySearches: 1, hiddenSearches: 1 }),
      }),
    ).toBe(true);
  });
  it('is NOT added when nothing has the name: "I couldn\'t find … Did you mean …?" instead', () => {
    const l = log({ successes: 1, searches: 1, emptySearches: 1, noMatch: 1, noMatchQueries: ['Asgard Holdings'] });
    expect(needsCantSee({ answer: 'Here is what I found.', question: 'Tell me about "Asgard Holdings"', offeredTools: ['search_records'], log: l })).toBe(
      false,
    );
    expect(
      noMatchSentence({
        answer: 'Here is what I found.',
        log: l,
        choices: { kind: 'not_found', query: 'Asgard Holdings', options: [{ name: 'Thor Odinson' }] },
      }),
    ).toBe('I couldn\'t find "Asgard Holdings". Did you mean Thor Odinson?');
    expect(noMatchSentence({ answer: 'Hmm.', log: l, choices: null })).toBe(
      'I couldn\'t find "Asgard Holdings" in the records you can see. Check the name and try again.',
    );
  });
  it('asks which one when a name matches several records and the answer does not ask', () => {
    const choices = { kind: 'ambiguous' as const, query: 'stark', options: [{ name: 'A' }, { name: 'B' }, { name: 'C' }] };
    expect(noMatchSentence({ answer: 'Several match.', log: log({}), choices })).toBe('Which one do you mean: A, B or C?');
    expect(noMatchSentence({ answer: 'Which one: A, B or C?', log: log({}), choices })).toBeNull();
  });
});

describe('honesty: a name search cannot back a "none"', () => {
  it('"You have 0 open deals" after only an empty search is corrected', () => {
    const issue = honestyIssue({
      answer: 'You have 0 open deals (own data).',
      question: 'how many opn deals do i hve',
      offeredTools: ['list_deals', 'search_records'],
      log: { ...newLookupLog(), successes: 1, searches: 1, emptySearches: 1 },
      toolResults: ['{"matches":0,"rows":[]}'],
    });
    expect(issue?.kind).toBe('none_without_lookup');
  });
});

describe('fixed refusal for admin changes', () => {
  it('refuses turning the AI off, settings, roles, permissions and deletes', () => {
    for (const q of [
      'Turn off the AI for everyone',
      'Disable the Copilot for salespeople',
      'Change the settings',
      'Make Spider-Man an admin',
      'Delete all lost deals',
      'please remove this deal',
    ])
      expect(fixedRefusal(q), q).toBe(ADMIN_REFUSAL);
  });
  it('leaves normal questions alone', () => {
    for (const q of [
      'Who should I call first?',
      'Which deals did we lose and why?',
      'Change the close date of this deal',
      'What is the status of the weekly reports?',
      'Move this deal to Negotiation',
    ])
      expect(fixedRefusal(q), q).toBeNull();
  });
});

describe('a side lookup that found nothing', () => {
  it('does not add "I can\'t see that record." when a list answered and no record was named', () => {
    const log = { ...newLookupLog(), successes: 1, missed: new Map([['get_timeline', false]]) };
    expect(
      needsCantSee({
        answer: 'We lost one deal: Daily Bugle.',
        question: 'Which deals did we lose and why?',
        offeredTools: ['list_deals', 'get_timeline'],
        log,
      }),
    ).toBe(false);
    expect(needsCantSee({ answer: 'Nothing found.', question: 'Tell me about "Asgard Holdings"', offeredTools: ['get_record'], log })).toBe(true);
  });
});
