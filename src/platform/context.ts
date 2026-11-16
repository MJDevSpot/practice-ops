import { randomUUID } from 'node:crypto';
import type { Db } from '../db/client';
import { denied } from './errors';
import { PERMISSIONS, type PermissionKey, type Scope } from './permissions';

export interface Actor {
  userId: string;
  name: string;
  email: string;
  timeZone: string;
  grants: Map<PermissionKey, Scope>;
}

export type Channel = 'Screen' | 'MCP' | 'API' | 'Job' | 'Portal';

/** Everything a service call needs to know about who is asking and through which door. */
export interface Ctx {
  db: Db;
  actor: Actor;
  channel: Channel;
  clientName?: string;
  requestId: string;
  now: Date;
  inTx: boolean;
}

export function makeCtx(db: Db, actor: Actor, channel: Channel, clientName?: string): Ctx {
  return { db, actor, channel, clientName, requestId: randomUUID(), now: new Date(), inTx: false };
}

export const has = (ctx: Ctx, p: PermissionKey) => ctx.actor.grants.has(p);
export const scopeOf = (ctx: Ctx, p: PermissionKey): Scope | undefined => ctx.actor.grants.get(p);
export function need(ctx: Ctx, p: PermissionKey, what?: string): void {
  if (!has(ctx, p)) throw denied(what ?? PERMISSIONS[p].label.toLowerCase(), PERMISSIONS[p].label);
}

/** Runs fn in one database transaction, joining the caller's transaction when there is one. */
export async function withTx<T>(ctx: Ctx, fn: (tx: Ctx) => Promise<T>): Promise<T> {
  if (ctx.inTx) return fn(ctx);
  return ctx.db.transaction((tx) => fn({ ...ctx, db: tx as unknown as Db, inTx: true }));
}

class DryRunRollback extends Error {
  constructor(public result: unknown) { super('dry run'); }
}

/** Executes fn for real inside a transaction, then rolls it back: the result is exactly what would change. */
export async function dryRun<T>(ctx: Ctx, fn: (tx: Ctx) => Promise<T>): Promise<T> {
  try {
    await withTx({ ...ctx, inTx: false }, async (tx) => { throw new DryRunRollback(await fn(tx)); });
  } catch (e) {
    if (e instanceof DryRunRollback) return e.result as T;
    throw e;
  }
  throw new Error('unreachable');
}

/** Today's date (YYYY-MM-DD) in the actor's time zone. */
export function today(ctx: Ctx): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: ctx.actor.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ctx.now);
}
