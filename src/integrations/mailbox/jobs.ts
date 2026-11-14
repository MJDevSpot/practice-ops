/**
 * Scheduled mailbox sync (package 1.5). Every 10 minutes `mailbox.syncAll` (System) enqueues one `mailbox.sync` per
 * Connected connection, deduplicated per connection and slot, running as the connection's user. Both do nothing when
 * the mailbox feature is not configured. A run that leaves work enqueues one follow-up `mailbox.sync` for the next tick
 * (dedupe key `mbx:<connectionId>:<yyyy-mm-ddThh:mm>`).
 */
import { sql } from 'drizzle-orm';
import { rows } from '../../db/client';
import { loadActor } from '../../domain/access';
import { has } from '../../platform/context';
import { enqueue, register, schedule } from '../../platform/jobs';
import { configured } from './config';
import { runSync } from './sync';

export const SYNC_ALL = 'mailbox.syncAll';
export const SYNC_ONE = 'mailbox.sync';
const EVERY_MINUTES = 10;

register(SYNC_ALL, async (ctx) => {
  if (!configured()) return;
  const slot = Math.floor(ctx.now.getTime() / 60_000 / EVERY_MINUTES);
  const conns = await rows<{ id: string; user_id: string }>(ctx.db, sql`
    select "id", "user_id" from "mailbox_connection" where "status" = 'Connected' and not "is_deleted" order by "id"`);
  for (const c of conns) {
    const actor = await loadActor(ctx.db, { userId: c.user_id });
    if (!actor) continue; // inactive user: their mailbox is not synced
    const userCtx = { ...ctx, actor };
    if (!has(userCtx, 'crm.connectMailbox')) continue;
    await enqueue(userCtx, SYNC_ONE, { connectionId: c.id }, { dedupeKey: `mailbox.sync:${c.id}:${slot}` });
  }
});

/**
 * One budgeted run. When it stops with work left (`more`, e.g. the 90-day backfill), it enqueues one follow-up for the
 * next tick, deduplicated per connection and minute, so a backfill keeps going without waiting for the next slot.
 */
register<{ connectionId: string }>(SYNC_ONE, async (ctx, payload) => {
  if (!configured() || !payload?.connectionId) return;
  const r = await runSync(ctx, payload.connectionId);
  if (r.more) {
    const minute = ctx.now.toISOString().slice(0, 16); // yyyy-mm-ddThh:mm
    await enqueue(ctx, SYNC_ONE, { connectionId: payload.connectionId }, {
      dedupeKey: `mbx:${payload.connectionId}:${minute}`, runAt: new Date(ctx.now.getTime() + 60_000),
    });
  }
});

// Like Mercury's schedule: registered only when configured at process start (env changes need a redeploy anyway).
if (configured()) schedule('mailbox-sync', EVERY_MINUTES, SYNC_ALL);
