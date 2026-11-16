'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card } from '@/components/ui';
import { deleteSectionAction, saveAsTemplateAction, saveSectionAction, useTemplateAction as createFromTemplateAction } from './actions';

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
              <Button variant="primary" size="sm" disabled={!canEdit || pending} title={canEdit ? undefined : 'Needs the marketing.edit permission'}
                onClick={() => start(async () => { const r = await act(createFromTemplateAction(t.Id)); if (r) router.push(`/marketing/emails/${r.id}`); })}>Use template</Button>
            </div>
          </Card>
        </li>
      ))}
    </ul>
  );
}

/** Saved sections: list, create from a JSON `{ root, blocks }` or an exported selection, delete. Also hosts "Save as template". */
export function SectionsList({ sections, canEdit }: { sections: SectionRow[]; canEdit: boolean }) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [name, setName] = useState('');
  const [json, setJson] = useState('');
  const [emailId, setEmailId] = useState('');
  const [tplName, setTplName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const create = () => {
    let blocks: unknown;
    try { blocks = JSON.parse(json); } catch { setError('The blocks are not valid JSON. Paste the { root, blocks } copied from the editor.'); return; }
    setError(null);
    start(async () => { if (await act(saveSectionAction({ name, blocks }), 'Section saved')) { setName(''); setJson(''); router.refresh(); } });
  };
  return (
    <div className="space-y-4">
      {sections.length === 0 ? <p className="text-[14px] text-ink-soft">No saved sections yet.</p> : (
        <Card>
          <table className="w-full text-left">
            <thead><tr><th className="th">Name</th><th className="th">Category</th><th className="th">Blocks</th><th className="th" /></tr></thead>
            <tbody>
              {sections.map((s) => (
                <tr key={s.Id} className="row">
                  <td className="td font-semibold">{s.Name}</td><td className="td text-ink-soft">{s.Category ?? 'None'}</td><td className="td num">{s.Blocks}</td>
                  <td className="td text-right">
                    <Button variant="danger" size="sm" disabled={!canEdit || pending}
                      onClick={() => start(async () => { if (window.confirm(`Delete the section "${s.Name}"? Emails that already use it keep their copy.`) && await act(deleteSectionAction(s.Id), 'Section deleted')) router.refresh(); })}>Delete</Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      {canEdit && (
        <>
          <Card className="space-y-2 p-4">
            <h3 className="font-semibold">New saved section</h3>
            <label className="label" htmlFor="sec-name">Name</label>
            <input id="sec-name" className="field" value={name} onChange={(e) => setName(e.target.value)} />
            <label className="label" htmlFor="sec-json">Blocks (JSON with root and blocks)</label>
            <textarea id="sec-json" className="field min-h-24 font-mono text-[13px]" value={json} onChange={(e) => setJson(e.target.value)} spellCheck={false} />
            {error && <p role="alert" className="text-[13px] text-signal">{error}</p>}
            <Button variant="primary" size="sm" disabled={pending || !name.trim() || !json.trim()} onClick={create}>Save section</Button>
          </Card>
          <Card className="space-y-2 p-4">
            <h3 className="font-semibold">Save an email as a template</h3>
            <label className="label" htmlFor="tpl-email">Email id</label>
            <input id="tpl-email" className="field" value={emailId} onChange={(e) => setEmailId(e.target.value)} />
            <label className="label" htmlFor="tpl-name">Template name</label>
            <input id="tpl-name" className="field" value={tplName} onChange={(e) => setTplName(e.target.value)} />
            <Button variant="primary" size="sm" disabled={pending || !emailId.trim() || !tplName.trim()}
              onClick={() => start(async () => { if (await act(saveAsTemplateAction(emailId.trim(), tplName.trim()), 'Template saved')) { setEmailId(''); setTplName(''); router.refresh(); } })}>Save as template</Button>
          </Card>
        </>
      )}
    </div>
  );
}
