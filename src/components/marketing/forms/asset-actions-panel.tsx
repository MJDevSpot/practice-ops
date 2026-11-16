'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card, StatusBadge } from '@/components/ui';
import type { Opt } from './settings-panel';

export interface ActionView { Id: string; Name: string; Status: string }
type Add = (step: { type: string; config: Record<string, unknown> }) => Promise<{ ok: true; data: { Status?: string; Notice?: string } } | { ok: false; error: { code: string; message: string; hint?: string } }>;

const KINDS = [
  { type: 'list_add', label: 'Add to a list', needs: 'list' }, { type: 'sequence_enroll', label: 'Enrol in a sequence', needs: 'sequence' },
  { type: 'send_email', label: 'Send an email', needs: 'email' }, { type: 'notify', label: 'Notify someone', needs: 'message' },
  { type: 'create_task', label: 'Create a task', needs: 'title' }, { type: 'webhook', label: 'Call a web address', needs: 'url' },
] as const;

/** Actions attached to this form, and a small form to add one. The result says when it stayed Draft and why. */
export function AssetActionsPanel({ actions, lists, sequences, emails, canEdit, add }: {
  actions: ActionView[]; lists: Opt[]; sequences: Opt[]; emails: Opt[]; canEdit: boolean; add: Add;
}) {
  const router = useRouter();
  const act = useAct();
  const [pending, start] = useTransition();
  const [kind, setKind] = useState<(typeof KINDS)[number]['type']>('list_add');
  const [value, setValue] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const k = KINDS.find((x) => x.type === kind)!;
  const options = k.needs === 'list' ? lists : k.needs === 'sequence' ? sequences : k.needs === 'email' ? emails : null;
  const config = (): Record<string, unknown> => {
    switch (k.needs) {
      case 'list': return { listId: value };
      case 'sequence': return { sequenceId: value };
      case 'email': return { emailId: value };
      case 'message': return { message: value };
      case 'title': return { title: value };
      default: return { url: value };
    }
  };
  const submit = () => start(async () => {
    setNotice(null);
    const r = await act(add({ type: kind, config: config() }));
    if (!r) return;
    setNotice(r.Notice ?? (r.Status === 'Active' ? 'The action is active.' : null));
    setValue('');
    router.refresh();
  });
  return (
    <section aria-labelledby="assets-h" className="mb-10">
      <h2 id="assets-h" className="mb-3 text-[22px] text-ink">Actions on submit</h2>
      <Card className="p-4">
        {actions.length === 0 ? <p className="mb-3 text-[15px] text-ink-soft">No actions yet.</p> : (
          <ul className="mb-4 divide-y divide-rule">
            {actions.map((a) => <li key={a.Id} className="flex items-center justify-between py-2 text-[15px]"><span>{a.Name}</span><StatusBadge status={a.Status} /></li>)}
          </ul>
        )}
        {canEdit && (
          <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); submit(); }}>
            <div><label className="label" htmlFor="aa-kind">Action</label>
              <select id="aa-kind" className="field" value={kind} onChange={(e) => { setKind(e.target.value as typeof kind); setValue(''); }}>
                {KINDS.map((x) => <option key={x.type} value={x.type}>{x.label}</option>)}
              </select></div>
            <div className="min-w-[220px] flex-1"><label className="label" htmlFor="aa-val">{k.needs === 'url' ? 'Address' : k.needs === 'message' ? 'Message' : k.needs === 'title' ? 'Task title' : k.label.split(' ').pop()}</label>
              {options ? (
                <select id="aa-val" className="field" value={value} onChange={(e) => setValue(e.target.value)}><option value="">Choose</option>{options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select>
              ) : <input id="aa-val" className="field" value={value} onChange={(e) => setValue(e.target.value)} />}
            </div>
            <Button type="submit" variant="primary" disabled={pending || !value.trim()}>Add action</Button>
          </form>
        )}
        {notice && <p role="status" className="mt-3 text-[15px] text-ink-soft">{notice}</p>}
        <p className="mt-3 text-[13px] text-ink-soft">Actions that send email, enrol in a sequence or call a web address are saved as a draft. A person with permission to activate automations turns them on.</p>
      </Card>
    </section>
  );
}
