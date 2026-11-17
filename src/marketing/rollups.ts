/**
 * Daily marketing rollups (package 6.RU): hourly job `p6.rollups` rebuilds MarketingRollupDaily rows for recent days from
 * Send and MessageEvent. Readers only; report files switch to them in 6.L5, after Phase 5 is on main (ruling R4).
 *
 * Definitions match `reports.ts`: Sent and Failed count Sends by the day they went out (SentAt, else SendingAt); every
 * other count is the number of distinct Sends with that event type on the event's OccurredAt day. Opens and clicks leave
 * out bot and machine events. Text Undelivered counts as Bounced, as in the text reports. The campaign of a Send is its
 * broadcast's, else its sequence's.
 */
import { sql, type SQL } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { need, type Ctx } from '../platform/context';
import { register, schedule } from '../platform/jobs';
import * as ledger from '../platform/ledger';
import type { RollupRow } from '../ops/p6-types';

const JOB = 'p6.rollups';
const DAY_MS = 24 * 60 * 60_000;
const COUNTS = ['Sent', 'Delivered', 'Opened', 'Clicked', 'Bounced', 'Complained', 'Unsubscribed', 'Replied', 'Failed'] as const;
const dayOf = (d: Date) => d.toISOString().slice(0, 10);
const num = (v: unknown) => Number(v ?? 0);

/** Send plus the broadcast, enrolment, sequence and automation run it belongs to. */
const JOINS = `from "send" s
  left join "broadcast" b on b."id" = s."broadcast_id"
  left join "enrollment" en on en."id" = s."enrollment_id"
  left join "sequence" sq on sq."id" = en."sequence_id"
  left join "automation_run" ar on ar."id" = s."automation_run_id"`;
const GROUP_COLS = `coalesce(nullif(s."medium", ''), 'Email') as "medium", coalesce(b."campaign_id", sq."campaign_id", '') as "campaign_id",
  coalesce(s."broadcast_id", '') as "broadcast_id", coalesce(en."sequence_id", '') as "sequence_id", coalesce(ar."automation_id", '') as "automation_id"`;

/** Rebuilds every day from `since` (default: 3 days back) to today. Idempotent. */
export async function buildRollups(ctx: Ctx, since?: Date): Promise<{ days: number }> {
  const first = dayOf(since ?? new Date(ctx.now.getTime() - 3 * DAY_MS));
  const last = dayOf(ctx.now);
  if (first > last) return { days: 0 };
  const from = `${first}T00:00:00Z`;
  const to = `${dayOf(new Date(Date.parse(`${last}T00:00:00Z`) + DAY_MS))}T00:00:00Z`;
  const sendDay = `to_char(coalesce(s."sent_at", s."sending_at") at time zone 'UTC', 'YYYY-MM-DD')`;
  const found = await rows<Row>(ctx.db, sql`
    select "day", "medium", "campaign_id", "broadcast_id", "sequence_id", "automation_id", "kind", count(distinct "sid") as "n" from (
      select ${sql.raw(sendDay)} as "day", ${sql.raw(GROUP_COLS)}, case when s."status" = 'Sent' then 'Sent' else 'Failed' end as "kind", s."id" as "sid"
      ${sql.raw(JOINS)}
      where s."status" in ('Sent', 'Failed') and coalesce(s."sent_at", s."sending_at") >= ${from}::timestamptz and coalesce(s."sent_at", s."sending_at") < ${to}::timestamptz
      union all
      select to_char(e."occurred_at" at time zone 'UTC', 'YYYY-MM-DD'), ${sql.raw(GROUP_COLS)},
        case e."type" when 'Undelivered' then 'Bounced' else e."type" end, s."id"
      from "message_event" e join "send" s on s."id" = e."send_id"
      left join "broadcast" b on b."id" = s."broadcast_id"
      left join "enrollment" en on en."id" = s."enrollment_id"
      left join "sequence" sq on sq."id" = en."sequence_id"
      left join "automation_run" ar on ar."id" = s."automation_run_id"
      where e."occurred_at" >= ${from}::timestamptz and e."occurred_at" < ${to}::timestamptz
        and e."type" in ('Delivered', 'Opened', 'Clicked', 'Bounced', 'Undelivered', 'Complained', 'Unsubscribed', 'Replied')
        and not (e."type" in ('Opened', 'Clicked') and (coalesce(e."is_bot", false) or coalesce(e."is_machine_open", false)))
    ) x group by 1, 2, 3, 4, 5, 6, 7`);

  const built = new Map<string, Row>();
  for (const r of found) {
    const key = [r.day, r.medium, r.campaign_id, r.broadcast_id, r.sequence_id, r.automation_id].join('|');
    let row = built.get(key);
    if (!row) {
      row = { RollupKey: key, Day: r.day, Medium: r.medium, CampaignId: r.campaign_id, BroadcastId: r.broadcast_id, SequenceId: r.sequence_id, AutomationId: r.automation_id,
        Sent: 0, Delivered: 0, Opened: 0, Clicked: 0, Bounced: 0, Complained: 0, Unsubscribed: 0, Replied: 0, Failed: 0, BuiltAt: ctx.now.toISOString() };
      built.set(key, row);
    }
    row[String(r.kind)] = num(r.n);
  }
  const fields = [...COUNTS, 'BuiltAt'];
  await ledger.upsert(ctx, 'MarketingRollupDaily', [...built.values()], ['RollupKey'], fields);

  // Rows for these days that no longer have data: zero them, so a rebuild always leaves the same totals.
  const existing = await rows<Row>(ctx.db, sql`select "id", "rollup_key" from "marketing_rollup_daily"
    where "day" >= ${first}::date and "day" <= ${last}::date
      and (coalesce("sent", 0) + coalesce("delivered", 0) + coalesce("opened", 0) + coalesce("clicked", 0) + coalesce("bounced", 0)
        + coalesce("complained", 0) + coalesce("unsubscribed", 0) + coalesce("replied", 0) + coalesce("failed", 0)) > 0`);
  const stale = existing.filter((r) => !built.has(String(r.rollup_key))).map((r) => String(r.id));
  if (stale.length) {
    await ledger.update(ctx, 'MarketingRollupDaily', stale, { Sent: 0, Delivered: 0, Opened: 0, Clicked: 0, Bounced: 0, Complained: 0, Unsubscribed: 0, Replied: 0, Failed: 0, BuiltAt: ctx.now.toISOString() });
  }
  return { days: Math.round((Date.parse(`${last}T00:00:00Z`) - Date.parse(`${first}T00:00:00Z`)) / DAY_MS) + 1 };
}

/**
 * The rows `buildRollups` would write for UTC days `firstDay` to `lastDay` (inclusive), counted live from Send and
 * MessageEvent: { day, medium, campaign_id, broadcast_id, sequence_id, automation_id, kind, n }. Same definitions as the
 * builder (6.L5 range reports use it for ranges of 31 days or fewer).
 */
export async function liveRollups(ctx: Ctx, firstDay: string, lastDay: string): Promise<Row[]> {
  const from = `${firstDay}T00:00:00Z`;
  const to = `${dayOf(new Date(Date.parse(`${lastDay}T00:00:00Z`) + DAY_MS))}T00:00:00Z`;
  const sendDay = `to_char(coalesce(s."sent_at", s."sending_at") at time zone 'UTC', 'YYYY-MM-DD')`;
  return rows<Row>(ctx.db, sql`
    select "day", "medium", "campaign_id", "broadcast_id", "sequence_id", "automation_id", "kind", count(distinct "sid") as "n" from (
      select ${sql.raw(sendDay)} as "day", ${sql.raw(GROUP_COLS)}, case when s."status" = 'Sent' then 'Sent' else 'Failed' end as "kind", s."id" as "sid"
      ${sql.raw(JOINS)}
      where s."status" in ('Sent', 'Failed') and coalesce(s."sent_at", s."sending_at") >= ${from}::timestamptz and coalesce(s."sent_at", s."sending_at") < ${to}::timestamptz
      union all
      select to_char(e."occurred_at" at time zone 'UTC', 'YYYY-MM-DD'), ${sql.raw(GROUP_COLS)},
        case e."type" when 'Undelivered' then 'Bounced' else e."type" end, s."id"
      from "message_event" e join "send" s on s."id" = e."send_id"
      left join "broadcast" b on b."id" = s."broadcast_id"
      left join "enrollment" en on en."id" = s."enrollment_id"
      left join "sequence" sq on sq."id" = en."sequence_id"
      left join "automation_run" ar on ar."id" = s."automation_run_id"
      where e."occurred_at" >= ${from}::timestamptz and e."occurred_at" < ${to}::timestamptz
        and e."type" in ('Delivered', 'Opened', 'Clicked', 'Bounced', 'Undelivered', 'Complained', 'Unsubscribed', 'Replied')
        and not (e."type" in ('Opened', 'Clicked') and (coalesce(e."is_bot", false) or coalesce(e."is_machine_open", false)))
    ) x group by 1, 2, 3, 4, 5, 6, 7`);
}

const GROUP_BY: Record<string, string> = { campaign: '"campaign_id"', broadcast: '"broadcast_id"', sequence: '"sequence_id"', automation: '"automation_id"', day: `"day"::text` };

/** Sums rollup rows for a date range, grouped as asked. Needs `marketing.view`. */
export async function readRollups(ctx: Ctx, q: { from: string; to: string; by: 'campaign' | 'broadcast' | 'sequence' | 'automation' | 'day'; medium?: string }): Promise<RollupRow[]> {
  need(ctx, 'marketing.view');
  const group = GROUP_BY[q.by];
  if (!group) throw new Error('Group rollups by campaign, broadcast, sequence, automation or day.');
  const from = q.from.slice(0, 10);
  const to = q.to.slice(0, 10);
  const medium: SQL = q.medium ? sql`and "medium" = ${q.medium}` : sql``;
  const blank: SQL = q.by === 'day' ? sql`` : sql`and coalesce(${sql.raw(group)}, '') <> ''`;
  const found = await rows<Row>(ctx.db, sql`select ${sql.raw(group)} as "key",
      coalesce(sum("sent"), 0) as "sent", coalesce(sum("delivered"), 0) as "delivered", coalesce(sum("opened"), 0) as "opened",
      coalesce(sum("clicked"), 0) as "clicked", coalesce(sum("bounced"), 0) as "bounced", coalesce(sum("complained"), 0) as "complained",
      coalesce(sum("unsubscribed"), 0) as "unsubscribed", coalesce(sum("replied"), 0) as "replied", coalesce(sum("failed"), 0) as "failed"
    from "marketing_rollup_daily" where "day" >= ${from}::date and "day" <= ${to}::date ${medium} ${blank}
    group by 1 order by 1`);
  return found.map((r) => ({
    key: String(r.key), ...(q.by === 'day' ? { day: String(r.key) } : {}), ...(q.medium ? { medium: q.medium } : {}),
    sent: num(r.sent), delivered: num(r.delivered), opened: num(r.opened), clicked: num(r.clicked), bounced: num(r.bounced),
    complained: num(r.complained), unsubscribed: num(r.unsubscribed), replied: num(r.replied), failed: num(r.failed),
  }));
}

register(JOB, async (ctx) => { await buildRollups(ctx); });
schedule(JOB, 60, JOB);
