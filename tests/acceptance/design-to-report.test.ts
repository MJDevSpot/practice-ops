/**
 * Acceptance check 1 (package 2.16): design to report. An email made from a template passes its checks, previews as a
 * real contact, is scheduled to a segment (prepare, then confirm), goes out through the snapshot and dispatch jobs,
 * and fake-provider events (delivery, a click through the own click route, a hard bounce, a one-click unsubscribe and
 * a reply) show up in the broadcast report next to the recipients the gate skipped, with reasons.
 */
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clickGet } from '../../src/app/p/mkt/c/handlers';
import { unsubscribePost } from '../../src/app/p/mkt/u/handlers';
import { rows, type Row } from '../../src/db/client';
import { fakeProvider, setEmailChannel } from '../../src/integrations/ses';
import { signEnvelope, testCertificatePem, testCertificateUrl } from '../../src/integrations/ses/fake';
import { createBroadcast, prepareSchedule, scheduleBroadcast, updateBroadcast } from '../../src/marketing/broadcast';
import { recordConsent, suppress } from '../../src/marketing/consent';
import { createEmail, saveAsTemplate, saveVersion } from '../../src/marketing/content';
import { ingestSesWebhook, recordEvent } from '../../src/marketing/events';
import { previewAs } from '../../src/marketing/preview';
import { broadcastReport, recipientOutcomes } from '../../src/marketing/reports';
import { refreshSegment } from '../../src/marketing/segments';
import type { SnsEnvelope } from '../../src/marketing/types';
import { tick } from '../../src/platform/jobs';
import { create, get, update } from '../../src/platform/records';
import { at, contact, H, HUMAN_UA, MIN, NOW, restoreEnv, SANDBOX, setEnv, setup, type Kit } from './kit';

let k: Kit;
const fake = fakeProvider();
const certs = async (url: string) => {
  if (url !== testCertificateUrl) throw new Error(`unexpected certificate url ${url}`);
  return testCertificatePem;
};
/** Re-signs a fake envelope with every timestamp set to `when` (the fake stamps the wall clock). */
function stamped(e: SnsEnvelope, when: Date): SnsEnvelope {
  const m = JSON.parse(e.Message) as Record<string, Record<string, unknown>>;
  m.mail!.timestamp = when.toISOString();
  for (const key of ['delivery', 'bounce', 'complaint', 'open', 'click']) if (m[key]) m[key]!.timestamp = when.toISOString();
  const { Signature: _s, SignatureVersion: _v, SigningCertURL: _u, ...rest } = { ...e, Message: JSON.stringify(m) };
  return signEnvelope({ ...rest, MessageId: randomUUID(), Timestamp: when.toISOString() });
}
const ingest = (e: SnsEnvelope) => ingestSesWebhook(k.w.handle.db, JSON.stringify(e), { fetchCert: certs });

const DOC = {
  version: 1, root: ['heading', 'text', 'footer'],
  blocks: {
    heading: { type: 'heading', props: { text: 'Spring planning, made calm', level: 1 } },
    text: { type: 'text', props: { html: '<p>Hi {{ contact.FirstName | default: "there" }}, <a href="https://example.com/guide">read the planning guide</a>.</p>' } },
    footer: { type: 'footer', props: {} },
  },
};

const state = {} as { emailId: string; broadcastId: string; people: Record<string, { id: string; email: string }>; sends: Map<string, Row> };

beforeAll(async () => {
  setEnv();
  k = await setup();
  setEmailChannel(fake);
});
afterAll(() => { setEmailChannel(null); restoreEnv(); });

describe('design to report', () => {
  it('template, checks, preview, segment, schedule with confirm, jobs, events, report', async () => {
    const { ctx, ids, w } = k;
    const db = w.handle.db;

    // Design: a template, then an email made from it; the saved version passes every check.
    const source = await createEmail(ctx, { name: 'Spring source', kind: 'Designed', subscriptionTypeId: ids.news, document: DOC });
    await update(ctx, 'Email', source.Id as string, { Subject: 'Your spring plan, {{ contact.FirstName | default: "friend" }}' });
    const tpl = await saveAsTemplate(ctx, source.Id as string, 'Spring template');
    expect(tpl.IsTemplate).toBe(true);
    const email = await createEmail(ctx, { name: 'Spring news', kind: 'Designed', fromTemplateId: tpl.Id as string });
    state.emailId = email.Id as string;
    expect(email.Document).toEqual(DOC);
    expect(email.SubscriptionTypeId).toBe(ids.news);
    const version = await saveVersion(ctx, state.emailId);
    expect((version.CheckResults as { level: string; code: string }[]).filter((r) => r.level === 'error')).toEqual([]);
    expect(version.Links).toContain('https://example.com/guide');
    expect((await get(ctx, 'Email', state.emailId)).Status).toBe('Ready');

    // The audience: five who will get it, one opted out of everything, one suppressed by hand.
    const tag = `Spring${randomUUID().slice(0, 8)}`;
    const people: Record<string, { id: string; email: string }> = {};
    for (const role of ['delivered', 'clicker', 'bouncer', 'unsubscriber', 'replier', 'optedOut', 'suppressed']) {
      people[role] = await contact(ctx, { LastName: tag, FirstName: role === 'clicker' ? 'Casey' : `P${role}` });
    }
    state.people = people;
    await recordConsent(ctx, { address: people.optedOut!.email, action: 'OptOut', source: 'Manual', wording: 'Asked us to stop all email.' });
    await suppress(ctx, { address: people.suppressed!.email, reason: 'Manual', note: 'Asked by phone' });

    // Preview as a real contact: merged for them, nothing sent, no Send written.
    const preview = await previewAs(ctx, { emailId: state.emailId, contactId: people.clicker!.id, mode: 'desktop' });
    expect(preview.subject).toBe('Your spring plan, Casey');
    expect(preview.html).toContain('Hi Casey');
    expect(preview.html).toContain('#preview-unsubscribe');
    expect(preview.unresolved).toEqual([]);
    expect(await rows(db, sql`select 1 from "send" where "email_id" = ${state.emailId}`)).toHaveLength(0);
    expect(fake.accepted()).toHaveLength(0);

    // Segment and broadcast; prepare is the deterministic summary a person confirms, then schedule.
    const seg = await create(ctx, 'Segment', { Name: `Spring segment ${tag}`, Rules: { field: 'LastName', op: 'eq', value: tag } });
    expect((await refreshSegment(ctx, seg.Id as string, NOW)).total).toBe(7);
    const b = await createBroadcast(ctx, { name: `Spring broadcast ${tag}`, emailId: state.emailId, segmentId: seg.Id as string });
    state.broadcastId = b.Id as string;
    const sendAt = at(H);
    await updateBroadcast(ctx, state.broadcastId, { scheduledAt: sendAt.toISOString() });
    const prepared = await prepareSchedule(ctx, state.broadcastId);
    expect(prepared.audience).toBe(7);
    expect(prepared.skips).toEqual({ suppressed_manual: 1, unsubscribed_all: 1 });
    expect(await prepareSchedule(ctx, state.broadcastId)).toEqual(prepared);
    expect((await get(ctx, 'Broadcast', state.broadcastId)).Status).toBe('Draft');
    const scheduled = await scheduleBroadcast(ctx, state.broadcastId);
    expect(scheduled.Status).toBe('Scheduled');
    expect(scheduled.EmailVersionId).toBe(version.Id);

    // Nothing goes before ScheduledAt; then the snapshot and dispatch jobs run from the queue.
    await tick(db, { now: at(30 * MIN), limit: 500, budgetMs: 120_000 });
    expect(fake.accepted()).toHaveLength(0);
    for (let i = 0; i < 4; i++) await tick(db, { now: new Date(sendAt.getTime() + i * MIN), limit: 500, budgetMs: 120_000 });
    const sends = await rows<Row>(db, sql`select * from "send" where "broadcast_id" = ${state.broadcastId}`);
    state.sends = new Map(sends.map((s) => [s.contact_id as string, s]));
    const of = (role: string) => state.sends.get(people[role]!.id)!;
    expect(sends).toHaveLength(7);
    for (const role of ['delivered', 'clicker', 'bouncer', 'unsubscriber', 'replier']) expect(of(role).status, role).toBe('Sent');
    expect([of('optedOut').status, of('optedOut').block_reason]).toEqual(['Blocked', 'unsubscribed_all']);
    expect([of('suppressed').status, of('suppressed').block_reason]).toEqual(['Blocked', 'suppressed_manual']);
    const accepted = fake.accepted();
    expect(accepted).toHaveLength(5);
    expect(accepted.every((a) => a.msg.to === SANDBOX)).toBe(true);
    const msgFor = (role: string) => accepted.find((a) => a.msg.tags.send_id === of(role).id)!;

    // Provider events through the signed SES webhook.
    const delivered = at(H + 2 * MIN);
    for (const role of ['delivered', 'clicker', 'unsubscriber', 'replier']) {
      expect(await ingest(stamped(fake.emitEvents('Delivery', [msgFor(role).providerMessageId])[0]!, delivered))).toEqual({ recorded: 1, duplicate: 0 });
    }
    await ingest(stamped(fake.emitEvents('Bounce', [msgFor('bouncer').providerMessageId], { bounceType: 'Permanent' })[0]!, delivered));

    // A person clicks the tracked link in the message they got, through the own click route.
    const html = msgFor('clicker').msg.html ?? '';
    const link = /https?:\/\/[^"'\s<>]*\/p\/mkt\/c\/[^"'\s<>]+/.exec(html)?.[0];
    expect(link).toBeTruthy();
    const click = await clickGet(new Request(link!, { headers: { 'user-agent': HUMAN_UA } }), { db, ip: '203.0.113.20', now: at(3 * H) }) as Response;
    expect(click.status).toBe(302);
    expect(click.headers.get('location')).toMatch(/^https:\/\/example\.com\/guide\?/);

    // One-click unsubscribe (RFC 8058) to the List-Unsubscribe URL in the message's own headers, no session.
    const listUnsub = /<(https:[^>]+)>/.exec(msgFor('unsubscriber').msg.headers['List-Unsubscribe'] ?? '')?.[1];
    expect(listUnsub).toMatch(/\/p\/mkt\/u\//);
    expect(msgFor('unsubscriber').msg.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    const unsub = await unsubscribePost(new Request(listUnsub!, {
      method: 'POST', body: 'List-Unsubscribe=One-Click', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    }), { db, ip: '203.0.113.21', now: at(4 * H) }) as Response;
    expect(unsub.status).toBe(200);
    const [consent] = await rows<Row>(db, sql`select * from "consent_event" where "email_address" = ${people.unsubscriber!.email}`);
    expect([consent!.action, consent!.source, consent!.subscription_type_id]).toEqual(['OptOut', 'OneClick', null]);

    // A reply, recorded as a MessageEvent (broadcast replies have no sequence to exit).
    expect(await recordEvent(db, { SendId: of('replier').id as string, Type: 'Replied', Source: 'Mailbox', ProviderEventId: `mailbox:19${randomUUID().replace(/-/g, '').slice(0, 14)}`,
      OccurredAt: at(5 * H).toISOString() }, { now: at(5 * H) })).toBe(true);

    // The report: delivered, clicked, bounced and unsubscribed, and the skipped recipients with their reasons.
    const report = await broadcastReport(ctx, state.broadcastId);
    expect(report.totals).toMatchObject({ recipients: 7, sent: 5, blocked: 2, delivered: 4, clicked: 1, bounced: 1, unsubscribed: 1, complained: 0 });
    expect(report.skips).toEqual({ suppressed_manual: 1, unsubscribed_all: 1 });
    const outcomes = await recipientOutcomes(ctx, { broadcastId: state.broadcastId });
    const reason = (role: string) => outcomes.find((o) => o.ContactId === people[role]!.id)!;
    expect(reason('optedOut').Reason).toMatch(/unsubscribed from all marketing email/);
    expect(reason('suppressed').Reason).toMatch(/suppression list by hand/);
    expect(reason('clicker').LatestEvent).toMatchObject({ Type: 'Clicked' });
    expect(reason('replier').LatestEvent).toMatchObject({ Type: 'Replied' });

    // The bounce suppressed the address for every later send.
    const [sup] = await rows<Row>(db, sql`select "reason" from "suppression" where lower("email_address") = ${people.bouncer!.email} and "lifted_at" is null`);
    expect(sup!.reason).toBe('HardBounce');
  });

  // Fixed by the PM after 2.16 found it: applyEvent now sets RepliedAt for Replied events.
  it('the report counts the reply to the broadcast', async () => {
    const report = await broadcastReport(k.ctx, state.broadcastId);
    expect(report.totals.replied).toBe(1);
  });
});
