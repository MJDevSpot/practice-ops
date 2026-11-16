/** Phase 5 wave 0 (package 5.0): registry, migrations, guards, defaults, presets, adapter seam, report allow-list. */
import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { rows } from '../src/db/client';
import * as adsNs from '../src/marketing/ads-index';
import { AD_PLATFORMS, CHANNELS, P5_OBJECTS } from '../src/marketing/ads-objects';
import { adAdapter, fakeAdAdapter, setAdAdapter } from '../src/marketing/ads-types';
import { CONSENT_SOURCES } from '../src/marketing/objects';
import * as reportsNs from '../src/marketing/reports-index';
import { REPORT_ALLOW, REPORT_OBJECTS } from '../src/marketing/reports-types';
import { attributionSettingsRow, ensureP5Setup } from '../src/marketing/setup';
import { submitExternal } from '../src/marketing/submit';
import { P5_TOOLS } from '../src/mcp/p5-tools';
import { TOOLS } from '../src/mcp/tools';
import { col } from '../src/platform/fields';
import * as ledger from '../src/platform/ledger';
import { OBJECTS } from '../src/platform/objects';
import { PERMISSIONS, PRESETS } from '../src/platform/permissions';
import { create, describeObject, query } from '../src/platform/records';
import { world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const fails = (p: Promise<unknown>) => p.then(() => 'OK', (e: unknown) => String((e as { cause?: unknown }).cause ?? e));

let w: World;
beforeAll(async () => { w = await world(); });
afterEach(() => { for (const p of AD_PLATFORMS) setAdAdapter(p, null); });
const at = () => w.owner.now.toISOString();

describe('registry and migrations', () => {
  it('describes and migrates every new object', async () => {
    expect(P5_OBJECTS.map((o) => o.name)).toEqual([
      'AdAccount', 'AdEntity', 'LeadGenForm', 'AttributionSettings', 'ReportDefinition', 'Dashboard',
      'AdSpendDaily', 'Touchpoint', 'AttributionResult', 'ConversionUpload',
    ]);
    expect(P5_OBJECTS.filter((o) => o.ledger).map((o) => o.name)).toEqual(['AdSpendDaily', 'Touchpoint', 'AttributionResult', 'ConversionUpload']);
    for (const o of P5_OBJECTS) {
      expect(OBJECTS[o.name], o.name).toBe(o);
      expect((await describeObject(w.owner, o.name)).name).toBe(o.name);
      const cols = await rows<{ column_name: string }>(w.handle.db, sql`select column_name from information_schema.columns where table_name = ${o.table}`);
      for (const f of Object.keys(o.fields)) expect(cols.map((c) => c.column_name), `${o.name}.${f}`).toContain(col(f));
    }
    expect(P5_OBJECTS.filter((o) => o.group === 'Reports').map((o) => o.name)).toEqual(['ReportDefinition', 'Dashboard']);
    expect(OBJECTS.AdAccount!.fields.TokenCiphertext).toMatchObject({ kind: 'LongText', secret: true });
    expect(OBJECTS.AdAccount!.fields.ConsentMode).toBeUndefined();
  });

  it('adds Contact.LatestTouch, WebSession.ClickIds, FormSubmission.ExternalId and the LeadGen values', async () => {
    const has = async (table: string, column: string) =>
      (await rows(w.handle.db, sql`select 1 from information_schema.columns where table_name = ${table} and column_name = ${column}`)).length;
    expect(await has('contact', 'latest_touch')).toBe(1);
    expect(await has('web_session', 'click_ids')).toBe(1);
    expect(await has('form_submission', 'external_id')).toBe(1);
    expect(OBJECTS.Contact!.fields.LatestTouch!.computed).toBe(true);
    expect(OBJECTS.WebSession!.fields.ClickIds!.computed).toBe(true);
    expect(OBJECTS.FormSubmission!.fields.Channel!.values).toContain('LeadGen');
    expect(CONSENT_SOURCES).toContain('LeadGen');
    expect(CHANNELS).toEqual(['PaidSearch', 'PaidSocial', 'Email', 'OrganicSearch', 'OrganicSocial', 'Referral', 'Direct', 'Text', 'Other']);
  });

  it('spreads P5_TOOLS into TOOLS and exposes the ads and reports namespaces', async () => {
    for (const t of P5_TOOLS) expect(TOOLS).toContain(t);
    expect(typeof adsNs.accounts.startConnect).toBe('function');
    expect(typeof reportsNs.revenue.campaignRevenueReport).toBe('function');
    expect(await fails(submitExternal(w.owner, { formId: 'frm_x', externalId: 'li:1', values: {}, touch: { at: at() }, consents: [], submittedAt: w.owner.now }))).not.toMatch(/not implemented/);
  });
});

describe('defaults', () => {
  it('creates the attribution settings and the LinkedIn Lead Gen source once', async () => {
    expect((await ensureP5Setup(w.handle.db)).seeded).toBe(false);
    const s = await attributionSettingsRow(w.owner);
    expect(s).toMatchObject({
      DefaultModel: 'PositionBased', PositionWeights: { first: 40, middle: 20, last: 40 }, LookbackDays: 90,
      KeyPagePrefixes: ['/pricing', '/contact'], QualifiedStageIds: [],
    });
    expect((await query(w.owner, 'AttributionSettings', {})).records).toHaveLength(1);
    const values = await rows(w.handle.db, sql`select 1 from "picklist_value" where "object_name" = 'Contact' and "field_name" = 'Source' and "name" = 'LinkedIn Lead Gen' and not "is_deleted"`);
    expect(values).toHaveLength(1);
  });
});

describe('permissions', () => {
  it('adds the Phase 5 keys', () => {
    expect(PERMISSIONS['ads.sendConversions'].human).toBe(true);
    for (const k of ['ads.view', 'ads.connect', 'reports.view', 'reports.edit'] as const) {
      expect(PERMISSIONS[k], k).toBeDefined();
      expect('human' in PERMISSIONS[k], k).toBe(false);
    }
  });

  it('gives each preset exactly its keys', () => {
    const p5 = (preset: string) => PRESETS[preset]!.permissions.filter((k) => k.startsWith('ads.') || k.startsWith('reports.')).sort();
    expect(p5('Marketing')).toEqual(['ads.connect', 'ads.view', 'reports.edit', 'reports.view']);
    expect(p5('Sales')).toEqual(['reports.view']);
    expect(p5('Bookkeeper')).toEqual(['reports.view']);
    expect(p5('Delivery lead')).toEqual([]);
    expect(p5('Contributor')).toEqual([]);
    expect(p5('Owner')).toEqual(['ads.connect', 'ads.sendConversions', 'ads.view', 'reports.edit', 'reports.view']);
    for (const p of Object.keys(PRESETS)) expect(new Set(PRESETS[p]!.permissions).size, p).toBe(PRESETS[p]!.permissions.length);
  });
});

describe('guards', () => {
  it('refuses plain Google, Meta and LinkedIn tokens in ad_account.token_ciphertext', async () => {
    const acct = await create(w.owner, 'AdAccount', { Name: 'Guard', Platform: 'Google', ExternalAccountId: 'g-guard' }, { system: true });
    for (const plain of ['ya29.a0AfH6SM', 'EAAGm0PX4ZCps', 'AQXdSP_k3l']) {
      expect(await fails(rows(w.handle.db, sql`update "ad_account" set "token_ciphertext" = ${plain} where "id" = ${acct.Id}`)), plain).toMatch(/ck_ad_account_token_sealed|check constraint/);
    }
    await rows(w.handle.db, sql`update "ad_account" set "token_ciphertext" = 'v1.sealed.ciphertext' where "id" = ${acct.Id}`);
    await rows(w.handle.db, sql`update "ad_account" set "token_ciphertext" = null where "id" = ${acct.Id}`);
  });

  it('keeps one form submission per external id and one attribution row per deal, moment, model and touchpoint', async () => {
    const s = { FormId: 'frm_g', Channel: 'LeadGen', Status: 'Accepted', SubmittedAt: at() };
    await ledger.append(w.owner, 'FormSubmission', [{ ...s, DedupeKey: 'g1', ExternalId: 'li:1' }, { ...s, DedupeKey: 'g2' }, { ...s, DedupeKey: 'g3' }]);
    expect(await code(ledger.append(w.owner, 'FormSubmission', [{ ...s, DedupeKey: 'g4', ExternalId: 'li:1' }]))).not.toBe('OK');
    const r = { DealId: 'dea_g', Moment: 'Created', Model: 'Linear', Channel: 'Unattributed', Weight: 10_000, ComputedAt: at() };
    await ledger.append(w.owner, 'AttributionResult', [r, { ...r, Moment: 'Won' }]);
    expect(await code(ledger.append(w.owner, 'AttributionResult', [r]))).not.toBe('OK');
    await ledger.append(w.owner, 'AttributionResult', [{ ...r, TouchpointId: 'tch_1', Channel: 'Direct' }]);
    expect(await code(ledger.append(w.owner, 'AttributionResult', [{ ...r, TouchpointId: 'tch_1', Channel: 'Direct' }]))).not.toBe('OK');
  });
});

describe('adapter seam', () => {
  it('refuses an unconfigured platform and returns a registered one', async () => {
    expect(() => adAdapter('Google')).toThrow(expect.objectContaining({ code: 'UNAVAILABLE' }));
    setAdAdapter('Google', fakeAdAdapter('Google', { configured: false }));
    expect(() => adAdapter('Google')).toThrow(expect.objectContaining({ code: 'UNAVAILABLE' }));
    const fake = fakeAdAdapter('Google');
    setAdAdapter('Google', fake);
    expect(adAdapter('Google')).toBe(fake);
    setAdAdapter('Google', null);
    expect(() => adAdapter('Google')).toThrow(expect.objectContaining({ code: 'UNAVAILABLE' }));
  });

  it('the fake adapter records calls and returns deterministic data', async () => {
    const a = fakeAdAdapter('Meta', {
      leads: [1, 2, 3].map((n) => ({ externalId: `l${n}`, formExternalId: 'f1', submittedAt: at(), answers: [], consents: [] })),
    });
    const t = await a.exchangeCode('code-1', 'https://ops.test/cb');
    expect((await a.listAccounts(t)).map((x) => x.externalId)).toEqual(['m-acct-1']);
    const spend = await a.fetchSpend(t, 'm-acct-1', '2026-11-01', '2026-11-03');
    expect(spend.map((r) => [r.date, r.costMicros])).toEqual([['2026-11-01', 1_250_000], ['2026-11-02', 2_500_000], ['2026-11-03', 3_750_000]]);
    expect(await fakeAdAdapter('Meta').fetchSpend(t, 'm-acct-1', '2026-11-01', '2026-11-03')).toEqual(spend);
    const p1 = await a.fetchLeads!(t, 'm-acct-1', 'f1');
    const p2 = await a.fetchLeads!(t, 'm-acct-1', 'f1', p1.cursor);
    expect([p1.leads.map((l) => l.externalId), p2.leads.map((l) => l.externalId), p2.cursor]).toEqual([['l1', 'l2'], ['l3'], '3']);
    const req = a.buildConversions('m-acct-1', [{ uploadKey: 'k1', action: 'Purchase', occurredAt: w.owner.now, clickIds: { capturedAt: at() }, consent: { adUserData: 'GRANTED', adPersonalization: 'DENIED' } }]);
    expect((await a.sendConversions(t, req)).perRow).toEqual([{ uploadKey: 'k1', ok: true }]);
    expect(a.calls.map((c) => c.method)).toEqual(['exchangeCode', 'listAccounts', 'fetchSpend', 'fetchLeads', 'fetchLeads', 'buildConversions', 'sendConversions']);
    expect(await code(fakeAdAdapter('LinkedIn', { revoked: true }).refresh(t))).toBe('TOKEN_REVOKED');
    const failing = fakeAdAdapter('LinkedIn', { failKeys: ['k1'] });
    expect((await failing.sendConversions(t, req)).perRow).toEqual([{ uploadKey: 'k1', ok: false, error: 'Rejected by the fake platform.' }]);
  });
});

describe('report allow-list', () => {
  it('holds no json, long or secret field and only one-hop refs to allowed objects (static scan of the registry)', () => {
    expect(Object.keys(REPORT_ALLOW).sort()).toEqual([...REPORT_OBJECTS].sort());
    for (const o of REPORT_OBJECTS) {
      const def = OBJECTS[o]!;
      const allow = REPORT_ALLOW[o];
      expect(allow.fields.length, o).toBeGreaterThan(0);
      for (const name of allow.fields) {
        const fd = def.fields[name];
        expect(fd, `${o}.${name}`).toBeDefined();
        expect(['Json', 'LongText', 'IdList'], `${o}.${name}`).not.toContain(fd!.kind);
        expect(fd!.secret, `${o}.${name}`).not.toBe(true);
      }
      for (const [name, target] of Object.entries(allow.refs)) {
        expect(allow.fields, `${o}.${name}`).toContain(name);
        expect(REPORT_OBJECTS, `${o}.${name}`).toContain(target);
      }
      for (const name of allow.dateFields) expect(['Date', 'DateTime'], `${o}.${name}`).toContain(def.fields[name]!.kind);
      for (const [name, fd] of Object.entries(def.fields)) {
        if (fd.kind === 'Json' || fd.kind === 'LongText' || fd.secret) expect(allow.fields, `${o}.${name}`).not.toContain(name);
      }
    }
    expect(REPORT_ALLOW.Touchpoint.refs).toMatchObject({ ContactId: 'Contact', CampaignId: 'Campaign' });
    expect(REPORT_ALLOW.AttributionResult.refs).toMatchObject({ DealId: 'Deal', TouchpointId: 'Touchpoint', CampaignId: 'Campaign' });
    expect(REPORT_ALLOW.Deal.refs).toMatchObject({ AccountId: 'Account' });
    expect(REPORT_ALLOW.AdSpendDaily.dateFields).toContain('Date');
  });
});
