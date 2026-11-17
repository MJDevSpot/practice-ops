/**
 * Shared fixtures for the Phase 4 acceptance suite (package 4.X), on top of the Phase 2 kit and the Phase 3 helpers:
 * texting switched on through settings (Enabled, a sender, registration Verified by a person), a live form with a
 * phone field and a text consent box, Ready text templates, text broadcasts, sequences and journeys built through their
 * services, and Twilio's inbound and status webhooks built and signed by the fake provider. No network: Twilio is the
 * fake behind the text channel seam; outside production every text is redirected to the sandbox number.
 */
import { sql } from 'drizzle-orm';
import { rows, type Db, type Row } from '../../src/db/client';
import { AUTO_OBJECTS } from '../../src/automation/objects';
import type { AutomationGraph, TriggerSpec } from '../../src/automation/types';
import { activateAutomation, createAutomation } from '../../src/automation/versions';
import { setTextChannel } from '../../src/integrations/outbound/text';
import { FAKE_TEXT_NUMBER, fakeTextProvider, type FakeTextControls } from '../../src/integrations/twilio';
import type { TextChannel } from '../../src/integrations/outbound/text';
import { setBotVerifier } from '../../src/integrations/turnstile';
import { createBroadcast, scheduleBroadcast, snapshotBroadcast, updateBroadcast } from '../../src/marketing/broadcast';
import { dispatchDue } from '../../src/marketing/dispatch';
import { createForm, publishForm, updateForm } from '../../src/marketing/forms';
import { addToList } from '../../src/marketing/lists';
import { P3_OBJECTS } from '../../src/marketing/p3-objects';
import type { FormField } from '../../src/marketing/p3-types';
import { P4_OBJECTS } from '../../src/marketing/p4-objects';
import { activateSequence, createSequence, enroll, saveStep, tickSequences } from '../../src/marketing/sequences';
import { createTextTemplate, markTextReady } from '../../src/marketing/sms-content';
import { receiveInbound, receiveStatus } from '../../src/marketing/sms-inbound';
import { setRegistrationStatus } from '../../src/marketing/sms-send';
import { textSettingsRow } from '../../src/marketing/sms-setup';
import { submitForm } from '../../src/marketing/submit';
import type { Ctx } from '../../src/platform/context';
import { create, update } from '../../src/platform/records';
import { LINKS, hostedSubmit, restoreP3Env, setP3Env } from './p3-helpers';
import { MARKETING_TABLES, restoreEnv, setEnv, setup, SYS, type Kit } from './kit';
import { seedSendingMailbox } from '../helpers';

/** The sandbox mobile every text goes to outside production (Morgan's own number in preview). */
export const SANDBOX_PHONE = '+15125559876';
export const EMAIL_WORDING = 'Yes, send me Example Co’s monthly insights. I can unsubscribe at any time — see our privacy notice.';
export const TEXT_WORDING = 'Yes, text me Example Co news and event updates. Up to 2 msgs every 7 days. Msg & data rates may apply. Reply STOP to opt out, HELP for help.';

const P4_ENV: Record<string, string | undefined> = { MKT_SMS_SANDBOX_NUMBER: SANDBOX_PHONE, MKT_SMS_PROVIDER: undefined, TWILIO_ACCOUNT_SID: undefined, TWILIO_AUTH_TOKEN: undefined };
const saved: Record<string, string | undefined> = {};

export type Fake = TextChannel & FakeTextControls;
export interface P4Kit extends Kit { fake: Fake; db: Db; settingsId: string }

/**
 * The kit world (preview: sandbox redirect on) with the fake Twilio behind the text channel and texting ready the way a
 * person would set it: Enabled, sender number, consent wording, and brand and campaign marked Verified.
 */
export async function setupTexts(): Promise<P4Kit> {
  setEnv();
  setP3Env();
  for (const [k, v] of Object.entries(P4_ENV)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const k = await setup();
  const fake = fakeTextProvider();
  setTextChannel(fake);
  setBotVerifier(null);
  const s = await textSettingsRow(k.ctx);
  await update(k.ctx, 'TextSettings', s.Id as string, { Enabled: true, SenderNumber: FAKE_TEXT_NUMBER, ConsentWording: TEXT_WORDING, WebhookBaseUrl: LINKS });
  await setRegistrationStatus(k.ctx, { brand: 'Verified', campaign: 'Verified', brandId: 'BN3f2a9c1d8e7b6a5f4e3d2c1b0a9f8e7d', campaignId: 'CMx7k2m9q4w8e1r5t3y6u0i' });
  return { ...k, fake, db: k.w.handle.db, settingsId: s.Id as string };
}
export function teardownTexts(): void {
  setTextChannel(null);
  setBotVerifier(null);
  for (const k of Object.keys(P4_ENV)) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  restoreP3Env();
  restoreEnv();
}

/** The same ctx at another moment. */
export const when = (ctx: Ctx, d: Date): Ctx => ({ ...ctx, now: d });

/** A signup form: email (required), name, mobile, the email consent box and the unticked text consent box. */
export const TEXT_FIELDS: FormField[] = [
  { id: 'email', type: 'email', label: 'Work email', maps: 'Email', required: true },
  { id: 'first', type: 'text', label: 'First name', maps: 'FirstName' },
  { id: 'last', type: 'text', label: 'Last name', maps: 'LastName' },
  { id: 'mobile', type: 'phone', label: 'Mobile', maps: 'MobilePhone' },
  { id: 'consent', type: 'consent', label: 'Monthly insights' },
  { id: 'sms', type: 'text_consent', label: '' },
];
let n = 0;
export async function textForm(ctx: Ctx, subscriptionTypeId: string): Promise<Row> {
  const f = await createForm(ctx, { name: `Event updates ${++n}`, fields: TEXT_FIELDS });
  await updateForm(ctx, f.Id as string, {
    ConsentWording: EMAIL_WORDING, SubscriptionTypeId: subscriptionTypeId, AllowedOrigins: ['www.example.com'], SuccessMessage: 'Thanks, you are signed up.', UseTurnstile: false,
  });
  return publishForm(ctx, f.Id as string);
}
/** A person fills the hosted form in a browser at `now` (`sms: 'on'` is the ticked text box). */
export async function fillForm(db: Db, form: Row, values: Record<string, unknown>, now: Date): Promise<Row> {
  const out = await submitForm(db, hostedSubmit(form, values, { now }));
  return out as unknown as Row;
}

/** A Ready text template (approved by the caller). */
export async function readyText(ctx: Ctx, name: string, body: string): Promise<string> {
  const t = await createTextTemplate(ctx, { name, body });
  return (await markTextReady(ctx, t.Id as string)).Id as string;
}

/** A Medium Text broadcast to a static list, scheduled at `at` by a person (marketing.send), not yet snapshotted. */
export async function textBroadcast(ctx: Ctx, contactIds: string[], templateId: string, at: Date): Promise<string> {
  const c = when(ctx, at);
  const l = await create(c, 'List', { Name: `Text list ${++n}`, Kind: 'Static' }, SYS);
  if (contactIds.length) await addToList(c, l.Id as string, contactIds);
  const b = await createBroadcast(c, { name: `Text broadcast ${n}`, medium: 'Text', textTemplateId: templateId, listId: l.Id as string });
  await updateBroadcast(c, b.Id as string, { scheduledAt: at.toISOString() });
  await scheduleBroadcast(c, b.Id as string);
  return b.Id as string;
}
/** Schedules and snapshots (the mkt.broadcast.snapshot job body) a text broadcast at `at`. */
export async function sendTextBroadcast(ctx: Ctx, contactIds: string[], templateId: string, at: Date): Promise<string> {
  const id = await textBroadcast(ctx, contactIds, templateId, at);
  await snapshotBroadcast(ctx, id, at);
  return id;
}

/**
 * An Active sequence whose first step is an AutoText. #42: new marketing sequences are retired, so this is a sales sequence
 * (pace 0) sent from the caller's own mailbox, seeded once; the text consent and STOP rules it proves are the same.
 */
export async function textSequence(ctx: Ctx, templateId: string): Promise<string> {
  const [own] = await rows(ctx.db, sql`select 1 from "mailbox_connection" where "user_id" = ${ctx.actor.userId} and "status" = 'Connected' and not "is_deleted" limit 1`);
  if (!own) await seedSendingMailbox(ctx, `texts-${ctx.actor.userId}@example.test`);
  const seq = (await createSequence(ctx, { name: `Text outreach ${++n}`, kind: 'Sales' })).Id as string;
  await update(ctx, 'Sequence', seq, { PaceMinutes: 0 }, SYS);
  await saveStep(ctx, seq, { stepNumber: 1, type: 'AutoText', delayMinutes: 0, textTemplateId: templateId });
  await activateSequence(ctx, seq);
  return seq;
}
/** Enrols and runs the sequence tick at `at`; returns the enrolment's text Sends. */
export async function runSequence(ctx: Ctx, db: Db, seq: string, contactId: string, at: Date): Promise<Row[]> {
  await enroll(when(ctx, at), { sequenceId: seq, contactIds: [contactId] });
  await tickSequences(ctx, { now: at });
  return rows<Row>(db, sql`select s.* from "send" s join "enrollment" e on e."id" = s."enrollment_id"
    where e."sequence_id" = ${seq} and e."contact_id" = ${contactId} order by s."step_number"`);
}

/** An Active journey (send_text `text`, then exit) on the given triggers. */
export async function textJourney(ctx: Ctx, templateId: string, triggers: TriggerSpec[]): Promise<string> {
  const graph: AutomationGraph = {
    start: 'text', steps: { text: { id: 'text', type: 'send_text', config: { templateId }, next: 'end' }, end: { id: 'end', type: 'exit', config: {} } },
  };
  const a = await createAutomation(ctx, { name: `Text journey ${++n}`, kind: 'Journey', subjectType: 'Contact', triggers, graph });
  return (await activateAutomation(ctx, a.Id as string)).Id as string;
}

// ── Twilio webhooks, signed by the fake over the real URL ──────────────────────────────────────────

export interface Hook { kind: 'in' | 'status'; url: string; params: Record<string, string>; signature: string }
const asParams = (p: object) => p as Record<string, string>;
/** A person texts the business number: the signed request Twilio would post. */
export const inboundHook = (fake: Fake, from: string, body: string, opts?: { optOutType?: string }): Hook => {
  const s = fake.inbound(from, body, opts);
  return { kind: 'in', url: s.url, params: asParams(s.params), signature: s.signature };
};
export const statusHook = (fake: Fake, sid: string, st: Parameters<FakeTextControls['status']>[1], errorCode?: string): Hook => {
  const s = fake.status(sid, st, errorCode);
  return { kind: 'status', url: s.url, params: asParams(s.params), signature: s.signature };
};
/** Posts a webhook the way the /p/sms routes hand it to the service. */
export async function post(db: Db, h: Hook, now: Date): Promise<number> {
  const req = { url: h.url, params: h.params, signature: h.signature, now };
  return (h.kind === 'in' ? await receiveInbound(db, req) : await receiveStatus(db, req)).status;
}
/** Texts in and returns the stored InboundText. */
export async function textIn(db: Db, fake: Fake, from: string, body: string, now: Date, opts?: { optOutType?: string }): Promise<Row> {
  const h = inboundHook(fake, from, body, opts);
  const status = await post(db, h, now);
  if (status !== 200) throw new Error(`inbound webhook refused: ${status}`);
  const [r] = await rows<Row>(db, sql`select * from "inbound_text" where "provider_message_id" = ${h.params.MessageSid}`);
  return r!;
}

// ── Reads ──────────────────────────────────────────────────────────────────────────────────────

/** What the fake accepted for one original number (the sandbox redirect keeps it in tags and the body prefix). */
export const acceptedFor = (fake: Fake, phone: string) => fake.accepted().filter((m) => m.tags.redirectedFrom === phone);
export const textSends = (db: Db, phone: string) => rows<Row>(db, sql`select * from "send" where "medium" = 'Text' and "to_phone" = ${phone}
  order by "created_date", "id"`);
export const sendById = async (db: Db, id: string) => (await rows<Row>(db, sql`select * from "send" where "id" = ${id}`))[0]!;
export const contactByEmail = async (db: Db, email: string) =>
  (await rows<Row>(db, sql`select * from "contact" where lower("email") = ${email.toLowerCase()} and not "is_deleted"`))[0];
/** Dispatches everything due at `at`. */
export const dispatchAt = (ctx: Ctx, at: Date) => dispatchDue(ctx, { now: at });

/** Every table a replay must leave unchanged: Phase 2, 3 and 4 marketing and automation tables, CRM tables, the audit log. */
export const P4_TABLES = P4_OBJECTS.map((o) => o.table);
export const REPLAY_TABLES = [...new Set([...MARKETING_TABLES, ...P3_OBJECTS.map((o) => o.table), ...AUTO_OBJECTS.map((o) => o.table), ...P4_TABLES,
  'contact', 'account', 'activity', 'activity_link', 'notification', 'audit_event'])];
