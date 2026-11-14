'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { Button, Card, cx, PageHeader } from '@/components/ui';
import { useToast } from '@/components/shell';
import { fmtMoney } from '@/platform/money';
import { contactChoicesAction, moveDealAction } from './actions';
import type { BoardData, BoardDeal } from './board';

export interface FieldMeta { label: string; kind: string; values?: string[] }
interface Pending { deal: BoardDeal; stageId: string; stageName: string; missing: string[] }

const CONTACT_FIELDS = ['PrimaryContactId', 'AccountId or PrimaryContactId'];

export function PipelineBoard({ board, fields }: { board: BoardData; fields: Record<string, FieldMeta> }) {
  const router = useRouter();
  const toast = useToast();
  const [busy, start] = useTransition();
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [contacts, setContacts] = useState<{ Id: string; Name: string }[] | null>(null);

  async function move(deal: BoardDeal, stageId: string, stageName: string, withValues?: Record<string, unknown>) {
    if (deal.StageId === stageId && !withValues) return;
    const r = await moveDealAction({ deal: deal.Id, stage: stageId, values: withValues });
    if (r.ok) {
      setPending(null);
      toast({ title: `Moved ${deal.Name} to ${stageName}` });
      router.refresh();
      return;
    }
    const missing = r.error.details?.missing;
    if (r.error.code === 'VALIDATION' && Array.isArray(missing) && missing.length) {
      const names = missing.map(String);
      setPending({ deal, stageId, stageName, missing: names });
      if (names.some((n) => CONTACT_FIELDS.includes(n)) && !contacts) {
        const c = await contactChoicesAction();
        setContacts(c.ok ? c.data : []);
      }
      return;
    }
    toast({ tone: 'error', title: r.error.message, body: r.error.hint });
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!pending) return;
    const out: Record<string, unknown> = {};
    for (const name of pending.missing) {
      const raw = (values[name] ?? '').trim();
      if (!raw) continue;
      if (name === 'Amount') out.Amount = Math.round(Number(raw) * 100);
      else if (CONTACT_FIELDS.includes(name)) out.PrimaryContactId = raw;
      else if (name.startsWith('Custom.')) out.Custom = { ...(out.Custom as object | undefined), [name.slice(7)]: raw };
      else out[name] = fields[name]?.kind === 'Integer' ? Number(raw) : raw;
    }
    start(async () => { await move(pending.deal, pending.stageId, pending.stageName, out); });
  }

  const labelOf = (n: string) => (CONTACT_FIELDS.includes(n) ? 'Primary contact' : n === 'Amount' ? 'Amount (dollars)' : n.startsWith('Custom.') ? n.slice(7) : fields[n]?.label ?? n);

  function input(name: string) {
    const meta = fields[name];
    const id = `miss-${name.replace(/\W/g, '-')}`;
    const set = (v: string) => setValues((p) => ({ ...p, [name]: v }));
    const val = values[name] ?? '';
    if (CONTACT_FIELDS.includes(name)) {
      return (
        <select id={id} className="field" required value={val} onChange={(e) => set(e.target.value)}>
          <option value="">{contacts ? 'Choose a contact' : 'Loading contacts'}</option>
          {(contacts ?? []).map((c) => <option key={c.Id} value={c.Id}>{c.Name}</option>)}
        </select>
      );
    }
    if (name === 'Amount') return <input id={id} className="field num" type="number" inputMode="decimal" min="0" step="0.01" required value={val} onChange={(e) => set(e.target.value)} />;
    if (meta?.kind === 'Date') return <input id={id} className="field" type="date" required value={val} onChange={(e) => set(e.target.value)} />;
    const choices = meta?.values ?? board.picklists[name];
    if (meta?.kind === 'Picklist' && choices?.length) {
      return (
        <select id={id} className="field" required value={val} onChange={(e) => set(e.target.value)}>
          <option value="">Choose</option>
          {choices.map((c) => <option key={c}>{c}</option>)}
        </select>
      );
    }
    return <input id={id} className="field" required value={val} onChange={(e) => set(e.target.value)} autoComplete="off" />;
  }

  return (
    <>
      <PageHeader title="Pipeline" lead="Drag a deal to another stage. Stages that need more information ask for it first."
        actions={board.pipelines.length > 1 ? (
          <div>
            <label className="label sr-only" htmlFor="pipeline-picker">Pipeline</label>
            <select id="pipeline-picker" className="field" value={board.pipeline?.Id} onChange={(e) => router.push(`/crm/pipeline?pipeline=${encodeURIComponent(e.target.value)}`)}>
              {board.pipelines.map((p) => <option key={p.Id} value={p.Id}>{p.Name}</option>)}
            </select>
          </div>
        ) : undefined} />

      {pending && (
        <Card className="mb-6 max-w-xl p-5" role="dialog" aria-label="More information needed">
          <h2 className="text-[19px] text-ink">To move {pending.deal.Name} to {pending.stageName}</h2>
          <p className="mb-3 text-[15px] text-ink-soft">This stage needs the following before the deal can enter it.</p>
          <form className="grid gap-3 sm:grid-cols-2" onSubmit={submit}>
            {pending.missing.map((n) => (
              <div key={n}><label className="label" htmlFor={`miss-${n.replace(/\W/g, '-')}`}>{labelOf(n)}</label>{input(n)}</div>
            ))}
            <div className="flex gap-2 sm:col-span-2">
              <Button type="submit" variant="primary" disabled={busy}>Move deal</Button>
              <Button type="button" variant="ghost" onClick={() => setPending(null)}>Cancel</Button>
            </div>
          </form>
        </Card>
      )}

      <div className="-mx-4 flex gap-3 overflow-x-auto px-4 pb-4 md:mx-0 md:px-0" aria-label={`${board.pipeline?.Name} board`}>
        {board.columns.map((col) => (
          <section key={col.stage.Id} aria-label={col.stage.Name}
            onDragOver={board.canMove ? (e) => { e.preventDefault(); setOver(col.stage.Id); } : undefined}
            onDragLeave={() => setOver((o) => (o === col.stage.Id ? null : o))}
            onDrop={board.canMove ? (e) => {
              e.preventDefault(); setOver(null);
              const deal = board.columns.flatMap((c) => c.deals).find((d) => d.Id === (dragging ?? e.dataTransfer.getData('text/plain')));
              setDragging(null);
              if (deal) start(async () => { await move(deal, col.stage.Id, col.stage.Name); });
            } : undefined}
            className={cx('flex w-72 shrink-0 flex-col rounded-xl border bg-cloud/60 transition-colors', over === col.stage.Id ? 'border-navy' : 'border-rule')}>
            <header className="border-b border-rule-soft px-3.5 py-3">
              <div className="flex items-baseline justify-between gap-2">
                <h2 className="text-[16px] font-semibold text-ink">{col.stage.Name}</h2>
                <span className="num text-[13px] text-ink-soft">{col.count}</span>
              </div>
              {col.amount != null && (
                <div className="num mt-0.5 text-[13px] text-ink-soft">
                  {fmtMoney(col.amount, true)}{col.weighted != null && <> · {fmtMoney(col.weighted, true)} weighted</>}
                </div>
              )}
            </header>
            <ul className="flex min-h-16 flex-col gap-2 p-2.5">
              {col.deals.length === 0 && <li className="px-1 py-2 text-[14px] text-ink-soft">No deals</li>}
              {col.deals.map((d) => (
                <li key={d.Id} draggable={board.canMove} onDragStart={(e) => { setDragging(d.Id); e.dataTransfer.setData('text/plain', d.Id); e.dataTransfer.effectAllowed = 'move'; }} onDragEnd={() => { setDragging(null); setOver(null); }}
                  className={cx('rounded-lg border border-rule bg-surface p-3 shadow-card', board.canMove && 'cursor-grab active:cursor-grabbing', dragging === d.Id && 'opacity-50')}>
                  <div className="font-semibold text-ink">{d.Name}</div>
                  {d.AccountName && <div className="text-[14px] text-ink-soft">{d.AccountName}</div>}
                  <div className="num mt-1 flex justify-between gap-2 text-[13px] text-ink-soft">
                    <span>{d.Amount != null ? fmtMoney(d.Amount, true) : ''}</span>
                    <span>{d.CloseDate ?? ''}</span>
                  </div>
                  {board.canMove && (
                    <>
                      <label className="sr-only" htmlFor={`mv-${d.Id}`}>Move {d.Name} to stage</label>
                      <select id={`mv-${d.Id}`} className="field mt-2 h-8 text-[13px]" value={col.stage.Id} disabled={busy}
                        onChange={(e) => { const s = board.columns.find((c) => c.stage.Id === e.target.value); if (s) start(async () => { await move(d, s.stage.Id, s.stage.Name); }); }}>
                        {board.columns.map((c) => <option key={c.stage.Id} value={c.stage.Id}>{c.stage.Name}</option>)}
                      </select>
                    </>
                  )}
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </>
  );
}
