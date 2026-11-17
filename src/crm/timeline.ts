import { sql, type SQL } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import type { Ctx } from '../platform/context';
import { invalid } from '../platform/errors';
import { OBJECTS } from '../platform/objects';
import * as rec from '../platform/records';
import { ACTIVITY_TYPES, type ActivityType } from './objects';
import { redact } from './scope';

export interface TimelineItem { kind: 'activity' | 'stage' | (string & {}); id: string; at: string; record: Row }

/**
 * Another module's items on a timeline (Phase 2: marketing sends). A source returns up to `limit` items older than the
 * cursor, newest first, already permission-checked and redacted for the caller; [] when the caller may not see them.
 */
export type TimelineSource = (ctx: Ctx, input: { type: 'Contact' | 'Account' | 'Deal'; id: string; before: { at: string; id: string } | null; limit: number }) => Promise<TimelineItem[]>;
const SOURCES = new Map<string, TimelineSource>();
/** Registers a timeline source under a unique name (registering the same name again replaces it). */
export function registerTimelineSource(name: string, fn: TimelineSource): void {
  SOURCES.set(name, fn);
}

const ISO = (c: string) => `to_char(${c} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const AT_ACTIVITY = ISO('coalesce("start_at", "completed_at", "created_date")');

function decode(cursor: string | undefined): { at: string; id: string } | null {
  if (!cursor) return null;
  try {
    const c = JSON.parse(Buffer.from(cursor, 'base64url').toString()) as { at?: unknown; id?: unknown };
    if (typeof c.at === 'string' && typeof c.id === 'string') return { at: c.at, id: c.id };
  } catch { /* fall through */ }
  throw invalid('That page cursor is not valid.', 'Start again without `before`.');
}

/** Ids of the rows of `name` (live, in the caller's row scope) matching `extra`; null when the caller cannot read the object. */
function scopedIds(ctx: Ctx, name: string, extra: SQL): SQL | null {
  const o = OBJECTS[name]!;
  if (!rec.canRead(ctx, o)) return null;
  const conds = [sql`not "is_deleted"`, extra, ...rec.rowScope(ctx, o)];
  return sql`select "id" from ${sql.raw(`"${o.table}"`)} where ${sql.join(conds, sql` and `)}`;
}

/**
 * One feed for a Contact, Account or Deal the caller can read (package 1.2): activities in the caller's row scope
 * linked to the target (an Account also through its contacts and deals), and for a Deal its stage history.
 * Newest first; `before` is the cursor from the previous page; limit at most 100. `activityType` narrows the feed to
 * one kind of activity (only emails, say) and leaves out stage changes and other modules' items.
 */
export async function timeline(ctx: Ctx, input: { type: 'Contact' | 'Account' | 'Deal'; id: string; before?: string; limit?: number; activityType?: ActivityType }): Promise<{ items: TimelineItem[]; next: string | null }> {
  if (input.activityType && !(ACTIVITY_TYPES as readonly string[]).includes(input.activityType)) throw invalid(`"${String(input.activityType)}" is not an activity type.`, `Use one of ${ACTIVITY_TYPES.join(', ')}.`);
  const only = input.activityType ?? null;
  await rec.get(ctx, input.type, input.id);
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 50), 1), 100);
  const cur = decode(input.before);
  const arms: SQL[] = [sql`("target_type" = ${input.type} and "target_id" = ${input.id})`];
  if (input.type === 'Account') {
    const contacts = scopedIds(ctx, 'Contact', sql`"account_id" = ${input.id}`);
    const deals = scopedIds(ctx, 'Deal', sql`"account_id" = ${input.id}`);
    if (contacts) arms.push(sql`("target_type" = 'Contact' and "target_id" in (${contacts}))`);
    if (deals) arms.push(sql`("target_type" = 'Deal' and "target_id" in (${deals}))`);
  }
  const ao = OBJECTS.Activity!;
  const after = (at: SQL) => (cur ? sql`and (${at}, "id" collate "C") < (${cur.at}, ${cur.id})` : sql``);
  const scope = rec.rowScope(ctx, ao);
  const acts = await rows<{ id: string; at: string }>(ctx.db, sql`select "id", ${sql.raw(AT_ACTIVITY)} as at from "activity"
    where not "is_deleted" ${scope.length ? sql`and ${sql.join(scope, sql` and `)}` : sql``}
      ${only ? sql`and "type" = ${only}` : sql``}
      and "id" in (select "activity_id" from "activity_link" where not "is_deleted" and (${sql.join(arms, sql` or `)}))
      ${after(sql.raw(AT_ACTIVITY))}
    order by at desc, "id" collate "C" desc limit ${limit + 1}`);
  const found: { kind: TimelineItem['kind']; id: string; at: string; item?: TimelineItem }[] = acts.map((r) => ({ kind: 'activity', id: r.id, at: r.at }));
  if (input.type === 'Deal' && !only) {
    const stages = await rows<{ id: string; at: string }>(ctx.db, sql`select "id", ${sql.raw(ISO('"changed_at"'))} as at from "deal_stage_history"
      where "deal_id" = ${input.id} ${after(sql.raw(ISO('"changed_at"')))} order by at desc, "id" collate "C" desc limit ${limit + 1}`);
    found.push(...stages.map((r) => ({ kind: 'stage' as const, id: r.id, at: r.at })));
  }
  for (const src of only ? [] : SOURCES.values()) {
    for (const item of await src(ctx, { type: input.type, id: input.id, before: cur, limit: limit + 1 })) found.push({ kind: item.kind, id: item.id, at: item.at, item });
  }
  found.sort((a, b) => (a.at !== b.at ? (a.at < b.at ? 1 : -1) : a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  const page = found.slice(0, limit);
  const items: TimelineItem[] = [];
  for (const f of page) {
    if (f.item) { items.push(f.item); continue; }
    const name = f.kind === 'activity' ? 'Activity' : 'DealStageHistory';
    const raw = await rec.loadRaw(ctx, OBJECTS[name]!, f.id, { unscoped: true });
    if (raw) items.push({ kind: f.kind, id: f.id, at: f.at, record: redact(ctx, name, raw) });
  }
  const last = page[page.length - 1];
  const next = found.length > limit && last ? Buffer.from(JSON.stringify({ at: last.at, id: last.id })).toString('base64url') : null;
  return { items, next };
}
