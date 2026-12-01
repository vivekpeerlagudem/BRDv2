/**
 * Makes tool arguments robust to how models actually call tools, BEFORE strict validation:
 *  - an empty key ({"": ""}) is dropped; numeric strings become numbers; `limit` is clamped to the tool's maximum;
 *  - date arguments accept natural words ("today", "this week", "last month", "30 days ago") in the org time zone;
 *  - `owner` accepts a colleague's name (or "me"); record arguments accept a record's name shown earlier in the turn;
 *  - enum values are matched case-insensitively ("Past close date" → past_close_date).
 * Anything still invalid gets a short, actionable error from the policy engine.
 */
import type { z } from 'zod';
import { resolveDay } from './intents.ts';
import { type ResolveKind, resolveToAlias } from './resolver.ts';
import { type ToolDef, type ToolEnv, visibleUsers } from './tools.ts';

const DAY = 86_400_000;
const isoDay = (d: Date, timeZone: string) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const shift = (d: Date, days: number) => new Date(d.getTime() + days * DAY);
const weekdayIndex = (d: Date, timeZone: string) =>
  ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(d));

/** "today" → {from: today, to: today}; "this week" → Monday..today; "last month" → first..last day; null when not a date word. */
export function dateRange(word: string, now: Date, timeZone: string): { from: string; to: string } | null {
  const w = word.trim().toLowerCase();
  const today = isoDay(now, timeZone);
  if (/^(today|now)$/.test(w)) return { from: today, to: today };
  if (w === 'yesterday') return { from: isoDay(shift(now, -1), timeZone), to: isoDay(shift(now, -1), timeZone) };
  if (w === 'tomorrow') return { from: isoDay(shift(now, 1), timeZone), to: isoDay(shift(now, 1), timeZone) };
  const wd = Math.max(0, weekdayIndex(now, timeZone));
  if (/^this ?week$/.test(w)) return { from: isoDay(shift(now, -wd), timeZone), to: today };
  if (/^last ?week$/.test(w)) return { from: isoDay(shift(now, -wd - 7), timeZone), to: isoDay(shift(now, -wd - 1), timeZone) };
  if (/^this ?month$/.test(w)) return { from: `${today.slice(0, 8)}01`, to: today };
  if (/^last ?month$/.test(w)) {
    const [y, m] = today.split('-').map(Number) as [number, number];
    const first = new Date(Date.UTC(y, m - 2, 1));
    const last = new Date(Date.UTC(y, m - 1, 0));
    return { from: first.toISOString().slice(0, 10), to: last.toISOString().slice(0, 10) };
  }
  if (/^this ?quarter$/.test(w)) {
    const [y, m] = today.split('-').map(Number) as [number, number];
    const q = Math.floor((m - 1) / 3) * 3 + 1;
    return { from: `${y}-${String(q).padStart(2, '0')}-01`, to: today };
  }
  if (/^this ?year$/.test(w)) return { from: `${today.slice(0, 4)}-01-01`, to: today };
  const ago = /^(?:last |past )?(\d{1,3}) ?days?(?: ago)?$/.exec(w);
  if (ago) return { from: isoDay(shift(now, -Number(ago[1])), timeZone), to: today };
  const weeks = /^(?:last |past )?(\d{1,2}) ?weeks?$/.exec(w);
  if (weeks) return { from: isoDay(shift(now, -7 * Number(weeks[1])), timeZone), to: today };
  return null;
}

const DATE_KEYS = new Set(['from', 'to', 'due', 'date', 'closeDate', 'since', 'until']);
const USER_KEYS = new Set(['owner', 'assignee', 'to_user', 'user']);
const RECORD_KEYS = new Set(['ref', 'record', 'lead', 'deal', 'company', 'person', 'contact', 'proposal', 'related']);
const ALL_KINDS: ResolveKind[] = ['deal', 'lead', 'company', 'contact', 'proposal'];
/** Which kinds of record each argument name stands for (what the resolver searches). */
const RECORD_KINDS: Record<string, ResolveKind[]> = {
  deal: ['deal'],
  lead: ['lead'],
  company: ['company'],
  person: ['contact'],
  contact: ['contact'],
  proposal: ['proposal'],
  related: ['deal', 'lead', 'company', 'contact'],
  record: ['lead', 'deal', 'contact', 'company'],
  ref: ALL_KINDS,
};
const ALIAS = /^[A-Z]\d{1,4}$/;

function enumValues(field: z.ZodType | undefined): string[] | null {
  let f: unknown = field;
  for (let i = 0; i < 4 && f; i++) {
    const def = (f as { def?: { type?: string; innerType?: unknown; entries?: Record<string, string> } }).def;
    if (!def) return null;
    if (def.type === 'enum' && def.entries) return Object.values(def.entries);
    if (def.type === 'optional' || def.type === 'default' || def.type === 'nullable') f = def.innerType;
    else return null;
  }
  return null;
}
function fieldType(field: z.ZodType | undefined): string | null {
  let f: unknown = field;
  for (let i = 0; i < 4 && f; i++) {
    const def = (f as { def?: { type?: string; innerType?: unknown } }).def;
    if (!def) return null;
    if (def.type === 'optional' || def.type === 'default' || def.type === 'nullable') f = def.innerType;
    else return def.type ?? null;
  }
  return null;
}
function maxOf(field: z.ZodType | undefined): number | null {
  let f: unknown = field;
  for (let i = 0; i < 4 && f; i++) {
    const def = (f as { def?: { type?: string; innerType?: unknown; checks?: { _zod?: { def?: { check?: string; value?: number } } }[] } }).def;
    if (!def) return null;
    if (def.type === 'optional' || def.type === 'default' || def.type === 'nullable') {
      f = def.innerType;
      continue;
    }
    const max = (def.checks ?? []).map((c) => c._zod?.def).find((c) => c?.check === 'less_than');
    return typeof max?.value === 'number' ? max.value : null;
  }
  return null;
}

/** Normalises `raw` for `tool` (never throws; whatever stays wrong is reported by the strict parse that follows). */
export async function normalizeToolInput(env: ToolEnv, tool: ToolDef, raw: unknown): Promise<unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const shape = (tool.input as z.ZodObject).shape as Record<string, z.ZodType>;
  const out: Record<string, unknown> = {};
  const now = env.ctx.now();
  const tz = env.settings.timeZone;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key === '' || value === undefined || value === null || value === '') continue;
    const field = shape[key];
    let v: unknown = typeof value === 'string' ? value.trim() : value;
    const type = fieldType(field);
    if (type === 'number' && typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v)) v = Number(v);
    if (type === 'number' && typeof v === 'number') {
      const max = maxOf(field);
      const n = v;
      if (max !== null && n > max) v = max;
      if (n < 1 && key === 'limit') v = 1;
    }
    if (type === 'boolean' && typeof v === 'string') v = /^(true|yes|1)$/i.test(v);
    const options = enumValues(field);
    if (options && typeof v === 'string') {
      const text = v.toLowerCase();
      const want = text.replace(/[\s-]+/g, '_');
      const hit = options.find((o) => o.toLowerCase() === want) ?? options.find((o) => o.toLowerCase().replace(/_/g, ' ') === text);
      if (hit) v = hit;
    }
    if (DATE_KEYS.has(key) && typeof v === 'string' && !/^\d{4}-\d{2}-\d{2}$/.test(v)) {
      const range = dateRange(v, now, tz);
      if (range) {
        if (key === 'from' || key === 'since') v = range.from;
        else if (key === 'to' || key === 'until') v = range.to;
        else v = range.to; // due / date: the day itself ("tomorrow")
      } else if (/^\d{4}-\d{2}-\d{2}T/.test(v)) v = v.slice(0, 10);
      // A single day for a due / close date: "friday", "next monday", "in 3 days", "end of week".
      else if (!['from', 'since', 'to', 'until'].includes(key)) v = resolveDay(v, now, tz) ?? v;
    }
    if (USER_KEYS.has(key) && typeof v === 'string' && !ALIAS.test(v)) {
      const users = await visibleUsers(env.ctx, env.actor);
      const name = v.toLowerCase();
      const me = /^(me|myself|my|mine|i)$/.test(name);
      const hit = me
        ? users.find((u) => u.id === env.actor.userId)
        : (users.find((u) => u.name.toLowerCase() === name) ?? users.find((u) => u.name.toLowerCase().includes(name)));
      if (hit) v = env.turn.aliases.alias('user', hit.id, hit.name);
    }
    if (RECORD_KEYS.has(key) && typeof v === 'string' && !ALIAS.test(v)) {
      const clean = v.replace(/^\[|\]$/g, '');
      if (ALIAS.test(clean)) v = clean;
      else {
        const hit = Object.entries(env.turn.aliases.toJSON()).find(([, ref]) => ref.label.toLowerCase() === clean.toLowerCase());
        // A name (typo, partial, dash or case variant, "this"): the one resolver finds the record or explains why not.
        v = hit ? hit[0] : await resolveToAlias(env, clean, RECORD_KINDS[key] ?? ALL_KINDS);
      }
    }
    out[key] = v;
  }
  return out;
}
