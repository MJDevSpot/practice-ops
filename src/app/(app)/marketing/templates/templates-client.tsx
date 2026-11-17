'use client';

import { useRouter } from 'next/navigation';
import { useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card } from '@/components/ui';
import { deleteSectionAction, useTemplateAction as createFromTemplateAction } from './actions';

export interface TemplateRow { Id: string; Name: string; Subject: string | null; Kind: string }
export interface SectionRow { Id: string; Name: string; Category: string | null; Blocks: number }

/** Gallery of email templates; "Use template" creates an email and opens the editor. */
export function TemplatesList({ templates, canEdit }: { templates: TemplateRow[]; canEdit: boolean }) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {templates.map((t) => (
        <li key={t.Id}>
          <Card className="flex h-full flex-col gap-2 p-4">
            <h3 className="font-semibold">{t.Name}</h3>
            <p className="text-[14px] text-ink-soft">{t.Subject || 'No subject'} · {t.Kind}</p>
            <div className="mt-auto pt-2">
              <Button variant="primary" size="sm" aria-label={`Use template ${t.Name}`} disabled={!canEdit || pending} title={canEdit ? undefined : 'Needs the marketing.edit permission'}
                onClick={() => start(async () => { const r = await act(createFromTemplateAction(t.Id)); if (r) router.push(`/marketing/emails/${r.id}`); })}>Use template</Button>
            </div>
          </Card>
        </li>
      ))}
    </ul>
  );
}

/** Saved sections: list and delete. Sections and templates are made from the editor. */
export function SectionsList({ sections, canEdit }: { sections: SectionRow[]; canEdit: boolean }) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <div className="space-y-4">
      {sections.length === 0 ? <p className="text-[14px] text-ink-soft">No saved sections yet.</p> : (
        <Card className="overflow-x-auto">
          <table className="w-full text-left">
            <thead><tr><th className="th">Name</th><th className="th">Category</th><th className="th">Blocks</th><th className="th"><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {sections.map((s) => (
                <tr key={s.Id} className="row">
                  <td className="td font-semibold">{s.Name}</td><td className="td text-ink-soft">{s.Category ?? 'None'}</td><td className="td num">{s.Blocks}</td>
                  <td className="td text-right">
                    <Button variant="danger" size="sm" aria-label={`Delete section ${s.Name}`} disabled={!canEdit || pending}
                      onClick={() => start(async () => { if (window.confirm(`Delete the section "${s.Name}"? Emails that already use it keep their copy.`) && await act(deleteSectionAction(s.Id), 'Section deleted')) router.refresh(); })}>Delete</Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      {canEdit && <p className="text-[14px] text-ink-soft">To save a section, open an email, select a block and choose Save selection as section. To save a template, choose Save as template in the editor.</p>}
    </div>
  );
}
