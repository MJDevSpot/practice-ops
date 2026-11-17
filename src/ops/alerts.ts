/**
 * Deliverability alerts (package 6.A): hourly job `p6.alerts` computes bounce, complaint and block rates per sending
 * domain and text failure rate per number over 7 days; Warn notifies, Pause notifies and pauses through the existing
 * sender-health pause path. One alert per key per day (AlertState).
 */
import { sql } from 'drizzle-orm';
import { rows } from '../db/client';
import type { Ctx } from '../platform/context';
import { register, schedule } from '../platform/jobs';
import * as ledger from '../platform/ledger';
import { notify } from '../platform/collab/notifications';
import * as rec from '../platform/records';
import type { OperationalEventKind } from './p6-types';

const WINDOW_MS = 7 * 24 * 60 * 60_000;
const JOB = 'p6.alerts';

type Metric = 'BounceRate' | 'ComplaintRate' | 'BlockRate' | 'TextFailRate';
interface Threshold { metric: Metric; scope: 'Domain' | 'Number'; warn_bps: number; pause_bps: number; min_volume: number }
interface Counts { scope_value: string; scope_id: string | null; total: number; bad: number }

const dayOf = (d: Date) => d.toISOString().slice(0, 10);

/** Every active user holding marketing.configure (texts.configure does not exist yet; numbers use the same holders). */
async function recipients(ctx: Ctx): Promise<string[]> {
  const r = await rows<{ id: string }>(ctx.db, sql`select distinct u."id" from "app_user" u join "permission_grant" g on g."user_id" = u."id"
    where g."permission" = 'marketing.configure' and not g."is_deleted" and u."is_active" and not u."is_deleted"`);
  return r.map((x) => x.id);
}

async function tell(ctx: Ctx, title: string, body: string, targetType: string, targetId: string): Promise<void> {
  for (const id of await recipients(ctx)) await notify(ctx, id, { kind: 'System', title, body, targetType, targetId });
}

/** Counts per sending domain (email) or number (text) over the window, for one metric. */
async function countsFor(ctx: Ctx, t: Threshold, from: string, to: string): Promise<Counts[]> {
  if (t.scope === 'Number') {
    return rows<Counts>(ctx.db, sql`select s."from_phone" as "scope_value", null as "scope_id", count(*)::int as "total",
        count(*) filter (where s."status" = 'Failed' or exists (select 1 from "message_event" e where e."send_id" = s."id" and e."type" = 'Undelivered'))::int as "bad"
      from "send" s where s."medium" = 'Text' and s."status" in ('Sent', 'Failed') and s."from_phone" is not null
        and coalesce(s."sent_at", s."sending_at") >= ${from}::timestamptz and coalesce(s."sent_at", s."sending_at") <= ${to}::timestamptz
      group by s."from_phone"`);
  }
  // Block rate counts provider Rejected events; the send gate's own Blocked status is not a deliverability signal.
  const type = t.metric === 'BounceRate' ? 'Bounced' : t.metric === 'ComplaintRate' ? 'Complained' : 'Rejected';
  return rows<Counts>(ctx.db, sql`select d."name" as "scope_value", d."id" as "scope_id", count(*)::int as "total",
      count(*) filter (where exists (select 1 from "message_event" e where e."send_id" = s."id" and e."type" = ${type}))::int as "bad"
    from "send" s join "sending_domain" d on d."id" = s."sending_domain_id"
    where coalesce(s."medium", 'Email') = 'Email' and s."status" = 'Sent' and s."sent_at" >= ${from}::timestamptz and s."sent_at" <= ${to}::timestamptz
    group by d."name", d."id"`);
}

const RESUMED = /^Resumed by .* at (\d{4}-\d{2}-\d{2}T[\d:.]+Z)/;

/**
 * Pauses Sending broadcasts that used the domain or number in the window, with the same update checkAutoPause makes
 * (checkAutoPause itself judges one broadcast's own rates, not a domain's, so it cannot be reused). Same rule as
 * checkAutoPause after a resume: only sends after a broadcast's last resume count, and a broadcast a person resumed after
 * the previous Pause alert for this scope is left alone.
 */
async function pauseSending(ctx: Ctx, t: Threshold, c: Counts, from: string, to: string, reason: string, prefix: string): Promise<void> {
  const [last] = await rows<{ at: string | null }>(ctx.db, sql`select max("fired_at") as "at" from "alert_state" where "level" = 'Pause' and starts_with("key", ${prefix})`);
  const lastPause = last?.at ? new Date(last.at).getTime() : null;
  const cand = await rows<{ id: string; paused_reason: string | null }>(ctx.db, sql`select "id", "paused_reason" from "broadcast" where "status" = 'Sending'
    ${t.scope === 'Number' ? sql`and "medium" = 'Text'` : sql``}`);
  for (const b of cand) {
    const since = RESUMED.exec(b.paused_reason ?? '')?.[1] ?? null;
    if (since && lastPause != null && Date.parse(since) > lastPause) continue;
    const start = since && Date.parse(since) > Date.parse(from) ? since : from;
    const [hit] = t.scope === 'Domain'
      ? await rows(ctx.db, sql`select 1 from "send" where "broadcast_id" = ${b.id} and "sending_domain_id" = ${c.scope_id} and "sent_at" > ${start}::timestamptz and "sent_at" <= ${to}::timestamptz limit 1`)
      : await rows(ctx.db, sql`select 1 from "send" where "broadcast_id" = ${b.id} and "from_phone" = ${c.scope_value}
          and coalesce("sent_at", "sending_at") > ${start}::timestamptz and coalesce("sent_at", "sending_at") <= ${to}::timestamptz limit 1`);
    if (hit) await rec.update(ctx, 'Broadcast', b.id, { Status: 'Paused', PausedReason: reason }, { system: true, action: 'AutoPause' });
  }
}

const percent = (bps: number) => `${Math.round(bps) / 100}%`;
const LABEL: Record<Metric, string> = { BounceRate: 'bounce rate', ComplaintRate: 'spam complaint rate', BlockRate: 'provider block rate', TextFailRate: 'text failure rate' };

/** Evaluates every enabled threshold. Returns the AlertState keys fired this call. */
export async function evaluateAlerts(ctx: Ctx, now?: Date): Promise<{ fired: string[] }> {
  const at = now ?? ctx.now;
  const from = new Date(at.getTime() - WINDOW_MS).toISOString();
  const to = at.toISOString();
  const day = dayOf(at);
  const fired: string[] = [];
  const thresholds = await rows<Threshold>(ctx.db, sql`select "metric", "scope", "warn_bps", "pause_bps", "min_volume" from "alert_threshold" where "enabled" and not "is_deleted"`);
  for (const t of thresholds) {
    for (const c of await countsFor(ctx, t, from, to)) {
      if (c.total < Math.max(1, t.min_volume) || c.bad <= 0) continue;
      const bps = (c.bad * 10_000) / c.total;
      const level = c.bad * 10_000 >= t.pause_bps * c.total ? 'Pause' : c.bad * 10_000 >= t.warn_bps * c.total ? 'Warn' : null;
      if (!level) continue;
      const what = `${t.scope === 'Domain' ? 'Sending domain' : 'Text number'} ${c.scope_value}`;
      const detail = `${c.bad} of ${c.total} in the last 7 days is ${percent(bps)}`;
      const key = `${t.metric}:${c.scope_value}:${day}`;
      const [prior] = await rows<{ level: string }>(ctx.db, sql`select "level" from "alert_state" where "key" = ${key}`);
      if (prior && (prior.level === 'Pause' || level === 'Warn')) continue;
      if (level === 'Pause') {
        await pauseSending(ctx, t, c, from, to, `Paused automatically: ${LABEL[t.metric]} for ${c.scope_value} is ${percent(bps)} (${detail}), above the pause limit of ${percent(t.pause_bps)}.`, `${t.metric}:${c.scope_value}:`);
      }
      await ledger.upsert(ctx, 'AlertState', [{
        Key: key, Level: level, FiredAt: to,
        Detail: { metric: t.metric, scope: t.scope, value: c.scope_value, bad: c.bad, total: c.total, bps: Math.round(bps), warnBps: t.warn_bps, pauseBps: t.pause_bps },
      }], ['Key'], ['Level', 'FiredAt', 'Detail']);
      fired.push(key);
      const targetType = t.scope === 'Domain' ? 'SendingDomain' : 'TextNumber';
      const targetId = c.scope_id ?? c.scope_value;
      if (level === 'Pause') {
        await tell(ctx, `${what}: sending paused`, `The ${LABEL[t.metric]} is ${percent(bps)} (${detail}). Sending broadcasts that use it were paused. Check the list and the content, then resume them in Marketing when it is safe.`, targetType, targetId);
      } else {
        await tell(ctx, `${what}: ${LABEL[t.metric]} is rising`, `The ${LABEL[t.metric]} is ${percent(bps)} (${detail}), above the warning limit of ${percent(t.warn_bps)}. Review recent sends before it reaches the pause limit of ${percent(t.pause_bps)}.`, targetType, targetId);
      }
    }
  }
  const sick = await rows<{ id: string }>(ctx.db, sql`select "id" from "mailbox_connection" where "status" = 'Needs attention' and not "is_deleted"`);
  for (const m of sick) await onOperationalEvent({ ...ctx, now: at }, { kind: 'MailboxNeedsAttention', id: m.id });
  return { fired };
}

const EVENT_TEXT: Record<OperationalEventKind, { title: string; body: string; targetType: string; lookup?: { table: string } }> = {
  BroadcastPaused: { title: 'A broadcast was paused', body: 'A broadcast stopped sending. Open it in Marketing to see why, fix the cause, then resume it.', targetType: 'Broadcast', lookup: { table: 'broadcast' } },
  DomainVerifyFailed: { title: 'A sending domain failed its DNS check', body: 'One or more DNS records for the domain are missing or wrong. Open Sending domains in Settings, fix the records, and check again.', targetType: 'SendingDomain', lookup: { table: 'sending_domain' } },
  MailboxNeedsAttention: { title: 'A connected mailbox needs to be reconnected', body: 'Google no longer accepts the saved sign-in. Reconnect the mailbox in Settings so mail keeps syncing and sending.', targetType: 'MailboxConnection' },
};

/** Notifies once per event (broadcast paused, domain verification failed, mailbox needs attention). */
export async function onOperationalEvent(ctx: Ctx, e: { kind: OperationalEventKind; id: string }): Promise<void> {
  const key = `${e.kind}:${e.id}:${dayOf(ctx.now)}`;
  const [hit] = await rows(ctx.db, sql`select 1 from "alert_state" where "key" = ${key}`);
  if (hit) return;
  await ledger.upsert(ctx, 'AlertState', [{ Key: key, Level: 'Event', FiredAt: ctx.now.toISOString(), Detail: { kind: e.kind, id: e.id } }], ['Key']);
  const t = EVENT_TEXT[e.kind];
  let name = '';
  if (t.lookup) {
    const [r] = await rows<{ name: string }>(ctx.db, sql`select "name" from ${sql.raw(`"${t.lookup.table}"`)} where "id" = ${e.id}`);
    name = r?.name ? `: ${r.name}` : '';
  }
  await tell(ctx, `${t.title}${name}`.slice(0, 200), t.body, t.targetType, e.id);
}

register(JOB, async (ctx) => { await evaluateAlerts(ctx); });
schedule(JOB, 60, JOB);
