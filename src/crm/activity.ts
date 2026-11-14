import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { addDays } from '../domain/core';
import { need, today, withTx, type Ctx } from '../platform/context';
import { notFound, OpsError } from '../platform/errors';
import { OBJECTS } from '../platform/objects';
import * as rec from '../platform/records';
import type { ActivityTarget, ActivityType } from './objects';
import { loadParent, writeChild } from './scope';

/** Activities and tasks (package 1.2). Registers the Activity hook (CompletedAt, Source) at module load. */

export interface LinkRef { type: ActivityTarget; ref: string }

rec.registerHooks('Activity', {
  async beforeSave(ctx, next, prev) {
    next.Source ??= 'Manual';
    if (next.Status === 'Completed') next.CompletedAt = prev?.CompletedAt ?? ctx.now.toISOString();
    else next.CompletedAt = null;
  },
});

/** Logs a call, meeting, email, note or task linked to readable targets; a Contact link also links its Account. */
export async function logActivity(ctx: Ctx, input: { type: ActivityType; subject: string; links: LinkRef[]; body?: string; dueDate?: string; startAt?: string; endAt?: string; outcome?: string; status?: 'Open' | 'Completed' }): Promise<Row> {
  need(ctx, 'crm.manage', 'log activities');
  return withTx(ctx, async (tx) => {
    const targets: { type: ActivityTarget; id: string }[] = [];
    for (const l of input.links) targets.push({ type: l.type, id: (await rec.resolve(tx, l.type, l.ref)).Id as string });
    const a = await rec.create(tx, 'Activity', {
      Name: input.subject, Type: input.type, Body: input.body, DueDate: input.dueDate, StartAt: input.startAt, EndAt: input.endAt,
      Outcome: input.outcome, Status: input.status ?? (input.type === 'Task' ? 'Open' : 'Completed'),
    });
    await linkActivity(tx, { activity: a.Id as string, links: targets });
    return rec.get(tx, 'Activity', a.Id as string);
  });
}

/** Marks a task Completed with an optional outcome; sets CompletedAt. */
export async function completeTask(ctx: Ctx, input: { activity: string; outcome?: string }): Promise<Row> {
  const a = await rec.resolve(ctx, 'Activity', input.activity);
  return rec.update(ctx, 'Activity', a.Id as string, { Status: 'Completed', ...(input.outcome ? { Outcome: input.outcome } : {}) });
}

/**
 * Adds links (duplicates ignored); returns how many were added. `system` is for services that chose the activity and
 * the targets themselves (mailbox sync, import): it skips the target read check and the activity write check, so
 * mailbox sync works for a user with crm.connectMailbox but not crm.manage. The activity must still be inside the
 * caller's row scope (their own, or any with crm.viewAll), else NOT_FOUND. Links are named by target type and Id only,
 * so nothing of the activity's content reaches the audit log.
 */
export async function linkActivity(ctx: Ctx, input: { activity: string; links: { type: ActivityTarget; id: string }[] }, opts?: { system?: boolean }): Promise<number> {
  return withTx(ctx, async (tx) => {
    if (!opts?.system) await loadParent(tx, 'Activity', input.activity, 'write');
    else if (!(await rec.loadRaw(tx, OBJECTS.Activity!, input.activity))) throw notFound('activity', input.activity);
    const want = new Map<string, { type: ActivityTarget; id: string }>();
    for (const l of input.links) {
      if (!opts?.system) await rec.get(tx, l.type, l.id); // NOT_FOUND unless the caller can read it
      want.set(`${l.type}:${l.id}`, l);
      if (l.type === 'Contact') {
        const c = await rec.loadRaw(tx, OBJECTS.Contact!, l.id, { unscoped: true });
        if (c?.AccountId) want.set(`Account:${c.AccountId}`, { type: 'Account', id: c.AccountId as string });
      }
    }
    const have = await rows<{ target_type: string; target_id: string }>(tx.db, sql`select "target_type", "target_id" from "activity_link" where "activity_id" = ${input.activity} and not "is_deleted"`);
    const seen = new Set(have.map((h) => `${h.target_type}:${h.target_id}`));
    let added = 0;
    for (const [k, l] of want) {
      if (seen.has(k)) continue;
      const values = { ActivityId: input.activity, TargetType: l.type, TargetId: l.id, Name: k };
      // The system path has no caller write check to make, so it writes the child directly as a system write (the
      // caller stays the audit actor); everyone else goes through scope.writeChild.
      if (opts?.system) await rec.create(tx, 'ActivityLink', values, { system: true });
      else await writeChild(tx, 'ActivityLink', { op: 'create', values });
      added++;
    }
    return added;
  });
}

/** The caller's open tasks by due window. */
export async function myTasks(ctx: Ctx, input: { due?: 'overdue' | 'today' | 'week' | 'all' }): Promise<Row[]> {
  const t = today(ctx);
  const due = input.due ?? 'all';
  const where: rec.Filter[] = [{ field: 'Type', value: 'Task' }, { field: 'Status', value: 'Open' }, { field: 'OwnerId', value: ctx.actor.userId }];
  if (due === 'overdue') where.push({ field: 'DueDate', op: 'lt', value: t });
  if (due === 'today') where.push({ field: 'DueDate', value: t });
  if (due === 'week') where.push({ field: 'DueDate', op: 'lte', value: addDays(t, 7) });
  const { records } = await rec.query(ctx, 'Activity', { where, limit: 500, orderBy: [{ field: 'DueDate' }] });
  return [...records.filter((r) => r.DueDate != null), ...records.filter((r) => r.DueDate == null)];
}

/** Sets Name to "Private" and blanks Snippet, Body, FromAddress and Participants; keeps dates and links. Activity owner only. */
export async function markPrivate(ctx: Ctx, activity: string): Promise<Row> {
  return withTx(ctx, async (tx) => {
    const a = await rec.get(tx, 'Activity', activity);
    if (a.OwnerId !== tx.actor.userId) throw new OpsError('PERMISSION_DENIED', 'Only the person an activity belongs to can make it private.');
    const out = await rec.update(tx, 'Activity', activity, { Name: 'Private', Snippet: null, Body: null, FromAddress: null, Participants: null });
    if (a.MailboxConnectionId && a.ExternalThreadId) {
      const c = await rec.loadRaw(tx, OBJECTS.MailboxConnection!, a.MailboxConnectionId as string, { unscoped: true });
      const ids = Array.isArray(c?.ExcludedThreadIds) ? (c!.ExcludedThreadIds as string[]) : [];
      if (c && !ids.includes(a.ExternalThreadId as string)) {
        await rec.update(tx, 'MailboxConnection', c.Id as string, { ExcludedThreadIds: [...ids, a.ExternalThreadId] }, { system: true });
      }
    }
    return out;
  });
}
