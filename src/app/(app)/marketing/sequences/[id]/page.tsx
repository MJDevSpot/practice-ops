import Link from 'next/link';
import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { Card, PageHeader, StatusBadge } from '@/components/ui';
import { has, marketing, OpsError, records } from '@/services';
import { previewTextAction } from '../../texts/templates/actions';
import { contactOptionsFor } from '../../texts/templates/ops';
import { KindBadge } from '../kind-badge';
import { formFromGoal, sequenceScreenMode } from '../ops';
import { EnrolPanel } from './enrol-panel';
import { ExitRules } from './exit-rules';
import { EnrolmentsTable, type EnrolmentRow } from './enrolments-table';
import { SequenceBar } from './sequence-bar';
import { SettingsSection, type SettingsData } from './settings-section';
import { StepsEditor, type StepRow } from './steps-editor';

export const metadata = { title: 'Sequence' };

const str = (v: unknown) => (v == null ? null : String(v));

export default async function SequencePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await screenCtx();
  if (!has(ctx, 'marketing.view')) notFound();
  let seq;
  try { seq = await records.get(ctx, 'Sequence', id); } catch (e) { if (e instanceof OpsError && e.code === 'NOT_FOUND') notFound(); throw e; }
  // P8.6: a Marketing sequence (retired) is read-only history, shown as Retired.
  const mode = sequenceScreenMode(ctx, seq);
  const sales = !mode.retired;
  const { canEdit, canSend } = mode;

  const textOn = canEdit ? await marketing.textSettingsRow(ctx).catch(() => null) : null;
  const [steps, enrolments, report, emails, lists, mailboxes, tpls, contactChoices] = await Promise.all([
    records.query(ctx, 'SequenceStep', { fields: ['StepNumber', 'Type', 'DelayMinutes', 'EmailId', 'Subject', 'Body', 'TaskTitle', 'Variants', 'IsActive', 'TextTemplateId'], where: [{ field: 'SequenceId', value: id }], orderBy: [{ field: 'StepNumber' }], limit: 100 }),
    records.query(ctx, 'Enrollment', { fields: ['ContactId', 'Status', 'StepNumber', 'NextStepAt', 'ExitReason'], where: [{ field: 'SequenceId', value: id }], orderBy: [{ field: 'EnrolledAt', dir: 'desc' }], limit: 200 }),
    marketing.reports.sequenceReport(ctx, id),
    // A retired marketing sequence lists its steps' email names (read-only).
    sales ? Promise.resolve({ records: [] as Record<string, unknown>[] }) : records.query(ctx, 'Email', { fields: ['Name'], where: [{ field: 'Class', value: 'Marketing' }], orderBy: [{ field: 'Name' }], limit: 200 }),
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
  const status = mode.statusLabel;
  // Sales sequence settings (#33): only for sales sequences and people who use them; a failed load shows a message, not the page error.
  let settings: SettingsData | null = null;
  let settingsError: string | null = null;
  let campaigns: { id: string; name: string }[] = [];
  if (sales && status !== 'Archived' && has(ctx, 'marketing.salesSequences')) {
    try {
      settings = await marketing.sequences.sequenceSettingsView(ctx, id);
      campaigns = (await records.query(ctx, 'Campaign', { fields: ['Name'], orderBy: [{ field: 'Name' }], limit: 200 }).then((r) => r.records, () => []))
        .map((r) => ({ id: String(r.Id), name: String(r.Name) }));
    } catch (e) {
      if (!(e instanceof OpsError)) console.error('[marketing-sequence-settings]', e);
      settingsError = e instanceof OpsError ? e.message : 'The sending settings could not be loaded. Reload the page to try again.';
    }
  }
  const opt = (r: Record<string, unknown>) => ({ id: String(r.Id), name: String(r.Name) });

  return (
    <>
      <PageHeader eyebrow={<Link href="/marketing/sequences" className="underline underline-offset-4">Sequences</Link>} title={String(seq.Name)}
        lead={<span className="inline-flex flex-wrap items-center gap-2"><KindBadge kind={String(seq.Kind)} /><StatusBadge status={status} /></span>} />
      {mode.note && <Card className="mb-6 p-4"><p role="note" className="text-[15px] text-ink">{mode.note}</p></Card>}
      {!mode.retired && <SequenceBar id={id} status={status} canEdit={canEdit} canSend={canSend} stepCount={stepRows.filter((s) => s.isActive).length} />}
      <StepsEditor id={id} status={status} canEdit={canEdit} steps={stepRows}
        textEnabled={textOn?.Enabled === true} textTemplates={tpls.filter((t) => t.Status === 'Ready').map(opt)} contacts={contactChoices} preview={previewTextAction}
        maxSegments={Number(textOn?.MaxSegments ?? 4)} />
      {settings && <SettingsSection data={settings} canEdit={canEdit} campaigns={campaigns} />}
      {settingsError && (
        <section aria-labelledby="settings-h" className="mb-8">
          <h2 id="settings-h" className="mb-3 text-[22px] text-ink">Sending settings</h2>
          <Card className="p-5"><p role="alert" className="text-[15px] text-signal">{settingsError}</p></Card>
        </section>
      )}
      {status !== 'Archived' && !mode.retired && <ExitRules id={id} canEdit={canEdit} endForCompany={seq.EndForCompanyOnReply === true} lists={lists.records.map(opt)} {...formFromGoal(seq.Goal)} />}
      {!mode.retired && <EnrolPanel id={id} status={status} canSend={canSend} lists={lists.records.map(opt)} mailboxes={mailboxes.records.map((m) => ({ id: String(m.Id), name: `${String(m.EmailAddress)} (${String(m.Status)})` }))} />}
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
