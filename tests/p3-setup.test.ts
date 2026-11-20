/** Phase 3 wave 0 (package 3.0): registry, migrations, guards, defaults, presets, shared types. */
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { AUTO_OBJECTS } from '../src/automation/objects';
import { ensureAutomationSetup } from '../src/automation/setup';
import { TRIGGER_KINDS } from '../src/automation/types';
import { rows } from '../src/db/client';
import { BLOCK_REASONS, CONSENT_SOURCES } from '../src/marketing/objects';
import { BOT_UA_PATTERNS, P3_OBJECTS, WEB_EVENT_TYPES } from '../src/marketing/p3-objects';
import { ensureP3Setup, trackingSettingsRow } from '../src/marketing/setup';
import type { SegmentRule, SendSource } from '../src/marketing/types';
import { P3_TOOLS } from '../src/mcp/p3-tools';
import { TOOLS } from '../src/mcp/tools';
import { col } from '../src/platform/fields';
import * as ledger from '../src/platform/ledger';
import { OBJECTS } from '../src/platform/objects';
import { PERMISSIONS, PRESETS } from '../src/platform/permissions';
import { describeObject, query } from '../src/platform/records';
import { world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const fails = (p: Promise<unknown>) => p.then(() => 'OK', (e: unknown) => String((e as { cause?: unknown }).cause ?? e));

let w: World;
beforeAll(async () => { w = await world(); });
const at = () => w.owner.now.toISOString();

describe('registry and migrations', () => {
  it('describes and migrates every new object', async () => {
    expect(P3_OBJECTS).toHaveLength(13);
    expect(AUTO_OBJECTS).toHaveLength(5);
    const all = [...P3_OBJECTS, ...AUTO_OBJECTS];
    expect(all.filter((o) => o.ledger)).toHaveLength(10);
    for (const o of all) {
      expect(OBJECTS[o.name], o.name).toBe(o);
      expect((await describeObject(w.owner, o.name)).name).toBe(o.name);
      const cols = await rows<{ column_name: string }>(w.handle.db, sql`select column_name from information_schema.columns where table_name = ${o.table}`);
      for (const f of Object.keys(o.fields)) expect(cols.map((c) => c.column_name), `${o.name}.${f}`).toContain(col(f));
    }
    expect(AUTO_OBJECTS.every((o) => o.group === 'Automation')).toBe(true);
  });

  it('adds the Contact score and first-touch columns and the Send journey columns', async () => {
    const has = async (table: string, column: string) =>
      (await rows(w.handle.db, sql`select 1 from information_schema.columns where table_name = ${table} and column_name = ${column}`)).length;
    for (const c of ['fit_score', 'engagement_score', 'score_label', 'first_seen_at', 'first_touch']) expect(await has('contact', c), c).toBe(1);
    for (const c of ['automation_run_id', 'automation_step_id']) expect(await has('send', c), c).toBe(1);
    for (const f of ['FitScore', 'EngagementScore', 'ScoreLabel', 'FirstSeenAt', 'FirstTouch']) expect(OBJECTS.Contact!.fields[f]!.computed, f).toBe(true);
  });

  it('extends the shared enums and types', async () => {
    expect(BLOCK_REASONS).toContain('doi_pending');
    expect(CONSENT_SOURCES).toEqual(expect.arrayContaining(['Form', 'DoubleOptIn', 'Booking']));
    expect(OBJECTS.Send!.fields.Origin!.values).toContain('Journey');
    expect(WEB_EVENT_TYPES).toEqual(['PageView', 'FormView', 'FormSubmit', 'LinkClick', 'Download', 'EmailClick', 'Booking', 'Custom']);
    expect(TRIGGER_KINDS).toContain('form.submitted');
    expect(BOT_UA_PATTERNS.length).toBeGreaterThanOrEqual(20);
    const source: SendSource = { automationRunId: 'aur_1', stepId: 'welcome' };
    const rule: SegmentRule = { all: [{ web: { match: { type: 'PageView', pathPrefix: '/pricing' }, minCount: 2, days: 14 } }, { score: { label: 'Hot' } }] };
    expect(source).toBeDefined();
    expect(rule.all).toHaveLength(2);
    const [id] = await ledger.append(w.owner, 'Send', [{
      ContactId: 'con_j', ToAddress: 'j@x.test', Origin: 'Journey', Class: 'Marketing', Channel: 'Ses', Status: 'Blocked', BlockReason: 'doi_pending',
      AutomationRunId: 'aur_1', AutomationStepId: 'welcome', DedupeKey: 'j:aur_1:1:welcome',
    }]);
    const [r] = await rows<{ origin: string; automation_step_id: string }>(w.handle.db, sql`select "origin", "automation_step_id" from "send" where "id" = ${id}`);
    expect(r).toEqual({ origin: 'Journey', automation_step_id: 'welcome' });
  });

  it('spreads the Phase 3 tools into TOOLS', () => {
    expect(P3_TOOLS.length).toBeGreaterThan(0);
    for (const t of P3_TOOLS) expect(TOOLS).toContain(t);
  });
});

describe('defaults', () => {
  it('creates the tracking settings and default scoring model once', async () => {
    expect((await ensureP3Setup(w.handle.db)).seeded).toBe(false);
    expect((await ensureAutomationSetup(w.handle.db)).seeded).toBe(false);
    const s = await trackingSettingsRow(w.owner);
    expect(s.Enabled).toBe(false);
    expect(s.RetentionDays).toBe(395);
    expect(s.AllowedHosts).toEqual(['example.com', 'www.example.com']);
    const models = await query(w.owner, 'ScoringModel', {});
    expect(models.records.map((m) => [m.Name, m.IsDefault])).toEqual([['Default', true]]);
    expect((await query(w.owner, 'ScoreRule', {})).records).toHaveLength(0);
    expect((await query(w.owner, 'TrackingSettings', {})).records).toHaveLength(1);
  });
});

describe('permissions', () => {
  it('adds the Phase 3 keys', () => {
    expect(PERMISSIONS['automation.activate'].human).toBe(true);
    for (const k of ['automation.view', 'automation.edit', 'marketing.sendEvents', 'booking.manage', 'booking.manageAll'] as const) {
      expect(PERMISSIONS[k], k).toBeDefined();
      expect('human' in PERMISSIONS[k], k).toBe(false);
    }
  });

  it('gives the Marketing and Sales presets exactly their keys', () => {
    expect([...PRESETS.Marketing!.permissions].sort()).toEqual([
      'agent.connect', 'automation.activate', 'automation.edit', 'automation.view', 'crm.export', 'crm.view', 'crm.viewAll', 'marketing.edit',
      'marketing.exemptCap', 'marketing.import', 'marketing.manageConsent', 'marketing.salesSequences', 'marketing.send', 'marketing.sendEvents', 'marketing.view',
      'texts.liftSuppression', 'texts.recordConsent', 'texts.reply', 'texts.view', // Phase 4
      'ads.connect', 'ads.view', 'reports.edit', 'reports.view', // Phase 5 (contract 5.0)
    ].sort());
    expect([...PRESETS.Sales!.permissions].sort()).toEqual([
      'agent.connect', 'automation.view', 'booking.manage', 'contracts.view', 'crm.connectMailbox', 'crm.export', 'crm.manage', 'crm.manageDeals',
      'crm.view', 'crm.viewAll', 'marketing.salesSequences', 'marketing.view', 'money.viewRevenue', 'texts.reply', 'texts.view', // Phase 4
      'reports.view', // Phase 5 (contract 5.0)
      'crm.createAccounts', 'crm.createContacts', 'crm.createDeals', 'crm.editAccounts', 'crm.editContacts', 'crm.editDeals', // create and edit switches, which "manage" brings
    ].sort());
    for (const p of ['Delivery lead', 'Contributor', 'Bookkeeper']) {
      expect(PRESETS[p]!.permissions.filter((k) => k.startsWith('automation.') || k.startsWith('booking.') || k === 'marketing.sendEvents'), p).toEqual([]);
    }
  });
});

describe('guards', () => {
  it('web_event refuses UPDATE and allows DELETE', async () => {
    const [id] = await ledger.append(w.owner, 'WebEvent', [{ Type: 'PageView', Name: 'PageView', Source: 'Script', EventKey: 'k-guard-1', OccurredAt: at(), ReceivedAt: at(), Path: '/' }]);
    expect(await fails(rows(w.handle.db, sql`update "web_event" set "path" = '/x' where "id" = ${id}`))).toMatch(/cannot be changed/);
    await rows(w.handle.db, sql`delete from "web_event" where "id" = ${id}`);
    expect(await rows(w.handle.db, sql`select 1 from "web_event" where "id" = ${id}`)).toHaveLength(0);
  });

  it('score_event and automation_step_log refuse UPDATE and DELETE', async () => {
    const [se] = await ledger.append(w.owner, 'ScoreEvent', [{ ContactId: 'con_g', ModelId: 'scm_g', Dimension: 'Fit', Kind: 'Rule', Points: 5, OccurredAt: at() }]);
    const [sl] = await ledger.append(w.owner, 'AutomationStepLog', [{ RunId: 'aur_g', AutomationId: 'aut_g', StepId: 's1', VersionNumber: 1, Outcome: 'Done', OccurredAt: at(), StepKey: 'aur_g:1:s1:1' }]);
    for (const [table, id] of [['score_event', se], ['automation_step_log', sl]] as const) {
      expect(await fails(rows(w.handle.db, sql`update ${sql.raw(`"${table}"`)} set "occurred_at" = now() where "id" = ${id}`)), table).toMatch(/append-only/);
      expect(await fails(rows(w.handle.db, sql`delete from ${sql.raw(`"${table}"`)} where "id" = ${id}`)), table).toMatch(/append-only/);
    }
    expect(await code(ledger.update(w.owner, 'ScoreEvent', [se!], { Points: 1 }))).toBe('UNSUPPORTED');
  });

  it('allows one live run per automation and subject', async () => {
    const run = { AutomationId: 'aut_u', SubjectType: 'Contact', SubjectId: 'con_u', Status: 'Active', EntryNumber: 1, EnteredAt: at() };
    await ledger.append(w.owner, 'AutomationRun', [run]);
    expect(await code(ledger.append(w.owner, 'AutomationRun', [{ ...run, Status: 'Waiting', EntryNumber: 2 }]))).not.toBe('OK');
    await ledger.append(w.owner, 'AutomationRun', [{ ...run, Status: 'Completed', EntryNumber: 0 }]);
  });

  it('allows one live booking per page and start, and one row per external id', async () => {
    const b = { BookingPageId: 'bkp_u', OwnerId: 'usr_u', Source: 'Page', Status: 'Held', StartAt: '2026-11-20T15:00:00Z', EndAt: '2026-11-20T15:30:00Z' };
    await ledger.append(w.owner, 'Booking', [{ ...b, DedupeKey: 'b1' }]);
    expect(await code(ledger.append(w.owner, 'Booking', [{ ...b, Status: 'Confirmed', DedupeKey: 'b2' }]))).not.toBe('OK');
    await ledger.append(w.owner, 'Booking', [{ ...b, Status: 'Cancelled', DedupeKey: 'b3' }]);
    const i = { OwnerId: 'usr_u', Source: 'Intake', Status: 'Confirmed', StartAt: '2026-11-21T15:00:00Z', EndAt: '2026-11-21T15:30:00Z', ExternalId: 'ext-1' };
    await ledger.append(w.owner, 'Booking', [{ ...i, DedupeKey: 'b4' }]);
    expect(await code(ledger.append(w.owner, 'Booking', [{ ...i, DedupeKey: 'b5' }]))).not.toBe('OK');
  });

  it('counts a score rule source once', async () => {
    const e = { ContactId: 'con_s', ModelId: 'scm_s', RuleId: 'scr_s', Dimension: 'Engagement', Kind: 'Rule', Points: 3, OccurredAt: at() };
    await ledger.append(w.owner, 'ScoreEvent', [{ ...e, SourceKey: 'wev_1' }]);
    expect(await code(ledger.append(w.owner, 'ScoreEvent', [{ ...e, SourceKey: 'wev_1' }]))).not.toBe('OK');
    await ledger.append(w.owner, 'ScoreEvent', [e, e]);
  });
});
