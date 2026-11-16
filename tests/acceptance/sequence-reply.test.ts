/**
 * Acceptance check 2 (package 2.16): a five-step Sales sequence mixing automatic email and manual tasks. A reply that
 * arrives through the mailbox fixture exits that contact within one minute of simulated time, and nothing more is
 * sent to them; the other contact runs to completion.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rows, type Row } from '../../src/db/client';
import { setMailboxProvider } from '../../src/integrations/mailbox';
import { fakeProvider, setEmailChannel } from '../../src/integrations/ses';
import { activateSequence, createSequence, enroll, saveStep, tickSequences } from '../../src/marketing/sequences';
import { tick as runJobs } from '../../src/platform/jobs';
import { at, contact, D, gm, gmailReply, gmailTo, H, MIN, restoreEnv, setEnv, setup, type Kit } from './kit';

let k: Kit;
const ses = fakeProvider();

beforeAll(async () => {
  setEnv();
  k = await setup({ mailbox: true });
  setEmailChannel(ses);
});
afterAll(() => { setEmailChannel(null); setMailboxProvider(null); restoreEnv(); });

describe('sequence with a reply', () => {
  it('a reply through the mailbox exits within one minute and nothing more is sent to that contact', async () => {
    const { ctx, ids, w } = k;
    const db = w.handle.db;
    const seq = await createSequence(ctx, { name: 'Acceptance outbound', kind: 'Sales' });
    const id = seq.Id as string;
    const steps = [
      { stepNumber: 1, type: 'AutoEmail' as const, delayMinutes: 0, subject: 'Quick question', body: 'Hi {{ contact.FirstName }}, a quick question about Q1.' },
      { stepNumber: 2, type: 'Task' as const, delayMinutes: 60, taskTitle: 'Call {{ contact.FirstName }}', body: 'Ask about Q1 planning' },
      { stepNumber: 3, type: 'AutoEmail' as const, delayMinutes: 24 * 60, body: 'Following up on my note, {{ contact.FirstName }}.' },
      { stepNumber: 4, type: 'ManualEmail' as const, delayMinutes: 60, subject: 'A personal note', body: 'Write a personal note to {{ contact.FirstName }}.' },
      { stepNumber: 5, type: 'AutoEmail' as const, delayMinutes: 24 * 60, body: 'Closing the loop, {{ contact.FirstName }}.' },
    ];
    for (const s of steps) await saveStep(ctx, id, s);
    await activateSequence(ctx, id);

    const replier = await contact(ctx, {}, 'prospect.example');
    const stayer = await contact(ctx, {}, 'prospect.example');
    const t0 = at(D);
    gm.clock = t0;
    const r = await enroll(ctx, { sequenceId: id, contactIds: [replier.id, stayer.id], mailboxConnectionId: ids.mailbox, now: t0 });
    expect(r).toEqual({ enrolled: 2, skipped: [] });
    const enrolment = async (contactId: string) =>
      (await rows<Row>(db, sql`select * from "enrollment" where "contact_id" = ${contactId} and "sequence_id" = ${id}`))[0]!;
    const tick = (t: Date) => { gm.clock = t; return tickSequences({ ...ctx, now: t }, { now: t }); };

    // Step 1 goes to both (bulk enrolment may be paced a few minutes apart).
    for (const m of [0, 10, 20, 30]) await tick(new Date(t0.getTime() + m * MIN));
    expect(gmailTo(replier.email)).toHaveLength(1);
    expect(gmailTo(stayer.email)).toHaveLength(1);
    expect((await enrolment(replier.id)).status).toBe('Active');

    // The reply lands in the mailbox; one minute later the queued jobs (reply poll, then the signal) have exited them.
    const replyAt = new Date(t0.getTime() + 40 * MIN);
    gmailReply(replier.email, gmailTo(replier.email)[0]!.threadId, replyAt);
    await runJobs(db, { now: new Date(replyAt.getTime() + MIN), limit: 200 });
    const exited = await enrolment(replier.id);
    expect([exited.status, exited.exit_reason]).toEqual(['Exited', 'Replied']);
    expect(new Date(exited.exited_at as string).getTime()).toBeLessThanOrEqual(replyAt.getTime() + MIN);

    // Run the rest of the sequence: the other contact gets every step; the replier gets nothing more.
    for (let t = t0.getTime() + H; t <= t0.getTime() + 4 * D; t += 2 * H) await tick(new Date(t));
    expect(gmailTo(replier.email)).toHaveLength(1);
    const replierSends = await rows<Row>(db, sql`select "step_number", "status" from "send" where "enrollment_id" = ${exited.id}`);
    expect(replierSends.map((s) => [s.step_number, s.status])).toEqual([[1, 'Sent']]);
    const tasksFor = (contactId: string) => rows<Row>(db, sql`select a."name", a."body", a."type" from "activity" a join "activity_link" l on l."activity_id" = a."id"
      where l."target_type" = 'Contact' and l."target_id" = ${contactId} and a."type" = 'Task' and not a."is_deleted" order by a."created_date", a."id"`);
    // The replier's only task is the follow-up the reply created for the owner, not a sequence step.
    expect(await tasksFor(replier.id)).toHaveLength(1);

    const done = await enrolment(stayer.id);
    expect(done.status).toBe('Completed');
    const mails = gmailTo(stayer.email);
    expect(mails).toHaveLength(3);
    expect(new Set(mails.map((m) => m.threadId)).size).toBe(1);
    const tasks = await tasksFor(stayer.id);
    expect(tasks).toHaveLength(2);
    expect(String(tasks[0]!.name)).toContain('Call');
    expect(String(tasks[1]!.body)).toContain('personal note');
    expect(ses.accepted()).toHaveLength(0); // sales sequences send from the mailbox, never SES
  });
});
