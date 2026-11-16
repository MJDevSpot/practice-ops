'use client';

import { ArrowRight, Mail, NotebookPen, Phone, SquareCheck, Users, X } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useRef, useState, useTransition } from 'react';
import { completeTaskAction } from '@/app/(app)/crm/record-actions';
import { dealPanelAction } from '@/app/(app)/crm/pipeline/actions';
import type { DealPanel as PanelData, PanelItem } from '@/crm/deals';
import { fmtMoney, fmtQty } from '@/platform/money';
import { useAct } from '../shell';
import { Button, cx } from '../ui';
import { LogActivityForm } from './client';

type Row = Record<string, unknown>;
export interface PanelStage { Id: string; Name: string }

const ICON = { Call: Phone, Meeting: Users, Email: Mail, Note: NotebookPen, Task: SquareCheck } as const;
const when = (iso: string) => iso.slice(0, 16).replace('T', ' ');
const link = 'font-semibold text-ink underline decoration-rule decoration-2 underline-offset-4 hover:decoration-navy';

function Block({ title, children, actions }: { title: string; children: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <section className="border-t border-rule-soft px-5 py-4" aria-label={title}>
      <div className="mb-2 flex items-center justify-between gap-3"><h3 className="text-[13px] font-semibold uppercase tracking-wider text-ink-soft">{title}</h3>{actions}</div>
      {children}
    </section>
  );
}
const Empty = ({ children }: { children: React.ReactNode }) => <p className="text-[15px] text-ink-soft">{children}</p>;

/**
 * The deal side panel (package 1.17). Slides in over the board, which stays usable. Data comes from one server action
 * (`dealPanelAction`), reloaded when `reloadKey` changes or after something is changed here. Escape, the close button
 * or a click outside closes it; the board returns focus to the card. `onMove` is the board's stage change, so the
 * stage-requirement prompt is the same one a drag uses.
 */
export function DealPanel({ dealId, stages, reloadKey, onClose, onMove }: {
  dealId: string; stages: PanelStage[]; reloadKey: number; onClose: () => void; onMove: (deal: { Id: string; Name: string }, stageId: string) => Promise<boolean>;
}) {
  // Loaded data is stored with the key it was loaded for; "loading" is simply a key that has not come back yet.
  const [res, setRes] = useState<{ key: string; data: PanelData | null; error: { message: string; hint?: string } | null } | null>(null);
  const [bump, setBump] = useState(0);
  const [shown, setShown] = useState(false);
  const [busy, start] = useTransition();
  const act = useAct();
  const root = useRef<HTMLElement>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => { onCloseRef.current = onClose; });

  const key = `${reloadKey}:${bump}`;
  const reload = () => setBump((b) => b + 1);
  useEffect(() => {
    let live = true;
    void (async () => {
      let r: Awaited<ReturnType<typeof dealPanelAction>>;
      try { r = await dealPanelAction(dealId); } catch { r = { ok: false, error: { code: 'NETWORK', message: 'Could not load this deal.', hint: 'Check your connection and try again.' } }; }
      if (live) setRes({ key, data: r.ok ? r.data : null, error: r.ok ? null : { message: r.error.message, hint: r.error.hint } });
    })();
    return () => { live = false; };
  }, [dealId, key]);
  const loading = res?.key !== key;
  const data = res?.data ?? null;
  const error = res?.error ?? null;

  // Slide in, and move focus into the panel.
  useEffect(() => {
    const t = requestAnimationFrame(() => setShown(true));
    root.current?.focus({ preventScroll: true });
    return () => cancelAnimationFrame(t);
  }, []);

  useEffect(() => {
    const keydown = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.defaultPrevented) onCloseRef.current(); };
    const down = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (!t || !t.isConnected) return;
      // Inside the panel, on a card (which opens or switches the panel) or in a prompt over it: not "outside".
      if (root.current?.contains(t) || t.closest('[data-deal-card],[data-keep-panel],[role="dialog"]')) return;
      onCloseRef.current();
    };
    document.addEventListener('keydown', keydown);
    document.addEventListener('pointerdown', down);
    return () => { document.removeEventListener('keydown', keydown); document.removeEventListener('pointerdown', down); };
  }, []);

  const target = { type: 'Deal' as const, id: dealId };
  const d = data?.deal;
  const done = (taskId: string) => start(async () => { if (await act(completeTaskAction(target, taskId), 'Task completed') !== null) reload(); });

  return (
    <aside ref={root} role="dialog" aria-modal="false" aria-label={d ? `Deal: ${String(d.Name)}` : 'Deal details'} tabIndex={-1}
      className={cx('fixed inset-y-0 right-0 z-40 flex w-full flex-col overflow-y-auto overscroll-contain bg-surface text-ink shadow-pop outline-none transition-transform duration-200 ease-out motion-reduce:transition-none sm:w-[480px] sm:border-l sm:border-rule', shown ? 'translate-x-0' : 'translate-x-full')}>
      <header className="sticky top-0 z-10 flex items-start justify-between gap-3 border-b border-rule bg-surface px-5 py-4">
        <div className="min-w-0">
          <h2 className="break-words text-[21px] leading-tight text-ink">{d ? String(d.Name) : 'Deal'}</h2>
          {data?.account && <p className="mt-0.5 text-[15px] text-ink-soft">{data.account.Name}</p>}
          <p className="mt-1"><Link className={cx(link, 'text-[14px]')} href={`/crm/deals/${dealId}`}>Open full record</Link></p>
        </div>
        <button type="button" aria-label="Close deal panel" onClick={onClose} className="-mr-2 -mt-1 flex size-10 shrink-0 items-center justify-center rounded-md text-ink-soft hover:bg-ink/[0.06] hover:text-ink"><X className="size-5" aria-hidden /></button>
      </header>

      {error && (
        <div className="px-5 py-6" role="alert">
          <p className="text-[16px] font-semibold text-signal">{error.message}</p>
          {error.hint && <p className="mt-1 text-[15px] text-ink-soft">{error.hint}</p>}
          <div className="mt-3"><Button onClick={reload} disabled={loading}>Try again</Button></div>
        </div>
      )}
      {!error && !data && <p className="px-5 py-6 text-[15px] text-ink-soft" role="status">Loading deal…</p>}

      {data && d && (
        <div className={cx(loading && 'opacity-60 transition-opacity')} aria-busy={loading}>
          <section className="px-5 py-4" aria-label="Summary">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-[15px]">
              <div className="col-span-2">
                <dt className="label">Stage</dt>
                <dd>
                  {data.canMove && stages.length > 0 ? (
                    <>
                      <label className="sr-only" htmlFor="panel-stage">Stage</label>
                      <select id="panel-stage" className="field" value={String(d.StageId ?? '')} disabled={busy}
                        onChange={(e) => { const s = e.target.value; start(async () => { await onMove({ Id: dealId, Name: String(d.Name) }, s); }); }}>
                        {stages.map((s) => <option key={s.Id} value={s.Id}>{s.Name}</option>)}
                      </select>
                    </>
                  ) : (d.StageName ?? 'None')}
                </dd>
              </div>
              {'Amount' in d && <div><dt className="label">Amount</dt><dd className="num">{d.Amount != null ? fmtMoney(Number(d.Amount), true) : '—'}</dd></div>}
              <div><dt className="label">Close date</dt><dd className="num">{d.CloseDate ? String(d.CloseDate) : '—'}</dd></div>
              <div><dt className="label">Owner</dt><dd>{d.OwnerName ?? '—'}</dd></div>
              <div><dt className="label">Forecast</dt><dd>{d.ForecastCategory ? String(d.ForecastCategory) : '—'}</dd></div>
            </dl>
          </section>

          <Block title="Description">
            {d.Description ? <p className="whitespace-pre-line break-words text-[15px]">{String(d.Description)}</p> : <Empty>No description.</Empty>}
          </Block>

          <Block title="Line items">
            {data.lines.length === 0 ? <Empty>No line items yet.</Empty> : (
              <>
                <ul className="divide-y divide-rule-soft">
                  {data.lines.map((l: Row) => (
                    <li key={l.Id as string} className="flex items-start justify-between gap-3 py-2">
                      <div className="min-w-0">
                        <div className="break-words font-semibold">{String(l.Name)}</div>
                        <div className="num text-[13px] text-ink-soft">{fmtQty(Number(l.Quantity))} {String(l.Unit ?? '')}{l.UnitPrice != null && ` at ${fmtMoney(Number(l.UnitPrice))}`}</div>
                      </div>
                      {l.TotalPrice != null && <span className="num shrink-0 font-semibold">{fmtMoney(Number(l.TotalPrice))}</span>}
                    </li>
                  ))}
                </ul>
                {data.total != null && <div className="mt-1 flex justify-between border-t border-rule pt-2 text-[15px] font-semibold"><span>Total</span><span className="num">{fmtMoney(data.total)}</span></div>}
              </>
            )}
          </Block>

          <Block title="Quotes">
            {data.quotes.length === 0 ? <Empty>No quotes yet.</Empty> : (
              <ul className="divide-y divide-rule-soft">
                {data.quotes.map((q) => (
                  <li key={q.Id as string} className="flex items-center justify-between gap-3 py-2">
                    <Link className={link} href={`/crm/deals/${dealId}`}>{String(q.QuoteNumber ?? 'Quote')}</Link>
                    <span className="text-[13px] text-ink-soft">{String(q.Status ?? '')}</span>
                    {q.TotalAmount != null && <span className="num ml-auto font-semibold">{fmtMoney(Number(q.TotalAmount))}</span>}
                  </li>
                ))}
              </ul>
            )}
          </Block>

          <Block title="Account and people">
            {data.account ? <p className="mb-2 text-[15px]"><span className="text-ink-soft">Account </span><Link className={link} href={`/accounts/${data.account.Id}`}>{data.account.Name}</Link></p> : <p className="mb-2 text-[15px] text-ink-soft">No account.</p>}
            {data.contacts.length === 0 ? <Empty>No contacts on this deal.</Empty> : (
              <ul className="divide-y divide-rule-soft">
                {data.contacts.map((c) => (
                  <li key={c.Id} className="py-2 text-[15px]">
                    <div className="flex items-baseline justify-between gap-3"><Link className={link} href={`/crm/contacts/${c.ContactId}`}>{c.Name}</Link>{c.Role && <span className="text-[13px] text-ink-soft">{c.Role}</span>}</div>
                    {(c.Email || c.Phone) && (
                      <div className="mt-0.5 flex flex-wrap gap-x-4 text-[14px]">
                        {c.Email && <a className={link} href={`mailto:${c.Email}`}>{c.Email}</a>}
                        {c.Phone && <a className={link} href={`tel:${c.Phone}`}>{c.Phone}</a>}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Block>

          <Block title="Activity" actions={<Link className={cx(link, 'text-[13px]')} href={`/crm/deals/${dealId}`}>See all</Link>}>
            {data.tasks.length > 0 && (
              <ul className="mb-3 divide-y divide-rule-soft rounded-lg border border-rule" aria-label="Open tasks">
                {data.tasks.map((t) => (
                  <li key={t.id} className="flex items-center justify-between gap-3 px-3 py-2">
                    <div className="min-w-0"><div className="break-words font-semibold">{t.subject}</div><div className="num text-[13px] text-ink-soft">{[t.dueDate ? `due ${t.dueDate}` : 'no due date', t.ownerName].filter(Boolean).join(' · ')}</div></div>
                    {data.canManage && <Button size="sm" disabled={busy} onClick={() => done(t.id)}>Mark done</Button>}
                  </li>
                ))}
              </ul>
            )}
            {data.activity.length === 0 ? (data.tasks.length === 0 && <Empty>Nothing logged yet.</Empty>) : (
              <ul className="divide-y divide-rule-soft">{data.activity.map((i) => <ActivityRow key={`${i.kind}-${i.id}`} item={i} />)}</ul>
            )}
            {data.hasMore && <p className="mt-2 text-[14px] text-ink-soft">Showing the latest {data.activity.length}. <Link className={link} href={`/crm/deals/${dealId}`}>See all</Link></p>}
          </Block>

          {data.canManage && (
            <Block title="Log a note, call or task">
              {/* The form resets itself after a successful save; that is the cue to reload. */}
              <div onReset={reload}><LogActivityForm target={target} /></div>
            </Block>
          )}
        </div>
      )}
    </aside>
  );
}

function ActivityRow({ item }: { item: PanelItem }) {
  if (item.kind === 'stage') {
    return (
      <li className="flex items-start gap-3 py-2">
        <ArrowRight className="mt-1 size-4 shrink-0 text-ink-soft" aria-hidden />
        <div className="min-w-0 text-[15px]">Moved {item.from ? <>from <b>{item.from}</b> </> : null}to <b>{item.to ?? 'a stage'}</b><div className="num text-[13px] text-ink-soft">{when(item.at)}</div></div>
      </li>
    );
  }
  const Icon = ICON[item.type as keyof typeof ICON] ?? NotebookPen;
  return (
    <li className="flex items-start gap-3 py-2">
      <Icon className="mt-1 size-4 shrink-0 text-ink-soft" aria-hidden />
      <div className="min-w-0">
        <div className="break-words font-semibold">{item.subject}</div>
        <div className="num text-[13px] text-ink-soft">{[item.type, when(item.at), item.ownerName].filter(Boolean).join(' · ')}</div>
        {item.snippet && <p className="mt-0.5 line-clamp-3 break-words text-[14px] text-ink-soft">{item.snippet}</p>}
      </div>
    </li>
  );
}
