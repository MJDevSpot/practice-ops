/**
 * Phase 7 acceptance check 3 (package X), through the services the broadcast and editor screens call:
 * - a broadcast with an excluded segment never reaches that segment's members (no Send row, nothing at the provider),
 *   and the review says how many the segment left out;
 * - dynamic content differs per recipient as the rules say: a block shown to one segment, a heading variant for a
 *   lifecycle stage, a smart subject for the segment, the default for everyone else;
 * - the sent version reproduces: after the segment's rules and the draft change, each Send merges exactly as before;
 * - a marketing email with a token that has no fallback (inline or in settings) cannot be scheduled.
 */
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createList, saveSegment, refreshFor } from '../../src/app/(app)/marketing/audiences/ops';
import { confirmScheduleFor, createDraftFor, reviewBroadcastFor, saveSetupFor } from '../../src/app/(app)/marketing/broadcasts/ops';
import { createEmailFor, saveDraft, saveVersionFor } from '../../src/app/(app)/marketing/emails/handlers';
import { rows, type Row } from '../../src/db/client';
import { fakeProvider, setEmailChannel } from '../../src/integrations/ses';
import { snapshotBroadcast } from '../../src/marketing/broadcast';
import { versionChecker } from '../../src/marketing/checks';
import { setVersionChecker } from '../../src/marketing/content';
import { dispatchDue } from '../../src/marketing/dispatch';
import { addToList } from '../../src/marketing/lists';
import { mergeForRecipient } from '../../src/marketing/merge';
import type { BlockDocument, OutboundMessage } from '../../src/marketing/types';
import type { Ctx } from '../../src/platform/context';
import { create, get, loadRaw, obj } from '../../src/platform/records';
import { at, code, MIN, NOW, restoreEnv, sesTo, setEnv, setup, SYS, type Kit } from './kit';

const OK_FETCH = (async () => new Response('', { status: 200 })) as unknown as typeof fetch;
const unsandbox = (s: string) => s.replace(/^\[sandbox: [^\]]+\]\s*/, '');

let k: Kit;
let o: Ctx;
const fake = fakeProvider();
let n = 0;

async function person(first: string, extra: Row = {}): Promise<{ id: string; email: string }> {
  const email = `${first.toLowerCase()}.${++n}@reader.example`;
  const c = await create(o, 'Contact', { FirstName: first, LastName: 'Reader', Email: email, ...extra }, SYS);
  return { id: c.Id as string, email };
}
async function segmentOf(name: string, rules: unknown): Promise<string> {
  const s = await saveSegment(o, { name, rules });
  await refreshFor(o, s.Id as string);
  return s.Id as string;
}
async function emailWith(name: string, document: BlockDocument, subject: string): Promise<{ id: string; status: string; errors: string[] }> {
  const e = await createEmailFor(o, { name, kind: 'Designed', class: 'Marketing' });
  await saveDraft(o, e.Id as string, { document, subject });
  const v = await saveVersionFor(o, e.Id as string);
  return { id: e.Id as string, status: v.status, errors: v.results.filter((r) => r.level === 'error').map((r) => r.code) };
}
const footer = { type: 'footer', props: {} } as const;
const plainDoc = (html: string): BlockDocument => ({ version: 1, root: ['p', 'f'], blocks: { p: { type: 'text', props: { html } }, f: footer } });
const broadcastSends = (id: string) => rows<Row>(o.db, sql`select * from "send" where "broadcast_id" = ${id} order by "contact_id"`);

beforeAll(async () => {
  k = await setup();
  o = k.ctx;
  setEnv();
  setEmailChannel(fake);
}, 120_000);
beforeEach(() => { setVersionChecker((c, id) => versionChecker(c, id, { fetch: OK_FETCH })); });
afterEach(() => { setVersionChecker(null); vi.useRealTimers(); });
afterAll(() => { setEmailChannel(null); restoreEnv(); });

describe('a broadcast with an excluded segment and dynamic content', () => {
  it('never reaches the excluded segment, varies per recipient, and the sent version reproduces', async () => {
    const insider = await person('Iris', { Title: 'Insider', LifecycleStage: 'Lead' });
    const customer = await person('Carl', { LifecycleStage: 'Customer' });
    const plain = await person('Pia');
    // Excluded: one would otherwise match every rule.
    const ex1 = await person('Xena', { LastName: 'Excluded', Title: 'Insider', LifecycleStage: 'Customer' });
    const ex2 = await person('Xavi', { LastName: 'Excluded' });

    const insiders = await segmentOf('Insiders', { field: 'Title', op: 'eq', value: 'Insider' });
    const excluded = await segmentOf('Do not mail', { field: 'LastName', op: 'eq', value: 'Excluded' });
    const list = await createList(o, { name: 'Spring readers' });
    await addToList(o, list.Id as string, [insider, customer, plain, ex1, ex2].map((p) => p.id));

    const doc: BlockDocument = {
      version: 1, root: ['h', 'vip', 'p', 'f'],
      blocks: {
        h: { type: 'heading', props: { text: 'Spring news', level: 1 }, variants: [{ key: 'cust', when: { lifecycleStages: ['Customer'] }, props: { text: 'Thanks for being a customer' } }] },
        vip: { type: 'text', props: { html: '<p>Insider preview inside</p>' }, visibility: { show: { segmentIds: [insiders] } } },
        p: { type: 'text', props: { html: '<p>Hi {{ contact.FirstName | default: "there" }}</p>' } },
        f: footer,
      },
      subjectVariants: [{ key: 'ins', when: { segmentIds: [insiders] }, subject: 'Insider: spring news' }],
    };
    const email = await emailWith('Spring news', doc, 'Spring news');
    expect(email).toMatchObject({ status: 'Ready', errors: [] });

    // The broadcast screens: draft, the review with both exclusion counts, schedule (a person confirms), then the run.
    const b = await createDraftFor(o, { name: 'Spring news broadcast', emailId: email.id, audience: { kind: 'list', id: list.Id as string }, excludeSegmentIds: [excluded] });
    const id = b.Id as string;
    await saveSetupFor(o, id, { scheduledAt: NOW.toISOString() });
    const review = await reviewBroadcastFor(o, id);
    expect(review.excluded).toEqual({ lists: 0, segments: 2 });
    expect(review.audience).toBe(3);
    expect((await confirmScheduleFor(o, id)).Status).toBe('Scheduled');
    await snapshotBroadcast(o, id, NOW);
    await dispatchDue(o, { now: at(MIN) });

    // Excluded people: no Send row of this broadcast at all, and nothing at the provider.
    const sends = await broadcastSends(id);
    expect(sends.map((s) => s.contact_id).sort()).toEqual([insider.id, customer.id, plain.id].sort());
    expect(sends.every((s) => s.status === 'Sent')).toBe(true);
    for (const x of [ex1, ex2]) expect(sesTo(fake.accepted(), x.email)).toEqual([]);

    // Dynamic content per recipient.
    const msg = (p: { email: string }): OutboundMessage => { const got = sesTo(fake.accepted(), p.email); expect(got).toHaveLength(1); return got[0]!.msg; };
    const mi = msg(insider), mc = msg(customer), mp = msg(plain);
    expect(unsandbox(mi.subject)).toBe('Insider: spring news');
    expect(mi.html).toContain('Insider preview inside');
    expect(mi.html).toContain('Spring news');
    expect(mi.html).not.toContain('Thanks for being a customer');
    expect(unsandbox(mc.subject)).toBe('Spring news');
    expect(mc.html).toContain('Thanks for being a customer');
    expect(mc.html).not.toContain('Insider preview inside');
    expect(unsandbox(mp.subject)).toBe('Spring news');
    expect(mp.html).not.toContain('Insider preview inside');
    expect(mp.html).not.toContain('Thanks for being a customer');
    expect(mp.html).toContain('Hi Pia');

    // Reproduce: merge each Send against its stored version, change the segment's rules and the draft (a new version
    // without rules), merge again. The clock is frozen so the unsubscribe token's timestamp is equal in both merges.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(at(5 * MIN));
    const sender = (await loadRaw(o, obj('User'), o.actor.userId, { unscoped: true }))!;
    const mergeAll = async () => {
      const out: Record<string, OutboundMessage> = {};
      for (const s of sends) {
        const version = (await loadRaw(o, obj('EmailVersion'), s.email_version_id as string))!;
        const contact = (await loadRaw(o, obj('Contact'), s.contact_id as string))!;
        const send: Row = { Id: s.id, ContactId: s.contact_id, ToAddress: s.to_address, Origin: s.origin, EmailId: s.email_id, EmailVersionId: s.email_version_id, Class: s.class, Channel: s.channel, BroadcastId: id };
        out[s.contact_id as string] = await mergeForRecipient(o, { version, send, contact, sender });
      }
      return out;
    };
    const before = await mergeAll();
    expect(before[insider.id]!.subject).toBe(unsandbox(mi.subject));
    expect(before[customer.id]!.html).toContain('Thanks for being a customer');
    await saveSegment(o, { id: insiders, name: 'Insiders', rules: { field: 'Title', op: 'eq', value: 'Nobody now' } });
    await saveDraft(o, email.id, { document: plainDoc('<p>Rewritten for next time</p>'), subject: 'Next time' });
    expect((await saveVersionFor(o, email.id)).status).toBe('Ready');
    const after = await mergeAll();
    for (const p of [insider, customer, plain]) {
      expect(after[p.id]!.subject, p.email).toBe(before[p.id]!.subject);
      expect(after[p.id]!.html, p.email).toBe(before[p.id]!.html);
      expect(after[p.id]!.text, p.email).toBe(before[p.id]!.text);
      expect(after[p.id]!.html).not.toContain('Rewritten for next time');
    }
  });
});

describe('a token without a fallback', () => {
  it('blocks the email, so a broadcast of it cannot be drafted or scheduled; a fallback makes it schedulable', async () => {
    const reader = await person('Tess');
    const list = await createList(o, { name: 'Token readers' });
    await addToList(o, list.Id as string, [reader.id]);

    // A Ready email, drafted into a broadcast.
    const e = await emailWith('Title note', plainDoc('<p>Hello reader</p>'), 'A note');
    expect(e.status).toBe('Ready');
    const b = await createDraftFor(o, { name: 'Title note broadcast', emailId: e.id, audience: { kind: 'list', id: list.Id as string } });
    const id = b.Id as string;
    await saveSetupFor(o, id, { scheduledAt: NOW.toISOString() });

    // The email gains a token with no fallback, inline or in settings: the version check blocks it.
    await saveDraft(o, e.id, { document: plainDoc('<p>As a {{ contact.Title }}, you will like this.</p>') });
    const v = await saveVersionFor(o, e.id);
    expect(v.results.filter((r) => r.level === 'error').map((r) => r.code)).toContain('missing_fallback');
    expect(v.status).not.toBe('Ready');
    expect(await code(confirmScheduleFor(o, id))).toBe('VALIDATION');
    expect((await get(o, 'Broadcast', id)).Status).toBe('Draft');
    expect(await code(createDraftFor(o, { name: 'Another', emailId: e.id, audience: { kind: 'list', id: list.Id as string } }))).toBe('VALIDATION');
    expect(await broadcastSends(id)).toEqual([]);

    // With a fallback the same email passes and the broadcast can be scheduled.
    await saveDraft(o, e.id, { document: plainDoc('<p>As a {{ contact.Title | default: "reader" }}, you will like this.</p>') });
    expect((await saveVersionFor(o, e.id)).status).toBe('Ready');
    expect((await confirmScheduleFor(o, id)).Status).toBe('Scheduled');
    await snapshotBroadcast(o, id, NOW);
    await dispatchDue(o, { now: at(MIN) });
    const got = sesTo(fake.accepted(), reader.email);
    expect(got).toHaveLength(1);
    expect(got[0]!.msg.html).toContain('As a reader, you will like this.');
  });
});
