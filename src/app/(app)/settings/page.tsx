import Link from 'next/link';
import { screenCtx } from '@/auth/session';
import { RecordForm } from '@/components/record-form';
import { ThemeToggle } from '@/components/shell';
import { Card, cx, EmptyState, PageHeader, ViaAgent } from '@/components/ui';
import { fmtMoney } from '@/platform/money';
import { OBJECT_LIST } from '@/platform/objects';
import { GROUP_KEYS, GROUPS, PERMISSIONS, VERB_PERMISSIONS, type GroupKey, type PermissionKey } from '@/platform/permissions';
import { access, apiKeys, basecamp, core, crm, has, marketing, records, today } from '@/services';
import { AgentAccessSection } from './agent-access';
import { ApiKeysSection, type ApiKeyRow } from './api-keys';
import { BasecampSection } from './basecamp';
import { CatalogSection, type ProductRow } from './crm-catalog';
import { ImportSection } from './crm-import';
import { TwentyImportSection } from './twenty-import';
import { PipelinesSection, type PipelineRow, type StageRow } from './crm-pipelines';
import { GroupToggle, PermissionToggle, SettingControl } from './controls';
import { CustomFieldsSection, type CustomFieldRow } from './custom-fields';
import { MailboxSection, type MailboxRow } from './mailbox';
import { DomainsSection, type DomainRow } from './mkt-domains';
import { SenderHealthSection, type HealthDomain } from './mkt-health';
import { sesStatus } from './mkt-ops';
import { TrackingSection, type TrackingRow } from './p3-tracking';
import { trackingView } from './p3-ops';
import { MarketingSettingsSection, type MarketingSettingsRow } from './mkt-settings';
import { SubscriptionsSection, type SubscriptionTypeRow } from './mkt-subscriptions';
import { WebhooksSection, type WebhookRow } from './webhooks';

export const metadata = { title: 'Settings' };

const TABS = [['time', 'Time'], ['rates', 'Cost rates'], ['people', 'People and permissions'], ['platform', 'API and integrations'], ['crm', 'CRM'], ['audit', 'Audit log']] as const;

export default async function SettingsPage({ searchParams }: { searchParams: Promise<{ tab?: string; mailbox?: string; basecamp?: string; code?: string }> }) {
  const params = await searchParams;
  const tab = params.tab ?? 'time';
  const ctx = await screenCtx();
  return (
    <>
      <PageHeader title="Settings" lead="Categories, rates, people and the record of every change." />
      <section aria-labelledby="h-appearance" className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rule bg-surface px-4 py-3 shadow-card">
        <div>
          <h2 id="h-appearance" className="text-[16px] text-ink">Appearance</h2>
          <p className="text-[14px] text-ink-soft">Light, dark, or match this device. Saved on this device only.</p>
        </div>
        <ThemeToggle tone="page" />
      </section>
      <nav className="mb-6 flex gap-1 border-b border-rule" aria-label="Settings sections">
        {TABS.map(([k, label]) => (
          <Link key={k} href={`/settings?tab=${k}`} aria-current={tab === k ? 'page' : undefined}
            className={cx('-mb-px border-b-2 px-3.5 py-2.5 text-[15px] font-semibold transition-colors', tab === k ? 'border-ink text-ink' : 'border-transparent text-ink-soft hover:text-ink')}>{label}</Link>
        ))}
      </nav>
      {tab === 'time' && <TimeTab />}
      {tab === 'rates' && (has(ctx, 'money.viewCostRates') ? <RatesTab /> : <Denied what="cost rates" />)}
      {tab === 'people' && <PeopleTab />}
      {tab === 'platform' && <PlatformTab result={params.basecamp ? { outcome: params.basecamp, code: params.code } : undefined} />}
      {tab === 'crm' && <CrmTab mailboxResult={params.mailbox ? { outcome: params.mailbox, code: params.code } : undefined} />}
      {tab === 'audit' && (has(ctx, 'admin.viewAudit') ? <AuditTab /> : <Denied what="the audit log" />)}
    </>
  );
}

const Denied = ({ what }: { what: string }) => <Card><EmptyState title={`You do not have permission to view ${what}`}>Ask a user who manages permissions to grant it.</EmptyState></Card>;

async function TimeTab() {
  const ctx = await screenCtx();
  const [s, cats] = await Promise.all([core.getSettings(ctx), records.query(ctx, 'TimeCategory', { orderBy: [{ field: 'SortOrder' }] })]);
  const can = has(ctx, 'admin.manageSettings');
  const rows: [keyof core.Settings, string, string, { value: string; label: string }[]?][] = [
    ['autoApprove', 'Auto-approve time', 'Entries go straight to Approved. Right for a solo practice.'],
    ['requireCategory', 'Require a category', 'Every entry must carry a category.'],
    ['requireTask', 'Require a task', 'Every entry must sit on a task.'],
    ['requireDescription', 'Require a note', 'Every entry must say what was done.'],
    ['allowFutureEntries', 'Allow future-dated entries', 'Off blocks time logged for a date after today.'],
    ['rounding', 'Rounding', 'Round each entry to the nearest increment.', [{ value: '0', label: 'None' }, { value: '6', label: '6 minutes' }, { value: '15', label: '15 minutes' }]],
    ['weekStart', 'Week starts', 'First day of the week on the Time page.', [{ value: 'Monday', label: 'Monday' }, { value: 'Sunday', label: 'Sunday' }]],
  ];
  return (
    <div className="grid gap-8 lg:grid-cols-2">
      <section><h2 className="mb-3 text-[19px] text-ink">Time rules</h2>
        <Card className="divide-y divide-rule-soft">
          {rows.map(([key, label, help, options]) => (
            <div key={key} className="flex items-center justify-between gap-4 px-5 py-3.5">
              <div><div className="font-semibold">{label}</div><div className="text-[14px] text-ink-soft">{help}</div></div>
              <SettingControl name={key} value={s[key]} options={options} disabled={!can} label={label} />
            </div>
          ))}
        </Card>
      </section>
      <section>
        <div className="mb-3 flex items-center justify-between"><h2 className="text-[19px] text-ink">Time categories</h2>
          {can && <RecordForm kind="record" object="TimeCategory" title="New category" trigger="New category" variant="secondary" fields={[{ name: 'Name', label: 'Name', required: true }]} />}</div>
        <Card className="divide-y divide-rule-soft">
          {cats.records.map((c) => (
            <div key={c.Id} className="flex items-center gap-3 px-5 py-3">
              <span className="size-3 rounded-full ring-1 ring-inset ring-ink/20" style={{ background: c.Color ?? '#dfdacb' }} aria-hidden />
              <span className={cx('flex-1 font-semibold', !c.IsActive && 'text-ink-soft line-through')}>{c.Name}</span>
              <span className="text-[14px] text-ink-soft">{c.IsBillableDefault ? 'Billable by default' : 'Not billable by default'}</span>
            </div>
          ))}
        </Card>
      </section>
    </div>
  );
}

async function RatesTab() {
  const ctx = await screenCtx();
  const [rates, users] = await Promise.all([
    records.query(ctx, 'CostRate', { orderBy: [{ field: 'EffectiveStartDate', dir: 'desc' }] }),
    records.query(ctx, 'User', { fields: ['Name'], orderBy: [{ field: 'Name' }] }),
  ]);
  const name = new Map(users.records.map((u) => [u.Id, u.Name]));
  return (
    <section>
      <div className="mb-3 flex items-center justify-between">
        <div><h2 className="text-[19px] text-ink">Internal cost rates</h2><p className="text-[15px] text-ink-soft">The rate on the work date is copied onto each time entry when it is saved. Changing a rate never rewrites saved entries.</p></div>
        {has(ctx, 'money.manageCostRates') && <RecordForm kind="rate" title="Set a cost rate" lead="This is a human decision. The current open-ended rate ends the day before the new one starts." trigger="Set a rate" decision submitLabel="Confirm rate" variant="secondary" fields={[
          { name: 'user', label: 'Person', type: 'select', required: true, options: users.records.map((u) => ({ value: u.Id, label: u.Name })) },
          { name: 'hourlyCost', label: 'Hourly cost', type: 'money', required: true, half: true },
          { name: 'effectiveStartDate', label: 'Effective from', type: 'date', required: true, default: today(ctx), half: true },
          { name: 'notes', label: 'Note' },
        ]} />}
      </div>
      <Card className="overflow-hidden">
        <table className="w-full">
          <thead><tr><th className="th">Person</th><th className="th text-right">Hourly cost</th><th className="th">Effective</th><th className="th">Note</th></tr></thead>
          <tbody>
            {rates.records.map((r) => (
              <tr key={r.Id} className="row">
                <td className="td font-semibold">{name.get(r.UserId)}</td>
                <td className="td num text-right font-semibold">{fmtMoney(r.HourlyCost)}</td>
                <td className="td num text-ink-soft">{r.EffectiveStartDate} {r.EffectiveEndDate ? `to ${r.EffectiveEndDate}` : 'onward'}</td>
                <td className="td text-ink-soft">{r.Notes ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </section>
  );
}

async function PeopleTab() {
  const ctx = await screenCtx();
  const users = await access.listUsers(ctx);
  const can = has(ctx, 'admin.manageUsers');
  const areas = [...new Set(Object.values(PERMISSIONS).map((p) => p.area))];
  return (
    <section>
      <div className="mb-3 flex items-center justify-between">
        <div><h2 className="text-[19px] text-ink">People and permissions</h2><p className="text-[15px] text-ink-soft">Turn a group on to give someone its standard permissions, then switch single ones off or on. An agent connected through the MCP acts with its user’s permissions and nothing more.</p></div>
        {can && <RecordForm kind="record" object="User" title="Add a person" lead="They start with no permissions. Turn on a group for them below." trigger="Add a person" variant="secondary" fields={[
          { name: 'FirstName', label: 'First name', required: true, half: true }, { name: 'LastName', label: 'Last name', half: true },
          { name: 'Email', label: 'Email', required: true },
          { name: 'UserType', label: 'Type', type: 'select', required: true, default: 'Employee', options: ['Employee', 'Contractor'].map((v) => ({ value: v, label: v })) },
        ]} />}
      </div>
      {can && (
        <div className="mb-6 grid gap-4">
          {users.filter((u) => u.UserType !== 'System').map((u) => {
            const held = new Set<string>((u.grants ?? []).map((g: { permission: string }) => g.permission));
            const on = new Set<GroupKey>(u.groups as GroupKey[]);
            // Admin holds everything, so inside Admin only the administrative switches are listed; the rest sit in their own groups.
            const inside = (g: GroupKey) => (g === 'Admin' ? GROUPS.Admin.permissions.filter((p) => GROUP_KEYS.every((o) => o === 'Admin' || !GROUPS[o].permissions.includes(p))) : GROUPS[g].permissions);
            return (
              <Card key={u.Id} className="p-5">
                <h3 className="text-[17px] font-semibold text-ink">{u.Name}</h3>
                <div className="mt-3 grid gap-3">
                  {GROUP_KEYS.map((g) => {
                    const list = inside(g);
                    const have = list.filter((p) => held.has(p)).length;
                    const customised = on.has(g) && have !== list.length;
                    return (
                      <details key={g} className="rounded-lg border border-rule">
                        <summary className="flex cursor-pointer items-center gap-3 px-4 py-3">
                          <GroupToggle user={u.Id} userName={u.Name} group={g} description={GROUPS[g].description} on={on.has(g)} customised={customised} />
                          <span className="min-w-0 flex-1"><span className="block text-[15px] font-semibold text-ink">{g}</span><span className="block text-[14px] text-ink-soft">{GROUPS[g].description}</span></span>
                          <span className="shrink-0 text-[13px] text-ink-soft">{on.has(g) ? (customised ? `On, ${have} of ${list.length}` : 'On') : have ? `Off, ${have} of ${list.length} held` : 'Off'}</span>
                        </summary>
                        <ul className="grid gap-x-6 gap-y-2 border-t border-rule px-4 py-3 sm:grid-cols-2">
                          {list.map((p) => (
                            <li key={p} className="flex items-center gap-2.5 text-[14px] text-ink">
                              <PermissionToggle user={u.Id} userName={u.Name} permission={p} label={PERMISSIONS[p].label} on={held.has(p)} />
                              <span className={VERB_PERMISSIONS.has(p) ? 'pl-3 text-ink-soft' : undefined}>{PERMISSIONS[p].label}</span>
                            </li>
                          ))}
                        </ul>
                      </details>
                    );
                  })}
                </div>
              </Card>
            );
          })}
        </div>
      )}
      {!can ? <Denied what="other people’s permissions" /> : (
        <details>
          <summary className="mb-3 cursor-pointer text-[15px] font-semibold text-ink">Every permission, person by person</summary>
        <Card className="overflow-x-auto">
          <table className="w-full">
            <thead><tr><th className="th sticky left-0 bg-surface">Permission</th>{users.map((u) => <th key={u.Id} className="th text-center normal-case tracking-normal">{u.Name}</th>)}</tr></thead>
            <tbody>
              {areas.map((area) => [
                <tr key={area} className="border-t border-rule bg-cloud/60"><td colSpan={users.length + 1} className="px-4 py-1.5 text-[12px] font-semibold uppercase tracking-wider text-ink-soft">{area}</td></tr>,
                ...(Object.entries(PERMISSIONS) as [PermissionKey, { area: string; label: string }][]).filter(([, p]) => p.area === area).map(([key, p]) => (
                  <tr key={key} className="row">
                    <td className="td sticky left-0 bg-surface py-2">{p.label}</td>
                    {users.map((u) => <td key={u.Id} className="td py-2 text-center"><PermissionToggle user={u.Id} userName={u.Name} permission={key} label={p.label} on={!!u.grants?.some((g: { permission: string }) => g.permission === key)} /></td>)}
                  </tr>
                )),
              ])}
            </tbody>
          </table>
        </Card>
        </details>
      )}
    </section>
  );
}

/** API keys, webhooks and custom fields; each section appears only for the permission that governs it. */
async function PlatformTab({ result }: { result?: { outcome: string; code?: string } }) {
  const ctx = await screenCtx();
  const canKeys = has(ctx, 'admin.manageApiKeys');
  const canHooks = has(ctx, 'integrations.manageWebhooks');
  const canFields = has(ctx, 'admin.manageSettings');
  const canBasecamp = has(ctx, 'integrations.manageBasecamp');
  // The MCP address is useful to every signed-in user; the rest of the tab needs its own permissions.
  const origin = (process.env.OPS_BASE_URL ?? '').trim().replace(/\/+$/, '') || 'https://ops.example.com';
  const [keys, hooks, fields] = await Promise.all([
    canKeys ? apiKeys.listApiKeys(ctx) : [],
    canHooks ? records.query(ctx, 'WebhookEndpoint', { orderBy: [{ field: 'CreatedDate', dir: 'desc' }], limit: 200 }).then((r) => r.records) : [],
    canFields ? records.query(ctx, 'CustomField', { orderBy: [{ field: 'ObjectName' }, { field: 'SortOrder' }], limit: 500 }).then((r) => r.records) : [],
  ]);
  const bcStatus = canBasecamp ? await basecamp.basecampStatus(ctx) : null;
  const objects = OBJECT_LIST.filter((o) => o.customFields).map((o) => ({ name: o.name, label: o.label }));
  return (
    <div className="grid gap-10">
      <AgentAccessSection url={`${origin}/mcp`} canKeys={canKeys} />
      {canKeys && <ApiKeysSection keys={keys as ApiKeyRow[]} />}
      {canHooks && <WebhooksSection hooks={hooks as WebhookRow[]} />}
      {canFields && <CustomFieldsSection fields={fields as CustomFieldRow[]} objects={objects} />}
      {bcStatus && <BasecampSection status={bcStatus} result={result} />}
    </div>
  );
}

/** Pipelines, service catalog, mailbox and CSV import; each section appears only for the permission that governs it. */
async function CrmTab({ mailboxResult }: { mailboxResult?: { outcome: string; code?: string } }) {
  const ctx = await screenCtx();
  const canConfigure = has(ctx, 'crm.configure');
  const canMail = has(ctx, 'crm.connectMailbox');
  const canImport = has(ctx, 'crm.import');
  const canMkt = has(ctx, 'marketing.configure');
  const canHealth = has(ctx, 'marketing.view');
  const canAutomation = has(ctx, 'automation.view');
  const canBooking = has(ctx, 'booking.manage') || has(ctx, 'booking.manageAll');
  if (!canConfigure && !canMail && !canImport && !canMkt && !canHealth && !canAutomation && !canBooking) return <Denied what="CRM settings" />;
  const [pipelines, stages, dealDesc, products, unitList, mailboxes] = await Promise.all([
    canConfigure ? records.query(ctx, 'Pipeline', { orderBy: [{ field: 'SortOrder' }], limit: 100 }).then((r) => r.records) : [],
    canConfigure ? records.query(ctx, 'PipelineStage', { orderBy: [{ field: 'SortOrder' }], limit: 1000 }).then((r) => r.records) : [],
    canConfigure ? records.describeObject(ctx, 'Deal') : null,
    canConfigure ? records.query(ctx, 'Product', { orderBy: [{ field: 'Name' }], limit: 500 }).then((r) => r.records) : [],
    canConfigure ? records.query(ctx, 'PicklistValue', { where: [{ field: 'ObjectName', value: 'ContractLineItem' }, { field: 'FieldName', value: 'Unit' }, { field: 'IsActive', value: true }], orderBy: [{ field: 'SortOrder' }], limit: 100 }).then((r) => r.records) : [],
    canMail && crm.mailbox.mailboxConfigured() ? records.query(ctx, 'MailboxConnection', { orderBy: [{ field: 'CreatedDate', dir: 'desc' }], limit: 20 }).then((r) => r.records) : [],
  ]);
  const dealFields = dealDesc ? [
    ...dealDesc.fields.filter((f) => !f.readOnly && f.name !== 'Custom').map((f) => ({ name: f.name, label: f.label ?? f.name })),
    ...(dealDesc.customFields as { apiName: string; label: string }[]).map((f) => ({ name: `Custom.${f.apiName}`, label: f.label })),
  ] : [];
  return (
    <div className="grid gap-10">
      {canConfigure && <PipelinesSection pipelines={pipelines as PipelineRow[]} stages={stages as StageRow[]} dealFields={dealFields} />}
      {canConfigure && <CatalogSection products={products as ProductRow[]} units={unitList.map((u) => String(u.Name))} canPrice={has(ctx, 'money.viewRevenue')} />}
      {canMail && <MailboxSection configured={crm.mailbox.missingMailboxSettings().length === 0} envVars={crm.mailbox.missingMailboxSettings()} connections={mailboxes as MailboxRow[]} result={mailboxResult}
        microsoft={{ configured: crm.mailbox.missingMicrosoftSettings().length === 0, envVars: crm.mailbox.missingMicrosoftSettings() }} />}
      {canImport && <ImportSection />}
      {canImport && <TwentyImportSection />}
      {canMkt && <MarketingSections ctx={ctx} />}
      {canHealth && <SenderHealth ctx={ctx} />}
      {canMkt && <TrackingSettings ctx={ctx} />}
      {/* Phase 3 (3.S4): booking page settings and bookings list from ./booking*, behind booking.manage. */}
      {/* Phase 4 (4.S2): text settings at ./texts*, behind marketing.configure. */}
      {(canAutomation || canBooking || canMkt) && (
        <nav aria-label="Automation and booking settings" className="flex flex-wrap gap-4 text-[15px]">
          {canAutomation && <Link href="/settings/automation" className="font-semibold text-ink underline decoration-rule decoration-2 underline-offset-4">Automation rules</Link>}
          {canBooking && <Link href="/settings/booking" className="font-semibold text-ink underline decoration-rule decoration-2 underline-offset-4">Booking pages</Link>}
          {canMkt && <Link href="/settings/texts" className="font-semibold text-ink underline decoration-rule decoration-2 underline-offset-4">Texts</Link>}
          {([['privacy.manage', '/settings/privacy', 'Privacy requests'], ['ops.configure', '/settings/retention', 'Retention'], ['marketing.view', '/settings/alerts', 'Alerts']] as const).filter(([p]) => has(ctx, p)).map(([, href, label]) => <Link key={href} href={href} className="font-semibold text-ink underline decoration-rule decoration-2 underline-offset-4">{label}</Link>)}
        </nav>
      )}
    </div>
  );
}

/** Website tracking settings and the embed snippet (marketing.configure). */
async function TrackingSettings({ ctx }: { ctx: Awaited<ReturnType<typeof screenCtx>> }) {
  const v = await trackingView(ctx);
  return <TrackingSection settings={v.settings as unknown as TrackingRow} snippet={v.snippet} canEdit={has(ctx, 'marketing.configure')} />;
}

/** Sending domains, subscription types and marketing settings (marketing.configure). */
async function MarketingSections({ ctx }: { ctx: Awaited<ReturnType<typeof screenCtx>> }) {
  const [domains, types, settings] = await Promise.all([
    records.query(ctx, 'SendingDomain', { orderBy: [{ field: 'CreatedDate', dir: 'asc' }], limit: 100 }).then((r) => r.records),
    records.query(ctx, 'SubscriptionType', { orderBy: [{ field: 'SortOrder' }, { field: 'Name' }], limit: 200 }).then((r) => r.records),
    marketing.settingsRow(ctx),
  ]);
  const day = today(ctx);
  const rows = domains.map((d) => ({ ...d, limitToday: marketing.domains.warmupLimit(d, day) })) as unknown as DomainRow[];
  return (
    <>
      <DomainsSection domains={rows} ses={sesStatus()} today={day} />
      <SubscriptionsSection types={types as unknown as SubscriptionTypeRow[]} />
      <MarketingSettingsSection settings={settings as unknown as MarketingSettingsRow} aiAvailable={marketing.ai.aiAvailable()} />
    </>
  );
}

/** Last 30 days per sending domain (marketing.view). */
async function SenderHealth({ ctx }: { ctx: Awaited<ReturnType<typeof screenCtx>> }) {
  const domains = await records.query(ctx, 'SendingDomain', { where: [{ field: 'Purpose', value: 'Sending' }], orderBy: [{ field: 'CreatedDate', dir: 'asc' }], limit: 100 }).then((r) => r.records);
  const out = await Promise.all(domains.map(async (d) => ({ Id: d.Id, Name: d.Name, days: await marketing.reports.senderHealth(ctx, { domainId: d.Id as string, days: 30 }) })));
  return <SenderHealthSection domains={out as unknown as HealthDomain[]} />;
}

async function AuditTab() {
  const ctx = await screenCtx();
  const [events, users] = await Promise.all([
    records.query(ctx, 'AuditEvent', { orderBy: [{ field: 'EventDate', dir: 'desc' }], limit: 120 }),
    records.query(ctx, 'User', { fields: ['Name'] }),
  ]);
  const name = new Map(users.records.map((u) => [u.Id, u.Name]));
  const summary = (v: Record<string, unknown> | null) => (v ? Object.entries(v).filter(([, x]) => x != null && x !== false).slice(0, 4).map(([k, x]) => `${k}: ${typeof x === 'object' ? '…' : String(x).slice(0, 40)}`).join(' · ') : '');
  return (
    <section>
      <h2 className="mb-1 text-[19px] text-ink">Audit log</h2>
      <p className="mb-3 text-[15px] text-ink-soft">Append-only. Who changed what, when, and through which door. The database refuses edits to this table.</p>
      <Card className="overflow-x-auto">
        <table className="w-full">
          <thead><tr><th className="th">When</th><th className="th">Who</th><th className="th">Door</th><th className="th">Change</th><th className="th">Detail</th></tr></thead>
          <tbody>
            {events.records.map((e) => (
              <tr key={e.Id} className="row">
                <td className="td num whitespace-nowrap text-[14px] text-ink-soft">{new Date(e.EventDate).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: ctx.actor.timeZone })}</td>
                <td className="td whitespace-nowrap">{name.get(e.ActorUserId)}</td>
                <td className="td whitespace-nowrap">{e.Channel === 'MCP' ? <ViaAgent label={e.ClientName ?? 'agent'} /> : <span className="text-[14px] text-ink-soft">{e.Channel === 'Job' ? `Job${e.ClientName ? `: ${e.ClientName}` : ''}` : 'Screen'}</span>}</td>
                <td className="td whitespace-nowrap"><span className="font-semibold">{e.Action}</span> <span className="text-ink-soft">{e.ObjectType}</span></td>
                <td className="td max-w-md truncate text-[14px] text-ink-soft" title={summary(e.After)}>{e.RecordName}{e.After && <span> · {summary(e.After)}</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </section>
  );
}
