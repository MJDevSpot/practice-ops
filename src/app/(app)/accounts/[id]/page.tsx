import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { Discussion, Properties, RecordColumns, RelatedList, Section, Timeline } from '@/components/crm/panels';
import { RecordForm } from '@/components/record-form';
import { Card, EmptyState, PageHeader, RecordLink, Stat, StatusBadge } from '@/components/ui';
import { fmtHours, fmtMoney } from '@/platform/money';
import { contracts, has, OpsError, records, today } from '@/services';

export default async function AccountPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ before?: string }> }) {
  const [{ id }, { before }] = await Promise.all([params, searchParams]);
  const ctx = await screenCtx();
  const a = await records.get(ctx, 'Account', id).catch((e) => { if (e instanceof OpsError && e.code === 'NOT_FOUND') notFound(); throw e; });
  const where = [{ field: 'AccountId', value: a.Id }];
  const [people, deals, projects] = await Promise.all([
    records.query(ctx, 'Contact', { where, orderBy: [{ field: 'Name' }] }),
    has(ctx, 'contracts.view') ? records.query(ctx, 'Contract', { where, orderBy: [{ field: 'StartDate', dir: 'desc' }] }) : null,
    records.query(ctx, 'Project', { where, fields: ['Name', 'Status'] }),
  ]);
  const fin = projects.records.length ? await contracts.projectFinancials(ctx, { projectIds: projects.records.map((p) => p.Id), to: today(ctx) }) : null;
  const t = fin?.total;
  const crmView = has(ctx, 'crm.view');
  const crmDeals = crmView ? (await records.query(ctx, 'Deal', { where, orderBy: [{ field: 'CloseDate', dir: 'desc' }], limit: 100 })).records : [];
  const target = { type: 'Account' as const, id: a.Id as string };
  return (
    <>
      <PageHeader eyebrow={[a.Type, a.Industry].filter(Boolean).join(' · ')} title={a.Name}
        lead={<>{[a.BillingCity, a.BillingState].filter(Boolean).join(', ')}{a.Website && <> · <a className="underline decoration-rule underline-offset-4 hover:decoration-navy" href={a.Website} rel="noreferrer noopener" target="_blank">{String(a.Website).replace(/^https?:\/\//, '')}</a></>}</>}
        actions={<StatusBadge status={a.Status} />} />

      {t && (
        <Card className="mb-8 grid grid-cols-2 divide-rule-soft max-md:divide-y md:grid-cols-4 md:divide-x">
          <Stat label="Hours, lifetime" value={fmtHours(t.minutes)} sub={`${projects.records.length} ${projects.records.length === 1 ? 'project' : 'projects'}`} />
          {t.revenue != null && <Stat label="Lifetime revenue" value={fmtMoney(t.revenue, true)} />}
          {t.totalCost != null && <Stat label="Lifetime cost" value={fmtMoney(t.totalCost, true)} />}
          {t.margin != null && <Stat label="Lifetime margin" value={t.marginPercent != null ? `${t.marginPercent}%` : '—'} sub={fmtMoney(t.margin, true)} tone={t.margin < 0 ? 'negative' : undefined} />}
        </Card>
      )}

      <div className="grid gap-8 lg:grid-cols-2">
        <section aria-labelledby="h-contracts">
          <h2 id="h-contracts" className="mb-3 text-[19px] text-ink">Contracts and projects</h2>
          <Card className="overflow-hidden">
            {!deals?.records.length && !projects.records.length ? <EmptyState title="No contracts yet">Create one from the Contracts page.</EmptyState> : (
              <ul className="divide-y divide-rule-soft">
                {deals?.records.map((c) => (
                  <li key={c.Id} className="flex items-center justify-between gap-3 px-5 py-3">
                    <div><RecordLink href={`/contracts/${c.Id}`}>{c.Name}</RecordLink><div className="num text-[13px] text-ink-soft">{c.ContractNumber} · {c.StartDate}{c.EndDate && ` to ${c.EndDate}`}</div></div>
                    <StatusBadge status={c.Status} />
                  </li>
                ))}
                {projects.records.map((p) => (
                  <li key={p.Id} className="flex items-center justify-between gap-3 px-5 py-3">
                    <div><RecordLink href={`/projects/${p.Id}`}>{p.Name}</RecordLink><div className="text-[13px] text-ink-soft">Project</div></div>
                    <StatusBadge status={p.Status} />
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </section>
        <section aria-labelledby="h-contacts">
          <div className="mb-3 flex items-center justify-between">
            <h2 id="h-contacts" className="text-[19px] text-ink">Contacts</h2>
            {has(ctx, 'crm.manage') && <RecordForm kind="record" object="Contact" fixed={{ AccountId: a.Id }} title="New contact" trigger="New contact" variant="secondary" fields={[
              { name: 'FirstName', label: 'First name', half: true }, { name: 'LastName', label: 'Last name', required: true, half: true },
              { name: 'Title', label: 'Title' }, { name: 'Email', label: 'Email', half: true }, { name: 'Phone', label: 'Phone', half: true },
            ]} />}
          </div>
          <Card className="overflow-hidden">
            {people.records.length === 0 ? <EmptyState title="No contacts yet" /> : (
              <ul className="divide-y divide-rule-soft">
                {people.records.map((p) => (
                  <li key={p.Id} className="px-5 py-3">
                    <div className="font-semibold">{p.Name}{p.Title && <span className="font-normal text-ink-soft"> · {p.Title}</span>}</div>
                    <div className="text-[14px] text-ink-soft">{[p.Email, p.Phone].filter(Boolean).join(' · ')}</div>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </section>
      </div>

      <div className="mt-10">
        <RecordColumns
          left={<Properties ctx={ctx} object="Account" row={a} omit={['Type', 'Industry', 'Status', 'Website']} />}
          center={crmView ? <Timeline ctx={ctx} target={target} before={before} href={`/accounts/${id}`} /> : null}
          right={<>
            {crmView && (
              <Section title="Deals">
                <RelatedList empty="No deals yet.">
                  {crmDeals.map((d) => (
                    <li key={d.Id as string} className="flex items-center justify-between gap-3 px-5 py-3">
                      <div className="min-w-0"><RecordLink href={`/crm/deals/${d.Id}`}>{String(d.Name)}</RecordLink><div className="num text-[13px] text-ink-soft">{[d.Amount != null ? fmtMoney(Number(d.Amount), true) : null, d.CloseDate ? `closes ${d.CloseDate}` : null].filter(Boolean).join(' · ')}</div></div>
                      <StatusBadge status={d.Status as string} />
                    </li>
                  ))}
                </RelatedList>
              </Section>
            )}
            <Discussion ctx={ctx} target={target} />
          </>}
        />
      </div>
    </>
  );
}
