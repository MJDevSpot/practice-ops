/**
 * Phase 8 acceptance check 3 (package X): a resend reaches only the people who did not open, as a new broadcast that a
 * person prepares on the broadcast screen, reviews and schedules. Opens come in through the real open pixel route: a
 * human open takes the person out, a bot's HEAD fetch does not. Nothing sends until the person confirms the schedule.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { confirmScheduleFor, createDraftFor, reviewBroadcastFor, saveSetupFor } from '../../src/app/(app)/marketing/broadcasts/ops';
import { prepareResendFor, resendStatusFor } from '../../src/app/(app)/marketing/broadcasts/[id]/resend-ops';
import { createEmailFor, saveDraft, saveVersionFor } from '../../src/app/(app)/marketing/emails/handlers';
import { openGet, openHead } from '../../src/app/p/mkt/o/handlers';
import { rows, type Row } from '../../src/db/client';
import { fakeProvider, setEmailChannel } from '../../src/integrations/ses';
import { snapshotBroadcast } from '../../src/marketing/broadcast';
import { versionChecker } from '../../src/marketing/checks';
import { setVersionChecker } from '../../src/marketing/content';
import { dispatchDue } from '../../src/marketing/dispatch';
import { addToList } from '../../src/marketing/lists';
import { openToken } from '../../src/marketing/tokens';
import type { BlockDocument } from '../../src/marketing/types';
import type { Ctx } from '../../src/platform/context';
import { create } from '../../src/platform/records';
import { at, code, contact, H, HUMAN_UA, MIN, NOW, restoreEnv, sesTo, setEnv, setup, SYS, type Kit } from './kit';

let k: Kit;
let o: Ctx;
const fake = fakeProvider();
const OK_FETCH = (async () => new Response('', { status: 200 })) as unknown as typeof fetch;
const unsandbox = (s: string) => s.replace(/^\[sandbox: [^\]]+\]\s*/, '');
/** A designed email with a footer (unsubscribe, preferences, postal address), as the editor makes. */
const NEWS: BlockDocument = {
  version: 1, root: ['h', 'p', 'f'],
  blocks: {
    h: { type: 'heading', props: { text: 'Autumn news', level: 1 } },
    p: { type: 'text', props: { html: '<p>Hi {{ contact.FirstName | default: "there" }}, here is what is new this autumn.</p>' } },
    f: { type: 'footer', props: {} },
  },
};
const sendsOf = (broadcastId: string) => rows<Row>(o.db, sql`select * from "send" where "broadcast_id" = ${broadcastId} order by "contact_id"`);

beforeAll(async () => {
  k = await setup();
  o = k.ctx;
  setEnv();
  setEmailChannel(fake);
  // The copied email's version is checked on save; its link check gets a fake fetch (no network).
  setVersionChecker((c, id) => versionChecker(c, id, { fetch: OK_FETCH }));
}, 120_000);
afterAll(() => { setVersionChecker(null); setEmailChannel(null); restoreEnv(); });

describe('done when: a resend reaches only non-openers, as a new broadcast a person scheduled', () => {
  it('runs end to end on the broadcast screens\' services', async () => {
    const opener = await contact(o);
    const botFetched = await contact(o);
    const quiet1 = await contact(o);
    const quiet2 = await contact(o);
    const everyone = [opener, botFetched, quiet1, quiet2];
    const list = await create(o, 'List', { Name: 'Resend acceptance', Kind: 'Static' }, SYS);
    await addToList(o, list.Id as string, everyone.map((p) => p.id));

    // The original: drafted, reviewed and confirmed by a person, then sent.
    const made = await createEmailFor(o, { name: 'Autumn news', kind: 'Designed', class: 'Marketing' });
    await saveDraft(o, made.Id as string, { document: NEWS, subject: 'Autumn news' });
    expect((await saveVersionFor(o, made.Id as string)).status).toBe('Ready');
    const email = { emailId: made.Id as string };
    const b = await createDraftFor(o, { name: 'Autumn news', emailId: email.emailId, audience: { kind: 'list', id: list.Id as string } });
    const original = b.Id as string;
    await saveSetupFor(o, original, { scheduledAt: NOW.toISOString() });
    expect((await reviewBroadcastFor(o, original)).audience).toBe(4);
    expect((await confirmScheduleFor(o, original)).Status).toBe('Scheduled');
    await snapshotBroadcast(o, original, NOW);
    await dispatchDue(o, { now: at(MIN) });
    const sent = await sendsOf(original);
    expect(sent.map((s) => s.status)).toEqual(['Sent', 'Sent', 'Sent', 'Sent']);
    const [orig] = await rows<{ status: string }>(o.db, sql`select "status" from "broadcast" where "id" = ${original}`);
    expect(orig!.status).toBe('Sent');

    // Opens through the pixel route: a person opens; a bot only HEAD-fetches the pixel (recorded as a bot fetch).
    const pixel = (p: { id: string; email: string }) => {
      const s = sent.find((x) => x.contact_id === p.id)!;
      const html = sesTo(fake.accepted(), p.email)[0]!.msg.html ?? '';
      return /https?:\/\/[^"'\s<>]*\/p\/mkt\/o\/[^"'\s<>]+/.exec(html)?.[0] ?? `https://ops.example.test/p/mkt/o/${openToken(s.id as string)}`;
    };
    const human = { db: o.db, ip: '203.0.113.20', now: at(2 * H) };
    expect(((await openGet(new Request(pixel(opener), { headers: { 'user-agent': HUMAN_UA } }), human)) as Response).status).toBe(200);
    await openHead(new Request(pixel(botFetched), { method: 'HEAD', headers: { 'user-agent': 'Mozilla/5.0 (compatible; Barracuda Sentinel (EE))' } }), { ...human, ip: '198.51.100.7' });
    const opens = await rows<{ contact_id: string; is_bot: boolean }>(o.db, sql`select "contact_id", "is_bot" from "message_event" where "type" = 'Opened'`);
    expect(opens.filter((x) => !x.is_bot).map((x) => x.contact_id)).toEqual([opener.id]);

    // Too early: a day has not passed since the send.
    const early = { ...o, now: at(23 * H) };
    const status = await resendStatusFor(early, original);
    expect(status.resend).toBeNull();
    expect(Date.parse(status.readyAt!)).toBe(Date.parse(sent[0]!.sent_at as string) + 24 * H);
    expect(await code(prepareResendFor(early, original, { rule: 'NotOpened', subject: 'In case you missed it' }))).toBe('CONFLICT');

    // A day later, a person prepares the resend with a new subject: a new Draft broadcast, nothing queued or sent.
    const later = { ...o, now: at(25 * H) };
    const before = fake.accepted().length;
    const r = await prepareResendFor(later, original, { rule: 'NotOpened', subject: 'In case you missed it' });
    const resend = r.Id as string;
    expect([r.Status, r.ResendOfId, r.ResendRule]).toEqual(['Draft', original, 'NotOpened']);
    expect(r.EmailId).not.toBe(email.emailId);
    expect((await resendStatusFor(later, original)).resend).toMatchObject({ id: resend, status: 'Draft' });
    await dispatchDue(later, { now: at(25 * H) });
    expect(await sendsOf(resend)).toEqual([]);
    expect(fake.accepted().length).toBe(before);

    // The person reviews (the audience is the non-openers) and confirms the schedule; then it runs.
    await saveSetupFor(later, resend, { scheduledAt: at(26 * H).toISOString() });
    const review = await reviewBroadcastFor(later, resend);
    expect(review.audience).toBe(3);
    expect((await confirmScheduleFor(later, resend)).Status).toBe('Scheduled');
    await snapshotBroadcast(later, resend, at(26 * H));
    await dispatchDue(later, { now: at(26 * H + MIN) });

    const resent = await sendsOf(resend);
    expect(resent.map((s) => s.contact_id).sort()).toEqual([botFetched.id, quiet1.id, quiet2.id].sort());
    expect(resent.every((s) => s.status === 'Sent')).toBe(true);
    expect(sesTo(fake.accepted(), opener.email)).toHaveLength(1); // the original only
    for (const p of [botFetched, quiet1, quiet2]) {
      const got = sesTo(fake.accepted(), p.email).map((x) => unsandbox(x.msg.subject));
      expect(got).toHaveLength(2);
      expect(got[1]).toBe('In case you missed it');
    }
    // One resend per original.
    expect(await code(prepareResendFor(later, original, { rule: 'NotClicked', subject: 'Last chance' }))).toBe('CONFLICT');
  });
});
