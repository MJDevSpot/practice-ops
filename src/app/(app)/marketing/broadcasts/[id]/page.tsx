import Link from 'next/link';
import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { Card, PageHeader, Stat, StatusBadge } from '@/components/ui';
import { has, marketing, OpsError, records } from '@/services';
import { PAGE_SIZE, recipientPageFor } from '../ops';
import { abChoicesFor } from './ab-ops';
import type { AbForm } from './ab-test';
import { BroadcastControls } from './broadcast-controls';
import { Exclusions } from './exclusions';
import { Resend } from './resend';
import { resendChoicesFor, resendStatusFor } from './resend-ops';

export const metadata = { title: 'Broadcast' };

const when = (v: unknown) => (v ? `${new Date(String(v)).toISOString().slice(0, 16).replace('T', ' ')} UTC` : '—');
const label = (s: string) => s.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
const TOTALS: [string, string][] = [['recipients', 'Recipients'], ['sent', 'Sent'], ['delivered', 'Delivered'], ['opened', 'Opened'], ['clicked', 'Clicked'], ['bounced', 'Bounced'], ['unsubscribed', 'Unsubscribed'], ['complained', 'Complained'], ['blocked', 'Skipped']];

async function nameOf(ctx: Awaited<ReturnType<typeof screenCtx>>, object: string, id: unknown): Promise<string | null> {
  if (typeof id !== 'string' || !id) return null;
  try { return String((await records.get(ctx, object, id)).Name); } catch (e) { if (e instanceof OpsError) return null; throw e; }
}

export default async function BroadcastPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ page?: string; status?: string }> }) {
  const { id } = await params;
  const sp = await searchParams;
  const ctx = await screenCtx();
  if (!has(ctx, 'marketing.view')) notFound();
  let b;
  try { b = await records.get(ctx, 'Broadcast', id); } catch (e) { if (e instanceof OpsError && e.code === 'NOT_FOUND') notFound(); throw e; }
  const page = Math.max(1, Number(sp.page) || 1);
  const status = sp.status && ['Sent', 'Blocked', 'Queued', 'Failed', 'Cancelled'].includes(sp.status) ? sp.status : undefined;
  const [report, recipients, emailName, segmentName, listName] = await Promise.all([
    marketing.reports.broadcastReport(ctx, id), recipientPageFor(ctx, id, page, status),
    nameOf(ctx, b.Medium === 'Text' ? 'TextTemplate' : 'Email', b.Medium === 'Text' ? b.TextTemplateId : b.EmailId), nameOf(ctx, 'Segment', b.SegmentId), nameOf(ctx, 'List', b.ListId),
  ]);
  const excludeListIds = Array.isArray(b.ExcludeListIds) ? (b.ExcludeListIds as string[]) : [];
  const excludeSegmentIds = Array.isArray(b.ExcludeSegmentIds) ? (b.ExcludeSegmentIds as string[]) : [];
  const excluded = await Promise.all(excludeListIds.map((l) => nameOf(ctx, 'List', l)));
  const excludedSegs = await Promise.all(excludeSegmentIds.map(async (s) => ({ id: s, name: await nameOf(ctx, 'Segment', s) })));
  const missingSegments = excludedSegs.filter((s) => s.name === null).map((s) => s.id);
  const draft = b.Status === 'Draft';
  const opts = (rs: Record<string, unknown>[]) => rs.map((r) => ({ id: String(r.Id), name: String(r.Name) }));
  const [listOpts, segOpts] = draft ? await Promise.all([
    records.query(ctx, 'List', { fields: ['Name'], orderBy: [{ field: 'Name' }], limit: 200 }).then((r) => opts(r.records)),
    records.query(ctx, 'Segment', { fields: ['Name'], orderBy: [{ field: 'Name' }], limit: 200 }).then((r) => opts(r.records)),
  ]) : [[], []];
  const ab = b.AbTest as { variants?: { key: string; subject?: string; fromName?: string; emailVersionId?: string }[]; samplePercent?: number; waitMinutes?: number } | null;
  const abForm: AbForm | null = ab?.variants?.length ? { variants: ab.variants.map((v) => ({ key: v.key, subject: v.subject ?? '', fromName: v.fromName ?? '', emailVersionId: v.emailVersionId ?? '' })), samplePercent: ab.samplePercent ?? 10, waitMinutes: ab.waitMinutes ?? 240 } : null;
  const abChoices = b.Status === 'Draft' && b.Medium !== 'Text' ? await abChoicesFor(ctx, id) : [];
  // P8.3: a Sent email broadcast (not itself a resend) offers one resend to people who did not open or click.
  const resendable = b.Status === 'Sent' && b.Medium !== 'Text' && !b.ResendOfId;
  const [resend, resendChoices] = resendable ? await Promise.all([resendStatusFor(ctx, id), resendChoicesFor(ctx, String(b.EmailId ?? ''))]) : [null, []];
  const resendOfName = b.ResendOfId ? await nameOf(ctx, 'Broadcast', b.ResendOfId) : null;
  const href = (p: number) => `/marketing/broadcasts/${id}?page=${p}${status ? `&status=${status}` : ''}`;

  return (
    <>
      <PageHeader eyebrow={<Link href="/marketing/broadcasts" className="underline underline-offset-4">Broadcasts</Link>} title={String(b.Name)}
        lead={<span className="inline-flex flex-wrap items-center gap-2"><StatusBadge status={b.Status as string} />{b.CapExempt ? <span className="text-[14px]">Exempt from the frequency cap</span> : null}</span>} />

      <Card className="mb-6 p-4">
        <dl className="grid gap-x-6 gap-y-2 text-[15px] md:grid-cols-2">
          <div><dt className="label">{b.Medium === 'Text' ? 'Text template' : 'Email'}</dt><dd>{emailName ?? '—'}</dd></div>
          <div><dt className="label">Audience</dt><dd>{b.ResendOfId
            ? <>People who {b.ResendRule === 'NotClicked' ? 'did not click' : 'did not open'}{' '}
              <Link className="underline underline-offset-4" href={`/marketing/broadcasts/${String(b.ResendOfId)}`}>{resendOfName ?? 'the original broadcast'}</Link></>
            : segmentName ? `Segment: ${segmentName}` : listName ? `List: ${listName}` : '—'}</dd></div>
          <div><dt className="label">Leaving out lists</dt><dd>{excluded.filter(Boolean).join(', ') || 'No lists'}</dd></div>
          <div>
            <dt className="label">Leaving out segments</dt>
            <dd>{excludedSegs.length ? excludedSegs.map((s) => s.name ?? 'a deleted segment').join(', ') : 'No segments'}
              {missingSegments.length > 0 && <span className="block text-[14px] font-semibold text-signal">A deleted segment blocks scheduling until it is taken out.</span>}</dd>
          </div>
          <div><dt className="label">Scheduled</dt><dd className="num">{when(b.ScheduledAt)}</dd></div>
          {b.PausedReason ? <div className="md:col-span-2"><dt className="label">Pause note</dt><dd>{String(b.PausedReason)}</dd></div> : null}
        </dl>
      </Card>

      {draft && (
        <Exclusions id={id} lists={listOpts.filter((o) => o.id !== b.ListId)} segments={segOpts.filter((o) => o.id !== b.SegmentId)}
          initial={{ listIds: excludeListIds, segmentIds: excludeSegmentIds }} missingSegments={missingSegments} canEdit={has(ctx, 'marketing.edit')} />
      )}

      <BroadcastControls
        id={id} status={String(b.Status)} text={b.Medium === 'Text'} capExempt={!!b.CapExempt} abChoices={abChoices}
        setup={{ scheduledAt: (b.ScheduledAt as string | null) ?? null, recipientTimeZone: !!b.RecipientTimeZone, throttlePerHour: (b.ThrottlePerHour as number | null) ?? 0, includeUnengaged: !!b.IncludeUnengaged, ab: abForm }}
        can={{ edit: has(ctx, 'marketing.edit'), send: has(ctx, 'marketing.send'), exempt: has(ctx, 'marketing.exemptCap') }}
      />

      {resendable && resend && (
        <Resend id={id} choices={resendChoices} existing={resend.resend} readyAt={resend.readyAt}
          waiting={resend.readyAt !== null && new Date(resend.readyAt).getTime() > ctx.now.getTime()} canEdit={has(ctx, 'marketing.edit')} />
      )}

      <h2 className="mb-3 mt-10 text-[22px] text-ink">Report</h2>
      <Card className="mb-4 grid grid-cols-2 divide-x divide-y divide-rule-soft md:grid-cols-3 lg:grid-cols-5">
        {TOTALS.map(([k, l]) => <Stat key={k} label={l} value={report.totals[k] ?? 0} />)}
      </Card>

      {Object.keys(report.byVariant).length > 1 || (Object.keys(report.byVariant)[0] ?? 'default') !== 'default' ? (
        <Card className="mb-4 overflow-x-auto">
          <table className="w-full">
            <thead><tr><th className="th">Variant</th>{TOTALS.slice(0, 7).map(([, l]) => <th key={l} className="th text-right">{l}</th>)}</tr></thead>
            <tbody>
              {Object.entries(report.byVariant).map(([v, t]) => (
                <tr key={v} className="row"><td className="td font-semibold">{v}{b.WinnerVariant === v ? ' (winner)' : ''}</td>{TOTALS.slice(0, 7).map(([k]) => <td key={k} className="td num text-right">{t[k] ?? 0}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </Card>
      ) : null}

      <Card className="mb-4 p-4">
        <h3 className="mb-2 text-[17px] text-ink">Skipped, by reason</h3>
        {Object.keys(report.skips).length === 0 ? <p className="text-[15px] text-ink-soft">Nobody has been skipped.</p> : (
          <ul className="space-y-1 text-[15px]">
            {Object.entries(report.skips).map(([r, n]) => <li key={r}><span className="num font-semibold">{n}</span> · {marketing.reports.reasonSentence(r)}</li>)}
          </ul>
        )}
      </Card>

      <Card className="overflow-x-auto">
        <div className="flex flex-wrap items-center gap-2 px-4 py-3">
          <h3 className="mr-2 text-[17px] text-ink">Each recipient</h3>
          {[undefined, 'Sent', 'Blocked', 'Queued'].map((s) => (
            <Link key={s ?? 'all'} href={`/marketing/broadcasts/${id}${s ? `?status=${s}` : ''}`}
              className={`rounded-full px-3 py-0.5 text-[13px] font-semibold ${status === s ? 'bg-navy text-white' : 'bg-ink/[0.07] text-ink'}`}>{s ? label(s) : 'All'}</Link>
          ))}
        </div>
        <table className="w-full">
          <thead><tr><th className="th">Address</th><th className="th">Status</th><th className="th">What happened</th><th className="th">Latest activity</th></tr></thead>
          <tbody>
            {recipients.rows.length === 0 ? <tr><td className="td text-ink-soft" colSpan={4}>No recipients yet. They appear once the broadcast is prepared for sending.</td></tr> : recipients.rows.map((r) => (
              <tr key={String(r.Id)} className="row">
                <td className="td">{String(r.ToAddress)}</td>
                <td className="td"><StatusBadge status={String(r.Status)} /></td>
                <td className="td">{String(r.Reason)}</td>
                <td className="td">{r.LatestEvent ? `${String((r.LatestEvent as { Type: string }).Type)}, ${when((r.LatestEvent as { OccurredAt: string }).OccurredAt)}` : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="flex items-center justify-between px-4 py-3 text-[14px]">
          {page > 1 ? <Link className="underline underline-offset-4" href={href(page - 1)}>Newer</Link> : <span />}
          <span className="text-ink-soft">Page {page}, {PAGE_SIZE} per page</span>
          {recipients.hasMore ? <Link className="underline underline-offset-4" href={href(page + 1)}>Older</Link> : <span />}
        </div>
      </Card>
    </>
  );
}
