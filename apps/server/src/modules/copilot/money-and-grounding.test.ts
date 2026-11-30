import { describe, expect, it } from 'vitest';
import { formatMoney, joinDigitGroups, ungroundedNumbers } from './text.ts';

// Separators built from code points so this file contains none.
const THIN = String.fromCodePoint(0x2009);
const NNBSP = String.fromCodePoint(0x202f);
const NBSP = String.fromCodePoint(0x00a0);

describe('money in the organisation format (as the Sales Brief: "USD 120,000")', () => {
  it('rewrites dollar signs, bare amounts with the code, and grouped digits', () => {
    expect(formatMoney('open pipeline value $120000, weighted forecast $52800', 'USD')).toBe('open pipeline value USD 120,000, weighted forecast USD 52,800');
    expect(formatMoney(`pipeline $120${NNBSP}000 and $36${THIN}000.50`, 'USD')).toBe('pipeline USD 120,000 and USD 36,000.50');
    expect(formatMoney('USD 236000.00 open, 37000.00 USD won', 'USD')).toBe('USD 236,000 open, USD 37,000 won');
    expect(formatMoney('USD 120,000 already', 'USD')).toBe('USD 120,000 already');
  });
  it('leaves counts, dates, percentages and other currencies alone', () => {
    const text = '4 deals, 66.7 % win rate, 2026-08-30 to 2026-11-27, EUR 5000';
    expect(formatMoney(text, 'USD')).toBe(text);
    expect(formatMoney('EUR 5000 and $12', 'EUR')).toBe('EUR 5,000 and $12');
  });
});

describe('grounding check: what is not a figure to verify', () => {
  const sources = [JSON.stringify({ from: '2026-08-30', to: '2026-11-27', rows: [{ deals: 4, value: '120000.00', weighted: '52800.00' }] })];
  it('a period label the model writes ("last 90 days", "90-day") is not an unverified figure', () => {
    expect(ungroundedNumbers('Sales performance (last 90 days): Spider-Man 4 deals, USD 120,000.', sources)).toEqual([]);
    expect(ungroundedNumbers('In the 90-day window Spider-Man has USD 52,800 weighted.', sources)).toEqual([]);
    expect(ungroundedNumbers('Spider-Man has 7 deals.', sources)).toEqual(['7']); // a real wrong figure is still caught
  });
  it('digit groups separated by a thin or no-break space are one number', () => {
    expect(joinDigitGroups(`$120${NNBSP}000 and 52${NBSP}800 and 36${THIN}000`)).toBe('$120000 and 52800 and 36000');
    expect(ungroundedNumbers(`open pipeline $120${NNBSP}000, weighted $52${THIN}800`, sources)).toEqual([]);
    expect(joinDigitGroups('3 100% and 2 300')).toBe('3 100% and 2 300'); // a plain space is not a separator
  });
});
