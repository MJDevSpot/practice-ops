/**
 * Acceptance check 4 (package 2.16): webhook replay. A real broadcast goes out through the fake provider (one send
 * crashes after the provider accepted it), then a full set of SES events (Delivery, Bounce hard and soft, Complaint,
 * Open, Click, Reject, DeliveryDelay) and our own open, click and one-click unsubscribe are recorded. Replaying every
 * one of them twice leaves every marketing table, contact and audit_event unchanged.
 */
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clickGet } from '../../src/app/p/mkt/c/handlers';
import { openGet } from '../../src/app/p/mkt/o/handlers';
import { unsubscribePost } from '../../src/app/p/mkt/u/handlers';
import { rows, type Row } from '../../src/db/client';
import { fakeProvider, setEmailChannel } from '../../src/integrations/ses';
import { signEnvelope, testCertificatePem, testCertificateUrl } from '../../src/integrations/ses/fake';
import { createBroadcast, scheduleBroadcast, snapshotBroadcast, updateBroadcast } from '../../src/marketing/broadcast';
import { dispatchDue } from '../../src/marketing/dispatch';
import { ingestSesWebhook, recordEvent } from '../../src/marketing/events';
import { addToList } from '../../src/marketing/lists';
import { openToken } from '../../src/marketing/tokens';
import type { SnsEnvelope } from '../../src/marketing/types';
import { create } from '../../src/platform/records';
import { at, contact, H, HUMAN_UA, MIN, NOW, readyEmail, restoreEnv, setEnv, setup, SYS, tableHashes, type Kit } from './kit';

let k: Kit;
const fake = fakeProvider({ crashAfterAccept: (i) => i === 5 });
const certs = async (url: string) => {
  if (url !== testCertificateUrl) throw new Error(`unexpected certificate url ${url}`);
  return testCertificatePem;
};
/** Edits the SES message (every timestamp set to `when`) and re-signs it under a fresh SNS MessageId. */
function edited(e: SnsEnvelope, when: Date, fn: (m: Record<string, any>) => void = () => {}): SnsEnvelope {
  const m = JSON.parse(e.Message) as Record<string, any>;
  m.mail.timestamp = when.toISOString();
  for (const key of ['delivery', 'bounce', 'complaint', 'open', 'click']) if (m[key]) m[key].timestamp = when.toISOString();
  fn(m);
  const { Signature: _s, SignatureVersion: _v, SigningCertURL: _u, ...rest } = { ...e, Message: JSON.stringify(m) };
  return signEnvelope({ ...rest, MessageId: randomUUID(), Timestamp: when.toISOString() });
}

beforeAll(async () => {
  setEnv();
  k = await setup();
  setEmailChannel(fake);
});
afterAll(() => { setEmailChannel(null); restoreEnv(); });

describe('webhook replay', () => {
  it('every SES and own event, replayed twice, changes nothing', async () => {
    const { ctx, ids, w } = k;
    const db = w.handle.db;
    const people = [];
    for (let i = 0; i < 6; i++) people.push(await contact(ctx));
    const { emailId } = await readyEmail(ctx, ids.news);
    const l = await create(ctx, 'List', { Name: 'Replay list', Kind: 'Static' }, SYS);
    await addToList(ctx, l.Id as string, people.map((p) => p.id));
    const b = await createBroadcast(ctx, { name: 'Replay broadcast', emailId, listId: l.Id as string });
    await updateBroadcast(ctx, b.Id as string, { scheduledAt: NOW.toISOString() });
    await scheduleBroadcast(ctx, b.Id as string);
    await snapshotBroadcast(ctx, b.Id as string, NOW);
    await dispatchDue(ctx, { now: NOW });
    const sends = await rows<Row>(db, sql`select * from "send" where "broadcast_id" = ${b.Id} order by "id"`);
    expect(sends.map((s) => s.status).sort()).toEqual(['Sending', 'Sent', 'Sent', 'Sent', 'Sent', 'Sent']);
    const pid = (s: Row) => fake.accepted().find((a) => a.msg.tags.send_id === s.id)!.providerMessageId;
    const crashed = sends.find((s) => s.status === 'Sending')!;
    const [a, bh, cs, d, e] = sends.filter((s) => s.status === 'Sent');

    // The full set of SES event types, each once (the crashed send's delivery reconciles it to Sent).
    const t = at(10 * MIN);
    const [delivery] = fake.emitEvents('Delivery', [pid(d!)]);
    const ses: SnsEnvelope[] = [
      ...[a!, bh!, cs!, e!, crashed].map((s) => edited(fake.emitEvents('Delivery', [pid(s)])[0]!, t)),
      edited(fake.emitEvents('Bounce', [pid(bh!)], { bounceType: 'Permanent' })[0]!, t),
      edited(fake.emitEvents('Bounce', [pid(cs!)], { bounceType: 'Transient' })[0]!, t),
      edited(fake.emitEvents('Complaint', [pid(cs!)])[0]!, at(20 * MIN)),
      edited(fake.emitEvents('Open', [pid(a!)])[0]!, at(30 * MIN)),
      edited(fake.emitEvents('Click', [pid(a!)])[0]!, at(31 * MIN)),
      edited(delivery!, t, (m) => { m.eventType = 'Reject'; delete m.delivery; m.reject = { reason: 'Bad content' }; }),
      edited(delivery!, t, (m) => {
        m.eventType = 'DeliveryDelay'; delete m.delivery;
        m.deliveryDelay = { timestamp: t.toISOString(), delayType: 'TransientCommunicationFailure', delayedRecipients: [{ emailAddress: 'x@example.test', status: '4.4.1', diagnosticCode: 'smtp; 421 try later' }] };
      }),
    ];
    const ingest = (env: SnsEnvelope) => ingestSesWebhook(db, JSON.stringify(env), { fetchCert: certs, now: at(H) });
    let recorded = 0;
    for (const env of ses) recorded += (await ingest(env)).recorded;
    expect(recorded).toBe(ses.length);
    const types = await rows<{ type: string }>(db, sql`select distinct "type" from "message_event" where "source" = 'Ses' order by 1`);
    expect(types.map((x) => x.type)).toEqual(['Bounced', 'Clicked', 'Complained', 'Delayed', 'Delivered', 'Opened', 'Rejected']);
    expect((await rows<Row>(db, sql`select "status" from "send" where "id" = ${crashed.id}`))[0]!.status).toBe('Sent');

    // Our own open and click routes, from the links in the message e received, and a one-click unsubscribe.
    const msg = fake.accepted().find((x) => x.msg.tags.send_id === e!.id)!.msg;
    const link = (kind: 'c' | 'o') => new RegExp(`https?://[^"'\\s<>]*/p/mkt/${kind}/[^"'\\s<>]+`).exec(msg.html ?? '')?.[0];
    const human = { db, ip: '203.0.113.20', now: at(2 * H) };
    expect(link('c')).toBeTruthy();
    expect(((await clickGet(new Request(link('c')!, { headers: { 'user-agent': HUMAN_UA } }), human)) as Response).status).toBe(302);
    // The pixel URL from the message, else the same signed open token the merge would embed.
    const open = link('o') ?? `https://ops.example.test/p/mkt/o/${openToken(e!.id as string)}`;
    expect(((await openGet(new Request(open, { headers: { 'user-agent': HUMAN_UA } }), human)) as Response).status).toBe(200);
    const unsubUrl = /<(https:[^>]+)>/.exec(msg.headers['List-Unsubscribe'] ?? '')?.[1];
    const oneClick = () => unsubscribePost(new Request(unsubUrl!, { method: 'POST', body: 'List-Unsubscribe=One-Click',
      headers: { 'content-type': 'application/x-www-form-urlencoded' } }), { db, ip: '203.0.113.21', now: at(3 * H) }) as Promise<Response>;
    expect((await oneClick()).status).toBe(200);
    const own = await rows<Row>(db, sql`select * from "message_event" where "source" = 'Own' order by "id"`);
    expect(own.map((x) => x.type).sort()).toEqual(['Clicked', 'Opened']);

    const before = await tableHashes(db);
    for (let round = 0; round < 2; round++) {
      for (const env of ses) expect(await ingest(env)).toEqual({ recorded: 0, duplicate: 1 });
      for (const ev of own) {
        expect(await recordEvent(db, {
          SendId: ev.send_id as string, Type: ev.type as string, Source: 'Own', ProviderEventId: ev.provider_event_id as string,
          OccurredAt: new Date(ev.occurred_at as string).toISOString(), LinkIndex: ev.link_index as number | null, IsBot: ev.is_bot as boolean,
          IsMachineOpen: ev.is_machine_open as boolean,
        }, { now: at(4 * H) })).toBe(false);
      }
      expect((await oneClick()).status).toBe(200);
    }
    expect(await tableHashes(db)).toEqual(before);
  });
});
