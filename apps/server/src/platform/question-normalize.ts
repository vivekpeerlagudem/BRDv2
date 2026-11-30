/**
 * Normalises a question for KEYWORD ROUTING only (which tools and playbook to offer): lower-case, common chat
 * contractions and the typos people make when typing fast ("hows my teem doing", "how mny deals did we win lst week").
 * The model always receives the user's own words; this never changes what is stored or shown.
 */
const WORDS: Record<string, string> = {
  hows: 'how is',
  whats: 'what is',
  whos: 'who is',
  wheres: 'where is',
  teem: 'team',
  tem: 'team',
  opn: 'open',
  oppen: 'open',
  hve: 'have',
  hav: 'have',
  mny: 'many',
  manny: 'many',
  lst: 'last',
  lsat: 'last',
  wek: 'week',
  weeek: 'week',
  dels: 'deals',
  deels: 'deals',
  dela: 'deal',
  leds: 'leads',
  lead2: 'leads',
  leeds: 'leads',
  taks: 'tasks',
  tsks: 'tasks',
  pipline: 'pipeline',
  pipelin: 'pipeline',
  forcast: 'forecast',
  forcaste: 'forecast',
  propsal: 'proposal',
  proposl: 'proposal',
  stalld: 'stalled',
  staled: 'stalled',
  sals: 'sales',
  wat: 'what',
  wht: 'what',
  u: 'you',
  ur: 'your',
  r: 'are',
  pls: 'please',
  plz: 'please',
  tday: 'today',
  todya: 'today',
};

export function normalizeQuestion(question: string): string {
  return question
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/\b([a-z0-9]+)\b/g, (w) => WORDS[w] ?? w)
    .replace(/\s+/g, ' ')
    .trim();
}
