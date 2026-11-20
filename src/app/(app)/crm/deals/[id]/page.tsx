import Link from 'next/link';
import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { addDealContactAction, addDealLineAction } from '@/app/(app)/crm/record-actions';
import { ActionDialog, CreateQuoteButton, QuoteStatusButtons } from '@/components/crm/client';
import { RecordForm } from '@/components/record-form';
import { Discussion, Properties, RecordColumns, RelatedList, Section, Timeline } from '@/components/crm/panels';
import { DealAttributionPanel } from '@/components/reports/deal-attribution-panel';
import { Button, PageHeader, RecordLink, StatusBadge } from '@/components/ui';
import { fmtMoney, fmtQty } from '@/platform/money';
import { crm, has, OpsError, records } from '@/services';

export const metadata = { title: 'Deal' };

const missing = (e: unknown) => { if (e instanceof OpsError && e.code === 'NOT_FOUND') notFound(); throw e; };

/** A deal: properties, timeline with stage changes and a log-activity form, contacts, lines, quotes, comments and files. */
export default async function DealPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ before?: string }> }) {
  const [{ id }, { before }] = await Promise.all([params, searchParams]);
  const ctx = await screenCtx();
  if (!has(ctx, 'crm.view')) notFound();
  const d = await records.get(ctx, 'Deal', id).catch(missing);
  const target = { type: 'Deal' as const, id };
  const [related, account, primary, stage, units, campaigns] = await Promise.all([
    crm.quotes.dealRelated(ctx, id).catch(missing),
    d.AccountId ? records.get(ctx, 'Account', d.AccountId as string).catch(() => null) : null,
    d.PrimaryContactId ? records.get(ctx, 'Contact', d.PrimaryContactId as string).catch(() => null) : null,
    d.StageId ? records.get(ctx, 'PipelineStage', d.StageId as string).catch(() => null) : null,
    records.describeObject(ctx, 'ContractLineItem').then((o) => o.fields.find((f) => f.name === 'Unit')?.picklistValues ?? []).catch(() => [] as string[]),
    has(ctx, 'marketing.view') ? records.query(ctx, 'Campaign', { fields: ['Name'], orderBy: [{ field: 'Name' }], limit: 200 }).then((r) => r.records).catch(() => []) : [],
  ]);
  const manage = has(ctx, 'crm.manageDeals');
  const canPrice = has(ctx, 'money.viewRevenue');
  const won = d.Status === 'Won';
  const converted = typeof d.ConvertedContractId === 'string' ? d.ConvertedContractId : null;
  const href = `/crm/deals/${id}`;
  return (
    <>
      <PageHeader eyebrow={[account?.Name, stage?.Name].filter(Boolean).join(' · ') || 'Deal'} title={String(d.Name)}
        lead={[d.Amount != null ? fmtMoney(Number(d.Amount), true) : null, d.CloseDate ? `closes ${d.CloseDate}` : null].filter(Boolean).join(' · ') || undefined}
        actions={<>
          <StatusBadge status={String(d.Status ?? '')} />
          {records.canWrite(ctx, 'Deal', 'edit') && <RecordForm kind="update" object="Deal" id={id} title="Edit deal" trigger="Edit" variant="secondary" fields={[
            { name: 'Name', label: 'Deal name', required: true, default: String(d.Name ?? '') },
            ...(canPrice ? [{ name: 'Amount', label: 'Amount', type: 'money' as const, default: d.Amount != null ? (Number(d.Amount) / 100).toFixed(2) : undefined, half: true }] : []),
            { name: 'CloseDate', label: 'Expected close', type: 'date', default: d.CloseDate ? String(d.CloseDate) : undefined, half: true },
            { name: 'Type', label: 'Type', type: 'select', default: d.Type ? String(d.Type) : undefined, options: ['New business', 'Existing business', 'Renewal'].map((v) => ({ value: v, label: v })), half: true },
            ...(campaigns.length ? [{ name: 'PrimaryCampaignId', label: 'Primary campaign', type: 'select' as const, default: d.PrimaryCampaignId ? String(d.PrimaryCampaignId) : undefined, options: campaigns.map((c) => ({ value: String(c.Id), label: String(c.Name) })), half: true }] : []),
            { name: 'NextStep', label: 'Next step', default: d.NextStep ? String(d.NextStep) : undefined },
            { name: 'Description', label: 'About', type: 'textarea', default: d.Description ? String(d.Description) : undefined },
          ]} />}
          {won && converted && <Link href={`/contracts/${converted}`}><Button size="sm">Open contract</Button></Link>}
          {won && !converted && manage && <Link href={`/crm/deals/${id}/convert`}><Button size="sm" variant="decision">Convert to contract</Button></Link>}
        </>} />
      <RecordColumns
        left={<Properties ctx={ctx} object="Deal" row={d} omit={['AccountId', 'PrimaryContactId', 'ConvertedContractId', 'PipelineId']}
          extra={[
            { label: 'Account', node: account ? <RecordLink href={`/accounts/${account.Id}`}>{String(account.Name)}</RecordLink> : <span className="text-ink-soft">No account</span> },
            ...(primary ? [{ label: 'Primary contact', node: <RecordLink href={`/crm/contacts/${primary.Id}`}>{String(primary.Name)}</RecordLink> }] : []),
          ]} />}
        center={<Timeline ctx={ctx} target={target} before={before} href={href} />}
        right={<>
          <DealAttributionPanel id={id} />
          <Section title="Contacts" actions={manage && (
            <ActionDialog target={target} action={addDealContactAction} title="Add contact" trigger="Add" fields={[
              { name: 'contact', label: 'Contact name', required: true },
              { name: 'role', label: 'Role', type: 'select', options: ['Decision maker', 'Champion', 'Billing', 'Influencer', 'Other'].map((v) => ({ value: v, label: v })) },
            ]} />
          )}>
            <RelatedList empty="No contacts on this deal.">
              {related.contacts.map((c) => (
                <li key={c.Id as string} className="flex items-center justify-between gap-3 px-5 py-3">
                  <RecordLink href={`/crm/contacts/${c.ContactId}`}>{String(c.Name)}</RecordLink>
                  <span className="text-[13px] text-ink-soft">{String(c.Role ?? '')}</span>
                </li>
              ))}
            </RelatedList>
          </Section>
          <Section title="Lines" actions={manage && canPrice && (
            <ActionDialog target={target} action={addDealLineAction} title="Add line" trigger="Add" fields={[
              { name: 'name', label: 'Name', required: true },
              units.length ? { name: 'unit', label: 'Unit', type: 'select', required: true, options: units.map((u) => ({ value: u, label: u })) } : { name: 'unit', label: 'Unit', required: true },
              { name: 'quantity', label: 'Quantity', type: 'quantity', required: true, half: true },
              { name: 'unitPrice', label: 'Unit price', type: 'money', required: true, half: true },
            ]} />
          )}>
            <RelatedList empty="No lines yet.">
              {related.lines.map((l) => (
                <li key={l.Id as string} className="flex items-start justify-between gap-3 px-5 py-3">
                  <div className="min-w-0"><div className="font-semibold break-words">{String(l.Name)}</div><div className="num text-[13px] text-ink-soft">{fmtQty(Number(l.Quantity))} {String(l.Unit ?? '')}{l.UnitPrice != null && ` at ${fmtMoney(Number(l.UnitPrice))}`}</div></div>
                  {l.TotalPrice != null && <span className="num shrink-0 font-semibold">{fmtMoney(Number(l.TotalPrice))}</span>}
                </li>
              ))}
            </RelatedList>
          </Section>
          <Section title="Quotes" actions={manage && <CreateQuoteButton target={target} copyLines={related.lines.length > 0 && canPrice} />}>
            <RelatedList empty="No quotes yet.">
              {related.quotes.map((q) => (
                <li key={q.Id as string} className="grid gap-2 px-5 py-3">
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0"><div className="font-semibold break-words">{String(q.Name)}</div><div className="num text-[13px] text-ink-soft">{String(q.QuoteNumber ?? '')}{q.TotalAmount != null && ` · ${fmtMoney(Number(q.TotalAmount))}`}</div></div>
                    <StatusBadge status={String(q.Status ?? '')} />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <RecordLink href={`/crm/quotes/${q.Id}/print`}>Print view</RecordLink>
                    {manage && <QuoteStatusButtons target={target} quote={q.Id as string} status={String(q.Status)} />}
                  </div>
                </li>
              ))}
            </RelatedList>
          </Section>
          <Discussion ctx={ctx} target={target} />
        </>}
      />
    </>
  );
}
