import Link from 'next/link';
import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { Button, Card, EmptyState, PageHeader, RecordLink, StatusBadge } from '@/components/ui';
import { has, marketing, OpsError, records } from '@/services';
import { PAGE_SIZE, recipientPageFor } from './ops';

export const metadata = { title: 'Reports' };

const STATUSES = ['Sent', 'Queued', 'Blocked', 'Failed', 'Unknown', 'Cancelled'];
const TOTALS: [string, string][] = [
  ['recipients', 'Recipients'], ['sent', 'Sent'], ['delivered', 'Delivered'], ['opened', 'Opened'], ['clicked', 'Clicked'], ['replied', 'Replied'],
  ['bounced', 'Bounced'], ['complained', 'Complaints'], ['unsubscribed', 'Unsubscribed'], ['blocked', 'Skipped'],
];
const when = (v: unknown) => (v ? `${new Date(String(v)).toISOString().slice(0, 16).replace('T', ' ')} UTC` : '—');

interface Sp { report?: string; status?: string; page?: string }

export default async function ReportsPage({ searchParams }: { searchParams: Promise<Sp> }) {
  const ctx = await screenCtx();
  if (!has(ctx, 'marketing.view')) notFound();
  const sp = await searchParams;
  const [broadcasts, sequences] = await Promise.all([
    records.query(ctx, 'Broadcast', { fields: ['Name', 'Status'], orderBy: [{ field: 'CreatedDate', dir: 'desc' }], limit: 200 }),
    records.query(ctx, 'Sequence', { fields: ['Name', 'Status'], orderBy: [{ field: 'CreatedDate', dir: 'desc' }], limit: 200 }),
  ]);
  const [kind, id] = (sp.report ?? '').split(':') as [string | undefined, string | undefined];
  const status = STATUSES.includes(sp.status ?? '') ? sp.status : undefined;
  const page = Math.max(1, Number(sp.page) || 1);
  const known = kind === 'broadcast' ? broadcasts.records.find((b) => b.Id === id) : kind === 'sequence' ? sequences.records.find((s) => s.Id === id) : undefined;

  return (
    <>
      <PageHeader eyebrow="Marketing" title="Reports" lead="Pick a broadcast or a sequence to see what happened and why anyone was skipped." />
      <Card className="mb-6 p-4">
        <form method="get" className="flex flex-wrap items-end gap-3">
          <div className="min-w-[240px] flex-1">
            <label className="label" htmlFor="report">Report on</label>
            <select id="report" name="report" className="field" defaultValue={sp.report ?? ''}>
              <option value="">Pick one…</option>
              <optgroup label="Broadcasts">{broadcasts.records.map((b) => <option key={String(b.Id)} value={`broadcast:${String(b.Id)}`}>{String(b.Name)} ({String(b.Status)})</option>)}</optgroup>
              <optgroup label="Sequences">{sequences.records.map((s) => <option key={String(s.Id)} value={`sequence:${String(s.Id)}`}>{String(s.Name)} ({String(s.Status)})</option>)}</optgroup>
            </select>
          </div>
          <div>
            <label className="label" htmlFor="status">Recipient status</label>
            <select id="status" name="status" className="field" defaultValue={status ?? ''}>
              <option value="">All</option>
              {STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          </div>
          <Button type="submit" variant="primary">Show report</Button>
        </form>
      </Card>

      {!known ? (
        <Card><EmptyState title={sp.report ? 'That report was not found' : 'Nothing picked yet'}>Choose a broadcast or sequence above.</EmptyState></Card>
      ) : kind === 'broadcast' ? (
        <BroadcastReport ctx={ctx} id={id!} name={String(known.Name)} status={status} page={page} report={sp.report!} />
      ) : (
        <SequenceReport ctx={ctx} id={id!} name={String(known.Name)} status={status} page={page} report={sp.report!} />
      )}
    </>
  );
}

type Ctx = Awaited<ReturnType<typeof screenCtx>>;

async function Recipients({ ctx, broadcastId, sequenceId, status, page, report }: { ctx: Ctx; broadcastId?: string; sequenceId?: string; status?: string; page: number; report: string }) {
  let data;
  try { data = await recipientPageFor(ctx, { broadcastId, sequenceId, status, page }); } catch (e) { if (e instanceof OpsError) return <p className="text-[15px] text-signal">{e.message}</p>; throw e; }
  const q = (p: number) => `/marketing/reports?report=${encodeURIComponent(report)}${status ? `&status=${status}` : ''}&page=${p}`;
  return (
    <section aria-labelledby="rec-h" className="mt-8">
      <h2 id="rec-h" className="mb-3 text-[22px] text-ink">Every recipient</h2>
      <Card className="overflow-x-auto">
        {data.rows.length === 0 ? <EmptyState title="No recipients">{status ? `Nobody has the status ${status}.` : 'No messages have been created yet.'}</EmptyState> : (
          <table className="w-full">
            <thead><tr><th className="th">Address</th><th className="th">Status</th><th className="th">What happened</th><th className="th">Latest activity</th></tr></thead>
            <tbody>
              {data.rows.map((r) => (
                <tr key={String(r.Id)} className="row">
                  <td className="td"><RecordLink href={`/crm/contacts/${String(r.ContactId)}`}>{String(r.ToAddress)}</RecordLink></td>
                  <td className="td"><StatusBadge status={String(r.Status)} /></td>
                  <td className="td">{String(r.Reason)}</td>
                  <td className="td num">{r.LatestEvent ? `${String((r.LatestEvent as { Type: string }).Type)} · ${when((r.LatestEvent as { OccurredAt: string }).OccurredAt)}` : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      {(page > 1 || data.hasMore) && (
        <nav className="mt-3 flex items-center gap-4" aria-label="Pages">
          {page > 1 && <Link className="font-semibold text-ink underline" href={q(page - 1)}>Previous</Link>}
          <span className="text-[14px] text-ink-soft">Page {page}, {PAGE_SIZE} per page</span>
          {data.hasMore && <Link className="font-semibold text-ink underline" href={q(page + 1)}>Next</Link>}
        </nav>
      )}
    </section>
  );
}

async function BroadcastReport({ ctx, id, name, status, page, report }: { ctx: Ctx; id: string; name: string; status?: string; page: number; report: string }) {
  const r = await marketing.reports.broadcastReport(ctx, id);
  const variants = Object.entries(r.byVariant);
  const skips = Object.entries(r.skips);
  return (
    <>
      <h2 className="mb-3 text-[22px] text-ink">{name} <Link href={`/marketing/broadcasts/${id}`} className="ml-2 text-[15px] font-semibold underline decoration-rule underline-offset-4">Open broadcast</Link></h2>
      <Card className="grid grid-cols-2 divide-x divide-y divide-rule sm:grid-cols-5">
        {TOTALS.map(([k, label]) => (
          <div key={k} className="px-5 py-4"><div className="text-[12px] font-semibold uppercase tracking-wider text-ink-soft">{label}</div><div className="num mt-1 font-display text-[24px] font-extrabold text-ink">{(r.totals[k] ?? 0).toLocaleString()}</div></div>
        ))}
      </Card>
      {variants.length > 1 && (
        <section className="mt-8" aria-labelledby="var-h">
          <h2 id="var-h" className="mb-3 text-[22px] text-ink">By variant</h2>
          <Card className="overflow-x-auto"><table className="w-full">
            <thead><tr><th className="th">Variant</th>{['sent', 'delivered', 'opened', 'clicked', 'bounced', 'unsubscribed'].map((k) => <th key={k} className="th text-right capitalize">{k}</th>)}</tr></thead>
            <tbody>{variants.map(([v, t]) => (
              <tr key={v} className="row"><td className="td font-semibold">{v}</td>{['sent', 'delivered', 'opened', 'clicked', 'bounced', 'unsubscribed'].map((k) => <td key={k} className="td num text-right">{t[k] ?? 0}</td>)}</tr>
            ))}</tbody>
          </table></Card>
        </section>
      )}
      <section className="mt-8" aria-labelledby="skip-h">
        <h2 id="skip-h" className="mb-3 text-[22px] text-ink">Skipped, and why</h2>
        <Card>
          {skips.length === 0 ? <p className="p-4 text-[15px] text-ink-soft">Nobody was skipped.</p> : (
            <ul className="divide-y divide-rule">{skips.map(([reason, n]) => (
              <li key={reason} className="flex items-start justify-between gap-4 px-4 py-3"><span className="text-[15px] text-ink">{marketing.reports.reasonSentence(reason)}</span><span className="num font-semibold text-ink">{n}</span></li>
            ))}</ul>
          )}
        </Card>
      </section>
      <Recipients ctx={ctx} broadcastId={id} status={status} page={page} report={report} />
    </>
  );
}

async function SequenceReport({ ctx, id, name, status, page, report }: { ctx: Ctx; id: string; name: string; status?: string; page: number; report: string }) {
  const r = await marketing.reports.sequenceReport(ctx, id);
  return (
    <>
      <h2 className="mb-3 text-[22px] text-ink">{name} <Link href={`/marketing/sequences/${id}`} className="ml-2 text-[15px] font-semibold underline decoration-rule underline-offset-4">Open sequence</Link></h2>
      <Card className="overflow-x-auto">
        {r.steps.length === 0 ? <EmptyState title="No steps sent yet">Numbers appear here once contacts are enrolled and messages go out.</EmptyState> : (
          <table className="w-full">
            <thead><tr><th className="th">Step</th>{['Sent', 'Replied', 'Clicked', 'Bounced', 'Unsubscribed'].map((h) => <th key={h} className="th text-right">{h}</th>)}</tr></thead>
            <tbody>{r.steps.map((s) => (
              <tr key={s.stepNumber} className="row"><td className="td font-semibold">Step {s.stepNumber}</td><td className="td num text-right">{s.sent}</td><td className="td num text-right">{s.replied}</td><td className="td num text-right">{s.clicked}</td><td className="td num text-right">{s.bounced}</td><td className="td num text-right">{s.unsubscribed}</td></tr>
            ))}</tbody>
          </table>
        )}
      </Card>
      <Recipients ctx={ctx} sequenceId={id} status={status} page={page} report={report} />
    </>
  );
}
