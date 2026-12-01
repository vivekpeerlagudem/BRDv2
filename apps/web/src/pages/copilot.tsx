/**
 * Kensium Copilot side panel — available on every page, opened from the rail next to the notification bell.
 * It sends the record that is open on screen as context, streams the answer (SSE) and shows, as the agent works:
 *  - the steps it is taking ("Finding the deal… Moving it to Proposal sent… Done");
 *  - a result card for every action (done and checked in the CRM / waiting for your OK / draft saved), with Open,
 *    Undo, Approve and Reject;
 *  - "Which one do you mean?" / "Did you mean …?" buttons when a name matched several records or none;
 *  - a checklist with an action per item ("prepare me for tomorrow");
 *  - 1–3 one-click next actions.
 * Links come only from server-resolved records: the model's text is shown as plain text, never as HTML or links.
 */
import { useQueryClient } from '@tanstack/react-query';
import { Link, useRouter, useRouterState } from '@tanstack/react-router';
import { ArrowRight, Bot, Check, CircleAlert, ListChecks, LoaderCircle, Plus, SendHorizontal, X } from 'lucide-react';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { post } from '../lib/api.ts';
import { postStream, type StreamEvent } from '../lib/sse.ts';
import { Button } from '../lib/ui.tsx';
import { ActionCard, type CopilotAction } from './copilot-actions.tsx';

type RefType = 'deal' | 'lead' | 'company' | 'contact' | 'proposal' | 'task' | 'user' | 'assignment' | 'action' | 'team';
interface Source {
  alias: string;
  type: RefType;
  id: string;
  label: string;
}
interface NextAction {
  label: string;
  prompt?: string;
  href?: string;
}
interface Choices {
  kind: 'ambiguous' | 'not_found';
  query: string;
  options: { ref: string; type: string; name: string; detail: string | null }[];
}
interface ChecklistItem {
  text: string;
  ref: string | null;
  actions: NextAction[];
}
interface Turn {
  id: string;
  question: string;
  answer: string;
  /** The steps shown while the Copilot works (status lines, in order). */
  steps: string[];
  tools: { key: number; name: string; done: boolean; ok?: boolean }[];
  sources: Source[];
  actions: CopilotAction[];
  flags: string[];
  /** Figures the server could not match to CRM data (shown in the warning line, not in the answer). */
  unverified?: string[];
  choices: Choices | null;
  suggestions: NextAction[];
  checklist: ChecklistItem[] | null;
  error: string | null;
  done: boolean;
}
type Context = { type: 'deal' | 'company' | 'contact' | 'proposal' | 'lead'; id: string } | null;

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** The record open on screen, from the URL — the server checks again that the user may see it. */
export function contextFromPath(pathname: string, search = ''): Context {
  const m = new RegExp(`^/(deals|companies|contacts|proposals|leads)/(${UUID})`, 'i').exec(pathname);
  if (m) {
    const type = ({ deals: 'deal', companies: 'company', contacts: 'contact', proposals: 'proposal', leads: 'lead' } as const)[m[1]?.toLowerCase() as 'deals'];
    return { type, id: m[2] as string };
  }
  // A lead open in the leads page's dialog (/leads?lead=<id>).
  const lead = new RegExp(`[?&]lead=(${UUID})`, 'i').exec(search);
  return pathname === '/leads' && lead ? { type: 'lead', id: lead[1] as string } : null;
}
/** Where a source chip leads. Only record types with a page get a link. */
export function sourcePath(s: { type: RefType; id: string }): string | null {
  const base: Partial<Record<RefType, string>> = { deal: '/deals/', company: '/companies/', contact: '/contacts/', proposal: '/proposals/' };
  if (base[s.type]) return `${base[s.type]}${s.id}`;
  if (s.type === 'lead') return `/leads?lead=${s.id}`;
  if (s.type === 'task') return '/tasks';
  return null;
}
/**
 * Replaces record aliases ([D3]) with the record's name; unknown aliases are dropped. When the answer already wrote the
 * name right before the alias ("Stark ERP [D3]"), the alias is just removed so the name is not shown twice.
 */
export function readable(answer: string, sources: Source[]): string {
  return answer.replace(/\s?\[([A-Z]\d{1,4})\]/g, (whole: string, a: string, offset: number) => {
    const label = sources.find((s) => s.alias === a)?.label;
    if (!label) return '';
    const before = answer.slice(Math.max(0, offset - label.length - 2), offset).toLowerCase();
    if (before.includes(label.toLowerCase())) return '';
    return whole.startsWith(' ') ? ` ${label}` : label;
  });
}
/** A choice button asks the same question again with the chosen record's full name in place of what was typed. */
export function choicePrompt(question: string, query: string, name: string): string {
  const at = query ? question.toLowerCase().indexOf(query.toLowerCase()) : -1;
  return at >= 0 ? `${question.slice(0, at)}${name}${question.slice(at + query.length)}` : `${question} (I mean ${name})`;
}
const FLAG_TEXT: Record<string, string> = {
  outside_text_looked_like_instructions: 'Some text in these records was written like an instruction. The Copilot treated it as information only.',
  links_or_images_removed: 'Links or images were removed from the answer.',
  unverified_figures: 'Some figures could not be checked against CRM data.',
  ai_summary_unavailable: 'The AI could not finish, so these are the CRM facts the Copilot looked up, without an AI summary.',
};
const chipClass =
  'inline-flex min-h-[28px] items-center gap-1 rounded-full border border-line bg-white px-2.5 py-1 text-xs font-medium text-ink hover:border-brand hover:text-brand focus-visible:outline-2 focus-visible:outline-brand cursor-pointer';

export function CopilotPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const searchStr = useRouterState({ select: (s) => s.location.searchStr ?? '' });
  const context = contextFromPath(pathname, searchStr);
  const router = useRouter();
  const qc = useQueryClient();
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (open) input.current?.focus();
  }, [open]);
  useEffect(() => {
    list.current?.scrollTo({ top: list.current.scrollHeight });
  });

  const update = (id: string, fn: (t: Turn) => Turn) => setTurns((all) => all.map((t) => (t.id === id ? fn(t) : t)));
  const onEvent = (id: string) => (e: StreamEvent) => {
    if (e.event === 'status')
      update(id, (t) => (t.steps.at(-1) === e.data.text || e.data.text === 'Thinking…' ? t : { ...t, steps: [...t.steps, e.data.text] }));
    else if (e.event === 'delta') update(id, (t) => ({ ...t, answer: t.answer + e.data.text }));
    else if (e.event === 'reset') update(id, (t) => ({ ...t, answer: '' }));
    else if (e.event === 'tool')
      update(id, (t) => {
        if (e.data.status === 'started') return { ...t, tools: [...t.tools, { key: t.tools.length, name: e.data.name, done: false }] };
        const i = t.tools.findIndex((x) => x.name === e.data.name && !x.done);
        return i < 0 ? t : { ...t, tools: t.tools.map((x, j) => (j === i ? { ...x, done: true, ok: e.data.ok } : x)) };
      });
    else if (e.event === 'action') update(id, (t) => ({ ...t, actions: [...t.actions, e.data] }));
    else if (e.event === 'choices') update(id, (t) => ({ ...t, choices: e.data }));
    else if (e.event === 'error') update(id, (t) => ({ ...t, error: e.data.message }));
    else if (e.event === 'done')
      update(id, (t) => ({
        ...t,
        answer: e.data.answer,
        sources: e.data.sources ?? [],
        flags: e.data.flags ?? [],
        unverified: e.data.unverified ?? [],
        choices: e.data.choices ?? t.choices,
        suggestions: e.data.suggestions ?? [],
        checklist: e.data.checklist ?? null,
        done: true,
      }));
  };

  async function ask(message: string) {
    if (!message || busy) return;
    setBusy(true);
    const id = crypto.randomUUID();
    setTurns((all) => [
      ...all,
      {
        id,
        question: message,
        answer: '',
        steps: [],
        tools: [],
        sources: [],
        actions: [],
        flags: [],
        choices: null,
        suggestions: [],
        checklist: null,
        error: null,
        done: false,
      },
    ]);
    abort.current = new AbortController();
    let changed = false;
    try {
      let cid = conversationId;
      if (!cid) {
        cid = (await post<{ id: string }>('/copilot/conversations', context ? { context } : {})).id;
        setConversationId(cid);
      }
      await postStream(
        `/api/v1/copilot/conversations/${cid}/turns`,
        { message, context },
        (e) => {
          if (e.event === 'action') changed = true;
          onEvent(id)(e);
        },
        abort.current.signal,
      );
      // Changes the Copilot made show up everywhere at once: the board, the record, the timeline, the pending cards.
      void qc.invalidateQueries(changed ? undefined : { queryKey: ['copilot-actions'] });
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError'))
        update(id, (t) => ({ ...t, error: error instanceof Error ? error.message : 'Something went wrong.' }));
    } finally {
      update(id, (t) => ({ ...t, done: true }));
      setBusy(false);
      abort.current = null;
    }
  }
  function send(e?: FormEvent) {
    e?.preventDefault();
    const message = draft.trim();
    if (!message || busy) return;
    setDraft('');
    void ask(message);
  }
  function run(a: NextAction) {
    if (a.prompt) void ask(a.prompt);
    else if (a.href) router.history.push(a.href);
  }
  function newChat() {
    abort.current?.abort();
    setConversationId(null);
    setTurns([]);
  }

  if (!open) return null;
  return (
    <aside
      aria-label="Copilot"
      className="fixed inset-y-0 right-0 z-40 flex w-full flex-col border-l border-line bg-white shadow-pop sm:w-[420px]"
      data-testid="copilot-panel"
    >
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-line px-3">
        <Bot className="size-4 text-brand" aria-hidden />
        <h2 className="flex-1 text-sm font-semibold">Copilot</h2>
        <Button variant="ghost" className="h-7 px-2" onClick={newChat} aria-label="New conversation" title="New conversation">
          <Plus className="size-4" aria-hidden />
        </Button>
        <Button variant="ghost" className="h-7 px-2" onClick={onClose} aria-label="Close Copilot" title="Close">
          <X className="size-4" aria-hidden />
        </Button>
      </header>

      <div ref={list} className="flex-1 space-y-5 overflow-y-auto px-4 py-4">
        {!turns.length && (
          <div className="space-y-3 pt-6 text-center text-[13px] text-muted">
            <p className="font-medium text-ink">Ask, or tell the Copilot what to do.</p>
            <p>It works inside the CRM as you: it moves deals, writes e-mail and proposal drafts, creates tasks, and shows you what it did.</p>
            <div className="flex flex-wrap justify-center gap-1.5 pt-1">
              {['Prepare me for tomorrow', 'Which deals are at risk?', 'Who should I call first?'].map((p) => (
                <button key={p} type="button" className={chipClass} onClick={() => void ask(p)}>
                  {p}
                </button>
              ))}
            </div>
          </div>
        )}
        {turns.map((t) => (
          <div key={t.id} className="space-y-2">
            <p className="ml-8 rounded-lg bg-brand-soft px-3 py-2 text-sm text-ink">{t.question}</p>

            {(t.steps.length > 0 || !t.done) && (
              <ol className="space-y-0.5 text-xs text-muted" aria-label="Steps" data-testid="copilot-steps">
                {(t.steps.length ? t.steps : ['Thinking…']).map((s, i, all) => {
                  const current = !t.done && i === all.length - 1;
                  return (
                    // biome-ignore lint/suspicious/noArrayIndexKey: steps only ever grow at the end; the same text can repeat
                    <li key={`${i}-${s}`} className="flex items-center gap-1.5" {...(current ? { role: 'status', 'aria-atomic': true } : {})}>
                      {current ? (
                        <LoaderCircle className="size-3 animate-spin" aria-hidden />
                      ) : (
                        <Check className={`size-3 ${s === 'Done' ? 'text-ok' : 'text-muted'}`} aria-hidden />
                      )}
                      {s}
                    </li>
                  );
                })}
              </ol>
            )}
            {t.tools.length > 0 && (
              <details className="text-xs text-muted" data-testid="copilot-tools">
                <summary className="cursor-pointer select-none">CRM tools used ({t.tools.length})</summary>
                <ul className="mt-1 space-y-0.5 pl-3">
                  {t.tools.map((x) => (
                    <li key={x.key}>
                      {x.name.replaceAll('_', ' ')}
                      {x.done && x.ok === false ? ' (not done)' : ''}
                    </li>
                  ))}
                </ul>
              </details>
            )}

            {t.answer && (
              <p className="whitespace-pre-wrap text-sm leading-relaxed text-ink" data-testid="copilot-answer">
                {t.done ? readable(t.answer, t.sources) : t.answer}
              </p>
            )}
            {/* Only flags with a readable text are shown; internal markers (e.g. refused_by_rule) are not. */}
            {t.flags
              .filter((f) => FLAG_TEXT[f])
              .map((f) => (
                <p key={f} className="flex items-start gap-1.5 text-xs text-warn">
                  <CircleAlert className="mt-0.5 size-3 shrink-0" aria-hidden />
                  {f === 'unverified_figures' && t.unverified?.length
                    ? `${(FLAG_TEXT[f] as string).replace(/\.$/, '')}: ${t.unverified.join(', ')}.`
                    : FLAG_TEXT[f]}
                </p>
              ))}

            {t.actions.map((a) => (
              <ActionCard key={a.id} action={a} onOpen={(href) => router.history.push(href)} />
            ))}

            {t.done && t.choices && t.choices.options.length > 0 && (
              <fieldset className="rounded-lg border border-line px-3 py-2" data-testid="copilot-choices">
                <legend className="px-1 text-xs font-medium text-ink">{t.choices.kind === 'ambiguous' ? 'Which one do you mean?' : 'Did you mean…'}</legend>
                <div className="flex flex-col gap-1.5">
                  {t.choices.options.map((o) => (
                    <button
                      key={o.ref}
                      type="button"
                      disabled={busy}
                      onClick={() => void ask(choicePrompt(t.question, t.choices?.query ?? '', o.name))}
                      className="flex min-h-[32px] items-center justify-between gap-2 rounded-md border border-line px-2.5 py-1.5 text-left text-sm hover:border-brand focus-visible:outline-2 focus-visible:outline-brand disabled:opacity-50"
                    >
                      <span className="min-w-0">
                        <span className="block truncate text-ink">{o.name}</span>
                        {o.detail && <span className="block truncate text-xs text-muted">{o.detail}</span>}
                      </span>
                      <ArrowRight className="size-3.5 shrink-0 text-muted" aria-hidden />
                    </button>
                  ))}
                </div>
              </fieldset>
            )}

            {t.done && t.checklist && t.checklist.length > 0 && (
              <ul className="divide-y divide-line rounded-lg border border-line" aria-label="Checklist" data-testid="copilot-checklist">
                {t.checklist.map((item, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: a finished checklist never reorders
                  <li key={`${i}-${item.text}`} className="space-y-1.5 px-3 py-2">
                    <p className="flex items-start gap-1.5 text-sm text-ink">
                      <ListChecks className="mt-0.5 size-3.5 shrink-0 text-muted" aria-hidden />
                      {item.text}
                    </p>
                    <div className="flex flex-wrap gap-1.5 pl-5">
                      {item.actions.map((a) => (
                        <button key={a.label} type="button" className={chipClass} disabled={busy && Boolean(a.prompt)} onClick={() => run(a)}>
                          {a.label}
                        </button>
                      ))}
                    </div>
                  </li>
                ))}
              </ul>
            )}

            {t.sources.length > 0 && (
              <div className="flex flex-wrap gap-1.5" data-testid="copilot-sources">
                {t.sources.map((s) => {
                  const to = sourcePath(s);
                  const chip = 'inline-flex max-w-[180px] items-center gap-1 truncate rounded-full border border-line px-2 py-0.5 text-xs text-muted';
                  return to && !to.includes('?') ? (
                    <Link key={s.alias} to={to} className={`${chip} hover:border-brand hover:text-brand`}>
                      <span className="truncate">{s.label}</span>
                    </Link>
                  ) : to ? (
                    <button key={s.alias} type="button" onClick={() => router.history.push(to)} className={`${chip} hover:border-brand hover:text-brand`}>
                      <span className="truncate">{s.label}</span>
                    </button>
                  ) : (
                    <span key={s.alias} className={chip}>
                      {s.label}
                    </span>
                  );
                })}
              </div>
            )}

            {t.done && t.suggestions.length > 0 && (
              <nav aria-label="Next actions" className="flex flex-wrap gap-1.5" data-testid="copilot-next">
                {t.suggestions.map((a) => (
                  <button key={a.label} type="button" className={chipClass} disabled={busy && Boolean(a.prompt)} onClick={() => run(a)}>
                    {a.label}
                    {a.href && <ArrowRight className="size-3" aria-hidden />}
                  </button>
                ))}
              </nav>
            )}
            {t.error && (
              <p role="alert" className="rounded border border-red-200 bg-red-50 px-3 py-2 text-xs text-danger">
                {t.error}
              </p>
            )}
          </div>
        ))}
      </div>

      <form onSubmit={send} className="shrink-0 border-t border-line p-3">
        {context && <p className="mb-1.5 text-xs text-muted">Using the {context.type} open on this page as context ("this").</p>}
        <div className="flex items-end gap-2">
          <textarea
            ref={input}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                send(e as unknown as FormEvent);
              }
            }}
            rows={2}
            maxLength={4000}
            placeholder="Ask, or say what to do: move pym to proposal, follow up on Wakanda…"
            aria-label="Message to the Copilot"
            className="min-h-[2.5rem] flex-1 resize-none rounded border border-line-strong px-2.5 py-1.5 text-sm outline-none focus:border-brand"
          />
          <Button type="submit" disabled={busy || !draft.trim()} aria-label="Send" className="h-9 px-3">
            {busy ? <LoaderCircle className="size-4 animate-spin" aria-hidden /> : <SendHorizontal className="size-4" aria-hidden />}
          </Button>
        </div>
      </form>
    </aside>
  );
}
