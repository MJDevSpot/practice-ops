import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { Discussion, Properties, RecordColumns, RelatedList, Section, Timeline } from '@/components/crm/panels';
import { contactDeals } from '@/components/crm/record-logic';
import { ContactP3Panel } from '@/components/marketing/contact-p3-panel';
import { ContactTextPanel } from '@/components/marketing/texts/contact-text-panel';
import { PageHeader, RecordLink, StatusBadge } from '@/components/ui';
import { fmtMoney } from '@/platform/money';
import { has, OpsError, records } from '@/services';

export const metadata = { title: 'Contact' };

const missing = (e: unknown) => { if (e instanceof OpsError && e.code === 'NOT_FOUND') notFound(); throw e; };

/** A contact: properties, timeline with a log-activity form, and related deals, account, comments and files. A contact may have no account. */
export default async function ContactPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ before?: string }> }) {
  const [{ id }, { before }] = await Promise.all([params, searchParams]);
  const ctx = await screenCtx();
  if (!has(ctx, 'crm.view')) notFound();
  const c = await records.get(ctx, 'Contact', id).catch(missing);
  const target = { type: 'Contact' as const, id };
  const [account, deals] = await Promise.all([
    c.AccountId ? records.get(ctx, 'Account', c.AccountId as string).catch(() => null) : null,
    contactDeals(ctx, id),
  ]);
  const href = `/crm/contacts/${id}`;
  return (
    <>
      <PageHeader eyebrow={[c.Title, account?.Name].filter(Boolean).join(' · ') || 'Contact'} title={String(c.Name)} lead={[c.Email, c.Phone].filter(Boolean).join(' · ') || undefined}
        actions={c.LifecycleStage ? <StatusBadge status={String(c.LifecycleStage)} /> : undefined} />
      <RecordColumns
        left={<Properties ctx={ctx} object="Contact" row={c} omit={['AccountId', 'Title', 'Email', 'Phone', 'LifecycleStage']}
          extra={[
            { label: 'Account', node: account ? <RecordLink href={`/accounts/${account.Id}`}>{String(account.Name)}</RecordLink> : <span className="text-ink-soft">No account</span> },
            ...(c.Title ? [{ label: 'Title', value: String(c.Title) }] : []), ...(c.Email ? [{ label: 'Email', value: String(c.Email) }] : []), ...(c.Phone ? [{ label: 'Phone', value: String(c.Phone) }] : []),
          ]} />}
        center={<Timeline ctx={ctx} target={target} before={before} href={href} />}
        right={<>
          <ContactP3Panel id={id} />
          <ContactTextPanel id={id} />
          <Section title="Deals">
            <RelatedList empty="No deals involve this contact.">
              {deals.map((d) => (
                <li key={d.Id as string} className="flex items-center justify-between gap-3 px-5 py-3">
                  <div className="min-w-0"><RecordLink href={`/crm/deals/${d.Id}`}>{String(d.Name)}</RecordLink><div className="num text-[13px] text-ink-soft">{[d.Amount != null ? fmtMoney(Number(d.Amount), true) : null, d.CloseDate ? `closes ${d.CloseDate}` : null].filter(Boolean).join(' · ')}</div></div>
                  <StatusBadge status={d.Status as string} />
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
