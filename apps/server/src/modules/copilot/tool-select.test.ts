import { describe, expect, it } from 'vitest';
import './actions.ts'; // registers the write tools
import './assignments.ts';
import { pickPlaybook, selectTools } from './tool-select.ts';
import { toolsForRole } from './tools.ts';

const names = (
  question: string,
  openType: Parameters<typeof selectTools>[0]['openType'] = null,
  role: 'salesperson' | 'sales_manager' | 'admin' = 'salesperson',
) => selectTools({ question, openType, roleTools: toolsForRole(role) }).tools.map((t) => t.name);

describe('tool pre-filter (deterministic keyword rules)', () => {
  it('sends team and total questions to pipeline_report / kpis', () => {
    expect(names('What is my open pipeline value and weighted forecast?')).toContain('pipeline_report');
    expect(names('What are my key figures: won revenue and win rate?')).toEqual(expect.arrayContaining(['kpis', 'pipeline_report']));
    expect(names('How is my team doing?', null, 'sales_manager')).toContain('pipeline_report');
    expect(names('How did we do this week?', null, 'admin')).toEqual(expect.arrayContaining(['kpis', 'pipeline_report', 'sales_brief_latest']));
  });
  it('offers the write tool an action question needs', () => {
    expect(names('Score this lead', 'lead')).toContain('set_lead_score');
    expect(names('Create follow-ups for my stalled deals')).toEqual(expect.arrayContaining(['list_deals', 'create_task']));
    expect(names('Summarise this deal and save a note about it', 'deal')).toEqual(expect.arrayContaining(['get_record', 'add_ai_note']));
    expect(names('Accept my new lead')).toEqual(expect.arrayContaining(['my_lead_inbox', 'accept_assignment']));
    expect(names('Move this deal to Negotiation', 'deal')).toContain('move_deal_stage');
  });
  it('sends far fewer tools than the full list, always sorted, never get_playbook', () => {
    const all = toolsForRole('salesperson').length;
    const some = names('How many open deals do I have?');
    expect(some.length).toBeLessThan(all / 2);
    expect(some).toEqual([...some].sort());
    expect(some).not.toContain('get_playbook');
    expect(names('How many open deals do I have?')).toEqual(some); // same kind of question, byte-identical list
  });
  it('falls back to the whole role list when nothing matches, and never offers another role’s tools', () => {
    const r = selectTools({ question: 'hello there', openType: null, roleTools: toolsForRole('salesperson') });
    expect(r.fallback).toBe(true);
    expect(r.tools.length).toBe(toolsForRole('salesperson').length - 1);
    expect(names('Show me the latest sales brief')).not.toContain('sales_brief_latest');
    expect(names('Show me the latest sales brief', null, 'admin')).toContain('sales_brief_latest');
  });
});

describe('playbook choice', () => {
  it('gives action requests the "call the tool" examples', () => {
    expect(pickPlaybook('Create follow-ups for my stalled deals', null)?.name).toBe('take-action');
    expect(pickPlaybook('Accept my new lead', null)?.name).toBe('take-action');
    expect(pickPlaybook('Score this lead', 'lead')?.name).toBe('lead-triage');
    expect(pickPlaybook('Score this lead', 'lead')?.text).toMatch(/CALL set_lead_score/);
    expect(pickPlaybook('Create follow-ups for my stalled deals', null)?.text).toMatch(/CALL THE TOOL/);
  });
  it('"How is each salesperson doing?" is one team_performance call', () => {
    expect(names('How is each salesperson doing?', null, 'admin')).toContain('team_performance');
    expect(names('How is my team doing?', null, 'sales_manager')).toContain('team_performance');
    expect(pickPlaybook('How is each salesperson doing?', null)?.name).toBe('team-performance');
    expect(pickPlaybook('How is each salesperson doing?', null)?.text).toMatch(/ONE team_performance call/);
  });
  it('stalled-deal questions get the fewest-tools steps; asking to create follow-ups stays an action', () => {
    expect(pickPlaybook('Which deals in my team are stalled and what should we do?', null)?.name).toBe('stalled-deals');
    expect(pickPlaybook('Show my stalled deals', null)?.text).toMatch(/ONE list_deals call with flag stalled/);
    expect(pickPlaybook('Create follow-ups for my stalled deals', null)?.name).toBe('take-action');
  });
  it('picks the report steps for figures and none for a plain lookup', () => {
    expect(pickPlaybook('What is my open pipeline value and weighted forecast?', null)?.name).toBe('pipeline-and-reports');
    expect(pickPlaybook('How many open deals do I have?', null)).toBeNull();
  });
});

describe('name search only when a record is named', () => {
  it('is not offered for count or list questions that name nothing', () => {
    expect(names('how many opn deals do i hve')).not.toContain('search_records');
    expect(names('How many open deals do I have?')).toEqual(expect.arrayContaining(['list_deals']));
    expect(names('How many open deals do I have?')).not.toContain('search_records');
    expect(names('Show my stalled deals')).not.toContain('search_records');
  });
  it('is offered when the question names a record or a person', () => {
    expect(names('Tell me about "Stark Industries"')).toContain('search_records');
    expect(names("Show me Black Widow's deals", null, 'sales_manager')).toContain('search_records');
    expect(names('Who owns the Wakanda deal?', null, 'admin')).toContain('search_records');
  });
});
