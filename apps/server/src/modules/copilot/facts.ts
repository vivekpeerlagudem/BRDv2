/**
 * Graceful fallback when the AI fails AFTER tools already returned data: a plain summary of the tool results, written
 * by code (no AI wording). Only CRM facts are shown — never outside text (web forms, notes), which stays information
 * for the model only. Record aliases stay in the text so the panel shows names and source chips as usual.
 */
import { cleanAnswer, formatMoney } from './text.ts';

export const FACTS_HEADER = 'AI summary unavailable — here are the facts from the CRM.';

// biome-ignore lint/suspicious/noExplicitAny: tool results are loosely typed JSON
type Json = Record<string, any>;
const SKIP = new Set(['outside_text', 'truncated', 'note', 'error']);
const scalar = (v: unknown) => v === null || ['string', 'number', 'boolean'].includes(typeof v);
const label = (k: string) =>
  k
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/_/g, ' ')
    .toLowerCase();

/** Internal ids are never shown to a person: an "id"/"...Id" key or a bare UUID value. */
const isId = (k: string, v: unknown) =>
  k === 'id' || /Id$/.test(k) || (typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v));
function rowLine(row: Json): string {
  // People come as first and last name (contacts in a deal's facts), not as "name".
  const person = [row.firstName, row.lastName].filter(Boolean).join(' ');
  const name = row.name ?? row.title ?? row.label ?? person;
  const ref = typeof row.ref === 'string' ? ` [${row.ref}]` : '';
  const rest = Object.entries(row)
    .filter(([k, v]) => !['name', 'title', 'label', 'ref', 'type', 'firstName', 'lastName'].includes(k) && !isId(k, v) && scalar(v) && v !== null && v !== '')
    .slice(0, 6)
    .map(([k, v]) => `${label(k)} ${v}`)
    .join(', ');
  return `- ${name}${ref}${rest ? ` — ${rest}` : ''}`;
}

function generic(result: Json): string[] {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(result)) {
    if (SKIP.has(key)) continue;
    if (scalar(value)) {
      if (value !== null && value !== '' && key !== 'ref' && key !== 'type') lines.push(`${label(key)}: ${value}`);
    } else if (Array.isArray(value)) {
      if (!value.length) continue;
      if (value.every(scalar)) lines.push(`${label(key)}: ${value.join(', ')}`);
      else {
        if (key !== 'rows') lines.push(`${label(key)}:`);
        for (const row of value.slice(0, 8)) if (row && typeof row === 'object') lines.push(rowLine(row as Json));
      }
    } else if (value && typeof value === 'object') {
      const parts = Object.entries(value as Json)
        .filter(([, v]) => scalar(v) && v !== null)
        .map(([k, v]) => `${label(k)} ${v}`);
      if (parts.length) lines.push(`${label(key)}: ${parts.join(', ')}`);
    }
  }
  return lines;
}

/** The weekly Sales Brief: the week, the headline figures with last week, and the top findings. */
export function salesBrief(b: Json): string[] {
  const lines = [`Sales Brief for ${b.weekFrom} to ${b.weekTo} (status ${b.status}):`];
  const metrics = (b.metrics ?? []) as Json[];
  const pick = (re: RegExp) => metrics.find((m) => re.test(String(m.label)));
  for (const m of [pick(/^new leads/i), pick(/^deals won/i), pick(/^revenue won/i), pick(/^deals lost/i), pick(/^win rate/i), pick(/^open pipeline/i)]) {
    if (!m || m.value === null) continue;
    const unit = m.unit === 'percent' || m.unit === '%' ? ' %' : m.unit && m.unit !== 'count' ? ` ${m.unit}` : '';
    lines.push(`- ${m.label}: ${m.value}${unit}${m.lastWeek !== null && m.lastWeek !== undefined ? ` (last week ${m.lastWeek}${unit})` : ''}`);
  }
  const findings = ((b.findings ?? []) as Json[]).slice(0, 3);
  if (findings.length) {
    lines.push('Top findings:');
    for (const f of findings) lines.push(`- ${f.title}`);
  }
  return lines;
}

/** Plain facts from the turn's tool results (latest result per tool first), or null when there is nothing to show. */
export function factsFromToolResults(results: { name: string; content: string }[], currency = 'USD'): string | null {
  const seen = new Set<string>();
  const blocks: string[] = [];
  for (const r of [...results].reverse()) {
    if (seen.has(r.name)) continue;
    seen.add(r.name);
    let data: Json;
    try {
      data = JSON.parse(r.content) as Json;
    } catch {
      continue;
    }
    if (!data || typeof data !== 'object' || data.error) continue;
    const lines = r.name === 'sales_brief_latest' ? salesBrief(data) : generic(data);
    if (lines.length) blocks.push(lines.join('\n'));
  }
  if (!blocks.length) return null;
  // Money in the organisation's format ("USD 120,000"), like the Sales Brief.
  return formatMoney(cleanAnswer(`${FACTS_HEADER}\n\n${blocks.reverse().join('\n\n')}`).text, currency);
}
