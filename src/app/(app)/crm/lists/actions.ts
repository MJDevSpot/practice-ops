'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { crm, OpsError, records, type Ctx } from '@/services';
import { coerceBulkValue, isListObject, type ListFilter, type ListObject, type ListSort } from './logic';

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };

/** Same shape as the other screen actions: the signed-in user's context, errors returned as plain sentences. */
async function run<T>(fn: (ctx: Ctx) => Promise<T>): Promise<Result<T>> {
  try {
    const data = await fn(await screenCtx());
    revalidatePath('/crm/lists/[object]', 'page');
    return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { code: e.code, message: e.message, hint: e.hint } };
    console.error('[crm-lists]', e);
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}

const object = (o: string): ListObject => {
  if (!isListObject(o)) throw new OpsError('VALIDATION', `"${o}" is not a list that can be saved as a view.`, 'Use Contact, Account, Deal, Activity or Product.');
  return o;
};

/** Saves the list as it is on screen. Returns the view; the caller opens it. */
export const saveViewAction = async (input: { object: string; name: string; visibility: 'Private' | 'Shared'; filters: ListFilter[]; columns: string[]; sort: ListSort[] }) =>
  run((c) => crm.views.saveView(c, {
    object: object(input.object), name: input.name, viewType: 'List', visibility: input.visibility,
    filters: input.filters as never, columns: input.columns, sort: input.sort,
  }));

/**
 * Bulk edit of one field. `dryRun: true` previews the change count and per-row errors without saving anything;
 * the same call with `dryRun: false` applies it. The typed text is read by the field's kind on the server.
 */
export const bulkUpdateAction = async (input: { object: string; ids: string[]; field: string; value: string; dryRun: boolean }) =>
  run(async (c) => {
    const o = object(input.object);
    const fd = (await records.describeObject(c, o)).fields.find((f) => f.name === input.field);
    if (!fd) throw new OpsError('VALIDATION', `${o} has no field "${input.field}" you can change.`, 'Pick a field from the list.');
    let value: unknown;
    try { value = coerceBulkValue(fd.type, input.value); } catch (e) { throw new OpsError('VALIDATION', (e as Error).message, 'Fix the value and preview again.'); }
    return crm.views.bulkUpdate(c, { object: o, ids: input.ids, values: { [input.field]: value }, dryRun: input.dryRun });
  });
