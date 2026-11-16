import Link from 'next/link';
import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { Card, PageHeader, StatusBadge } from '@/components/ui';
import { has, marketing, OpsError, records } from '@/services';
import { previewTextAction } from '../../texts/templates/actions';
import { contactOptionsFor } from '../../texts/templates/ops';
import { KindBadge } from '../kind-badge';
import { EnrolPanel } from './enrol-panel';
import { EnrolmentsTable, type EnrolmentRow } from './enrolments-table';
import { SequenceBar } from './sequence-bar';
import { StepsEditor, type StepRow } from './steps-editor';

export const metadata = { title: 'Sequence' };

const str = (v: unknown) => (v == null ? null : String(v));

export default async function SequencePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await screenCtx();
  if (!has(ctx, 'marketing.view')) notFound();
  let seq;
  try { seq = await records.get(ctx, 'Sequence', id); } catch (e) { if (e instanceof OpsError && e.code === 'NOT_FOUND') notFound(); throw e; }
  const sales = seq.Kind === 'Sales';
  const canEdit = sales ? has(ctx, 'marketing.salesSequences') : has(ctx, 'marketing.edit');
  const canSend = sales ? has(ctx, 'marketing.salesSequences') : has(ctx, 'marketing.send');

  const textOn = canEdit ? await marketing.textSettingsRow(ctx).catch(() => null) : null;
  const [steps, enrolments, report, emails, lists, mailboxes, tpls, contactChoices] = await Promise.all([
    records.query(ctx, 'SequenceStep', { fields: ['StepNumber', 'Type', 'DelayMinutes', 'EmailId', 'Subject', 'Body', 'TaskTitle', 'Variants', 'IsActive', 'TextTemplateId'], where: [{ field: 'SequenceId', value: id }], orderBy: [{ field: 'StepNumber' }], limit: 100 }),
    records.query(ctx, 'Enrollment', { fields: ['ContactId', 'Status', 'StepNumber', 'NextStepAt', 'ExitReason'], where: [{ field: 'SequenceId', value: id }], orderBy: [{ field: 'EnrolledAt', dir: 'desc' }], limit: 200 }),
    marketing.reports.sequenceReport(ctx, id),
    sales ? Promise.resolve({ records: [] as Record<string, unknown>[] }) : records.query(ctx, 'Email', { fields: ['Name'], where: [{ field: 'Status', value: 'Ready' }, { field: 'Class', value: 'Marketing' }], orderBy: [{ field: 'Name' }], limit: 200 }),
    records.query(ctx, 'List', { fields: ['Name'], orderBy: [{ field: 'Name' }], limit: 200 }),
    sales ? records.query(ctx, 'MailboxConnection', { fields: ['EmailAddress', 'Status'], limit: 20 }) : Promise.resolve({ records: [] as Record<string, unknown>[] }),
    records.query(ctx, 'TextTemplate', { fields: ['Name', 'Status'], orderBy: [{ field: 'Name' }], limit: 200 }).then((r) => r.records, () => [] as Record<string, unknown>[]),
    textOn?.Enabled === true ? contactOptionsFor(ctx) : Promise.resolve([]),
  ]);

  const contactIds = [...new Set(enrolments.records.map((e) => String(e.ContactId)))];
  const names = new Map<string, string>();
  if (contactIds.length) {
    for (const c of (await records.query(ctx, 'Contact', { fields: ['Name'], where: [{ field: 'Id', op: 'in', value: contactIds }], limit: 200 })).records) names.set(String(c.Id), String(c.Name));
  }
  const emailNames = new Map(emails.records.map((e) => [String(e.Id), String(e.Name)]));
  const tplNames = new Map(tpls.map((t) => [String(t.Id), String(t.Name)]));
  const stepRows: StepRow[] = steps.records.map((s) => ({
    id: String(s.Id), stepNumber: Number(s.StepNumber), type: String(s.Type) as StepRow['type'], delayMinutes: Number(s.DelayMinutes ?? 0), emailId: str(s.EmailId),
    emailName: s.EmailId ? emailNames.get(String(s.EmailId)) ?? null : null, subject: str(s.Subject), body: str(s.Body), taskTitle: str(s.TaskTitle),
    textTemplateId: str(s.TextTemplateId), textTemplateName: s.TextTemplateId ? tplNames.get(String(s.TextTemplateId)) ?? null : null,
    variants: Array.isArray(s.Variants) ? (s.Variants as { key: string; subject?: string }[]) : [], isActive: s.IsActive !== false,
  }));
  const rows: EnrolmentRow[] = enrolments.records.map((e) => ({
    id: String(e.Id), contactId: String(e.ContactId), name: names.get(String(e.ContactId)) ?? String(e.ContactId), status: String(e.Status),
    stepNumber: Number(e.StepNumber ?? 0), nextStepAt: str(e.NextStepAt), exitReason: str(e.ExitReason),
  }));
  const status = String(seq.Status);
  const opt = (r: Record<string, unknown>) => ({ id: String(r.Id), name: String(r.Name) });

  return (
    <>
      <PageHeader eyebrow={<Link href="/marketing/sequences" className="underline underline-offset-4">Sequences</Link>} title={String(seq.Name)}
        lead={<span className="inline-flex flex-wrap items-center gap-2"><KindBadge kind={String(seq.Kind)} /><StatusBadge status={status} /></span>} />
      <SequenceBar id={id} kind={String(seq.Kind)} status={status} canEdit={canEdit} canSend={canSend} stepCount={stepRows.filter((s) => s.isActive).length} />
      <StepsEditor id={id} kind={String(seq.Kind)} status={status} canEdit={canEdit} steps={stepRows} emails={emails.records.map(opt)}
        textEnabled={textOn?.Enabled === true} textTemplates={tpls.filter((t) => t.Status === 'Ready').map(opt)} contacts={contactChoices} preview={previewTextAction}
        maxSegments={Number(textOn?.MaxSegments ?? 4)} />
      <EnrolPanel id={id} kind={String(seq.Kind)} status={status} canSend={canSend} lists={lists.records.map(opt)} mailboxes={mailboxes.records.map((m) => ({ id: String(m.Id), name: `${String(m.EmailAddress)} (${String(m.Status)})` }))} />
      <EnrolmentsTable rows={rows} stepNumbers={stepRows.filter((s) => s.isActive).map((s) => s.stepNumber)} canEdit={canEdit} canSend={canSend} />
      <h2 className="mb-3 mt-10 text-[22px] text-ink">Step report</h2>
      <Card className="overflow-x-auto">
        <table className="w-full">
          <thead><tr><th className="th">Step</th><th className="th text-right">Sent</th><th className="th text-right">Replied</th><th className="th text-right">Clicked</th><th className="th text-right">Bounced</th><th className="th text-right">Unsubscribed</th></tr></thead>
          <tbody>
            {report.steps.length === 0 ? <tr><td className="td text-ink-soft" colSpan={6}>Nothing has been sent from this sequence yet.</td></tr> : report.steps.map((s) => (
              <tr key={s.stepNumber} className="row"><td className="td">Step {s.stepNumber}</td><td className="td num text-right">{s.sent}</td><td className="td num text-right">{s.replied}</td><td className="td num text-right">{s.clicked}</td><td className="td num text-right">{s.bounced}</td><td className="td num text-right">{s.unsubscribed}</td></tr>
            ))}
          </tbody>
        </table>
      </Card>
    </>
  );
}
