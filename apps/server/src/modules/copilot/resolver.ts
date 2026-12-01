/**
 * One record resolver for every Copilot tool: turns what the user typed ("sanctums clinics", "the pym deal",
 * "stark industries - erp integration", "this") into ONE record the user may see, or a short list to choose from, or
 * the closest names ("Did you mean …?").
 *
 *  - Matching is forgiving: case, accents, every kind of dash and punctuation, small typos, partial names, and a lead's
 *    or person's company name. A company and its own open deal count as one match (the deal), so "move Wakanda to
 *    Negotiation" finds the Wakanda deal.
 *  - Candidates come ONLY from the scoped CRM list functions, run as the user: a record the user cannot see is never a
 *    candidate and is never shown.
 *  - "I can't see that record" is said only when permission is what blocks it: one unscoped name check (names compared
 *    in memory, nothing returned or shown) tells a hidden record from a name that matches nothing (decision 68).
 */
import { and, ilike, isNull, or, sql } from 'drizzle-orm';
import { type AppContext, schema, type UserActor } from '../../platform/core.ts';
import { DomainError } from '../../platform/errors/domain-error.ts';
import * as crm from '../crm.ts';
import * as proposals from '../proposals.ts';
import { cleanUntrusted } from './text.ts';
import type { RecordRef, ToolEnv } from './tools.ts';

export type ResolveKind = 'deal' | 'lead' | 'company' | 'contact' | 'proposal';
export interface Candidate {
  type: ResolveKind;
  id: string;
  name: string;
  /** A second name the record answers to: a lead's or person's company, a deal's company. */
  extra?: string | null;
  companyId?: string | null;
  /** Open, won or lost (deals); a lead's status. */
  status?: string | null;
  converted?: boolean;
  /** Shown next to the name in a choice list ("Proposal sent · Spider-Man"). */
  detail?: string | null;
}
export type Decision =
  | { status: 'one'; match: Candidate; score: number }
  | { status: 'many'; options: Candidate[] }
  | { status: 'none'; suggestions: Candidate[] };

// ───────────────────────── matching (pure) ─────────────────────────
const STOP = new Set([
  'the',
  'a',
  'an',
  'deal',
  'deals',
  'opportunity',
  'opp',
  'lead',
  'company',
  'account',
  'client',
  'customer',
  'person',
  'contact',
  'record',
  'for',
  'of',
  'on',
  'with',
  'to',
  'inc',
  'ltd',
  'llc',
  'corp',
  'proposal',
]);

/** Lower case, no accents, dots and apostrophes dropped ("S.H.I.E.L.D." → "shield"), every other mark a space. */
export function normalizeName(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[.'’`]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}
const tokens = (s: string) => normalizeName(s).split(' ').filter(Boolean);

function levenshtein(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0] as number;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j] as number;
      row[j] = Math.min((row[j] as number) + 1, (row[j - 1] as number) + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return row[b.length] as number;
}
function tokenSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length >= 3 && long.startsWith(short) && short.length / long.length >= 0.5) return 0.9;
  return 1 - levenshtein(a, b) / Math.max(a.length, b.length);
}
function bigrams(s: string): Map<string, number> {
  const m = new Map<string, number>();
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2);
    m.set(g, (m.get(g) ?? 0) + 1);
  }
  return m;
}
function dice(a: string, b: string): number {
  if (a.length < 2 || b.length < 2) return a === b ? 1 : 0;
  const x = bigrams(a);
  const y = bigrams(b);
  let both = 0;
  for (const [g, n] of x) both += Math.min(n, y.get(g) ?? 0);
  return (2 * both) / (a.length - 1 + (b.length - 1));
}

/** 0..1: how well what the user typed names this record. */
export function similarity(query: string, name: string): number {
  const q = normalizeName(query);
  const n = normalizeName(name);
  if (!q || !n) return 0;
  if (q === n) return 1;
  const all = tokens(query);
  const qt = all.filter((t) => !STOP.has(t)).length ? all.filter((t) => !STOP.has(t)) : all;
  const nt = tokens(name);
  if (qt.join(' ') === nt.join(' ')) return 1;
  const best = qt.map((t) => Math.max(0, ...nt.map((u) => tokenSimilarity(t, u))));
  const matched = best.filter((s) => s >= 0.75).length;
  const nameMatched = nt.filter((u) => qt.some((t) => tokenSimilarity(t, u) >= 0.75)).length;
  let base = (best.reduce((s, v) => s + v, 0) / qt.length) * 0.85 + 0.15 * (nameMatched / nt.length);
  // A word the user typed that matches nothing in the name ("Asgard HOLDINGS" for "Asgard Brewing") weighs heavily.
  if (matched < qt.length) base *= 0.75;
  const squashed = dice(qt.join(''), nt.join('')) * 0.9;
  return Math.min(1, Math.max(base, squashed));
}

/**
 * A lead stands for its company (a prospect), so its company name counts almost fully; a person or a deal matched only
 * through its company name is a weaker match than a record whose own name matches.
 */
const score = (query: string, c: Candidate) =>
  Math.max(similarity(query, c.name), c.extra ? (c.type === 'lead' ? 0.97 : 0.85) * similarity(query, c.extra) : 0);
const STRONG = 0.6;
const CLOSE = 0.12;
const WEAK = 0.35;

/**
 * One / several / none. `preferDeals`: the request is about a deal (or any record), so a company counts as its open
 * deals — one open deal means that deal.
 */
export function decide(query: string, candidates: Candidate[], opts: { preferDeals?: boolean } = {}): Decision {
  let scored = candidates.map((c) => ({ c, s: score(query, c) })).filter((x) => x.s >= WEAK);
  // A converted lead gives way to the person or deal it became.
  scored = scored.filter((x) => !(x.c.type === 'lead' && x.c.converted && scored.some((y) => y.c.type !== 'lead' && y.s >= x.s - 0.05)));
  if (opts.preferDeals) {
    const next: typeof scored = [];
    for (const x of scored) {
      if (x.c.type !== 'company') {
        next.push(x);
        continue;
      }
      const own = candidates.filter((d) => d.type === 'deal' && d.companyId === x.c.id && (d.status ?? 'open') === 'open');
      if (own.length) for (const d of own) next.push({ c: d, s: Math.max(x.s, score(query, d)) });
      else next.push(x);
    }
    const byId = new Map<string, (typeof scored)[number]>();
    for (const x of next) if (!byId.has(x.c.id) || (byId.get(x.c.id)?.s ?? 0) < x.s) byId.set(x.c.id, x);
    scored = [...byId.values()];
  }
  // A person matched only through their company's name gives way to that company or its deal when those matched too:
  // "wakanda" means the Wakanda deal, not each person who works there.
  const viaCompany = (x: (typeof scored)[number]) => x.c.type === 'contact' && similarity(query, x.c.name) < x.s;
  scored = scored.filter(
    (x) =>
      !viaCompany(x) || !scored.some((y) => (y.c.type === 'deal' || y.c.type === 'company') && (y.c.companyId ?? y.c.id) === x.c.companyId && y.s >= STRONG),
  );
  scored.sort((a, b) => b.s - a.s || a.c.name.localeCompare(b.c.name));
  const strong = scored.filter((x) => x.s >= STRONG);
  const top = strong[0];
  if (!top) return { status: 'none', suggestions: scored.slice(0, 3).map((x) => x.c) };
  const close = strong.filter((x) => x.s >= top.s - CLOSE);
  if (close.length === 1 || (top.s === 1 && (strong[1]?.s ?? 0) < 1)) return { status: 'one', match: top.c, score: top.s };
  return { status: 'many', options: close.slice(0, 5).map((x) => x.c) };
}

// ───────────────────────── candidates (scoped) ─────────────────────────
const prefixes = (query: string) =>
  [
    ...new Set(
      tokens(query)
        .filter((t) => !STOP.has(t) && t.length >= 3)
        .sort((a, b) => b.length - a.length)
        .slice(0, 3)
        .map((t) => t.slice(0, 4)),
    ),
  ] as string[];
const personName = (p: { firstName?: string | null; lastName?: string | null }) => [p.firstName, p.lastName].filter(Boolean).join(' ') || '(no name)';
const RECENT = 300;

/** Records of these kinds the user may see whose names could match: the most recent ones plus name-prefix matches. */
export async function loadCandidates(ctx: AppContext, actor: UserActor, query: string, kinds: ResolveKind[]): Promise<Candidate[]> {
  const terms = prefixes(query);
  const out = new Map<string, Candidate>();
  const add = (c: Candidate) => out.set(`${c.type}:${c.id}`, c);
  const each = async <T>(fn: (q: string | undefined) => Promise<T[]>, map: (row: T) => Candidate) => {
    const lists = await Promise.all([fn(undefined), ...terms.map((t) => fn(t))]);
    for (const rows of lists) for (const r of rows) add(map(r));
  };
  const page = (q: string | undefined, limit: number) => ({ limit, offset: 0, ...(q ? { q } : {}) });
  const jobs: Promise<void>[] = [];
  if (kinds.includes('deal'))
    jobs.push(
      each(
        async (q) => (await crm.listDeals(ctx, actor, page(q, q ? 50 : RECENT))).items,
        (d) => ({
          type: 'deal',
          id: d.id,
          name: d.name,
          extra: d.companyName,
          companyId: d.companyId,
          status: d.status,
          detail: [d.status === 'open' ? d.stageName : d.status, d.ownerName].filter(Boolean).join(' · '),
        }),
      ),
    );
  if (kinds.includes('company') || kinds.includes('deal'))
    jobs.push(
      each(
        async (q) => (await crm.listCompanies(ctx, actor, page(q, q ? 50 : RECENT))).items,
        (c) => ({ type: 'company', id: c.id, name: c.name, detail: c.ownerName }),
      ),
    );
  if (kinds.includes('contact'))
    jobs.push(
      each(
        async (q) => (await crm.listContacts(ctx, actor, page(q, q ? 50 : RECENT))).items,
        (p) => ({ type: 'contact', id: p.id, name: personName(p), extra: p.companyName, companyId: p.companyId, detail: p.companyName }),
      ),
    );
  if (kinds.includes('lead'))
    jobs.push(
      each(
        async (q) => (await crm.listLeads(ctx, actor, page(q, q ? 50 : RECENT)).catch(() => ({ items: [] }))).items,
        (l) => ({
          type: 'lead',
          id: l.id,
          name: l.name,
          extra: l.companyName,
          status: l.status,
          converted: l.status === 'converted',
          detail: [l.companyName, `lead, ${l.status}`].filter(Boolean).join(' · '),
        }),
      ),
    );
  if (kinds.includes('proposal'))
    jobs.push(
      each(
        async (q) => (await proposals.listAllProposals(ctx, actor, page(q, q ? 30 : 100)).catch(() => ({ items: [] }))).items,
        (p) => ({ type: 'proposal', id: p.id, name: p.title, extra: p.dealName, detail: [p.status, p.companyName].filter(Boolean).join(' · ') }),
      ),
    );
  await Promise.all(jobs);
  const kept = [...out.values()];
  // Companies were loaded for deal requests only to map a company to its deals.
  return kinds.includes('company') ? kept : kept.filter((c) => c.type !== 'company' || kinds.includes('deal'));
}

/** True when a record the user may NOT see matches the name well (names compared in memory; nothing is returned). */
async function hiddenMatch(ctx: AppContext, query: string, kinds: ResolveKind[], visible: Set<string>): Promise<boolean> {
  const terms = prefixes(query);
  if (!terms.length) return false;
  const likeAny = (col: Parameters<typeof ilike>[0]) => or(...terms.map((t) => ilike(col, `%${t}%`)));
  const rows: { id: string; name: string }[] = [];
  if (kinds.includes('deal'))
    rows.push(
      ...(await ctx.db
        .select({ id: schema.deal.id, name: schema.deal.name })
        .from(schema.deal)
        .where(and(isNull(schema.deal.archivedAt), likeAny(schema.deal.name)))
        .limit(100)),
    );
  if (kinds.includes('company') || kinds.includes('deal'))
    rows.push(
      ...(await ctx.db
        .select({ id: schema.company.id, name: schema.company.name })
        .from(schema.company)
        .where(and(isNull(schema.company.archivedAt), likeAny(schema.company.name)))
        .limit(100)),
    );
  if (kinds.includes('lead'))
    rows.push(
      ...(await ctx.db
        .select({ id: schema.lead.id, name: schema.lead.name })
        .from(schema.lead)
        .where(and(isNull(schema.lead.archivedAt), likeAny(schema.lead.name)))
        .limit(100)),
    );
  if (kinds.includes('contact'))
    rows.push(
      ...(await ctx.db
        .select({ id: schema.contact.id, name: sql<string>`trim(coalesce(${schema.contact.firstName},'') || ' ' || coalesce(${schema.contact.lastName},''))` })
        .from(schema.contact)
        .where(and(isNull(schema.contact.archivedAt), or(likeAny(schema.contact.firstName), likeAny(schema.contact.lastName))))
        .limit(100)),
    );
  return rows.some((r) => !visible.has(r.id) && similarity(query, r.name) >= 0.75);
}

// ───────────────────────── resolving for a tool ─────────────────────────
export type Choice = RecordRef & { alias: string; detail: string | null };
export type Resolution = { status: 'one'; ref: Choice } | { status: 'many'; options: Choice[] } | { status: 'none'; suggestions: Choice[]; blocked: boolean };

const asChoice = (env: ToolEnv, c: Candidate): Choice => {
  const label = cleanUntrusted(c.name, 120).text || '(no name)';
  return { type: c.type, id: c.id, label, alias: env.turn.aliases.alias(c.type, c.id, label), detail: c.detail ? cleanUntrusted(c.detail, 80).text : null };
};

const THIS =
  /^(?:this|it|that|here|this one|the open (?:record|one)|this (?:deal|lead|company|person|contact|proposal|record|opportunity|account)|current(?: record)?)$/i;

export async function resolveRecord(env: ToolEnv, query: string, kinds: ResolveKind[]): Promise<Resolution> {
  const text = query.trim().replace(/^["'“”‘’]+|["'“”‘’.!?]+$/g, '');
  const open = env.turn.open;
  if (open && (THIS.test(text) || !text) && (kinds as string[]).includes(open.type))
    return { status: 'one', ref: { ...open, alias: env.turn.aliases.alias(open.type, open.id, open.label), detail: null } };
  const candidates = await loadCandidates(env.ctx, env.actor, text, kinds);
  const d = decide(text, candidates, { preferDeals: kinds.includes('deal') });
  if (d.status === 'one') return { status: 'one', ref: asChoice(env, d.match) };
  if (d.status === 'many') return { status: 'many', options: d.options.map((c) => asChoice(env, c)) };
  const blocked = await hiddenMatch(env.ctx, text, kinds, new Set(candidates.map((c) => c.id)));
  return { status: 'none', suggestions: blocked ? [] : d.suggestions.map((c) => asChoice(env, c)), blocked };
}

/** For tool arguments: the alias of the one match, or an error the policy engine turns into a clear tool result. */
export async function resolveToAlias(env: ToolEnv, query: string, kinds: ResolveKind[]): Promise<string> {
  const r = await resolveRecord(env, query, kinds);
  if (r.status === 'one') return r.ref.alias;
  if (r.status === 'many')
    throw new DomainError('RECORD_AMBIGUOUS', 409, `Several records match "${query}".`, {
      meta: { query, options: r.options.map((o) => ({ ref: o.alias, type: o.type, name: o.label, detail: o.detail })) },
    });
  if (r.blocked) throw new DomainError('RECORD_NOT_VISIBLE', 403, 'Record not found');
  throw new DomainError('RECORD_NOT_FOUND', 422, `No record matches "${query}".`, {
    meta: { query, didYouMean: r.suggestions.map((o) => ({ ref: o.alias, type: o.type, name: o.label, detail: o.detail })) },
  });
}
