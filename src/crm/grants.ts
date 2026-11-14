/**
 * One-time CRM setup (PM, wave 0). Runs on every migrate and app start; each step is guarded by a Setting row so it
 * happens once, even if an owner later undoes it on purpose. Audited on channel Job as the System actor.
 */
import { sql } from 'drizzle-orm';
import { rows, type Db } from '../db/client';
import { grantPermission } from '../domain/access';
import { systemCtx } from '../platform/jobs';
import { withTx, type Ctx } from '../platform/context';
import { create, update } from '../platform/records';
import { domainFromWebsite } from './hooks';

const GRANTS_DONE = 'crm.grantsBackfilled';
const DEFAULTS_DONE = 'crm.defaultsSeeded';
const DOMAINS_DONE = 'crm.domainsBackfilled';

/** Standard stages of the default "Sales" pipeline. Won and Lost requirements are built into the Deal hook. */
export const DEFAULT_STAGES = [
  { name: 'Qualification', probability: 10, group: 'Open', forecastCategory: 'Pipeline', requiredFields: [] },
  { name: 'Discovery', probability: 25, group: 'Open', forecastCategory: 'Pipeline', requiredFields: [] },
  { name: 'Proposal', probability: 50, group: 'Open', forecastCategory: 'Best case', requiredFields: ['Amount', 'PrimaryContactId'] },
  { name: 'Negotiation', probability: 75, group: 'Open', forecastCategory: 'Commit', requiredFields: ['Amount', 'PrimaryContactId'] },
  { name: 'Won', probability: 100, group: 'Won', forecastCategory: 'Closed', requiredFields: [] },
  { name: 'Lost', probability: 0, group: 'Lost', forecastCategory: 'Omitted', requiredFields: [] },
] as const;

const SOURCES = ['Referral', 'Website', 'Event', 'Outbound', 'Partner', 'LinkedIn', 'Other'];
const PICKLISTS: [object: string, field: string, values: string[]][] = [
  ['Deal', 'Source', SOURCES],
  ['Contact', 'Source', SOURCES],
  ['Deal', 'LostReason', ['Price', 'Timing', 'No decision', 'Competitor', 'Not a fit', 'Other']],
  ['Activity', 'Outcome', ['Connected', 'Left voicemail', 'No answer', 'Meeting booked', 'Not interested']],
];

async function done(db: Db, name: string): Promise<boolean> {
  const [hit] = await rows(db, sql`select 1 from "setting" where "name" = ${name} and not "is_deleted"`);
  return !!hit;
}
const mark = (t: Ctx, name: string) => create(t, 'Setting', { Name: name, Value: true }, { system: true });

/**
 * Keeps access unchanged when Account and Contact move to crm.* permissions: every active user holding
 * projects.view, contracts.view or contracts.manage gets crm.view; holders of contracts.manage get crm.manage.
 */
async function backfillGrants(db: Db): Promise<number> {
  if (await done(db, GRANTS_DONE)) return 0;
  const ctx = await systemCtx(db);
  return withTx(ctx, async (t) => {
    const held = await rows<{ user_id: string; permission: string }>(t.db, sql`select g."user_id", g."permission" from "permission_grant" g
      join "app_user" u on u."id" = g."user_id" where not g."is_deleted" and u."is_active" and not u."is_deleted" and u."user_type" <> 'System'`);
    const by = new Map<string, Set<string>>();
    for (const g of held) by.set(g.user_id, (by.get(g.user_id) ?? new Set()).add(g.permission));
    let n = 0;
    for (const [user, perms] of by) {
      const wants: string[] = [];
      if (!perms.has('crm.view') && ['projects.view', 'contracts.view', 'contracts.manage'].some((p) => perms.has(p))) wants.push('crm.view');
      if (!perms.has('crm.manage') && perms.has('contracts.manage')) wants.push('crm.manage');
      for (const permission of wants) { await grantPermission(t, { user, permission }); n++; }
    }
    await mark(t, GRANTS_DONE);
    return n;
  });
}

/**
 * A default "Sales" pipeline when none exists, CRM picklist values when a list is empty, and LifecycleStage on
 * contacts that have none: Customer when their account has a live contract, otherwise Lead.
 */
async function seedDefaults(db: Db): Promise<{ pipeline: boolean; contacts: number }> {
  if (await done(db, DEFAULTS_DONE)) return { pipeline: false, contacts: 0 };
  const ctx = await systemCtx(db);
  return withTx(ctx, async (t) => {
    let pipeline = false;
    const [anyPipeline] = await rows(t.db, sql`select 1 from "pipeline" where not "is_deleted" limit 1`);
    if (!anyPipeline) {
      const p = await create(t, 'Pipeline', { Name: 'Sales', IsDefault: true, SortOrder: 0 }, { system: true });
      for (const [i, s] of DEFAULT_STAGES.entries()) {
        await create(t, 'PipelineStage', {
          Name: s.name, PipelineId: p.Id, SortOrder: i, Probability: s.probability, StageGroup: s.group,
          ForecastCategory: s.forecastCategory, RequiredFields: [...s.requiredFields],
        }, { system: true });
      }
      pipeline = true;
    }
    for (const [object, field, values] of PICKLISTS) {
      const [has] = await rows(t.db, sql`select 1 from "picklist_value" where "object_name" = ${object} and "field_name" = ${field} and not "is_deleted" limit 1`);
      if (has) continue;
      for (const [i, label] of values.entries()) {
        await create(t, 'PicklistValue', { Name: label, ObjectName: object, FieldName: field, SortOrder: i, IsDefault: false }, { system: true });
      }
    }
    const contacts = await rows<{ id: string; customer: boolean }>(t.db, sql`select c."id", exists (select 1 from "contract" k where k."account_id" = c."account_id"
      and not k."is_deleted" and k."status" <> 'Cancelled' and not k."is_internal") as "customer"
      from "contact" c where c."lifecycle_stage" is null and not c."is_deleted"`);
    for (const c of contacts) await update(t, 'Contact', c.id, { LifecycleStage: c.customer ? 'Customer' : 'Lead' }, { system: true });
    await mark(t, DEFAULTS_DONE);
    return { pipeline, contacts: contacts.length };
  });
}

/** Accounts made before Domain existed: each live one with a Website and no Domain gets the Domain its Website gives (shared hosts skipped). */
async function backfillDomains(db: Db): Promise<number> {
  if (await done(db, DOMAINS_DONE)) return 0;
  const ctx = await systemCtx(db);
  return withTx(ctx, async (t) => {
    const accounts = await rows<{ id: string; website: string }>(t.db, sql`select "id", "website" from "account"
      where not "is_deleted" and "domain" is null and "website" is not null and "website" <> ''`);
    let n = 0;
    for (const a of accounts) {
      const domain = domainFromWebsite(a.website);
      if (!domain) continue;
      await update(t, 'Account', a.id, { Domain: domain }, { system: true });
      n++;
    }
    await mark(t, DOMAINS_DONE);
    return n;
  });
}

/** Grant backfill, defaults, then account domains. Idempotent; safe on every start. */
export async function ensureCrmSetup(db: Db): Promise<{ granted: number; pipeline: boolean; contacts: number; domains: number }> {
  const granted = await backfillGrants(db);
  const d = await seedDefaults(db);
  const domains = await backfillDomains(db);
  return { granted, ...d, domains };
}
