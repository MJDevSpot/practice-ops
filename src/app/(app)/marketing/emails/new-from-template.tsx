'use client';

import { LayoutTemplate } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useId, useState, useTransition } from 'react';
import { Button } from '@/components/ui';
import { newEmailFromTemplateAction } from './actions';

export interface TemplateOption { id: string; name: string; subject: string }

/** "New email from template": pick a template, name the email, and the editor opens on the copy. */
export function NewFromTemplateButton({ templates }: { templates: TemplateOption[] }) {
  const router = useRouter();
  const uid = useId();
  const [open, setOpen] = useState(false);
  const [templateId, setTemplateId] = useState(templates[0]?.id ?? '');
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  if (!open) return <Button onClick={() => setOpen(true)}><LayoutTemplate className="size-4" aria-hidden />New email from template</Button>;
  return (
    <form aria-label="New email from template" className="grid w-full gap-3 rounded-lg border border-rule bg-surface p-4 shadow-card sm:w-80"
      onSubmit={(e) => {
        e.preventDefault();
        setError(null);
        start(async () => {
          const r = await newEmailFromTemplateAction({ templateId, name });
          if (r.ok) router.push(`/marketing/emails/${r.data.id}`);
          else setError(`${r.error.message}${r.error.hint ? ` ${r.error.hint}` : ''}`);
        });
      }}>
      {templates.length === 0 ? (
        <p className="text-[14px]">No templates yet. Open an email and choose Save as template, or see <Link className="underline" href="/marketing/templates">Templates</Link>.</p>
      ) : (
        <>
          <div>
            <label className="label" htmlFor={`${uid}-t`}>Template</label>
            <select id={`${uid}-t`} className="field" value={templateId} onChange={(e) => setTemplateId(e.target.value)}>
              {templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          </div>
          <div>
            <label className="label" htmlFor={`${uid}-n`}>Name of the new email</label>
            <input id={`${uid}-n`} className="field" value={name} onChange={(e) => setName(e.target.value)} required autoFocus autoComplete="off" maxLength={120} />
          </div>
        </>
      )}
      {error && <p role="alert" className="text-[13px] text-signal">{error}</p>}
      <div className="flex gap-2">
        {templates.length > 0 && <Button type="submit" variant="primary" disabled={pending || !name.trim() || !templateId}>Create</Button>}
        <Button type="button" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
      </div>
    </form>
  );
}
