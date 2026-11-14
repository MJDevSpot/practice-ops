/**
 * Comments on any COLLAB_TARGETS record (package 0.8). Access follows the target: the caller must be able to
 * records.get the target. Writes go through records.create/update/remove with {system: true} after these checks,
 * so audit and write listeners still run. Mentions (User Ids) each get a 'Mention' notification.
 */
import type { Row } from '../../db/client';
import { loadActor } from '../../domain/access';
import { has, makeCtx, withTx, type Ctx } from '../context';
import { invalid, notFound, OpsError, denied } from '../errors';
import { OBJECTS } from '../objects';
import { create, get, query, remove, update } from '../records';
import { notify } from './notifications';

export interface Target { targetType: string; targetId: string }

/** Throws NOT_FOUND (never PERMISSION_DENIED, so existence does not leak) unless the caller can get the target. */
export async function assertTargetReadable(ctx: Ctx, target: Target): Promise<Row> {
  try {
    if (typeof target.targetId !== 'string' || !target.targetId) throw new Error('no target');
    return await get(ctx, target.targetType, target.targetId);
  } catch {
    throw notFound((target.targetType || 'record').toLowerCase(), String(target.targetId));
  }
}

/** True when the object that the target points at grants this caller its write permission. */
export function canWriteTarget(ctx: Ctx, targetType: string): boolean {
  const perm = OBJECTS[targetType]?.write;
  return !!perm && has(ctx, perm);
}

/** Can this user read the target? Loads their own actor, so the answer is theirs, not the caller's. */
async function userCanRead(ctx: Ctx, userId: string, target: Target): Promise<boolean> {
  const actor = await loadActor(ctx.db, { userId });
  if (!actor) return false;
  try {
    await get(makeCtx(ctx.db, actor, 'Job'), target.targetType, target.targetId);
    return true;
  } catch { return false; }
}

const nameOf = (body: string) => body.slice(0, 80);

/** Name is the first 80 characters of the body. Mentions must be active User Ids. */
export async function addComment(ctx: Ctx, input: Target & { body: string; mentions?: string[] }): Promise<Row> {
  const targetRow = await assertTargetReadable(ctx, input);
  if (typeof input.body !== 'string' || !input.body.trim()) throw invalid('A comment needs some text.', 'Write the comment and try again.');
  const mentions = [...new Set(input.mentions ?? [])];
  for (const id of mentions) {
    if (typeof id !== 'string' || !(await loadActor(ctx.db, { userId: id }))) {
      throw invalid('A mentioned person is not an active user.', 'Mention users by their Id, and only active ones.', { userId: id });
    }
  }
  return withTx(ctx, async (tx) => {
    const c = await create(tx, 'Comment', {
      TargetType: input.targetType, TargetId: input.targetId, Body: input.body, Name: nameOf(input.body), Mentions: mentions,
    }, { system: true });
    const title = (what: string) => `${tx.actor.name} ${what} ${input.targetType}`;
    const note = { targetType: input.targetType, targetId: input.targetId };
    for (const id of mentions) {
      if (id !== tx.actor.userId && await userCanRead(tx, id, input)) await notify(tx, id, { kind: 'Mention', title: title('mentioned you on a'), ...note });
    }
    const owner = targetRow.OwnerId;
    if (typeof owner === 'string' && owner !== tx.actor.userId && !mentions.includes(owner) && await userCanRead(tx, owner, input)) {
      await notify(tx, owner, { kind: 'Comment', title: title('commented on a'), ...note });
    }
    return c;
  });
}

/** Oldest first. */
export async function listComments(ctx: Ctx, target: Target, opts?: { limit?: number; cursor?: string }): Promise<{ records: Row[]; nextCursor: string | null }> {
  await assertTargetReadable(ctx, target);
  const r = await query(ctx, 'Comment', {
    where: [{ field: 'TargetType', value: target.targetType }, { field: 'TargetId', value: target.targetId }],
    orderBy: [{ field: 'CreatedDate', dir: 'asc' }, { field: 'Id', dir: 'asc' }],
    limit: opts?.limit, cursor: opts?.cursor,
  });
  return { records: r.records, nextCursor: r.nextCursor };
}

/** Loads a comment the caller can see; NOT_FOUND otherwise (row scope follows the target). */
const visibleComment = (ctx: Ctx, id: string) => get(ctx, 'Comment', id);

/** Author only. */
export async function editComment(ctx: Ctx, id: string, body: string): Promise<Row> {
  const c = await visibleComment(ctx, id);
  if (c.CreatedById !== ctx.actor.userId) {
    throw new OpsError('PERMISSION_DENIED', 'Only the author can edit a comment.', 'Add a new comment instead.');
  }
  if (typeof body !== 'string' || !body.trim()) throw invalid('A comment needs some text.', 'Write the comment and try again.');
  return update(ctx, 'Comment', id, { Body: body, Name: nameOf(body) }, { system: true });
}

/** The author, or a holder of the target object's write permission. */
export async function deleteComment(ctx: Ctx, id: string): Promise<Row> {
  const c = await visibleComment(ctx, id);
  const targetType = c.TargetType as string;
  if (c.CreatedById !== ctx.actor.userId && !canWriteTarget(ctx, targetType)) {
    const perm = OBJECTS[targetType]?.write;
    throw perm ? denied('delete this comment', perm) : new OpsError('PERMISSION_DENIED', 'Only the author can delete this comment.');
  }
  return remove(ctx, 'Comment', id, { system: true });
}
