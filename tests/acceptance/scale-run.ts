/**
 * The scale run behind acceptance check 6 (package 2.16), shared by the 5,000-send version in `npm run check` and the
 * 100,000-send version in `npm run test:acceptance`. One broadcast to `size` contacts against the fake provider with:
 * crashes after the provider accepted (crashAfterAccept), provider refusals before acceptance (OpsError, retried), and
 * one 5xx after acceptance (DeliveryOutcomeUnknown: a non-OpsError, never retried). Asserts no duplicate provider
 * accept per Send, no duplicate Send per (broadcast, contact), and that the 5xx-after-accept Send is delivered once.
 */
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { expect } from 'vitest';
import { rows } from '../../src/db/client';
import type { EmailChannel } from '../../src/integrations/outbound/channel';
import { DeliveryOutcomeUnknown, fakeProvider, setEmailChannel } from '../../src/integrations/ses';
import { signEnvelope, testCertificatePem, testCertificateUrl } from '../../src/integrations/ses/fake';
import { createBroadcast, scheduleBroadcast, snapshotBroadcast, updateBroadcast } from '../../src/marketing/broadcast';
import { dispatchDue } from '../../src/marketing/dispatch';
import { ingestSesWebhook } from '../../src/marketing/events';
import { OpsError } from '../../src/platform/errors';
import * as ledger from '../../src/platform/ledger';
import { create } from '../../src/platform/records';
import { contact, MIN, NOW, readyEmail, restoreEnv, setEnv, setup, SYS } from './kit';

export interface ScaleResult { size: number; seconds: number; phases: Record<string, number>; statuses: Record<string, number>; crashed: number; refused: number }

const INSERT_BATCH = 10_000;
const DISPATCH_LIMIT = 5_000;

export async function runScale(size: number, log: (line: string) => void = () => {}): Promise<ScaleResult> {
  const started = Date.now();
  const phases: Record<string, number> = {};
  let mark = Date.now();
  const phase = (name: string) => { phases[name] = Math.round((Date.now() - mark) / 100) / 10; mark = Date.now(); log(`${name}: ${phases[name]}s`); };

  setEnv();
  try {
    const { w, ctx, ids } = await setup();
    const db = w.handle.db;

    // ── Audience: `size` contacts cloned from one in batched set-based inserts, then list members in batches. ──────
    const seed = await contact(ctx, { FirstName: 'Scale', LastName: 'Seed' });
    const cols = (await rows<{ column_name: string }>(db, sql`select column_name from information_schema.columns where table_name = 'contact' order by ordinal_position`))
      .map((c) => c.column_name);
    const pick = cols.map((c) => (c === 'id' ? `'con_scale' || g::text` : c === 'email' ? `'scale' || g::text || '@example.test'` : `"${c}"`)).join(', ');
    for (let from = 1; from < size; from += INSERT_BATCH) {
      const to = Math.min(size - 1, from + INSERT_BATCH - 1);
      await db.execute(sql.raw(`insert into "contact" (${cols.map((c) => `"${c}"`).join(', ')}) select ${pick} from "contact", generate_series(${from}, ${to}) g where "id" = '${seed.id}'`));
    }
    const all = [seed.id, ...Array.from({ length: size - 1 }, (_, i) => `con_scale${i + 1}`)];
    const list = await create(ctx, 'List', { Name: `Scale ${size}`, Kind: 'Static' }, SYS);
    for (let i = 0; i < all.length; i += INSERT_BATCH) {
      await ledger.append(ctx, 'ListMember', all.slice(i, i + INSERT_BATCH).map((c) => ({ ListId: list.Id, ContactId: c, AddedAt: NOW.toISOString(), Source: 'Manual' })));
    }
    phase('audience');

    // ── The provider: crashes after accept, refusals before accept, one 5xx after accept. ───────────────────────────
    const crashes = new Set([7, Math.floor(size * 0.3), Math.floor(size * 0.66), size - 1]);
    const refusals = new Set([3, Math.floor(size * 0.5), Math.floor(size * 0.9)]);
    const fiveXxAddress = `scale${Math.floor(size / 4)}@example.test`;
    let attempts = 0;
    let accepts = 0;
    let crashNow = false;
    let crashed = 0;
    let fiveXxSendId: string | null = null;
    const acceptedBySend = new Map<string, number>();
    const inner = fakeProvider({ crashAfterAccept: () => crashNow });
    const harvest = () => {
      for (const a of inner.accepted()) acceptedBySend.set(a.msg.tags.send_id!, (acceptedBySend.get(a.msg.tags.send_id!) ?? 0) + 1);
      inner.reset(); // keeps memory flat at 100,000 sends; counting is ours, not the fake's
    };
    const channel: EmailChannel = {
      name: 'Ses',
      async send(msg) {
        attempts += 1;
        if (refusals.has(attempts)) throw new OpsError('UNAVAILABLE', 'The email provider did not accept the message.', 'Try again shortly.');
        accepts += 1;
        const fiveXx = msg.subject.includes(`[sandbox: ${fiveXxAddress}]`);
        crashNow = crashes.has(accepts) && !fiveXx;
        if (crashNow) crashed += 1;
        const r = await inner.send(msg); // throws a plain Error after accepting when crashAfterAccept says so
        if (fiveXx) {
          fiveXxSendId = msg.tags.send_id!;
          throw new DeliveryOutcomeUnknown('Amazon SES returned status 503 mid-send; the message may have been accepted.');
        }
        return r;
      },
    };
    setEmailChannel(channel);

    // ── Schedule, snapshot (and a retried snapshot), dispatch until nothing is due. ──────────────────────────────────
    const { emailId } = await readyEmail(ctx, ids.news);
    const b = await createBroadcast(ctx, { name: `Scale broadcast ${size}`, emailId, listId: list.Id as string });
    const id = b.Id as string;
    await updateBroadcast(ctx, id, { scheduledAt: NOW.toISOString() });
    await scheduleBroadcast(ctx, id);
    expect(await snapshotBroadcast(ctx, id, NOW)).toEqual({ queued: size, blocked: 0 });
    expect(await snapshotBroadcast(ctx, id, NOW)).toEqual({ queued: 0, blocked: 0 });
    phase('snapshot');

    let t = NOW.getTime();
    for (let round = 0; round < 200; round++) {
      const r = await dispatchDue(ctx, { now: new Date(t), limit: DISPATCH_LIMIT });
      harvest();
      log(`dispatch ${round} at +${(t - NOW.getTime()) / MIN} min: ${JSON.stringify(r)}`);
      const [{ q }] = await rows<{ q: number }>(db, sql`select count(*)::int as "q" from "send" where "broadcast_id" = ${id} and "status" = 'Queued'`) as [{ q: number }];
      if (q === 0) break;
      t += MIN;
    }
    // Sends left Sending (crashed, or the 5xx) turn Unknown after 15 minutes; later runs never resend them.
    for (const extra of [16, 17, 30]) { await dispatchDue(ctx, { now: new Date(t + extra * MIN), limit: DISPATCH_LIMIT }); harvest(); }
    phase('dispatch');

    // ── Assertions. ─────────────────────────────────────────────────────────────────────────────────────────────────
    const statusesBefore = Object.fromEntries((await rows<{ status: string; n: number }>(db, sql`select "status", count(*)::int as "n" from "send"
      where "broadcast_id" = ${id} group by 1 order by 1`)).map((r) => [r.status, r.n]));
    expect(crashed).toBeGreaterThanOrEqual(crashes.size - 1);
    expect(statusesBefore).toEqual({ Sent: size - crashed - 1, Unknown: crashed + 1 });
    expect(fiveXxSendId).toBeTruthy();
    const [fx] = await rows<{ status: string; provider_message_id: string | null }>(db, sql`select "status", "provider_message_id" from "send" where "id" = ${fiveXxSendId}`);
    expect(fx!.status).toBe('Unknown');

    // The 5xx send's delivery event arrives later (by its send_id tag) and reconciles it; still never resent.
    const ev = signEnvelope({
      Type: 'Notification', MessageId: randomUUID(), TopicArn: process.env.AWS_SNS_TOPIC_ARN!, Subject: 'Amazon SES Email Event Notification', Timestamp: new Date(t).toISOString(),
      Message: JSON.stringify({ eventType: 'Delivery', mail: { timestamp: new Date(t).toISOString(), messageId: `0100${'a'.repeat(12)}-${randomUUID()}-000000`, destination: [fiveXxAddress],
        tags: { send_id: [fiveXxSendId] } }, delivery: { timestamp: new Date(t).toISOString(), recipients: [fiveXxAddress], smtpResponse: '250 2.6.0 Message received' } }),
    });
    expect(await ingestSesWebhook(db, JSON.stringify(ev), { fetchCert: async (u) => { if (u !== testCertificateUrl) throw new Error(u); return testCertificatePem; } }))
      .toEqual({ recorded: 1, duplicate: 0 });
    expect((await rows<{ status: string }>(db, sql`select "status" from "send" where "id" = ${fiveXxSendId}`))[0]!.status).toBe('Sent');
    await dispatchDue(ctx, { now: new Date(t + 60 * MIN), limit: DISPATCH_LIMIT });
    harvest();

    const sendIds = new Set((await rows<{ id: string }>(db, sql`select "id" from "send" where "broadcast_id" = ${id}`)).map((r) => r.id));
    expect(sendIds.size).toBe(size);
    // No duplicate provider accept per Send: every Send accepted exactly once, nothing accepted for anything else.
    const dupes = [...acceptedBySend].filter(([, c]) => c > 1);
    expect(dupes).toEqual([]);
    expect(acceptedBySend.size).toBe(size);
    expect([...acceptedBySend.keys()].every((s) => sendIds.has(s))).toBe(true);
    expect(acceptedBySend.get(fiveXxSendId!)).toBe(1);
    // No duplicate Send per (broadcast, contact).
    const [dup] = await rows<{ n: number }>(db, sql`select count(*)::int as "n" from (select "contact_id" from "send" where "broadcast_id" = ${id}
      group by "contact_id" having count(*) > 1) d`);
    expect(dup!.n).toBe(0);
    expect(attempts).toBe(size + refusals.size);
    const statuses = Object.fromEntries((await rows<{ status: string; n: number }>(db, sql`select "status", count(*)::int as "n" from "send"
      where "broadcast_id" = ${id} group by 1 order by 1`)).map((r) => [r.status, r.n]));
    expect(statuses).toEqual({ Sent: size - crashed, Unknown: crashed });
    expect((await rows<{ status: string }>(db, sql`select "status" from "broadcast" where "id" = ${id}`))[0]!.status).toBe('Sent');
    phase('assertions');
    await w.handle.close();
    return { size, seconds: Math.round((Date.now() - started) / 1000), phases, statuses, crashed, refused: refusals.size };
  } finally {
    setEmailChannel(null);
    restoreEnv();
  }
}
