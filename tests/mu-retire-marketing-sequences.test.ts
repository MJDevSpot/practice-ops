/**
 * Phase 7 package B.2 (#42, ruling Q1): marketing sequences are retired, "leave to finish, convert nothing". createSequence
 * refuses Marketing; activate, enroll and the sequence_enroll journey step refuse a Marketing sequence. P8.6 removed the
 * marketing branch of the engine (the "runs to the end" test went with it; see p8-retire-marketing-engine.test.ts).
 * Sales sequences are untouched.
 */
import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { enrolManually, tickAutomations } from '../src/automation/engine';
import type { AutomationGraph } from '../src/automation/types';
import { activateAutomation, createAutomation } from '../src/automation/versions';
import { fakeProvider, setEmailChannel } from '../src/integrations/ses';
import { activateSequence, createSequence, enroll } from '../src/marketing/sequences';
import { settingsRow } from '../src/marketing/setup';
import type { Ctx } from '../src/platform/context';
import * as ledger from '../src/platform/ledger';
import { create, update } from '../src/platform/records';
import { world, type World } from './helpers';

const NOW = new Date('2026-11-12T15:00:00Z'); // Thursday 09:00 in Chicago
const MIN = 60_000;
const H = 60 * MIN;
const SYS = { system: true } as const;
const at = (ms: number) => new Date(NOW.getTime() + ms);
const INBOX = 'sandbox-inbox@example.test';
const fail = (p: Promise<unknown>) => p.then(() => null, (e: { code?: string; message?: string; details?: Record<string, unknown> }) => e);

let w: World;
let o: Ctx;
let n = 0;
const tag = () => `r${++n}z${Math.random().toString(36).slice(2, 7)}`;
const ids = {} as Record<string, string>;
let fake: ReturnType<typeof fakeProvider>;
const saved: Record<string, string | undefined> = {};

async function contact(): Promise<{ id: string; email: string }> {
  const email = `${tag()}@example.test`;
  const c = await create(o, 'Contact', { FirstName: 'Mo', LastName: `Retire ${tag()}`, Email: email }, SYS);
  return { id: c.Id as string, email };
}
async function readyEmail(): Promise<string> {
  const name = `Nurture ${tag()}`;
  const e = await create(o, 'Email', { Name: name, Kind: 'Plain', Class: 'Marketing', SubscriptionTypeId: ids.news, Subject: name }, SYS);
  const v = await create(o, 'EmailVersion', {
    Name: `${name} v1`, EmailId: e.Id, VersionNumber: 1, Document: { version: 1, root: [], blocks: {} }, Subject: `${name} for {{ contact.FirstName }}`,
    Html: '<html><body><p>Hi {{ contact.FirstName }}</p></body></html>', Text: 'Hi {{ contact.FirstName }}', Links: [], CheckResults: [],
  }, SYS);
  await update(o, 'Email', e.Id as string, { CurrentVersionId: v.Id, Status: 'Ready' }, SYS);
  return e.Id as string;
}
/** A Marketing sequence as one created before this phase: three email steps an hour apart, left at `status`. */
async function legacyMarketing(status: 'Active' | 'Draft' | 'Paused'): Promise<string> {
  const seq = await create(o, 'Sequence', { Name: `Legacy nurture ${tag()}`, Kind: 'Marketing', Status: 'Draft', OwnerId: o.actor.userId, SubscriptionTypeId: ids.news }, SYS);
  // P8.6: saveStep refuses a Marketing sequence, so the steps are written as the database holds them.
  for (const k of [1, 2, 3]) {
    await create(o, 'SequenceStep', { Name: `Legacy step ${k}`, SequenceId: seq.Id, StepNumber: k, Type: 'AutoEmail', DelayMinutes: k === 1 ? 0 : 60, EmailId: await readyEmail() }, SYS);
  }
  if (status !== 'Draft') await update(o, 'Sequence', seq.Id as string, { Status: status }, SYS);
  return seq.Id as string;
}
async function liveEnrolment(sequenceId: string, contactId: string, stepNumber: number, nextAt: Date): Promise<string> {
  const [id] = await ledger.append(o, 'Enrollment', [{
    SequenceId: sequenceId, ContactId: contactId, Kind: 'Marketing', Status: 'Active', StepNumber: stepNumber, NextStepAt: nextAt.toISOString(),
    EnrolledById: o.actor.userId, EnrolledAt: at(-2 * H).toISOString(),
  }]);
  return id as string;
}
const enrolmentsOf = (sequenceId: string) => rows<Row>(o.db, sql`select * from "enrollment" where "sequence_id" = ${sequenceId} order by "id"`);
const retired = (e: { code?: string; details?: Record<string, unknown> } | null) => ({ code: e?.code, reason: e?.details?.code });

beforeAll(async () => {
  w = await world(NOW.toISOString());
  o = w.owner;
  const s = await settingsRow(o);
  await update(o, 'MarketingSettings', s.Id as string, { QuietStartMinute: 1200, QuietEndMinute: 480, FrequencyCapCount: 50, FrequencyCapDays: 7 }, SYS);
  ids.domain = (await create(o, 'SendingDomain', { Name: 'mail.example.com', Purpose: 'Sending', Status: 'Verified', IsDefault: true }, SYS)).Id as string;
  ids.news = (await create(o, 'SubscriptionType', { Name: 'Retire news', PublicLabel: 'News', DefaultState: 'Subscribed' }, SYS)).Id as string;
}, 60_000);

beforeEach(() => {
  saved.inbox = process.env.MKT_SANDBOX_INBOX;
  saved.base = process.env.OPS_BASE_URL;
  process.env.MKT_SANDBOX_INBOX = INBOX;
  process.env.OPS_BASE_URL = 'https://ops.example.test';
  fake = fakeProvider();
  setEmailChannel(fake);
});
afterEach(() => {
  for (const [k, env] of [['inbox', 'MKT_SANDBOX_INBOX'], ['base', 'OPS_BASE_URL']] as const) {
    if (saved[k] === undefined) delete process.env[env];
    else process.env[env] = saved[k];
  }
  setEmailChannel(null);
});

describe('marketing sequences are retired (Q1)', () => {
  it('createSequence refuses Marketing with MARKETING_SEQUENCES_RETIRED; Sales still works', async () => {
    const e = await fail(createSequence(o, { name: `New nurture ${tag()}`, kind: 'Marketing' }));
    expect(retired(e)).toEqual({ code: 'VALIDATION', reason: 'MARKETING_SEQUENCES_RETIRED' });
    expect(e!.message).toMatch(/journey/i);
    const [none] = await rows(o.db, sql`select 1 from "sequence" where "name" like 'New nurture%' limit 1`);
    expect(none).toBeUndefined();
    const sales = await createSequence(o, { name: `Outreach ${tag()}`, kind: 'Sales' });
    expect(sales.Kind).toBe('Sales');
  });

  it('activate and enroll refuse a Marketing sequence with no live enrolment', async () => {
    const seq = await legacyMarketing('Draft');
    expect(retired(await fail(activateSequence(o, seq)))).toEqual({ code: 'VALIDATION', reason: 'MARKETING_SEQUENCES_RETIRED' });
    const active = await legacyMarketing('Active');
    const c = await contact();
    expect(retired(await fail(enroll(o, { sequenceId: active, contactIds: [c.id] })))).toEqual({ code: 'VALIDATION', reason: 'MARKETING_SEQUENCES_RETIRED' });
    expect(await enrolmentsOf(active)).toHaveLength(0);
  });

  it('the sequence_enroll journey step refuses a Marketing sequence: the run fails with the plain reason and nobody is enrolled', async () => {
    const seq = await legacyMarketing('Active');
    const keep = await contact();
    await liveEnrolment(seq, keep.id, 1, at(10 * H)); // live enrolments do not reopen it to new people
    const graph: AutomationGraph = { start: 'q', steps: { q: { id: 'q', type: 'sequence_enroll', config: { sequenceId: seq }, next: 'end' }, end: { id: 'end', type: 'exit', config: {} } } };
    const a = await createAutomation(o, { name: `Enrol step ${tag()}`, kind: 'Journey', subjectType: 'Contact', triggers: [{ id: 'manual', kind: 'manual' }], graph });
    await activateAutomation(o, a.Id as string);
    const c = await contact();
    await enrolManually(o, { automationId: a.Id as string, subjectIds: [c.id], now: NOW });
    await tickAutomations(o, { now: NOW });
    const [run] = await rows<Row>(o.db, sql`select * from "automation_run" where "automation_id" = ${a.Id}`);
    expect(run).toMatchObject({ status: 'Failed' });
    const [log] = await rows<Row>(o.db, sql`select "outcome", "detail" from "automation_step_log" where "run_id" = ${run!.id} and "step_id" = 'q'`);
    expect(log!.outcome).toBe('Failed');
    expect(String(log!.detail)).toMatch(/retired|journey/i);
    expect((await enrolmentsOf(seq)).map((e) => e.contact_id)).toEqual([keep.id]);
  });
});
