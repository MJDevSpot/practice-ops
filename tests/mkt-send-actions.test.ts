/** Package 2.13b: broadcast and sequence screen actions. Review then confirm, permission re-checks, cap reason, enrol skips, edit lock. */
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  cancelBroadcastFor, confirmScheduleFor, exemptCapFor, pauseBroadcastFor, recipientPageFor, resumeBroadcastFor, reviewBroadcastFor,
} from '../src/app/(app)/marketing/broadcasts/ops';
import { activateSequenceFor, enrolFor, pauseSequenceFor, saveStepFor, searchContactsFor } from '../src/app/(app)/marketing/sequences/ops';
import { rows } from '../src/db/client';
import { grantPermission } from '../src/domain/access';
import { createBroadcast, updateBroadcast } from '../src/marketing/broadcast';
import { addToList } from '../src/marketing/lists';
import { createSequence } from '../src/marketing/sequences';
import { settingsRow } from '../src/marketing/setup';
import type { Ctx } from '../src/platform/context';
import { create, query, update } from '../src/platform/records';
import { world, type World } from './helpers';

const NOW = new Date('2026-11-12T15:00:00Z');
const SYS = { system: true } as const;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: { code?: string }) => e.code ?? String(e));
const message = (p: Promise<unknown>) => p.then(() => '', (e: { message?: string }) => e.message ?? String(e));

let w: World;
let ctx: Ctx;
let editor: Ctx; // marketing.view + marketing.edit, but not marketing.send or marketing.exemptCap
let n = 0;
let newsId: string;

async function userWith(name: string, perms: string[]): Promise<Ctx> {
  const email = `${name.toLowerCase()}@example.test`;
  const u = await create(w.owner, 'User', { FirstName: name, Email: email, UserType: 'Employee' });
  for (const permission of perms) await grantPermission(w.owner, { user: u.Id as string, permission });
  return w.as(email);
}
async function readyEmail(): Promise<string> {
  n += 1;
  const e = await create(ctx, 'Email', { Name: `Act email ${n}`, Kind: 'Plain', Class: 'Marketing', SubscriptionTypeId: newsId, Subject: `Hello ${n}` }, SYS);
  const v = await create(ctx, 'EmailVersion', {
    Name: `Act email ${n} v1`, EmailId: e.Id, VersionNumber: 1, Document: { version: 1, root: [], blocks: {} }, Subject: 'Hello',
    Html: '<html><body><p>Hi</p></body></html>', Text: 'Hi', Links: [], CheckResults: [],
  }, SYS);
  await update(ctx, 'Email', e.Id as string, { CurrentVersionId: v.Id, Status: 'Ready' }, SYS);
  return e.Id as string;
}
async function contact(): Promise<string> {
  n += 1;
  return (await create(ctx, 'Contact', { FirstName: `Act${n}`, LastName: 'Person', Email: `act${n}@example.test` }, SYS)).Id as string;
}
async function draftBroadcast(): Promise<string> {
  const l = await create(ctx, 'List', { Name: `Act list ${++n}`, Kind: 'Static' }, SYS);
  await addToList(ctx, l.Id as string, [await contact(), await contact()]);
  const b = await createBroadcast(ctx, { name: `Act broadcast ${n}`, emailId: await readyEmail(), listId: l.Id as string });
  await updateBroadcast(ctx, b.Id as string, { scheduledAt: NOW.toISOString() });
  return b.Id as string;
}
const statusOf = async (id: string) => (await rows<{ status: string }>(w.handle.db, sql`select "status" from "broadcast" where "id" = ${id}`))[0]!.status;

beforeAll(async () => {
  w = await world(NOW.toISOString());
  ctx = w.owner;
  const s = await settingsRow(ctx);
  await update(ctx, 'MarketingSettings', s.Id as string, { QuietStartMinute: 0, QuietEndMinute: 0 }, SYS);
  await create(ctx, 'SendingDomain', { Name: 'mail.example.com', Purpose: 'Sending', Status: 'Verified', IsDefault: true }, SYS);
  newsId = (await create(ctx, 'SubscriptionType', { Name: 'Act news', PublicLabel: 'News', DefaultState: 'Subscribed' }, SYS)).Id as string;
  editor = await userWith('Edie', ['marketing.view', 'marketing.edit']);
});

describe('broadcast actions', () => {
  it('review does not schedule; confirm schedules', async () => {
    const id = await draftBroadcast();
    const review = await reviewBroadcastFor(ctx, id);
    expect(review.audience).toBe(2);
    expect(typeof review.defaultConsentOnly).toBe('number');
    expect(review.summary.length).toBeGreaterThan(0);
    expect(await statusOf(id)).toBe('Draft');
    const done = await confirmScheduleFor(ctx, id);
    expect(done.Status).toBe('Scheduled');
    expect(await statusOf(id)).toBe('Scheduled');
  });

  it('a user without marketing.send cannot confirm, though they can review', async () => {
    const id = await draftBroadcast();
    expect((await reviewBroadcastFor(editor, id)).audience).toBe(2);
    expect(await code(confirmScheduleFor(editor, id))).toBe('PERMISSION_DENIED');
    expect(await statusOf(id)).toBe('Draft');
  });

  it('the cap exemption requires a reason, and a permission', async () => {
    const id = await draftBroadcast();
    expect(await code(exemptCapFor(ctx, id, '   '))).toBe('VALIDATION');
    expect(await code(exemptCapFor(editor, id, 'Launch day'))).toBe('PERMISSION_DENIED');
    const ok = await exemptCapFor(ctx, id, 'Launch day announcement');
    expect(ok.CapExempt).toBe(true);
  });

  it('pause, resume and cancel go through the services', async () => {
    const id = await draftBroadcast();
    await confirmScheduleFor(ctx, id);
    expect((await pauseBroadcastFor(ctx, id, 'Checking the copy')).Status).toBe('Paused');
    expect(await code(resumeBroadcastFor(editor, id))).toBe('PERMISSION_DENIED');
    expect((await resumeBroadcastFor(ctx, id)).Status).toBe('Scheduled');
    expect((await cancelBroadcastFor(ctx, id)).Status).toBe('Cancelled');
  });
});

describe('sequence actions', () => {
  it('enrol returns the skipped contacts with plain reasons', async () => {
    const seq = await createSequence(ctx, { name: `Act seq ${++n}`, kind: 'Marketing', subscriptionTypeId: newsId });
    await saveStepFor(ctx, seq.Id as string, { stepNumber: 1, type: 'AutoEmail', delayMinutes: 0, emailId: await readyEmail() });
    await activateSequenceFor(ctx, seq.Id as string);
    const a = await contact();
    const first = await enrolFor(ctx, { sequenceId: seq.Id as string, contactIds: [a] });
    expect(first.enrolled).toBe(1);
    const again = await enrolFor(ctx, { sequenceId: seq.Id as string, contactIds: [a, 'no-such-contact'] });
    expect(again.enrolled).toBe(0);
    expect(again.skipped.map((s) => s.reason).sort()).toEqual(['already_in_sequence', 'contact_deleted']);
    expect(again.skipped.every((s) => s.message.length > 10)).toBe(true);
  });

  it("editing an Active sequence's step is refused with the pause message", async () => {
    const seq = await createSequence(ctx, { name: `Act seq ${++n}`, kind: 'Marketing', subscriptionTypeId: newsId });
    const id = seq.Id as string;
    await saveStepFor(ctx, id, { stepNumber: 1, type: 'AutoEmail', delayMinutes: 0, emailId: await readyEmail() });
    await activateSequenceFor(ctx, id);
    expect(await message(saveStepFor(ctx, id, { stepNumber: 1, type: 'AutoEmail', delayMinutes: 5, emailId: await readyEmail() }))).toContain('Pause the sequence to edit it');
    await pauseSequenceFor(ctx, id);
    expect((await saveStepFor(ctx, id, { stepNumber: 1, type: 'AutoEmail', delayMinutes: 5, emailId: await readyEmail() })).DelayMinutes).toBe(5);
  });
});

describe('screen queries', () => {
  it('the list and detail pages read what they ask for', async () => {
    const seq = await createSequence(ctx, { name: `Act seq ${++n}`, kind: 'Marketing', subscriptionTypeId: newsId });
    await saveStepFor(ctx, seq.Id as string, { stepNumber: 1, type: 'AutoEmail', delayMinutes: 0, emailId: await readyEmail() });
    await activateSequenceFor(ctx, seq.Id as string);
    const c = await contact();
    await enrolFor(ctx, { sequenceId: seq.Id as string, contactIds: [c] });
    const sid = seq.Id as string;
    await query(ctx, 'Broadcast', { fields: ['Name', 'Status', 'ScheduledAt', 'Recipients', 'Sent', 'Blocked'], orderBy: [{ field: 'CreatedDate', dir: 'desc' }], limit: 100 });
    await query(ctx, 'Sequence', { fields: ['Name', 'Kind', 'Status'], orderBy: [{ field: 'CreatedDate', dir: 'desc' }], limit: 100 });
    await query(ctx, 'Enrollment', { fields: ['SequenceId', 'Status'], where: [{ field: 'Status', op: 'in', value: ['Active', 'Paused'] }], limit: 500 });
    const steps = await query(ctx, 'SequenceStep', { fields: ['StepNumber', 'Type', 'DelayMinutes', 'EmailId', 'Subject', 'Body', 'TaskTitle', 'Variants', 'IsActive'], where: [{ field: 'SequenceId', value: sid }], orderBy: [{ field: 'StepNumber' }], limit: 100 });
    expect(steps.records).toHaveLength(1);
    const en = await query(ctx, 'Enrollment', { fields: ['ContactId', 'Status', 'StepNumber', 'NextStepAt', 'ExitReason'], where: [{ field: 'SequenceId', value: sid }], orderBy: [{ field: 'EnrolledAt', dir: 'desc' }], limit: 200 });
    expect(en.records).toHaveLength(1);
    expect((await query(ctx, 'Contact', { fields: ['Name'], where: [{ field: 'Id', op: 'in', value: [c] }], limit: 200 })).records).toHaveLength(1);
    await query(ctx, 'MailboxConnection', { fields: ['EmailAddress', 'Status'], limit: 20 });
    expect((await searchContactsFor(ctx, 'Person')).length).toBeGreaterThan(0);
    const pageOne = await recipientPageFor(ctx, await draftBroadcast(), 1);
    expect(pageOne.rows).toEqual([]);
  });
});
