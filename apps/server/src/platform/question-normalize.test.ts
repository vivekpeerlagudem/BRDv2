import { describe, expect, it } from 'vitest';
import { normalizeQuestion } from './question-normalize.ts';

describe('normalizeQuestion (routing only)', () => {
  it('fixes the typos and contractions people type', () => {
    expect(normalizeQuestion('hows my teem doing')).toBe('how is my team doing');
    expect(normalizeQuestion('how many opn deals do i hve')).toBe('how many open deals do i have');
    expect(normalizeQuestion('how mny deals did we win lst week')).toBe('how many deals did we win last week');
  });
  it('leaves normal words and names alone', () => {
    expect(normalizeQuestion('Tell me about "Stark Industries"')).toBe('tell me about "stark industries"');
    expect(normalizeQuestion('Who owns the Wakanda deal?')).toBe('who owns the wakanda deal?');
  });
});
