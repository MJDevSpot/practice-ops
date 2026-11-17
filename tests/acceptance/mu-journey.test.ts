/**
 * Phase 7 acceptance check 1 (package X): "Done when" through the services the screens call. A person builds a segment,
 * builds two emails from a template with a token and a fallback, creates a campaign, ties a form, the emails and a
 * simple-cadence journey (send, wait, send) to it, adds the segment's people to the campaign and the journey, and
 * activates the journey through the human confirm step. The tick sends step one; a reply from one person takes them out
 * (reply exit on) and their Queued send is cancelled, so it never reaches the provider; everyone else gets exactly one of
 * each step, and the person with no first name gets the fallback.
 */
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { saveSegment, refreshFor } from '../../src/app/(app)/marketing/audiences/ops';
import { addAudienceFor, assetsFor, attachFor, createCampaignDollars } from '../../src/app/(app)/marketing/campaigns/ops';
import { createEmailFor, newEmailFromTemplateFor, saveAsTemplateFor, saveDraft, saveVersionFor } from '../../src/app/(app)/marketing/emails/handlers';
import { createFormFor } from '../../src/app/(app)/marketing/forms/ops';
import { tickAutomations } from '../../src/automation/engine';
import { simpleCadenceGraph } from '../../src/components/automation/graph';
import {
  activateFor, createCadenceFor, enrolPeopleFor, listRunsFor, prepareActivationFor, saveGraphFor, saveSettingsFor, setCampaignFor,
} from '../../src/components/automation/ops';
import { rows, type Row } from '../../src/db/client';
import { fakeProvider, setEmailChannel } from '../../src/integrations/ses';
import { versionChecker } from '../../src/marketing/checks';
import { setVersionChecker } from '../../src/marketing/content';
import { dispatchDue } from '../../src/marketing/dispatch';
import type { BlockDocument } from '../../src/marketing/types';
import type { Ctx } from '../../src/platform/context';
import { tick as runJobs } from '../../src/platform/jobs';
import { create, get } from '../../src/platform/records';
import { at, code, D, MIN, NOW, restoreEnv, sesTo, setEnv, setup, SYS, type Kit } from './kit';

const OK_FETCH = (async () => new Response('', { status: 200 })) as unknown as typeof fetch;
const TITLE = 'Cadence buyer';

let k: Kit;
let o: Ctx;
const fake = fakeProvider();

/** A designed email whose greeting and subject carry the first-name token with a fallback. */
const greeting = (headline: string): BlockDocument => ({
  version: 1, root: ['h', 'p', 'f'],
  blocks: {
    h: { type: 'heading', props: { text: headline, level: 1 } },
    p: { type: 'text', props: { html: '<p>Hi {{ contact.FirstName | default: "there" }}, here is what is new.</p>' } },
    f: { type: 'footer', props: {} },
  },
});
const person = async (first: string | null, last: string, title = TITLE) => {
  const email = `${last.toLowerCase()}@buyer.example`;
  const c = await create(o, 'Contact', { ...(first ? { FirstName: first } : {}), LastName: last, Email: email, Title: title }, SYS);
  return { id: c.Id as string, email };
};
const sendsOf = (runId: string) => rows<Row>(o.db, sql`select * from "send" where "automation_run_id" = ${runId} order by "created_date", "id"`);

beforeAll(async () => {
  k = await setup();
  o = k.ctx;
  setEnv();
  setEmailChannel(fake);
}, 120_000);
beforeEach(() => { setVersionChecker((c, id) => versionChecker(c, id, { fetch: OK_FETCH })); });
afterEach(() => { setVersionChecker(null); });
afterAll(() => { setEmailChannel(null); restoreEnv(); });

describe('done when: segment, template email, campaign, journey, people, activate, a reply exits', () => {
  it('runs end to end on the screens\' services', async () => {
    // People: three match the segment (one with no first name), one does not.
    const ada = await person('Ada', 'Lovelace');
    const ben = await person('Ben', 'Okafor');
    const noName = await person(null, 'Nameless');
    const other = await person('Olive', 'Outsider', 'Someone else');

    // 1. Segment (Audiences > Segments): build, save, refresh.
    const seg = await saveSegment(o, { name: 'Cadence buyers', rules: { field: 'Title', op: 'eq', value: TITLE } });
    await refreshFor(o, seg.Id as string);
    const members = await rows<{ c: string }>(o.db, sql`select "contact_id" as "c" from "segment_member" where "segment_id" = ${seg.Id as string} and "exited_at" is null`);
    expect(members.map((m) => m.c).sort()).toEqual([ada.id, ben.id, noName.id].sort());

    // 2. Emails from a template (Emails > New > from template): a token with a fallback in the body and the subject.
    const starter = await createEmailFor(o, { name: 'Cadence starter', kind: 'Designed', class: 'Marketing' });
    await saveDraft(o, starter.Id as string, { document: greeting('News'), subject: 'News for {{ contact.FirstName | default: "you" }}' });
    const template = await saveAsTemplateFor(o, starter.Id as string, 'Cadence template');
    const emailIds: string[] = [];
    for (const [i, headline] of [[1, 'Step one: welcome'], [2, 'Step two: follow up']] as const) {
      const made = await newEmailFromTemplateFor(o, { templateId: template.id, name: `Cadence email ${i}` });
      await saveDraft(o, made.id, { document: greeting(headline), subject: `Step ${i} for {{ contact.FirstName | default: "you" }}` });
      const v = await saveVersionFor(o, made.id);
      expect(v.results.filter((r) => r.level === 'error'), `email ${i}`).toEqual([]);
      expect(v.status).toBe('Ready');
      emailIds.push(made.id);
    }

    // 3. Campaign, with a form, the emails and the journey attached (Campaigns > Assets > Add).
    const camp = await createCampaignDollars(o, { name: 'Spring cadence', goal: 'Replies', budgetDollars: '1,500' });
    const campaignId = camp.Id as string;
    const form = await createFormFor(o, { name: 'Spring cadence sign-up' });
    await attachFor(o, { campaignId, type: 'Form', id: form.Id as string });
    for (const id of emailIds) await attachFor(o, { campaignId, type: 'Email', id });

    // 4. Journey (Journeys > New > Simple cadence): send, wait a day, send; reply exit on (channel from ExitRules).
    const journey = await createCadenceFor(o, { name: 'Spring cadence journey', emails: 2, gapDays: 1 });
    const jid = journey.Id as string;
    await saveGraphFor(o, jid, simpleCadenceGraph({ emails: 2, gapDays: 1, emailIds }));
    await saveSettingsFor(o, jid, { exits: { reply: true, meeting: false, dealCreated: false, companyWide: false }, exitRules: { onReply: 'email' }, replyMatch: 'AnyInbound' } as never); // Phase 7 journey: any email counts (P8.5, Q3)
    await setCampaignFor(o, jid, campaignId);
    const assets = await assetsFor(o, campaignId);
    expect(assets.forms.map((r) => r.Id)).toEqual([form.Id]);
    expect(assets.emails.map((r) => r.Id).sort()).toEqual([...emailIds].sort());
    expect(assets.journeys.map((r) => r.Id)).toEqual([jid]);

    // 5. Activate: the summary first, then the person's confirmation. Without it nothing changes.
    const summary = await prepareActivationFor(o, jid);
    expect(summary.sends).toBe(true);
    expect(await code(activateFor(o, jid, false))).toBe('VALIDATION');
    expect((await get(o, 'Automation', jid)).Status).toBe('Draft');
    expect((await activateFor(o, jid, true)).Status).toBe('Active');

    // 6. People from the segment: into the campaign (sends nothing, gives no consent) and into the journey.
    expect(await addAudienceFor(o, campaignId, { segmentId: seg.Id as string })).toEqual({ added: 3, already: 0 });
    expect(fake.accepted()).toHaveLength(0);
    const enrolled = await enrolPeopleFor(o, jid, { segmentId: seg.Id as string });
    expect(enrolled).toEqual({ entered: 3, skipped: [] });

    // 7. Tick: step one is queued for all three, each run waits a day.
    await tickAutomations(o, { now: NOW });
    const runs = await listRunsFor(o, jid);
    expect(runs).toHaveLength(3);
    const runOf = (cid: string) => runs.find((r) => r.SubjectId === cid)!;
    for (const c of [ada, ben, noName]) {
      expect(runOf(c.id).Status).toBe('Waiting');
      expect((await sendsOf(runOf(c.id).Id as string)).map((s) => s.status)).toEqual(['Queued']);
    }

    // 8. Ben replies before dispatch: an inbound email from his address, picked up by the signal job.
    const replyAt = at(MIN);
    await create({ ...o, now: replyAt }, 'Activity', {
      Name: 'Re: Step 1', Type: 'Email', Source: 'Mailbox', Direction: 'Inbound', FromAddress: ben.email, StartAt: replyAt.toISOString(), ExternalId: 'gm-reply-ben-1',
    }, SYS);
    await runJobs(o.db, { now: at(2 * MIN), limit: 100 });
    expect(await get(o, 'AutomationRun', runOf(ben.id).Id as string)).toMatchObject({ Status: 'Exited', ExitReason: 'Replied' });
    expect((await sendsOf(runOf(ben.id).Id as string)).map((s) => s.status)).toEqual(['Cancelled']);

    // 9. Dispatch, a day passes, step two, dispatch; then a later tick changes nothing.
    await dispatchDue(o, { now: at(3 * MIN) });
    await tickAutomations(o, { now: at(D + MIN) });
    await dispatchDue(o, { now: at(D + 2 * MIN) });
    await tickAutomations(o, { now: at(3 * D) });
    await dispatchDue(o, { now: at(3 * D + MIN) });

    const subjects = (email: string) => sesTo(fake.accepted(), email).map((a) => a.msg.subject.replace(/^\[sandbox: [^\]]+\]\s*/, '')).sort();
    expect(subjects(ada.email)).toEqual(['Step 1 for Ada', 'Step 2 for Ada']);
    expect(subjects(noName.email)).toEqual(['Step 1 for you', 'Step 2 for you']);
    expect(subjects(ben.email)).toEqual([]);
    expect(subjects(other.email)).toEqual([]);
    const bodies = sesTo(fake.accepted(), noName.email).map((a) => a.msg.html ?? '');
    for (const b of bodies) expect(b).toContain('Hi there, here is what is new.');
    expect(sesTo(fake.accepted(), ada.email).every((a) => (a.msg.html ?? '').includes('Hi Ada,'))).toBe(true);
    expect(fake.accepted()).toHaveLength(4);

    // Each run: Ada and the nameless person completed with two Sent sends; Ben exited with his one send cancelled.
    for (const c of [ada, noName]) {
      expect((await get(o, 'AutomationRun', runOf(c.id).Id as string)).Status).toBe('Completed');
      expect((await sendsOf(runOf(c.id).Id as string)).map((s) => `${String(s.email_id)}:${String(s.status)}`)).toEqual(emailIds.map((e) => `${e}:Sent`));
    }
    expect((await sendsOf(runOf(ben.id).Id as string)).map((s) => s.status)).toEqual(['Cancelled']);
    const [never] = await rows(o.db, sql`select 1 from "automation_run" where "automation_id" = ${jid} and "contact_id" = ${other.id}`);
    expect(never).toBeUndefined();

    // The campaign holds the three, added by hand from the segment.
    const m = await rows<{ c: string; source: string }>(o.db, sql`select "contact_id" as "c", "source" from "campaign_member" where "campaign_id" = ${campaignId} order by "contact_id"`);
    expect(m.map((r) => r.c)).toEqual([ada.id, ben.id, noName.id].sort());
  });

  it('a reply after the last step is queued (run Completed) cancels that send; it never reaches the provider', async () => {
    const last = await person('Lena', 'Laststep', 'Last step buyer');
    const e = await createEmailFor(o, { name: 'One-step email', kind: 'Designed', class: 'Marketing' });
    await saveDraft(o, e.Id as string, { document: greeting('Only step'), subject: 'Only step for {{ contact.FirstName | default: "you" }}' });
    expect((await saveVersionFor(o, e.Id as string)).status).toBe('Ready');
    const jid = (await createCadenceFor(o, { name: 'One-step journey', emails: 1, gapDays: 1 })).Id as string;
    await saveGraphFor(o, jid, simpleCadenceGraph({ emails: 1, gapDays: 1, emailIds: [e.Id as string] }));
    await saveSettingsFor(o, jid, { exits: { reply: true, meeting: false, dealCreated: false, companyWide: false }, exitRules: { onReply: 'email' }, replyMatch: 'AnyInbound' } as never); // Phase 7 journey: any email counts (P8.5, Q3)
    await activateFor(o, jid, true);
    await enrolPeopleFor(o, jid, { subjectIds: [last.id] });
    const t0 = at(5 * D);
    await tickAutomations(o, { now: t0 });
    const [run] = await listRunsFor(o, jid);
    expect(run!.Status).toBe('Completed');
    expect((await sendsOf(run!.Id as string)).map((s) => s.status)).toEqual(['Queued']);
    // No other journey run is live now: the reply alone must reach the exit.
    expect(await rows(o.db, sql`select 1 from "automation_run" where "status" in ('Active', 'Waiting')`)).toHaveLength(0);
    const replyAt = new Date(t0.getTime() + MIN);
    await create({ ...o, now: replyAt }, 'Activity', {
      Name: 'Re: Only step', Type: 'Email', Source: 'Mailbox', Direction: 'Inbound', FromAddress: last.email, StartAt: replyAt.toISOString(), ExternalId: 'gm-reply-lena-1',
    }, SYS);
    await runJobs(o.db, { now: new Date(t0.getTime() + 2 * MIN), limit: 100 });
    expect((await sendsOf(run!.Id as string)).map((s) => s.status)).toEqual(['Cancelled']);
    expect((await get(o, 'AutomationRun', run!.Id as string)).Status).toBe('Completed');
    await dispatchDue(o, { now: new Date(t0.getTime() + 3 * MIN) });
    expect(sesTo(fake.accepted(), last.email)).toEqual([]);
  });

  it('P8.5: a new journey (Thread, the default) ignores an unrelated email; a synced reply to its own email takes the person out', async () => {
    const [tess, uri] = [await person('Tess', 'Threadmode', 'Thread buyer'), await person('Uri', 'Unrelated', 'Thread buyer')];
    const e = await createEmailFor(o, { name: 'Thread email', kind: 'Designed', class: 'Marketing' });
    await saveDraft(o, e.Id as string, { document: greeting('Thread step'), subject: 'Thread step for {{ contact.FirstName | default: "you" }}' });
    expect((await saveVersionFor(o, e.Id as string)).status).toBe('Ready');
    const jid = (await createCadenceFor(o, { name: 'Thread journey', emails: 2, gapDays: 1 })).Id as string;
    expect((await get(o, 'Automation', jid)).ReplyMatch).toBe('Thread');
    await saveGraphFor(o, jid, simpleCadenceGraph({ emails: 2, gapDays: 1, emailIds: [e.Id as string, e.Id as string] }));
    await saveSettingsFor(o, jid, { exits: { reply: true, meeting: false, dealCreated: false, companyWide: false }, exitRules: { onReply: 'email' } } as never);
    await activateFor(o, jid, true);
    await enrolPeopleFor(o, jid, { subjectIds: [tess.id, uri.id] });
    const t0 = at(10 * D);
    await tickAutomations(o, { now: t0 });
    await dispatchDue(o, { now: new Date(t0.getTime() + MIN) });
    const runs = await listRunsFor(o, jid);
    const runFor = async (id: string) => (await rows<Row>(o.db, sql`select * from "automation_run" where "automation_id" = ${jid} and "contact_id" = ${id}`))[0]!;
    const [sent] = await sendsOf((await runFor(tess.id)).id as string);
    expect(runs).toHaveLength(2);
    expect(sent!.status).toBe('Sent');
    // Tess answers the journey's email (In-Reply-To names its SES Message-ID); Uri writes about something else.
    const replyAt = new Date(t0.getTime() + 2 * MIN);
    await create({ ...o, now: replyAt }, 'Activity', {
      Name: 'Re: Thread step for Tess', Type: 'Email', Source: 'Mailbox', Direction: 'Inbound', FromAddress: tess.email, StartAt: replyAt.toISOString(),
      ExternalId: 'gm-reply-tess-1', ExternalThreadId: '18c4f2a9b7d3e1aa', InReplyTo: `<${String(sent!.provider_message_id)}@email.amazonses.com>`,
    }, SYS);
    await create({ ...o, now: replyAt }, 'Activity', {
      Name: 'Invoice question', Type: 'Email', Source: 'Mailbox', Direction: 'Inbound', FromAddress: uri.email, StartAt: replyAt.toISOString(),
      ExternalId: 'gm-other-uri-1', ExternalThreadId: '18c4f2a9b7d3e1bb',
    }, SYS);
    await runJobs(o.db, { now: new Date(t0.getTime() + 3 * MIN), limit: 100 });
    expect(await runFor(tess.id)).toMatchObject({ status: 'Exited', exit_reason: 'Replied' });
    expect((await runFor(uri.id)).status).toBe('Waiting');
  });
});
