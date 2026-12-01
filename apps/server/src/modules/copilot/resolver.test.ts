import { describe, expect, it } from 'vitest';
import { type Candidate, decide, normalizeName, similarity } from './resolver.ts';

const EN_DASH = String.fromCodePoint(0x2013);
const c = (type: Candidate['type'], name: string, extra: Partial<Candidate> = {}): Candidate => ({ type, id: `${type}:${name}`, name, ...extra });

describe('record resolver: matching', () => {
  it('normalises case, dashes, punctuation and accents', () => {
    expect(normalizeName(`Stark Industries ${EN_DASH} ERP integration`)).toBe('stark industries erp integration');
    expect(normalizeName('stark industries - erp integration')).toBe('stark industries erp integration');
    expect(normalizeName('S.H.I.E.L.D.')).toBe('shield');
    expect(normalizeName('Café Olé')).toBe('cafe ole');
  });

  it('scores exact, typo, partial and dash-variant names high, unrelated names low', () => {
    expect(similarity('stark industries - erp integration', `Stark Industries ${EN_DASH} ERP integration`)).toBe(1);
    expect(similarity('sanctums clinics', 'Sanctum Clinics')).toBeGreaterThan(0.85);
    expect(similarity('wakanada', `Wakanda ${EN_DASH} Inventory portal`)).toBeGreaterThan(0.75);
    expect(similarity('pym', `Pym Technologies ${EN_DASH} Sensor hub`)).toBeGreaterThan(0.75);
    expect(similarity('carol', 'Carol Danvers')).toBeGreaterThan(0.75);
    expect(similarity('oscorp', `Daily Bugle ${EN_DASH} Archive search`)).toBeLessThan(0.4);
    expect(similarity('the pym deal', `Pym Technologies ${EN_DASH} Sensor hub`)).toBeGreaterThan(0.75);
  });
});

describe('record resolver: deciding', () => {
  const wakanda = c('deal', `Wakanda ${EN_DASH} Inventory portal`, { companyId: 'co:w' });
  const shield = c('deal', `S.H.I.E.L.D. ${EN_DASH} Field reporting app`, { companyId: 'co:s' });

  it('one clear match → act on it', () => {
    const r = decide('wakanda', [wakanda, shield]);
    expect(r.status).toBe('one');
    if (r.status === 'one') expect(r.match.id).toBe(wakanda.id);
  });

  it('a company and its own deal are one match (the deal)', () => {
    const company = c('company', 'Wakanda Design Group', { id: 'co:w' });
    const r = decide('wakanda', [company, wakanda], { preferDeals: true });
    expect(r.status).toBe('one');
    if (r.status === 'one') expect(r.match.id).toBe(wakanda.id);
  });

  it('several close matches → options to choose from', () => {
    const a = c('deal', `Stark Industries ${EN_DASH} ERP integration`);
    const b = c('deal', `Stark Industries ${EN_DASH} Store rollout`);
    const r = decide('stark industries', [a, b]);
    expect(r.status).toBe('many');
    if (r.status === 'many') expect(r.options.map((o) => o.id).sort()).toEqual([a.id, b.id].sort());
  });

  it('no match → the closest names as "did you mean"', () => {
    const r = decide('wakandu portl', [c('deal', 'Oscorp - Lab portal'), wakanda, shield]);
    expect(['one', 'none']).toContain(r.status);
    const none = decide('asgard holdings', [wakanda, shield, c('lead', 'Thor Odinson', { extra: 'Asgard Brewing' })]);
    expect(none.status).toBe('none');
    if (none.status === 'none') expect(none.suggestions[0]?.name).toBe('Thor Odinson');
  });

  it('a lead matches on its company name as well as its own name', () => {
    const thor = c('lead', 'Thor Odinson', { extra: 'Asgard Brewing' });
    const r = decide('asgard brewing', [thor, wakanda]);
    expect(r.status).toBe('one');
  });

  it('a converted lead gives way to the contact of the same name', () => {
    const lead = c('lead', 'Stephen Strange', { extra: 'Sanctum Clinics', converted: true });
    const person = c('contact', 'Stephen Strange', { extra: 'Sanctum Clinics' });
    const r = decide('stephen strange', [lead, person]);
    expect(r.status).toBe('one');
    if (r.status === 'one') expect(r.match.type).toBe('contact');
  });
});
