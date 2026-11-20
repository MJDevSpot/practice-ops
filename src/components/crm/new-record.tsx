import { RecordForm } from '@/components/record-form';
import { has, records, type Ctx } from '@/services';

const opts = (rows: Record<string, unknown>[]) => rows.map((r) => ({ value: String(r.Id), label: String(r.Name) }));

/** "New deal" for a pipeline: account or primary contact, stage, close date and amount. Shown with crm.manageDeals. */
export async function NewDealButton({ ctx, pipelineId }: { ctx: Ctx; pipelineId: string }) {
  if (!records.canWrite(ctx, 'Deal', 'create')) return null;
  const [stages, accounts, contacts] = await Promise.all([
    records.query(ctx, 'PipelineStage', { fields: ['Name'], where: [{ field: 'PipelineId', value: pipelineId }, { field: 'IsActive', value: true }, { field: 'StageGroup', value: 'Open' }], orderBy: [{ field: 'SortOrder' }], limit: 100 }),
    records.query(ctx, 'Account', { fields: ['Name'], orderBy: [{ field: 'Name' }], limit: 500 }),
    records.query(ctx, 'Contact', { fields: ['Name'], orderBy: [{ field: 'Name' }], limit: 500 }),
  ]);
  const first = stages.records[0];
  return (
    <RecordForm kind="record" object="Deal" go="/crm/deals" fixed={{ PipelineId: pipelineId }} title="New deal" trigger="New deal"
      lead="A deal needs an account or a primary contact." fields={[
        { name: 'Name', label: 'Deal name', required: true },
        { name: 'AccountId', label: 'Account', type: 'select', options: opts(accounts.records), half: true },
        { name: 'PrimaryContactId', label: 'Primary contact', type: 'select', options: opts(contacts.records), half: true },
        { name: 'StageId', label: 'Stage', type: 'select', required: true, default: first ? String(first.Id) : undefined, options: opts(stages.records), half: true },
        { name: 'CloseDate', label: 'Expected close', type: 'date', half: true },
        { name: 'Type', label: 'Type', type: 'select', options: ['New business', 'Existing business', 'Renewal'].map((v) => ({ value: v, label: v })), half: true },
        ...(has(ctx, 'money.viewRevenue') ? [{ name: 'Amount', label: 'Amount', type: 'money' as const }] : []),
      ]} />
  );
}

/** "New contact": name, email and an optional account. Shown with crm.manage. */
export async function NewContactButton({ ctx }: { ctx: Ctx }) {
  if (!records.canWrite(ctx, 'Contact', 'create')) return null;
  const accounts = await records.query(ctx, 'Account', { fields: ['Name'], orderBy: [{ field: 'Name' }], limit: 500 });
  return (
    <RecordForm kind="record" object="Contact" go="/crm/contacts" title="New contact" trigger="New contact" fields={[
      { name: 'FirstName', label: 'First name', half: true },
      { name: 'LastName', label: 'Last name', required: true, half: true },
      { name: 'Email', label: 'Email', half: true },
      { name: 'Title', label: 'Title', half: true },
      { name: 'Phone', label: 'Phone', half: true },
      { name: 'MobilePhone', label: 'Mobile', half: true },
      { name: 'AccountId', label: 'Account (optional)', type: 'select', options: opts(accounts.records) },
    ]} />
  );
}
