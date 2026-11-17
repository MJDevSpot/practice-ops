/**
 * Phase 8 acceptance check 5 (package X): a journey set to Thread exits a person only on a reply to that journey's own
 * email. The journey is built and activated on the screens' services, its emails go out through SES (fake), and the
 * replies arrive through the real mailbox sync (Gmail fixture) with the In-Reply-To and References headers the person's
 * mail client wrote. Unrelated mail, and a reply to another journey's email, leave the run alone; the same unrelated mail
 * still exits an AnyInbound journey (Phase 7 behaviour, kept for existing journeys).
 */
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEmailFor, saveDraft, saveVersionFor } from '../../src/app/(app)/marketing/emails/handlers';
import { tickAutomations } from '../../src/automation/engine';
import { simpleCadenceGraph } from '../../src/components/automation/graph';
import { activateFor, createCadenceFor, enrolPeopleFor, saveGraphFor, saveSettingsFor } from '../../src/components/automation/ops';
import { rows, type Row } from '../../src/db/client';
import { syncConnection } from '../../src/integrations/mailbox';
import { fakeProvider, setEmailChannel } from '../../src/integrations/ses';
import { versionChecker } from '../../src/marketing/checks';
import { setVersionChecker } from '../../src/marketing/content';
import { dispatchDue } from '../../src/marketing/dispatch';
import type { BlockDocument } from '../../src/marketing/types';
import type { Ctx } from '../../src/platform/context';
import { tick as runJobs } from '../../src/platform/jobs';
import { create, get } from '../../src/platform/records';
import { D, gm, MIN, NOW, restoreEnv, sesTo, setEnv, setup, SYS, type Kit } from './kit';

const OK_FETCH = (async () => new Response('', { status: 200 })) as unknown as typeof fetch;
let k: Kit;
let o: Ctx;
const fake = fakeProvider();
let n = 0;
const hex = (len: number) => randomBytes(len).toString('hex').slice(0, len);
const doc = (headline: string): BlockDocument => ({
  version: 1, root: ['h', 'p', 'f'],
  blocks: {
    h: { type: 'heading', props: { text: headline, level: 1 } },
    p: { type: 'text', props: { html: '<p>Hi {{ contact.FirstName | default: "there" }}, a quick note.</p>' } },
    f: { type: 'footer', props: {} },
  },
});
const person = async (first: string) => {
  const email = `${first.toLowerCase()}.${hex(4)}@buyer.example`;
  const c = await create(o, 'Contact', { FirstName: first, LastName: 'Replymatch', Email: email }, SYS);
  return { id: c.Id as string, email };
};
/** A two-email journey (a day apart) with the reply exit on, built and activated on the screens' services. */
async function journey(name: string, replyMatch?: 'Thread' | 'AnyInbound'): Promise<string> {
  const e = await createEmailFor(o, { name: `${name} email`, kind: 'Designed', class: 'Marketing' });
  await saveDraft(o, e.Id as string, { document: doc(name), subject: `${name} for {{ contact.FirstName | default: "you" }}` });
  expect((await saveVersionFor(o, e.Id as string)).status).toBe('Ready');
  const id = (await createCadenceFor(o, { name, emails: 2, gapDays: 1 })).Id as string;
  await saveGraphFor(o, id, simpleCadenceGraph({ emails: 2, gapDays: 1, emailIds: [e.Id as string, e.Id as string] }));
  await saveSettingsFor(o, id, {
    exits: { reply: true, meeting: false, dealCreated: false, companyWide: false }, exitRules: { onReply: 'email' }, ...(replyMatch ? { replyMatch } : {}),
  } as never);
  await activateFor(o, id, true);
  return id;
}
const runOf = async (automationId: string, contactId: string) =>
  (await rows<Row>(o.db, sql`select * from "automation_run" where "automation_id" = ${automationId} and "contact_id" = ${contactId}`))[0]!;
const sendsOf = (runId: string) => rows<Row>(o.db, sql`select * from "send" where "automation_run_id" = ${runId} order by "created_date", "id"`);
const sesId = (s: Row) => `<${String(s.provider_message_id)}@email.amazonses.com>`;
/** An inbound message in the Gmail fixture, as the person's mail client sent it. */
function inbound(from: string, subject: string, when: Date, headers: { inReplyTo?: string; references?: string } = {}): void {
  n += 1;
  gm.mail.push({
    id: `19${hex(14)}`, threadId: `19${hex(14)}`, messageId: `<CAK${hex(24)}@mail.gmail.com>`, labels: ['INBOX', 'UNREAD'], from: `Buyer ${n} <${from}>`,
    to: [gm.email], cc: [], subject, snippet: 'Thanks, let us talk next week.', date: when.toISOString(), ...headers,
  });
}

beforeAll(async () => {
  setEnv();
  k = await setup({ mailbox: true });
  o = k.ctx;
  setEmailChannel(fake);
}, 120_000);
beforeEach(() => { setVersionChecker((c, id) => versionChecker(c, id, { fetch: OK_FETCH })); });
afterEach(() => { setVersionChecker(null); });
afterAll(() => { setEmailChannel(null); restoreEnv(); });

describe('done when: a Thread journey exits only on a reply to its own email', () => {
  it('a synced reply naming the journey email exits; unrelated mail and replies to another journey do not; AnyInbound still exits on any mail', async () => {
    const tess = await person('Tess'); // replies to the Thread journey's email
    const uri = await person('Uri'); // writes about something else
    const vic = await person('Vic'); // replies to the other journey's email
    const thread = await journey('Thread news');
    expect((await get(o, 'Automation', thread)).ReplyMatch).toBe('Thread'); // the default for a new journey
    const any = await journey('Any news', 'AnyInbound');
    await enrolPeopleFor(o, thread, { subjectIds: [tess.id, uri.id, vic.id] });
    await enrolPeopleFor(o, any, { subjectIds: [uri.id, vic.id] });

    const t0 = NOW;
    await tickAutomations(o, { now: t0 });
    await dispatchDue(o, { now: new Date(t0.getTime() + MIN) });
    const first = async (aut: string, c: { id: string }) => (await sendsOf((await runOf(aut, c.id)).id as string))[0]!;
    const tessSend = await first(thread, tess);
    const vicOther = await first(any, vic);
    expect([tessSend.status, vicOther.status]).toEqual(['Sent', 'Sent']);

    // Replies arrive in the seller's mailbox and are synced.
    const at = new Date(t0.getTime() + 2 * 60 * MIN);
    inbound(tess.email, 'Re: Thread news for Tess', at, { inReplyTo: sesId(tessSend), references: sesId(tessSend) });
    inbound(uri.email, 'Invoice question', at);
    inbound(vic.email, 'Re: Any news for Vic', at, { inReplyTo: sesId(vicOther), references: `<CAF${hex(24)}@mail.gmail.com> ${sesId(vicOther)}` });
    await syncConnection(o, k.ids.mailbox, { now: new Date(at.getTime() + MIN) });
    const stored = await rows<{ from_address: string; in_reply_to: string | null }>(o.db, sql`
      select "from_address", "in_reply_to" from "activity" where "mailbox_connection_id" = ${k.ids.mailbox} and "direction" = 'Inbound'`);
    expect(stored.map((a) => a.from_address).sort()).toEqual([tess.email, uri.email, vic.email].sort());
    await runJobs(o.db, { now: new Date(at.getTime() + 2 * MIN), limit: 100 });

    // Thread journey: only Tess is out.
    expect(await runOf(thread, tess.id)).toMatchObject({ status: 'Exited', exit_reason: 'Replied' });
    expect((await runOf(thread, uri.id)).status).toBe('Waiting');
    expect((await runOf(thread, vic.id)).status).toBe('Waiting');
    // AnyInbound journey: any email from the person counts, as in Phase 7.
    expect(await runOf(any, uri.id)).toMatchObject({ status: 'Exited', exit_reason: 'Replied' });
    expect(await runOf(any, vic.id)).toMatchObject({ status: 'Exited', exit_reason: 'Replied' });

    // A day later the Thread journey's second email goes to Uri and Vic, never to Tess.
    await tickAutomations(o, { now: new Date(t0.getTime() + D + MIN) });
    await dispatchDue(o, { now: new Date(t0.getTime() + D + 2 * MIN) });
    const subjects = (email: string) => sesTo(fake.accepted(), email).map((a) => a.msg.subject.replace(/^\[sandbox: [^\]]+\]\s*/, '')).sort();
    expect(subjects(tess.email)).toEqual(['Thread news for Tess']);
    expect(subjects(uri.email)).toEqual(['Any news for Uri', 'Thread news for Uri', 'Thread news for Uri']);
    expect(subjects(vic.email)).toEqual(['Any news for Vic', 'Thread news for Vic', 'Thread news for Vic']);
  });
});
