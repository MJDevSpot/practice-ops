import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { addToCampaignAction, addToListAction, enrolAction, exitSequenceAction, relateAction, removeFromListAction, setReferrerAction, unrelateAction } from '@/app/(app)/crm/record-actions';
import { ActionDialog, RowAction } from '@/components/crm/client';
import { Discussion, Facts, Properties, RecordColumns, RelatedList, Section, Timeline } from '@/components/crm/panels';
import { contactDeals } from '@/components/crm/record-logic';
import { AddToJourney } from './add-to-journey';
import { salesSequenceOptions } from './sequence-options';
import { ContactP3Panel } from '@/components/marketing/contact-p3-panel';
import { ContactTextPanel } from '@/components/marketing/texts/contact-text-panel';
import { RecordForm } from '@/components/record-form';
import { PageHeader, RecordLink, StatusBadge } from '@/components/ui';
import { fmtMoney } from '@/platform/money';
import { crm, has, marketing, OpsError, records, type Ctx } from '@/services';

export const metadata = { title: 'Contact' };

const missing = (e: unknown) => { if (e instanceof OpsError && e.code === 'NOT_FOUND') notFound(); throw e; };
const ROLES = ['Employee', 'Former employee', 'Owner', 'Board member', 'Advisor', 'Consultant', 'Referral source', 'Partner', 'Vendor', 'Other'].map((v) => ({ value: v, label: v }));
const STAGES = ['Subscriber', 'Lead', 'Qualified', 'Opportunity', 'Customer', 'Former customer'].map((v) => ({ value: v, label: v }));
const link = 'font-semibold text-ink underline decoration-rule decoration-2 underline-offset-4 hover:decoration-navy';
const opts = (rows: Record<string, unknown>[]) => rows.map((r) => ({ value: String(r.Id), label: String(r.Name) }));
const names = (ctx: Ctx, object: string, where: records.Filter[] = []) =>
  records.query(ctx, object, { fields: ['Name'], where, orderBy: [{ field: 'Name' }], limit: 500 }).then((r) => r.records, () => [] as Record<string, unknown>[]);

/**
 * A contact: how to reach them, the companies they belong to and are related to, who referred them and whom they
 * referred, their deals, the lists, sequences and campaigns they are in, and their history. A contact may have no company.
 */
export default async function ContactPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ before?: string; show?: string }> }) {
  const [{ id }, { before, show }] = await Promise.all([params, searchParams]);
  const ctx = await screenCtx();
  if (!has(ctx, 'crm.view')) notFound();
  const c = await records.get(ctx, 'Contact', id).catch(missing);
  const target = { type: 'Contact' as const, id };
  const manage = has(ctx, 'crm.manage');
  const mktView = has(ctx, 'marketing.view');
  const mktEdit = has(ctx, 'marketing.edit');
  const canEnrol = has(ctx, 'marketing.send') || has(ctx, 'marketing.salesSequences');
  const [rel, deals, member, accounts, contacts, lists, sequences, campaigns] = await Promise.all([
    crm.relations.contactRelations(ctx, id),
    contactDeals(ctx, id),
    mktView ? marketing.memberships.contactMemberships(ctx, id).catch(() => null) : null,
    manage ? names(ctx, 'Account') : [],
    manage ? names(ctx, 'Contact') : [],
    mktEdit ? records.query(ctx, 'List', { fields: ['Name', 'Purpose'], where: [{ field: 'Kind', value: 'Static' }], orderBy: [{ field: 'Name' }], limit: 500 }).then((r) => r.records, () => []) : [],
    canEnrol ? salesSequenceOptions(ctx) : [],
    mktEdit ? records.query(ctx, 'Campaign', { fields: ['Name', 'Status'], orderBy: [{ field: 'Name' }], limit: 500 }).then((r) => r.records.filter((s) => s.Status === 'Planned' || s.Status === 'Active'), () => []) : [],
  ]);
  const account = rel.account;
  const href = `/crm/contacts/${id}`;
  const others = opts(contacts.filter((x) => x.Id !== id));
  const inList = new Set(member?.lists.map((l) => l.id));
  const tel = (v: unknown) => (v ? <a className={link} href={`tel:${String(v)}`}>{String(v)}</a> : null);

  return (
    <>
      <PageHeader eyebrow={[c.Title, account?.Name].filter(Boolean).join(' · ') || 'Contact'} title={String(c.Name)} lead={[c.Email, c.Phone ?? c.MobilePhone].filter(Boolean).join(' · ') || undefined}
        actions={<>
          {c.LifecycleStage ? <StatusBadge status={String(c.LifecycleStage)} /> : null}
          {records.canWrite(ctx, 'Contact', 'edit') && <RecordForm kind="update" object="Contact" id={id} title="Edit contact" trigger="Edit" variant="secondary" fields={[
            { name: 'FirstName', label: 'First name', default: c.FirstName ?? undefined, half: true }, { name: 'LastName', label: 'Last name', required: true, default: c.LastName ?? undefined, half: true },
            { name: 'Title', label: 'Title', default: c.Title ?? undefined, half: true }, { name: 'Department', label: 'Department', default: c.Department ?? undefined, half: true },
            { name: 'AccountId', label: 'Company', type: 'select', default: c.AccountId ?? undefined, options: opts(accounts) },
            { name: 'Email', label: 'Email', default: c.Email ?? undefined },
            { name: 'Phone', label: 'Phone', default: c.Phone ?? undefined, half: true }, { name: 'MobilePhone', label: 'Mobile', default: c.MobilePhone ?? undefined, half: true },
            { name: 'PreferredContactMethod', label: 'Prefers', type: 'select', default: c.PreferredContactMethod ?? undefined, options: ['Email', 'Phone', 'Text'].map((v) => ({ value: v, label: v })), half: true },
            { name: 'LifecycleStage', label: 'Lifecycle stage', type: 'select', default: c.LifecycleStage ?? undefined, options: STAGES, half: true },
            { name: 'Salutation', label: 'Salutation', type: 'select', default: c.Salutation ?? undefined, options: ['Mr.', 'Ms.', 'Mrs.', 'Mx.', 'Dr.', 'Prof.'].map((v) => ({ value: v, label: v })), half: true },
            { name: 'Birthdate', label: 'Birthdate', type: 'date', default: c.Birthdate ?? undefined, half: true },
            { name: 'MailingStreet', label: 'Mailing street', default: c.MailingStreet ?? undefined },
            { name: 'MailingCity', label: 'City', default: c.MailingCity ?? undefined, half: true }, { name: 'MailingState', label: 'State', default: c.MailingState ?? undefined, half: true },
            { name: 'MailingPostalCode', label: 'Postal code', default: c.MailingPostalCode ?? undefined, half: true }, { name: 'MailingCountry', label: 'Country', default: c.MailingCountry ?? undefined, half: true },
            { name: 'AssistantName', label: 'Assistant', default: c.AssistantName ?? undefined, half: true }, { name: 'AssistantPhone', label: 'Assistant phone', default: c.AssistantPhone ?? undefined, half: true },
            { name: 'DoNotCall', label: 'Do not call', type: 'bool', default: String(c.DoNotCall === true) },
            { name: 'LinkedInUrl', label: 'LinkedIn', type: 'url', default: c.LinkedInUrl ?? undefined },
            { name: 'Description', label: 'About', type: 'textarea', default: c.Description ?? undefined },
          ]} />}
        </>} />
      <RecordColumns
        left={<>
          <Section title="Contact info">
            <Facts items={[
              { label: 'Company', value: account ? <RecordLink href={`/accounts/${account.Id}`}>{String(account.Name)}</RecordLink> : 'No company' },
              { label: 'Title', value: [c.Title, c.Department].filter(Boolean).join(', ') },
              { label: 'Email', value: c.Email ? <a className={link} href={`mailto:${c.Email}`}>{String(c.Email)}</a> : null },
              { label: 'Phone', value: tel(c.Phone) },
              { label: 'Mobile', value: tel(c.MobilePhone) },
              { label: 'Prefers', value: c.PreferredContactMethod },
              { label: 'LinkedIn', value: c.LinkedInUrl ? <a className={link} href={String(c.LinkedInUrl)} rel="noreferrer noopener" target="_blank">Profile</a> : null },
              { label: 'Time zone', value: c.TimeZone },
              { label: 'Referred by', value: rel.referredBy ? <RecordLink href={`/crm/contacts/${rel.referredBy.Id}`}>{String(rel.referredBy.Name)}</RecordLink> : null },
              { label: 'About', value: c.Description },
            ]} />
          </Section>
          <Properties ctx={ctx} object="Contact" row={c} title="More details"
            omit={['AccountId', 'FirstName', 'LastName', 'Title', 'Department', 'Email', 'Phone', 'MobilePhone', 'PreferredContactMethod', 'LinkedInUrl', 'TimeZone', 'ReferredByContactId', 'Description', 'TextNumber']} />
        </>}
        center={<Timeline ctx={ctx} target={target} before={before} show={show} href={href} />}
        right={<>
          <Section title="Companies" actions={manage && (
            <ActionDialog target={target} action={relateAction} title="Relate a company" trigger="Add" done="Relationship saved"
              lead="A company this person is connected to but does not work at. Change where they work with Edit."
              fields={[
                { name: 'account', label: 'Company', type: 'select', required: true, options: opts(accounts.filter((a) => a.Id !== c.AccountId)) },
                { name: 'role', label: 'Role', type: 'select', required: true, default: 'Other', options: ROLES },
                { name: 'notes', label: 'Notes' },
              ]} />
          )}>
            <RelatedList empty="Not related to any company yet.">
              {[
                ...(account ? [(
                  <li key="works" className="flex min-w-0 items-center justify-between gap-3 px-5 py-3">
                    <div className="min-w-0"><RecordLink href={`/accounts/${account.Id}`}>{String(account.Name)}</RecordLink><div className="text-[13px] text-ink-soft">{['Works here', c.Title].filter(Boolean).join(' · ')}</div></div>
                    <StatusBadge status={account.Status as string} />
                  </li>
                )] : []),
                ...rel.companies.map((r) => (
                  <li key={r.relationId} className="flex min-w-0 items-center justify-between gap-3 px-5 py-3">
                    <div className="min-w-0"><RecordLink href={`/accounts/${r.account.Id}`}>{String(r.account.Name)}</RecordLink><div className="text-[13px] text-ink-soft [overflow-wrap:anywhere]">{[r.role, r.isActive ? null : 'ended', r.notes].filter(Boolean).join(' · ')}</div></div>
                    {manage && r.relationId && <RowAction target={target} action={unrelateAction} arg={r.relationId} label="Remove" done="Relationship removed" confirmText={`Remove the relationship with ${String(r.account.Name)}?`} />}
                  </li>
                )),
              ]}
            </RelatedList>
          </Section>

          <Section title="Referrals" actions={manage && (
            <ActionDialog target={target} action={setReferrerAction} title="Referred by" trigger="Referred by" done="Referrer saved"
              lead="The person who introduced this contact. Leave it empty to clear."
              fields={[{ name: 'referrer', label: 'Contact', type: 'select', default: rel.referredBy ? String(rel.referredBy.Id) : undefined, options: others }]} />
          )}>
            <RelatedList empty="No referrals in either direction yet.">
              {[
                ...(rel.referredBy ? [(
                  <li key="by" className="min-w-0 px-5 py-3"><RecordLink href={`/crm/contacts/${rel.referredBy.Id}`}>{String(rel.referredBy.Name)}</RecordLink><div className="text-[13px] text-ink-soft">Referred this contact</div></li>
                )] : []),
                ...rel.referredAccounts.map((a) => (
                  <li key={a.Id as string} className="min-w-0 px-5 py-3"><RecordLink href={`/accounts/${a.Id}`}>{String(a.Name)}</RecordLink><div className="text-[13px] text-ink-soft">Company they referred{a.Type ? ` · ${String(a.Type)}` : ''}</div></li>
                )),
                ...rel.referredContacts.map((p) => (
                  <li key={p.Id as string} className="min-w-0 px-5 py-3"><RecordLink href={`/crm/contacts/${p.Id}`}>{String(p.Name)}</RecordLink><div className="text-[13px] text-ink-soft">Person they referred{p.Title ? ` · ${String(p.Title)}` : ''}</div></li>
                )),
              ]}
            </RelatedList>
          </Section>

          <Section title="Deals">
            <RelatedList empty="No deals involve this contact.">
              {deals.map((d) => (
                <li key={d.Id as string} className="flex min-w-0 items-center justify-between gap-3 px-5 py-3">
                  <div className="min-w-0"><RecordLink href={`/crm/deals/${d.Id}`}>{String(d.Name)}</RecordLink><div className="num text-[13px] text-ink-soft">{[d.Amount != null ? fmtMoney(Number(d.Amount), true) : null, d.CloseDate ? `closes ${d.CloseDate}` : null].filter(Boolean).join(' · ')}</div></div>
                  <StatusBadge status={d.Status as string} />
                </li>
              ))}
            </RelatedList>
          </Section>

          {member && (
            <Section title="Lists and campaigns" actions={<>
              {mktEdit && <ActionDialog target={target} action={addToListAction} title="Add to a list" trigger="List" done="Added to the list"
                lead="Pick a call list or a marketing list, or name a new one. Segments fill themselves from their rules."
                fields={[
                  { name: 'list', label: 'Existing list', type: 'select', options: lists.filter((l) => !inList.has(String(l.Id))).map((l) => ({ value: String(l.Id), label: `${String(l.Name)}${l.Purpose === 'Call list' ? ' (call list)' : ''}` })) },
                  { name: 'newName', label: 'Or a new list named', half: true },
                  { name: 'purpose', label: 'Kind of new list', type: 'select', required: true, default: 'Call list', options: [{ value: 'Call list', label: 'Call list' }, { value: 'Marketing', label: 'Marketing list' }], half: true },
                ]} />}
              {canEnrol && sequences.length > 0 && <ActionDialog target={target} action={enrolAction} title="Enrol in a sequence" trigger="Sequence" done="Enrolled"
                lead="The contact starts at the first step. A sequence that is not active yet sends nothing until it is started."
                fields={[{ name: 'sequence', label: 'Sequence', type: 'select', required: true, options: sequences.map((s) => ({ value: String(s.Id), label: `${String(s.Name)} (${String(s.Kind).toLowerCase()}, ${String(s.Status).toLowerCase()})` })) }]} />}
              {mktEdit && campaigns.length > 0 && <ActionDialog target={target} action={addToCampaignAction} title="Add to a campaign" trigger="Campaign" done="Added to the campaign"
                fields={[{ name: 'campaign', label: 'Campaign', type: 'select', required: true, options: opts(campaigns) }]} />}
              {mktView && <AddToJourney target={target} />}
            </>}>
              <RelatedList empty="Not on any list, sequence or campaign yet.">
                {[
                  ...member.lists.map((l) => (
                    <li key={`l-${l.id}`} className="flex min-w-0 items-center justify-between gap-3 px-5 py-3">
                      <div className="min-w-0"><RecordLink href={`/marketing/audiences/lists/${l.id}`}>{l.name}</RecordLink><div className="text-[13px] text-ink-soft">{l.purpose === 'Call list' ? 'Call list' : l.kind === 'Snapshot' ? 'Snapshot list' : 'List'}{l.addedAt ? ` · added ${l.addedAt.slice(0, 10)}` : ''}</div></div>
                      {mktEdit && l.kind === 'Static' && <RowAction target={target} action={removeFromListAction} arg={l.id} label="Remove" done="Removed from the list" />}
                    </li>
                  )),
                  ...member.segments.map((s) => (
                    <li key={`s-${s.id}`} className="min-w-0 px-5 py-3"><RecordLink href={`/marketing/audiences/segments/${s.id}`}>{s.name}</RecordLink><div className="text-[13px] text-ink-soft">Segment · matches its rules</div></li>
                  )),
                  ...member.sequences.map((s) => (
                    <li key={`q-${s.enrollmentId}`} className="flex min-w-0 items-center justify-between gap-3 px-5 py-3">
                      <div className="min-w-0"><RecordLink href={`/marketing/sequences/${s.id}`}>{s.name}</RecordLink>
                        <div className="text-[13px] text-ink-soft">Sequence · {s.status === 'Exited' ? `left${s.exitReason ? ` (${s.exitReason})` : ''}` : s.status.toLowerCase()}{s.stepNumber != null && (s.status === 'Active' || s.status === 'Paused') ? ` · step ${s.stepNumber}` : ''}</div></div>
                      {canEnrol && (s.status === 'Active' || s.status === 'Paused') && <RowAction target={target} action={exitSequenceAction} arg={s.enrollmentId} label="Take out" done="Taken out of the sequence" confirmText={`Take this contact out of ${s.name}?`} />}
                    </li>
                  )),
                  ...member.campaigns.map((m) => (
                    <li key={`c-${m.id}`} className="min-w-0 px-5 py-3"><RecordLink href={`/marketing/campaigns/${m.id}`}>{m.name}</RecordLink><div className="text-[13px] text-ink-soft">Campaign · {m.status.toLowerCase()}</div></li>
                  )),
                ]}
              </RelatedList>
            </Section>
          )}
          <ContactP3Panel id={id} />
          <ContactTextPanel id={id} />
          <Discussion ctx={ctx} target={target} />
        </>}
      />
    </>
  );
}
