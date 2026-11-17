/** Phase 4 wave 0 (package 4.0): registry, migrations, guards, defaults, presets, shared types. */
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { STEP_TYPES } from '../src/automation/types';
import { rows } from '../src/db/client';
import { BLOCK_REASONS, CHANNELS, DEFER_REASONS, EVENT_TYPES } from '../src/marketing/objects';
import type { EventMatch, FieldType } from '../src/marketing/p3-types';
import { P4_OBJECTS, START_WORDS, STOP_WORDS, TEXT_BLOCK_REASONS } from '../src/marketing/p4-objects';
import { ensureP4Setup, textSettingsRow } from '../src/marketing/sms-setup';
import type { GateInput, SendSource } from '../src/marketing/types';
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
const at = () => w.owner.now.toISOString();
const has = async (table: string, column: string) =>
  (await rows(w.handle.db, sql`select 1 from information_schema.columns where table_name = ${table} and column_name = ${column}`)).length;

describe('registry and migrations', () => {
  it('describes and migrates every new object', async () => {
    expect(P4_OBJECTS.map((o) => o.name)).toEqual(['TextSettings', 'TextTemplate', 'TextConsentEvent', 'NumberSuppression', 'InboundText']);
    expect(P4_OBJECTS.filter((o) => o.ledger)).toHaveLength(3);
    for (const o of P4_OBJECTS) {
      expect(OBJECTS[o.name], o.name).toBe(o);
      expect((await describeObject(w.owner, o.name)).name).toBe(o.name);
      for (const f of Object.keys(o.fields)) expect(await has(o.table, col(f)), `${o.name}.${f}`).toBe(1);
    }
    expect(OBJECTS.TextConsentEvent!.appendOnly).toBe(true);
  });

  it('adds the Contact, Send, Broadcast and SequenceStep columns', async () => {
    for (const c of ['text_number', 'phone_issue']) expect(await has('contact', c), c).toBe(1);
    for (const c of ['medium', 'to_phone', 'from_phone', 'text_template_id', 'text_version', 'text_body', 'segments', 'encoding', 'short_key', 'error_code', 'inbound_text_id']) {
      expect(await has('send', c), c).toBe(1);
    }
    for (const c of ['medium', 'text_template_id']) expect(await has('broadcast', c), c).toBe(1);
    expect(await has('sequence_step', 'text_template_id')).toBe(1);
    expect(OBJECTS.Contact!.fields.TextNumber!.computed).toBe(true);
  });

  it('extends the shared enums and types', () => {
    expect(CHANNELS).toContain('Twilio');
    for (const r of TEXT_BLOCK_REASONS) expect(BLOCK_REASONS).toContain(r);
    expect(BLOCK_REASONS).toContain('awaiting_confirmation_text');
    expect(DEFER_REASONS).toContain('text_rate');
    expect(EVENT_TYPES).toContain('Undelivered');
    expect(OBJECTS.Send!.fields.Origin!.values).toEqual(expect.arrayContaining(['Reply', 'Keyword', 'Confirmation']));
    expect(OBJECTS.MessageEvent!.fields.Source!.values).toContain('Twilio');
    expect(OBJECTS.SequenceStep!.fields.Type!.values).toContain('AutoText');
    expect(STEP_TYPES).toContain('send_text');
    expect(STOP_WORDS).toEqual(['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT']);
    expect(START_WORDS).toEqual(['START', 'UNSTOP']);
    const sources: SendSource[] = [{ reply: true, inboundTextId: 'itx_1' }, { keyword: 'Help', inboundTextId: 'itx_1' }, { confirmation: true, consentEventId: 'tce_1' }];
    const input: GateInput = { source: sources[0]!, contactId: 'con_1', address: '+15125550142', channel: 'Twilio', now: new Date(), medium: 'Text' };
    const match: EventMatch = { type: 'TextReply', contains: 'yes' };
    const ft: FieldType = 'text_consent';
    expect([input.medium, match.type, ft]).toEqual(['Text', 'TextReply', 'text_consent']);
  });
});

describe('defaults', () => {
  it('creates the text settings once, texts off', async () => {
    expect((await ensureP4Setup(w.handle.db)).seeded).toBe(false);
    const s = await textSettingsRow(w.owner);
    expect(s.Enabled).toBe(false);
    expect([s.BrandStatus, s.CampaignStatus, s.KeywordReplies]).toEqual(['Unregistered', 'Unregistered', 'Provider']);
    expect([s.QuietStartMinute, s.QuietEndMinute, s.CapCount, s.CapDays, s.MaxSegments]).toEqual([1260, 480, 2, 7, 4]);
    expect(s.AllowedCountries).toEqual(['US']);
    expect(String(s.ConfirmationText)).toMatch(/Reply STOP to opt out, HELP for help/);
    expect((await query(w.owner, 'TextSettings', {})).records).toHaveLength(1);
  });
});

describe('permissions', () => {
  it('adds the texts keys', () => {
    expect(PERMISSIONS['texts.recordConsent'].human).toBe(true);
    expect(PERMISSIONS['texts.liftSuppression'].human).toBe(true);
    for (const k of ['texts.view', 'texts.reply'] as const) expect('human' in PERMISSIONS[k], k).toBe(false);
  });
  it('gives Marketing all texts keys and Sales view and reply', () => {
    expect(PRESETS.Marketing!.permissions.filter((k) => k.startsWith('texts.')).sort()).toEqual(['texts.liftSuppression', 'texts.recordConsent', 'texts.reply', 'texts.view']);
    expect(PRESETS.Sales!.permissions.filter((k) => k.startsWith('texts.')).sort()).toEqual(['texts.reply', 'texts.view']);
    for (const p of ['Delivery lead', 'Contributor', 'Bookkeeper']) expect(PRESETS[p]!.permissions.filter((k) => k.startsWith('texts.')), p).toEqual([]);
  });
});

describe('guards', () => {
  const text = { ContactId: 'con_t', Origin: 'Broadcast', Class: 'Marketing', Channel: 'Twilio', Status: 'Queued', Medium: 'Text' };

  it('text_consent_event refuses UPDATE and DELETE', async () => {
    const [id] = await ledger.append(w.owner, 'TextConsentEvent', [{ Phone: '+15125550142', Action: 'OptIn', Source: 'Form', Wording: 'I agree', OccurredAt: at() }]);
    expect(await fails(rows(w.handle.db, sql`update "text_consent_event" set "wording" = 'x' where "id" = ${id}`))).toMatch(/append-only|consent record/);
    expect(await fails(rows(w.handle.db, sql`delete from "text_consent_event" where "id" = ${id}`))).toMatch(/append-only|consent record/);
  });

  it('an email send defaults to Medium Email and still needs an address', async () => {
    const [id] = await ledger.append(w.owner, 'Send', [{ ContactId: 'con_e', ToAddress: 'e@x.test', Origin: 'Test', Class: 'Marketing', Channel: 'Ses', Status: 'Queued', DedupeKey: 'g-e1' }]);
    const [r] = await rows<{ medium: string }>(w.handle.db, sql`select "medium" from "send" where "id" = ${id}`);
    expect(r?.medium).toBe('Email');
    expect(await code(ledger.append(w.owner, 'Send', [{ ContactId: 'con_e', Origin: 'Test', Class: 'Marketing', Channel: 'Ses', Status: 'Queued', DedupeKey: 'g-e2' }]))).not.toBe('OK');
  });

  it('a text send needs ToPhone', async () => {
    expect(await code(ledger.append(w.owner, 'Send', [{ ...text, DedupeKey: 'g-t1' }]))).not.toBe('OK');
    expect(await code(ledger.append(w.owner, 'Send', [{ ...text, ToPhone: '+15125550142', DedupeKey: 'g-t2' }]))).toBe('OK');
  });

  it('a text broadcast needs a template and an email broadcast an email', async () => {
    const o = { system: true } as const;
    expect(await fails(create(w.owner, 'Broadcast', { Name: 'g1' }, o))).toMatch(/ck_broadcast_medium_content|check/);
    expect(await fails(create(w.owner, 'Broadcast', { Name: 'g2', Medium: 'Text' }, o))).toMatch(/ck_broadcast_medium_content|check/);
    const tpl = await create(w.owner, 'TextTemplate', { Name: 'g', Body: 'Hi {{contact.FirstName}}' }, o);
    expect(await fails(create(w.owner, 'Broadcast', { Name: 'g3', Medium: 'Text', TextTemplateId: tpl.Id }, o))).toBe('OK');
  });

  it('allows one live confirmation per number, one live suppression per number and reason, unique short keys', async () => {
    const conf = { ...text, Origin: 'Confirmation', Class: 'Operational', ToPhone: '+15125550199' };
    await ledger.append(w.owner, 'Send', [{ ...conf, DedupeKey: 'g-c1' }]);
    expect(await code(ledger.append(w.owner, 'Send', [{ ...conf, Status: 'Sent', DedupeKey: 'g-c2' }]))).not.toBe('OK');
    await ledger.append(w.owner, 'Send', [{ ...conf, Status: 'Blocked', DedupeKey: 'g-c3' }]);
    const s = { Phone: '+15125550142', Reason: 'Stop' };
    await ledger.append(w.owner, 'NumberSuppression', [s]);
    expect(await code(ledger.append(w.owner, 'NumberSuppression', [s]))).not.toBe('OK');
    await ledger.append(w.owner, 'NumberSuppression', [{ ...s, Reason: 'Manual' }, { ...s, LiftedAt: at() }]);
    await ledger.append(w.owner, 'Send', [{ ...text, ToPhone: '+15125550100', ShortKey: 'AbC1234', DedupeKey: 'g-k1' }]);
    expect(await code(ledger.append(w.owner, 'Send', [{ ...text, ToPhone: '+15125550101', ShortKey: 'AbC1234', DedupeKey: 'g-k2' }]))).not.toBe('OK');
  });

  it('inbound texts are unique per provider message id', async () => {
    const m = { FromPhone: '+15125550142', ToPhone: '+15125550100', Body: 'hi', Keyword: 'None', Status: 'New', ProviderMessageId: `SM${'a'.repeat(32)}`, ReceivedAt: at() };
    await ledger.append(w.owner, 'InboundText', [m]);
    expect(await code(ledger.append(w.owner, 'InboundText', [m]))).not.toBe('OK');
  });
});
