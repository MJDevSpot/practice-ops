import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { relateAction, setReferrerAction, unrelateAction } from '@/app/(app)/crm/record-actions';
import { ActionDialog, RowAction } from '@/components/crm/client';
import { Discussion, Facts, Properties, RecordColumns, RelatedList, Section, Timeline } from '@/components/crm/panels';
import { RecordForm } from '@/components/record-form';
import { Card, PageHeader, RecordLink, Stat, StatusBadge } from '@/components/ui';
import { fmtHours, fmtMoney } from '@/platform/money';
import { contracts, crm, has, OpsError, records, today } from '@/services';

export const metadata = { title: 'Account' };

const ROLES = ['Employee', 'Former employee', 'Owner', 'Board member', 'Advisor', 'Consultant', 'Referral source', 'Partner', 'Vendor', 'Other'].map((v) => ({ value: v, label: v }));
const link = 'font-semibold text-ink underline decoration-rule decoration-2 underline-offset-4 hover:decoration-navy';
const niceDate = (d: string | null | undefined) => (d ? new Date(`${d.slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' }) : null);
const reach = (p: Record<string, unknown>) => [p.Email, p.Phone ?? p.MobilePhone].filter(Boolean).join(' · ');

/**
 * A company: a summary (where it is, billing address, first project and when it started, how many projects), the
 * people who work there and the people related to it another way, its contracts, projects and deals, and its history.
 */
export default async function AccountPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ before?: string; show?: string }> }) {
  const [{ id }, { before, show }] = await Promise.all([params, searchParams]);
  const ctx = await screenCtx();
  const a = await records.get(ctx, 'Account', id).catch((e) => { if (e instanceof OpsError && e.code === 'NOT_FOUND') notFound(); throw e; });
  const where = [{ field: 'AccountId', value: a.Id }];
  const crmView = has(ctx, 'crm.view');
  const manage = has(ctx, 'crm.manage');
  const [summary, people, contractList, projects, industries, crmDeals, contactOptions] = await Promise.all([
    crm.relations.accountSummary(ctx, id),
    crm.relations.accountPeople(ctx, id),
    has(ctx, 'contracts.view') ? records.query(ctx, 'Contract', { where, orderBy: [{ field: 'StartDate', dir: 'desc' }] }) : null,
    has(ctx, 'projects.view') ? records.query(ctx, 'Project', { where, fields: ['Name', 'Status', 'ProjectNumber'] }) : null,
    records.query(ctx, 'PicklistValue', { fields: ['Name'], where: [{ field: 'ObjectName', value: 'Account' }, { field: 'FieldName', value: 'Industry' }], orderBy: [{ field: 'SortOrder' }] }),
    crmView ? records.query(ctx, 'Deal', { where, orderBy: [{ field: 'CloseDate', dir: 'desc' }], limit: 100 }).then((r) => r.records) : [],
    manage ? records.query(ctx, 'Contact', { fields: ['Name'], orderBy: [{ field: 'Name' }], limit: 500 }).then((r) => r.records.map((c) => ({ value: String(c.Id), label: String(c.Name) }))) : [],
  ]);
  const fin = projects?.records.length ? await contracts.projectFinancials(ctx, { projectIds: projects.records.map((p) => p.Id), to: today(ctx) }) : null;
  const t = fin?.total;
  const target = { type: 'Account' as const, id: a.Id as string };
  const place = crm.relations.placeOf(a);
  const billing = crm.relations.billingLines(a);
  const first = summary.projects?.first ?? null;
  const website = a.Website ? <a className={link} href={String(a.Website)} rel="noreferrer noopener" target="_blank">{String(a.Website).replace(/^https?:\/\//, '')}</a> : null;

  return (
    <>
      <PageHeader eyebrow={[a.Type, a.Industry].filter(Boolean).join(' · ') || 'Account'} title={a.Name}
        lead={(place || website) ? <>{place}{place && website && ' · '}{website}</> : undefined}
        actions={<>
          <StatusBadge status={a.Status} />
          {records.canWrite(ctx, 'Account', 'edit') && <RecordForm kind="update" object="Account" id={a.Id} title="Edit account" trigger="Edit" variant="secondary" fields={[
            { name: 'Name', label: 'Company name', required: true, default: a.Name },
            { name: 'Type', label: 'Type', type: 'select', required: true, default: a.Type ?? 'Client', options: ['Client', 'Prospect', 'Partner', 'Internal'].map((v) => ({ value: v, label: v })), half: true },
            { name: 'Status', label: 'Status', type: 'select', required: true, default: a.Status ?? 'Active', options: ['Active', 'Inactive'].map((v) => ({ value: v, label: v })), half: true },
            { name: 'Industry', label: 'Industry', type: 'select', default: a.Industry ?? undefined, options: industries.records.map((i) => ({ value: i.Name, label: i.Name })), half: true },
            { name: 'Phone', label: 'Phone', default: a.Phone ?? undefined, half: true },
            { name: 'Website', label: 'Website', type: 'url', default: a.Website ?? undefined },
            { name: 'BillingStreet', label: 'Billing street', default: a.BillingStreet ?? undefined },
            { name: 'BillingCity', label: 'City', default: a.BillingCity ?? undefined, half: true }, { name: 'BillingState', label: 'State', default: a.BillingState ?? undefined, half: true },
            { name: 'BillingPostalCode', label: 'Postal code', default: a.BillingPostalCode ?? undefined, half: true }, { name: 'BillingCountry', label: 'Country', default: a.BillingCountry ?? undefined, half: true },
            { name: 'ShippingStreet', label: 'Shipping street', default: a.ShippingStreet ?? undefined },
            { name: 'ShippingCity', label: 'City', default: a.ShippingCity ?? undefined, half: true }, { name: 'ShippingState', label: 'State', default: a.ShippingState ?? undefined, half: true },
            { name: 'ShippingPostalCode', label: 'Postal code', default: a.ShippingPostalCode ?? undefined, half: true }, { name: 'ShippingCountry', label: 'Country', default: a.ShippingCountry ?? undefined, half: true },
            { name: 'AnnualRevenue', label: 'Annual revenue', type: 'money', default: a.AnnualRevenue != null ? (Number(a.AnnualRevenue) / 100).toFixed(2) : undefined, half: true },
            { name: 'NumberOfEmployees', label: 'Employees', type: 'number', default: a.NumberOfEmployees != null ? String(a.NumberOfEmployees) : undefined, half: true },
            { name: 'Rating', label: 'Rating', type: 'select', default: a.Rating ?? undefined, options: ['Hot', 'Warm', 'Cold'].map((v) => ({ value: v, label: v })), half: true },
            { name: 'Ownership', label: 'Ownership', type: 'select', default: a.Ownership ?? undefined, options: ['Public', 'Private', 'Subsidiary', 'Other'].map((v) => ({ value: v, label: v })), half: true },
            { name: 'AccountSource', label: 'Account source', type: 'select', default: a.AccountSource ?? undefined, options: ['Referral', 'Website', 'Event', 'Outbound', 'Partner', 'LinkedIn', 'Other'].map((v) => ({ value: v, label: v })), half: true },
            { name: 'AccountNumber', label: 'Account number', default: a.AccountNumber ?? undefined, half: true },
            { name: 'Site', label: 'Site', default: a.Site ?? undefined },
            { name: 'Description', label: 'About', type: 'textarea', default: a.Description ?? undefined },
          ]} />}
        </>} />

      <Card className="mb-8 grid grid-cols-2 divide-rule-soft max-md:divide-y md:grid-cols-4 md:divide-x">
        <Stat label="Located" value={place || '—'} sub={a.BillingCountry && place !== a.BillingCountry ? String(a.BillingCountry) : undefined} />
        <Stat label="Client since" value={niceDate(summary.clientSince) ?? '—'} sub={summary.clientSince ? 'start of the first project' : 'no project has started'} />
        <Stat label="Projects" value={summary.projects ? summary.projects.total : '—'} sub={summary.projects ? `${summary.projects.active} active` : undefined} />
        <Stat label="Deals" value={summary.openDeals + summary.wonDeals} sub={`${summary.openDeals} open · ${summary.wonDeals} won`} />
      </Card>

      {t && (
        <Card className="mb-8 grid grid-cols-2 divide-rule-soft max-md:divide-y md:grid-cols-4 md:divide-x">
          <Stat label="Hours, lifetime" value={fmtHours(t.minutes)} />
          {t.revenue != null && <Stat label="Lifetime revenue" value={fmtMoney(t.revenue, true)} />}
          {t.totalCost != null && <Stat label="Lifetime cost" value={fmtMoney(t.totalCost, true)} />}
          {t.margin != null && <Stat label="Lifetime margin" value={t.marginPercent != null ? `${t.marginPercent}%` : '—'} sub={fmtMoney(t.margin, true)} tone={t.margin < 0 ? 'negative' : undefined} />}
        </Card>
      )}

      <RecordColumns
        left={<>
          <Section title="Summary">
            <Facts items={[
              { label: 'Name', value: a.Name },
              { label: 'Status', value: a.Status },
              { label: 'Located', value: place },
              { label: 'Billing address', value: billing.length ? billing.join('\n') : null },
              { label: 'Phone', value: a.Phone ? <a className={link} href={`tel:${a.Phone}`}>{a.Phone}</a> : null },
              { label: 'Website', value: website },
              { label: 'First project', value: first ? <RecordLink href={`/projects/${first.Id}`}>{first.Name}</RecordLink> : summary.projects ? 'None yet' : null },
              { label: 'Start date', value: niceDate(first?.startDate ?? summary.clientSince) },
              { label: 'Projects', value: summary.projects ? `${summary.projects.total} in all, ${summary.projects.active} active` : null },
              { label: 'Parent company', value: people.parent ? <RecordLink href={`/accounts/${people.parent.Id}`}>{String(people.parent.Name)}</RecordLink> : null },
              { label: 'Referred by', value: people.referredBy ? <RecordLink href={`/crm/contacts/${people.referredBy.Id}`}>{String(people.referredBy.Name)}</RecordLink> : null },
              { label: 'About', value: a.Description },
            ]} />
          </Section>
          <Properties ctx={ctx} object="Account" row={a} title="More details"
            omit={['Type', 'Industry', 'Status', 'Website', 'Phone', 'BillingStreet', 'BillingCity', 'BillingState', 'BillingPostalCode', 'BillingCountry', 'ParentId', 'ReferredByContactId', 'Description']}
            extra={[{ label: 'Type', value: String(a.Type ?? '') }, ...(a.Industry ? [{ label: 'Industry', value: String(a.Industry) }] : [])]} />
        </>}
        center={crmView ? <Timeline ctx={ctx} target={target} before={before} show={show} href={`/accounts/${id}`} /> : null}
        right={<>
          <Section title="People who work here" actions={manage && (
            <RecordForm kind="record" object="Contact" fixed={{ AccountId: a.Id }} title="New contact" trigger="New contact" variant="secondary" fields={[
              { name: 'FirstName', label: 'First name', half: true }, { name: 'LastName', label: 'Last name', required: true, half: true },
              { name: 'Title', label: 'Title' }, { name: 'Email', label: 'Email', half: true }, { name: 'Phone', label: 'Phone', half: true },
            ]} />
          )}>
            <RelatedList empty="No contacts work here yet.">
              {people.staff.map((p) => (
                <li key={p.Id as string} className="min-w-0 px-5 py-3">
                  <div><RecordLink href={`/crm/contacts/${p.Id}`}>{String(p.Name)}</RecordLink>{p.Title && <span className="text-ink-soft"> · {String(p.Title)}</span>}</div>
                  {reach(p) && <div className="text-[14px] text-ink-soft [overflow-wrap:anywhere]">{reach(p)}</div>}
                </li>
              ))}
            </RelatedList>
          </Section>

          <Section title="Related people" actions={manage && <>
            <ActionDialog target={target} action={relateAction} title="Relate a person" trigger="Add" done="Relationship saved"
              lead="Someone connected to this company who does not work here: an advisor, a board member, a referral source."
              fields={[
                { name: 'contact', label: 'Contact', type: 'select', required: true, options: contactOptions },
                { name: 'role', label: 'Role', type: 'select', required: true, default: 'Other', options: ROLES },
                { name: 'notes', label: 'Notes' },
              ]} />
            <ActionDialog target={target} action={setReferrerAction} title="Referred by" trigger="Referred by" done="Referrer saved"
              lead="The person who introduced this company. Leave it empty to clear."
              fields={[{ name: 'referrer', label: 'Contact', type: 'select', default: people.referredBy ? String(people.referredBy.Id) : undefined, options: contactOptions }]} />
          </>}>
            <RelatedList empty="Nobody else is related to this company yet.">
              {[
                ...(people.referredBy ? [(
                  <li key="referrer" className="flex min-w-0 items-center justify-between gap-3 px-5 py-3">
                    <div className="min-w-0"><RecordLink href={`/crm/contacts/${people.referredBy.Id}`}>{String(people.referredBy.Name)}</RecordLink><div className="text-[13px] text-ink-soft">Referred this company</div></div>
                  </li>
                )] : []),
                ...people.related.map((r) => (
                  <li key={r.relationId} className="flex min-w-0 items-center justify-between gap-3 px-5 py-3">
                    <div className="min-w-0">
                      <RecordLink href={`/crm/contacts/${r.contact.Id}`}>{String(r.contact.Name)}</RecordLink>
                      <div className="text-[13px] text-ink-soft [overflow-wrap:anywhere]">{[r.role, r.isActive ? null : 'ended', r.notes].filter(Boolean).join(' · ')}</div>
                    </div>
                    {manage && r.relationId && <RowAction target={target} action={unrelateAction} arg={r.relationId} label="Remove" done="Relationship removed" confirmText={`Remove ${String(r.contact.Name)} from this company's related people?`} />}
                  </li>
                )),
              ]}
            </RelatedList>
          </Section>

          {(contractList || projects) && (
            <Section title="Contracts and projects">
              <RelatedList empty="No contracts or projects yet.">
                {[
                  ...(contractList?.records ?? []).map((c) => (
                    <li key={c.Id} className="flex min-w-0 items-center justify-between gap-3 px-5 py-3">
                      <div className="min-w-0"><RecordLink href={`/contracts/${c.Id}`}>{c.Name}</RecordLink><div className="num text-[13px] text-ink-soft">{c.ContractNumber} · {c.StartDate}{c.EndDate && ` to ${c.EndDate}`}</div></div>
                      <StatusBadge status={c.Status} />
                    </li>
                  )),
                  ...(projects?.records ?? []).map((p) => (
                    <li key={p.Id} className="flex min-w-0 items-center justify-between gap-3 px-5 py-3">
                      <div className="min-w-0"><RecordLink href={`/projects/${p.Id}`}>{p.Name}</RecordLink><div className="num text-[13px] text-ink-soft">Project{p.ProjectNumber ? ` · ${p.ProjectNumber}` : ''}{first?.Id === p.Id ? ' · first project' : ''}</div></div>
                      <StatusBadge status={p.Status} />
                    </li>
                  )),
                ]}
              </RelatedList>
            </Section>
          )}

          {crmView && (
            <Section title="Deals">
              <RelatedList empty="No deals yet.">
                {crmDeals.map((d) => (
                  <li key={d.Id as string} className="flex min-w-0 items-center justify-between gap-3 px-5 py-3">
                    <div className="min-w-0"><RecordLink href={`/crm/deals/${d.Id}`}>{String(d.Name)}</RecordLink><div className="num text-[13px] text-ink-soft">{[d.Amount != null ? fmtMoney(Number(d.Amount), true) : null, d.CloseDate ? `closes ${d.CloseDate}` : null].filter(Boolean).join(' · ')}</div></div>
                    <StatusBadge status={d.Status as string} />
                  </li>
                ))}
              </RelatedList>
            </Section>
          )}

          {people.children.length > 0 && (
            <Section title="Child companies">
              <RelatedList empty="">
                {people.children.map((c) => (
                  <li key={c.Id as string} className="flex min-w-0 items-center justify-between gap-3 px-5 py-3">
                    <div className="min-w-0"><RecordLink href={`/accounts/${c.Id}`}>{String(c.Name)}</RecordLink><div className="text-[13px] text-ink-soft">{crm.relations.placeOf(c)}</div></div>
                    <StatusBadge status={c.Status as string} />
                  </li>
                ))}
              </RelatedList>
            </Section>
          )}
          <Discussion ctx={ctx} target={target} />
        </>}
      />
    </>
  );
}
