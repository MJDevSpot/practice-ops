/**
 * In-app notifications (package 0.8). No email. Rows are owner-scoped: only the recipient ever sees them.
 */
import type { Row } from '../../db/client';
import type { Ctx } from '../context';
import { create, query, update } from '../records';

export interface NotificationInput {
  kind: 'Mention' | 'Comment' | 'System';
  title: string;
  body?: string;
  targetType?: string;
  targetId?: string;
}

/** Creates a notification for userId (system write; any service may call it). No-op when userId is the caller. */
export async function notify(ctx: Ctx, userId: string, n: NotificationInput): Promise<Row | null> {
  if (userId === ctx.actor.userId) return null;
  return create(ctx, 'Notification', {
    UserId: userId, Kind: n.kind, Name: n.title.slice(0, 200), Title: n.title, Body: n.body ?? null,
    TargetType: n.targetType ?? null, TargetId: n.targetId ?? null,
  }, { system: true });
}

/** The caller's notifications, newest first. limit default 50, max 200. */
export async function listNotifications(ctx: Ctx, opts?: { unreadOnly?: boolean; limit?: number }): Promise<Row[]> {
  const limit = Math.min(Math.max(Math.trunc(opts?.limit ?? 50) || 50, 1), 200);
  const r = await query(ctx, 'Notification', {
    where: [{ field: 'UserId', value: ctx.actor.userId }, ...(opts?.unreadOnly ? [{ field: 'ReadAt', op: 'isNull' as const }] : [])],
    orderBy: [{ field: 'CreatedDate', dir: 'desc' }, { field: 'Id', dir: 'desc' }],
    limit,
  });
  return r.records;
}

/** Sets ReadAt on the caller's own unread notifications; other users' Ids are ignored. */
export async function markNotificationsRead(ctx: Ctx, ids: string[] | 'all'): Promise<{ updated: number }> {
  if (ids !== 'all' && ids.length === 0) return { updated: 0 };
  const at = ctx.now.toISOString();
  let updated = 0;
  for (;;) {
    // Row scope limits the query to the caller's own rows, so foreign Ids never match.
    const mine = await query(ctx, 'Notification', {
      fields: ['UserId'],
      where: [{ field: 'ReadAt', op: 'isNull' }, ...(ids === 'all' ? [] : [{ field: 'Id', op: 'in' as const, value: ids }])],
      limit: 500,
    });
    for (const r of mine.records) await update(ctx, 'Notification', r.Id as string, { ReadAt: at }, { system: true });
    updated += mine.records.length;
    if (mine.records.length < 500) return { updated };
  }
}
