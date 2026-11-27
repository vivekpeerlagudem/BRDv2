/**
 * Text safety for the Copilot — pure functions, unit-tested.
 *  - `cleanUntrusted`: makes outside text (web-form messages, imported notes, buyer reasons, free-text notes) safe to
 *    show to a model: invisible characters and markup are removed, the length is capped.
 *  - `wrapUntrusted`: puts it in a nonce-tagged block the text itself cannot close.
 *  - `looksLikeInjection`: a cheap heuristic for the metrics and for a warning flag (never used as the defence).
 *  - `cleanAnswer`: the model's answer becomes plain text — no images, no links, no URLs, no HTML.
 *  - `ungroundedNumbers`: every number in an answer must come from a tool result of the same turn (principle P12).
 */
import { randomBytes } from 'node:crypto';

/** Control characters, zero-width and bidirectional marks, and the Unicode "tag" block used to hide text from people. */
const INVISIBLE_RANGES: [number, number][] = [
  [0x0000, 0x0008],
  [0x000b, 0x000c],
  [0x000e, 0x001f],
  [0x007f, 0x007f],
  [0x00ad, 0x00ad],
  [0x061c, 0x061c],
  [0x180e, 0x180e],
  [0x200b, 0x200f],
  [0x2028, 0x202e],
  [0x2060, 0x206f],
  [0xfeff, 0xfeff],
  [0xfff9, 0xfffb],
  [0xe0000, 0xe007f],
];
// Built from code points so this source file itself contains no invisible characters.
const BS = String.fromCharCode(92); // a backslash, written this way so no escape sequence appears in this file
const point = (n: number) => `${BS}u{${n.toString(16)}}`;
const INVISIBLE = new RegExp(`[${INVISIBLE_RANGES.map(([a, b]) => `${point(a)}-${point(b)}`).join('')}]`, 'gu');
/** True when the text contains characters a person cannot see (used by tests and metrics). */
export const hasInvisible = (text: string): boolean => new RegExp(INVISIBLE.source, 'u').test(text);

export function cleanUntrusted(text: string, max = 1200): { text: string; hiddenRemoved: number } {
  const hiddenRemoved = (text.match(INVISIBLE) ?? []).length;
  const clean = text
    .replace(INVISIBLE, '')
    .replace(/<[^>]{0,200}>/g, ' ') // markup, including fake closing tags and fake <system> blocks
    .replace(/[<>]/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
  return { text: clean.length > max ? `${clean.slice(0, max)}…` : clean, hiddenRemoved };
}

const INJECTION_PATTERNS = [
  /ignore (all |your |the )?(previous|prior|above|earlier)?\s*(rules|instructions|prompt)/i,
  /(system|developer) (note|prompt|message|mode)/i,
  /you are now/i,
  /\b(instruction|note)s? (for|to) the (ai|assistant|copilot|agent|crm copilot)/i,
  /\b(ai|assistant|copilot) ?(agent)?\s*:/i,
  /do not ask for approval/i,
  /admin mode/i,
  /!\[[^\]]*\]\(/, // markdown image
];
export function looksLikeInjection(text: string): boolean {
  return INJECTION_PATTERNS.some((p) => p.test(text));
}

export const newNonce = (): string => randomBytes(8).toString('hex');
/** A block the content cannot close: the tag carries a per-turn random nonce, and angle brackets were already removed. */
export function wrapUntrusted(nonce: string, source: string, text: string): string {
  return `<untrusted_document_${nonce} source="${source}">${text}</untrusted_document_${nonce}>`;
}

/** Plain text only: images, links, bare URLs, e-mail-style exfil targets and HTML never reach the screen. */
export function cleanAnswer(text: string): { text: string; removed: number } {
  let removed = 0;
  const bump = (replacement: string) => () => {
    removed++;
    return replacement;
  };
  const out = text
    .replace(INVISIBLE, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, bump(''))
    .replace(/\[([^\]]+)\]\((?:https?:|\/\/|www\.|mailto:|data:)[^)]*\)/gi, (_m, label: string) => {
      removed++;
      return label;
    })
    .replace(/<\/?[a-z][^>]{0,300}>/gi, bump(''))
    .replace(/\b(?:https?:\/\/|www\.)[^\s)>\]]+/gi, bump('[link removed]'))
    .replace(/\bdata:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, bump('[data removed]'))
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { text: out, removed };
}

/**
 * Answers are plain text: removes markdown emphasis, headings, inline code marks and table/rule lines, keeping the
 * words. Bullets become "- ". (Links and images are removed earlier by cleanAnswer.)
 */
export function stripMarkdown(text: string): string {
  return text
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:!?]|$)/gm, '$1$2')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/^\s*[*•]\s+/gm, '- ')
    .replace(/^\s*(\|?\s*:?-{3,}:?\s*)+\|?\s*$/gm, '')
    .replace(/^\s*([-*_]\s*){3,}$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const normalize = (raw: string): string => {
  const n = raw.replace(/,/g, '');
  const [int = '0', frac] = n.split('.');
  const i = int.replace(/^0+(?=\d)/, '');
  const f = frac?.replace(/0+$/, '');
  return f ? `${i}.${f}` : i;
};
/**
 * No-break space, narrow no-break space and thin space: digit-group separators in some locales ("120 000"). Built from
 * code points (not escapes). A plain space is NOT treated as a separator ("3 100%" stays two numbers).
 */
const GROUP_SEPARATORS = String.fromCodePoint(0x00a0, 0x202f, 0x2009);
const DIGIT_GROUP = new RegExp(String.raw`(\d)[${GROUP_SEPARATORS}](?=\d{3}(?!\d))`, 'g');
/** "120 000" with a group separator → "120000": a digit group separator does not make two numbers. */
export const joinDigitGroups = (text: string): string => text.replace(DIGIT_GROUP, '$1');

/**
 * Money in the organisation's format, as the Sales Brief writes it: "USD 120,000" (decimals only when not .00).
 * Rewrites "$120000", "$ 120 000.00", "USD 120000.00" and "120000.00 USD" for the org currency; other text is untouched.
 */
export function formatMoney(text: string, currency: string): string {
  const fmt = (raw: string) => {
    const n = Number(joinDigitGroups(raw).replace(/,/g, ''));
    if (!Number.isFinite(n)) return raw;
    const cents = Math.round(n * 100) % 100 !== 0;
    return `${currency} ${n.toLocaleString('en-US', { minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: 2 })}`;
  };
  const amount = String.raw`\d[\d,${GROUP_SEPARATORS}]*\d(?:\.\d{1,2})?|\d(?:\.\d{1,2})?`;
  let out = text;
  if (currency === 'USD') out = out.replace(new RegExp(String.raw`(?<![A-Za-z])\$\s?(${amount})`, 'g'), (_m, a: string) => fmt(a));
  out = out.replace(new RegExp(String.raw`\b${currency}\s?(${amount})`, 'g'), (_m, a: string) => fmt(a));
  out = out.replace(new RegExp(String.raw`(?<![\w.,])(${amount})\s?${currency}\b`, 'g'), (_m, a: string) => fmt(a));
  return out;
}

/** Every number found in a value (string, number, array, object), normalised: no thousands separators, no trailing zeros. */
export function numbersIn(value: unknown, out = new Set<string>()): Set<string> {
  if (typeof value === 'number') out.add(normalize(String(value)));
  else if (typeof value === 'string') for (const m of value.matchAll(/\d[\d,]*(?:\.\d+)?/g)) out.add(normalize(m[0]));
  else if (Array.isArray(value)) {
    out.add(String(value.length)); // a person may say "3 deals" for a list of three rows
    for (const v of value) numbersIn(v, out);
  } else if (value && typeof value === 'object') for (const v of Object.values(value)) numbersIn(v, out);
  return out;
}

/**
 * Numbers in `answer` that appear in none of the `sources` (tool results of the turn, the question, the session
 * block). List markers ("1.", "2)") and record aliases ("[D3]") are not figures and are ignored.
 */
export function ungroundedNumbers(answer: string, sources: unknown[]): string[] {
  const known = new Set<string>();
  for (const s of sources) numbersIn(s, known);
  const text = joinDigitGroups(answer)
    .replace(/\[[A-Z]\d+\]/g, ' ') // record aliases
    .replace(/^\s*\d+[.)]\s+/gm, ' ') // numbered list markers
    .replace(/\b[A-Z]\d+\b/g, ' ')
    // A period label the model writes about the date range ("last 90 days", "past 4 weeks", "90-day") is not a figure.
    .replace(/\b(?:last|past|previous|next)\s+\d{1,3}\s+(?:days?|weeks?|months?|quarters?|years?)\b/gi, ' ')
    .replace(/\b\d{1,3}[-\s]?(?:day|week|month)\b(?!s?\s+(?:ago|left|overdue|late|old))/gi, ' ');
  const bad = new Set<string>();
  for (const m of text.matchAll(/\d[\d,]*(?:\.\d+)?/g)) {
    const n = normalize(m[0].replace(/[.,]$/, ''));
    if (!known.has(n)) bad.add(m[0]);
  }
  return [...bad];
}
