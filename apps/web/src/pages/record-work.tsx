import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Circle } from 'lucide-react';
import { useState } from 'react';
import { dateTime, get, post } from '../lib/api.ts';
import { Button, Field, formValues, Input, Query, Textarea, useAction } from '../lib/ui.tsx';
import { Timeline } from './crm.tsx';
import { EmailDrafts } from './email-drafts.tsx';

export type WorkRecordType = 'deal' | 'company' | 'contact' | 'lead';
interface TaskRow {
  id: string;
  title: string;
  status: 'open' | 'completed' | 'cancelled';
  dueAt: string;
  source?: string | null;
}

/**
 * Tasks, a quick note and the timeline of one record — the same building block on a lead as on a deal, so a lead is
 * a full record (Copilot tasks and notes on a lead show up here too).
 */
export function RecordWork({ type, id, canWrite = true }: { type: WorkRecordType; id: string; canWrite?: boolean }) {
  const qc = useQueryClient();
  const [tab, setTab] = useState<'tasks' | 'note' | 'email' | 'timeline'>('tasks');
  const tasks = useQuery({ queryKey: ['tasks', type, id], queryFn: () => get<TaskRow[]>(`/tasks?relatedType=${type}&relatedId=${id}`) });
  const refresh = () => void qc.invalidateQueries();
  const addTask = useAction(
    (v: Record<string, string | undefined>) =>
      post('/tasks', { title: v.title, relatedType: type, relatedId: id, dueAt: new Date(v.dueAt || Date.now()).toISOString() }),
    { success: 'Task created', onDone: refresh },
  );
  const complete = useAction((taskId: string) => post(`/tasks/${taskId}/complete`), { success: 'Task completed', onDone: refresh });
  const addNote = useAction((v: Record<string, string | undefined>) => post('/notes', { body: v.body, relatedType: type, relatedId: id }), {
    success: 'Note added',
    onDone: refresh,
  });
  const tabs = [
    ['tasks', 'Tasks'],
    ['note', 'Add a note'],
    ['email', 'E-mail drafts'],
    ['timeline', 'Timeline'],
  ] as const;
  return (
    <section aria-label="Tasks, notes and history" className="space-y-3">
      <div role="tablist" className="flex gap-1 border-b border-line">
        {tabs.map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            onClick={() => setTab(key)}
            className={`-mb-px border-b-2 px-3 py-1.5 text-[13px] font-medium ${tab === key ? 'border-brand text-ink' : 'border-transparent text-muted hover:text-ink'}`}
          >
            {label}
          </button>
        ))}
      </div>
      {tab === 'tasks' && (
        <div className="space-y-3">
          <Query q={tasks} rows={2}>
            {(rows) =>
              rows.length === 0 ? (
                <p className="text-sm text-muted">No tasks yet.</p>
              ) : (
                <ul className="divide-y divide-line rounded-md border border-line">
                  {rows.map((t) => (
                    <li key={t.id} className="flex items-center gap-2 px-3 py-2 text-sm">
                      {t.status === 'open' && canWrite ? (
                        <button
                          type="button"
                          aria-label={`Complete task ${t.title}`}
                          onClick={() => complete.run(t.id)}
                          className="text-muted hover:text-brand"
                        >
                          <Circle className="size-4" />
                        </button>
                      ) : (
                        <CheckCircle2 aria-hidden className={`size-4 ${t.status === 'completed' ? 'text-green-600' : 'text-muted'}`} />
                      )}
                      <span className={`flex-1 ${t.status === 'open' ? 'text-ink' : 'text-muted line-through'}`}>{t.title}</span>
                      {t.source === 'copilot' && <span className="rounded bg-brand-soft px-1.5 text-xs text-brand-dark">Copilot</span>}
                      <time className="text-xs text-muted" dateTime={t.dueAt}>
                        {dateTime(t.dueAt)}
                      </time>
                    </li>
                  ))}
                </ul>
              )
            }
          </Query>
          {canWrite && (
            <form
              className="grid grid-cols-[1fr_auto_auto] items-end gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                addTask.run(formValues(e));
                e.currentTarget.reset();
              }}
            >
              <Field label="New task">
                <Input name="title" required minLength={1} maxLength={200} placeholder="Call to confirm the next step" />
              </Field>
              <Field label="Due">
                <Input name="dueAt" type="date" required />
              </Field>
              <Button type="submit" disabled={addTask.busy}>
                Add task
              </Button>
            </form>
          )}
        </div>
      )}
      {tab === 'note' &&
        (canWrite ? (
          <form
            className="space-y-2"
            onSubmit={(e) => {
              e.preventDefault();
              addNote.run(formValues(e));
              e.currentTarget.reset();
            }}
          >
            <Field label="Note">
              <Textarea name="body" required rows={3} maxLength={20000} />
            </Field>
            <div className="flex justify-end">
              <Button type="submit" disabled={addNote.busy}>
                Save note
              </Button>
            </div>
          </form>
        ) : (
          <p className="text-sm text-muted">You can view this record but not change it.</p>
        ))}
      {tab === 'email' && <EmailDrafts type={type} id={id} canWrite={canWrite} />}
      {tab === 'timeline' && <Timeline type={type} id={id} />}
    </section>
  );
}
