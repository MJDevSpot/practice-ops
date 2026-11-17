'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card, EmptyState, StatusBadge } from '@/components/ui';
import { text, when, type Opt, type Result, type Row } from './shared';

type FieldMap = { question: string; maps: string }[];
type SaveInput = { accountId: string; externalFormId: string; formId: string; fieldMap: FieldMap; campaignId?: string };

/** Parses "LinkedIn question = form field id" lines into the field map. */
const parseMap = (s: string): FieldMap => s.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
  const i = l.lastIndexOf('=');
  return i < 0 ? { question: l, maps: '' } : { question: l.slice(0, i).trim(), maps: l.slice(i + 1).trim() };
});
const showMap = (m: unknown) => (Array.isArray(m) ? (m as FieldMap).map((x) => `${x.question} = ${x.maps}`).join('\n') : '');

/** LinkedIn lead-gen forms mapped to Example Co forms, with the last sync, and a form to map another. */
export function LeadGenPanel({ forms, opsForms, campaigns, accounts, canEdit, save, sync }: {
  forms: Row[]; opsForms: Opt[]; campaigns: Opt[]; accounts: Opt[]; canEdit: boolean;
  save: (input: SaveInput) => Result<unknown>; sync: (id: string) => Result<unknown>;
}) {
  const router = useRouter();
  const act = useAct();
  const [pending, start] = useTransition();
  const [f, setF] = useState({ accountId: '', externalFormId: '', formId: '', campaignId: '', map: '' });
  const nameOf = (list: Opt[], id: unknown) => list.find((x) => x.id === id)?.name ?? '';
  const edit = (r: Row) => setF({ accountId: text(r.AdAccountId), externalFormId: text(r.ExternalFormId), formId: text(r.FormId), campaignId: text(r.CampaignId), map: showMap(r.FieldMap) });
  const submit = () => start(async () => {
    const r = await act(save({ accountId: f.accountId, externalFormId: f.externalFormId, formId: f.formId, fieldMap: parseMap(f.map), ...(f.campaignId ? { campaignId: f.campaignId } : {}) }), 'Lead-gen form saved');
    if (r !== null) { setF({ accountId: '', externalFormId: '', formId: '', campaignId: '', map: '' }); router.refresh(); }
  });
  return (
    <>
      {canEdit && (
        <Card className="mb-4 p-4">
          <form className="grid gap-3 md:grid-cols-2" onSubmit={(e) => { e.preventDefault(); submit(); }}>
            <div><label className="label" htmlFor="lg-acct">LinkedIn ad account</label>
              <select id="lg-acct" className="field" value={f.accountId} onChange={(e) => setF({ ...f, accountId: e.target.value })}><option value="">Choose</option>{accounts.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></div>
            <div><label className="label" htmlFor="lg-ext">LinkedIn form id</label><input id="lg-ext" className="field" maxLength={200} value={f.externalFormId} onChange={(e) => setF({ ...f, externalFormId: e.target.value })} /></div>
            <div><label className="label" htmlFor="lg-form">Example Co form</label>
              <select id="lg-form" className="field" value={f.formId} onChange={(e) => setF({ ...f, formId: e.target.value })}><option value="">Choose</option>{opsForms.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></div>
            <div><label className="label" htmlFor="lg-camp">Campaign</label>
              <select id="lg-camp" className="field" value={f.campaignId} onChange={(e) => setF({ ...f, campaignId: e.target.value })}><option value="">None</option>{campaigns.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></div>
            <div className="md:col-span-2"><label className="label" htmlFor="lg-map">Field map, one per line: LinkedIn question = Example Co form field id</label>
              <textarea id="lg-map" className="field h-28 py-2" value={f.map} onChange={(e) => setF({ ...f, map: e.target.value })} placeholder="Work Email = email" /></div>
            <div><Button type="submit" variant="primary" disabled={pending || !f.accountId || !f.externalFormId.trim() || !f.formId}>Save mapping</Button></div>
          </form>
        </Card>
      )}
      <Card className="overflow-x-auto">
        {forms.length === 0 ? <EmptyState title="No lead-gen forms mapped">Map a LinkedIn lead form to a Example Co form to bring its leads in every 30 minutes.</EmptyState> : (
          <table className="w-full">
            <thead><tr><th className="th">LinkedIn form</th><th className="th">Example Co form</th><th className="th">Campaign</th><th className="th">Status</th><th className="th">Last sync</th><th className="th"><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {forms.map((r) => (
                <tr key={text(r.Id)} className="row">
                  <td className="td">{text(r.ExternalFormId)}</td>
                  <td className="td">{nameOf(opsForms, r.FormId) || text(r.FormId)}</td>
                  <td className="td">{nameOf(campaigns, r.CampaignId)}</td>
                  <td className="td"><StatusBadge status={text(r.Status)} /></td>
                  <td className="td num">{when(r.LastSyncAt)}</td>
                  <td className="td text-right">
                    {canEdit && <div className="flex justify-end gap-2">
                      <Button size="sm" aria-label={`Edit mapping for LinkedIn form ${text(r.ExternalFormId)}`} onClick={() => edit(r)}>Edit</Button>
                      <Button size="sm" aria-label={`Sync LinkedIn form ${text(r.ExternalFormId)} now`} disabled={pending} onClick={() => start(async () => { await act(sync(text(r.Id)), 'Sync finished'); router.refresh(); })}>Sync now</Button>
                    </div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </>
  );
}
