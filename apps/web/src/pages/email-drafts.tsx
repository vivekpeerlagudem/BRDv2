import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, Mail, Sparkles } from 'lucide-react';
import { useEffect, useState } from 'react';
import { dateTime, get, patch, post } from '../lib/api.ts';
import { Badge, Button, ConfirmButton, Field, Input, Query, Textarea, useAction, useToast } from '../lib/ui.tsx';

export type DraftRecordType = 'deal' | 'lead' | 'contact' | 'company';
interface Draft {
  id: string;
  subject: string;
  body: string;
  toName: string | null;
  toEmail: string | null;
  template: string;
  source: 'ai' | 'user';
  createdAt: string;
  updatedAt: string;
  rowVersion: number;
}
const TEMPLATE: Record<string, string> = {
  follow_up: 'Follow-up',
  proposal_reminder: 'Proposal reminder',
  meeting_recap: 'Meeting recap',
  intro: 'Introduction',
  custom: 'E-mail',
};

/** "Open in Outlook": the user's own mail program, with the recipient, subject and body filled in. Nothing is sent. */
export const mailtoHref = (d: { toEmail: string | null; subject: string; body: string }) =>
  `mailto:${encodeURIComponent(d.toEmail ?? '')}?subject=${encodeURIComponent(d.subject)}&body=${encodeURIComponent(d.body)}`;

/**
 * E-mail drafts saved on a record — by the user or by the Copilot ("Draft (AI)"). Each one can be edited and saved,
 * copied, or opened in Outlook (or the default mail program). The CRM itself never sends an e-mail.
 */
export function EmailDrafts({ type, id, canWrite = true }: { type: DraftRecordType; id: string; canWrite?: boolean }) {
  const qc = useQueryClient();
  const drafts = useQuery({ queryKey: ['message-drafts', type, id], queryFn: () => get<Draft[]>(`/message-drafts?relatedType=${type}&relatedId=${id}`) });
  const [open, setOpen] = useState<string | null>(null);
  const create = useAction(
    () => post<Draft>('/message-drafts', { relatedType: type, relatedId: id, subject: 'New e-mail', body: 'Hi,\n\n', template: 'custom' }),
    {
      success: 'Draft created',
      onDone: (d) => {
        setOpen(d.id);
        void qc.invalidateQueries();
      },
    },
  );
  // The newest draft opens by itself (e.g. the one the Copilot just wrote).
  useEffect(() => {
    if (open === null && drafts.data?.[0]) setOpen(drafts.data[0].id);
  }, [drafts.data, open]);
  return (
    <section aria-label="E-mail drafts" className="space-y-3">
      <Query q={drafts} rows={2}>
        {(rows) =>
          rows.length === 0 ? (
            <p className="text-sm text-muted">No e-mail drafts. Ask the Copilot to "write a follow-up e-mail", or start one here.</p>
          ) : (
            <ul className="space-y-2">
              {rows.map((d) =>
                open === d.id ? (
                  <li key={d.id}>
                    <DraftEditor draft={d} canWrite={canWrite} onClose={() => setOpen('')} />
                  </li>
                ) : (
                  <li key={d.id}>
                    <button
                      type="button"
                      onClick={() => setOpen(d.id)}
                      className="flex w-full items-center gap-2 rounded-md border border-line px-3 py-2 text-left text-sm hover:bg-surface"
                    >
                      <Mail aria-hidden className="size-4 shrink-0 text-muted" />
                      <span className="min-w-0 flex-1 truncate text-ink">{d.subject}</span>
                      {d.source === 'ai' && <Badge tone="info">Draft (AI)</Badge>}
                      <span className="text-xs text-muted">{d.toName ?? d.toEmail ?? 'no recipient'}</span>
                    </button>
                  </li>
                ),
              )}
            </ul>
          )
        }
      </Query>
      {canWrite && (
        <Button variant="secondary" disabled={create.busy} onClick={() => create.run(undefined)}>
          New e-mail draft
        </Button>
      )}
    </section>
  );
}

function DraftEditor({ draft, canWrite, onClose }: { draft: Draft; canWrite: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [v, setV] = useState({ subject: draft.subject, body: draft.body, toName: draft.toName ?? '', toEmail: draft.toEmail ?? '' });
  const dirty = v.subject !== draft.subject || v.body !== draft.body || v.toName !== (draft.toName ?? '') || v.toEmail !== (draft.toEmail ?? '');
  const save = useAction(
    () =>
      patch(`/message-drafts/${draft.id}`, {
        subject: v.subject,
        body: v.body,
        toName: v.toName || null,
        toEmail: v.toEmail || null,
        rowVersion: draft.rowVersion,
      }),
    { success: 'Draft saved', onDone: () => void qc.invalidateQueries() },
  );
  const discard = useAction(() => post(`/message-drafts/${draft.id}/discard`), { success: 'Draft discarded', onDone: () => void qc.invalidateQueries() });
  const copy = async () => {
    await navigator.clipboard.writeText(`Subject: ${v.subject}\n\n${v.body}`);
    toast('Copied to the clipboard');
  };
  return (
    <div className="space-y-3 rounded-md border border-line bg-white p-3">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
        <Badge tone="neutral">{TEMPLATE[draft.template] ?? 'E-mail'}</Badge>
        {draft.source === 'ai' && (
          <Badge tone="info">
            <Sparkles aria-hidden className="mr-1 inline size-3" />
            Draft (AI)
          </Badge>
        )}
        <span>Saved {dateTime(draft.updatedAt)} · not sent</span>
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        <Field label="To (name)">
          <Input value={v.toName} disabled={!canWrite} onChange={(e) => setV({ ...v, toName: e.target.value })} />
        </Field>
        <Field label="To (e-mail)">
          <Input type="email" value={v.toEmail} disabled={!canWrite} onChange={(e) => setV({ ...v, toEmail: e.target.value })} />
        </Field>
      </div>
      <Field label="Subject">
        <Input value={v.subject} maxLength={200} disabled={!canWrite} onChange={(e) => setV({ ...v, subject: e.target.value })} />
      </Field>
      <Field label="Message">
        <Textarea rows={9} value={v.body} maxLength={20000} disabled={!canWrite} onChange={(e) => setV({ ...v, body: e.target.value })} />
      </Field>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button variant="secondary" onClick={onClose}>
          Close
        </Button>
        {canWrite && (
          <ConfirmButton
            variant="secondary"
            label="Discard"
            confirm="Discard this draft? It is removed from the record."
            onConfirm={() => discard.run(undefined)}
          />
        )}
        <Button variant="secondary" onClick={() => void copy()}>
          <Copy aria-hidden className="mr-1 inline size-4" />
          Copy
        </Button>
        <a
          href={mailtoHref(v)}
          className="inline-flex items-center rounded-md border border-line bg-white px-3 py-1.5 text-sm font-medium text-ink hover:bg-surface"
        >
          <Mail aria-hidden className="mr-1 size-4" />
          Open in Outlook
        </a>
        {canWrite && (
          <Button disabled={!dirty || save.busy} onClick={() => save.run(undefined)}>
            Save draft
          </Button>
        )}
      </div>
    </div>
  );
}
