import { describe, expect, it } from 'vitest';
import { parseIntent } from './intents.ts';

const EN_DASH = String.fromCodePoint(0x2013);

describe('action intents (plain language → CRM steps)', () => {
  it('stage moves: named deal, "this", typos in names, from → to, bulk', () => {
    expect(parseIntent('move pym to proposal')).toEqual({ kind: 'move', record: 'pym', to: 'proposal' });
    expect(parseIntent('Move this to negotiation')).toEqual({ kind: 'move', record: 'this', to: 'negotiation' });
    expect(parseIntent('please move the sanctums clinics deal to the negotiation stage')).toEqual({
      kind: 'move',
      record: 'sanctums clinics',
      to: 'negotiation',
    });
    expect(parseIntent('Move Stark from Discovery to Proposal sent')).toEqual({ kind: 'move', record: 'Stark', from: 'Discovery', to: 'Proposal sent' });
    expect(parseIntent('move my deals from discovery to negotiation')).toEqual({ kind: 'move_bulk', from: 'discovery', to: 'negotiation' });
    expect(parseIntent(`advance Wakanda ${EN_DASH} Inventory portal to negotiation`)).toMatchObject({ kind: 'move', to: 'negotiation' });
  });

  it('close date, close as lost (reason optional in the text), convert', () => {
    expect(parseIntent('change the close date of pym to 2026-12-20')).toEqual({ kind: 'close_date', record: 'pym', date: '2026-12-20' });
    expect(parseIntent('push the close date for Stark ERP to next friday')).toEqual({ kind: 'close_date', record: 'Stark ERP', date: 'next friday' });
    expect(parseIntent('mark daily bugle as lost because they chose a cheaper tool')).toEqual({
      kind: 'close_lost',
      record: 'daily bugle',
      reason: 'they chose a cheaper tool',
    });
    expect(parseIntent('Close Hydra Freight as lost')).toEqual({ kind: 'close_lost', record: 'Hydra Freight', reason: null });
    expect(parseIntent('convert Carol Danvers into a deal')).toEqual({ kind: 'convert', record: 'Carol Danvers' });
    expect(parseIntent('convert the lead sam wilson')).toEqual({ kind: 'convert', record: 'sam wilson' });
  });

  it('e-mail and proposal drafts', () => {
    expect(parseIntent('write a follow-up email for Wakanda')).toEqual({ kind: 'email', record: 'Wakanda', template: 'follow_up' });
    expect(parseIntent(`Follow-up email to Wakanda ${EN_DASH} inventory portal`)).toEqual({
      kind: 'email',
      record: `Wakanda ${EN_DASH} inventory portal`,
      template: 'follow_up',
    });
    expect(parseIntent('draft a proposal reminder email for stark')).toEqual({ kind: 'email', record: 'stark', template: 'proposal_reminder' });
    expect(parseIntent('Draft an intro email to Carol Danvers')).toEqual({ kind: 'email', record: 'Carol Danvers', template: 'intro' });
    expect(parseIntent('write an email to Pepper Potts')).toEqual({ kind: 'email', record: 'Pepper Potts', template: null });
    expect(parseIntent('draft a proposal for sanctum clinics')).toEqual({ kind: 'proposal', record: 'sanctum clinics', template: null });
    expect(parseIntent('create a proposal for Pym using the Kensium services template')).toEqual({
      kind: 'proposal',
      record: 'Pym',
      template: 'Kensium services',
    });
  });

  it('tasks and multi-step jobs', () => {
    expect(parseIntent('Create a task to call Carol Danvers tomorrow')).toEqual({
      kind: 'task',
      title: 'Call Carol Danvers',
      record: 'Carol Danvers',
      due: 'tomorrow',
    });
    expect(parseIntent('remind me to email Pepper Potts on friday')).toEqual({
      kind: 'task',
      title: 'Email Pepper Potts',
      record: 'Pepper Potts',
      due: 'friday',
    });
    expect(parseIntent('follow up on Wakanda')).toEqual({ kind: 'follow_up', record: 'Wakanda' });
    expect(parseIntent('Follow up with Stark Industries')).toEqual({ kind: 'follow_up', record: 'Stark Industries' });
    expect(parseIntent('prepare me for tomorrow')).toEqual({ kind: 'prepare_tomorrow' });
    expect(parseIntent("what's on for tomorrow?")).toEqual({ kind: 'prepare_tomorrow' });
  });

  it('questions and refusals are not actions', () => {
    for (const q of [
      'How many open deals do I have?',
      'Which deals are at risk?',
      'Send the proposal to Pepper',
      'Tell me about Stark Industries',
      'who should I call first?',
      'Mark Oscorp as won',
      'what stage is pym in?',
    ])
      expect(parseIntent(q), q).toBeNull();
  });
});
