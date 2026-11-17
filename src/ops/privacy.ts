/**
 * Data deletion and export requests (package 6.D). Staff open a request; an erase runs only after a person with
 * `privacy.confirm` confirms it on a screen (MCP may open, never confirm). The erase runs as a resumable job in batches of
 * 500, with `ops.erasure` set locally per transaction; audit carries counts only.
 *
 * Each run of the `p6.erase` job is one transaction that erases one batch (at most 500 rows of one object) and enqueues
 * the next run, so every batch commits on its own and a crash resumes where it stopped: handlers find only rows that
 * still hold the person's data. The final run anonymises the contact, records the keyed subject hash and the counts,
 * clears ContactId and writes the one audit event. The person's keys are read from the contact on each run and never
 * stored, logged or audited.
 *
 * Ruling R10: before anything is deleted, the first runs redact the audit log. Each is its own transaction whose first
 * statement turns `ops.audit_redact` on (migration 0160_p6_guards2), and replaces with the marker the record name and
 * each before/after value of the person's audit rows that holds them (500 rows a run, resuming after the last id seen),
 * keeping every key. Then the erase runs as above, and its counts-only audit event is written last, never redacted.
 * Ruling R11: the final run suppresses each of the person's emails and E.164 numbers that has no live suppression
 * (reason Erased), so a later contact with them is still blocked. Ruling R14: a Failed erase can be confirmed again.
 */
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { parsePhone } from '../marketing/sms-phone';
import { blobStore } from '../platform/collab/blob';
import { need, withTx, type Ctx } from '../platform/context';
import { notFound, OpsError } from '../platform/errors';
import { newId } from '../platform/ids';
import { enqueue, register } from '../platform/jobs';
import * as ledger from '../platform/ledger';
import { OBJECTS } from '../platform/objects';
import { audit, create, update } from '../platform/records';
import { keyedHash } from '../public/tokens';
import { auditedRecordIds, contactPersonKey, countRows, DELETED_NAME, findBatch, needlesOf, PERSON_HANDLERS } from './person-data';
import type { PersonKeys } from './p6-types';

/** Job kind that runs one erase batch. */
export const ERASE_JOB = 'p6.erase';
/** Rows per erase transaction. */
export const ERASE_BATCH = 500;
/** Job kind that removes an export's file once it expires. */
export const EXPORT_EXPIRE_JOB = 'p6.exportExpire';
const EXPORT_TTL_MS = 7 * 24 * 60 * 60_000;
/** What a redacted audit value or record name becomes (the guard accepts nothing else). */
const REDACTED = '[redacted]';

interface ErasePayload { requestId?: string; phase?: 'erase'; after?: string }

interface RequestRow {
  id: string; name: string; kind: 'Erase' | 'Export'; status: string; contact_id: string | null; counts: Record<string, number> | null;
  export_attachment_id: string | null; expires_at: string | Date | null; subject_hash: string | null; completed_at: string | Date | null; error: string | null;
}

/**
 * Runs fn in one transaction whose first statement turns the erasure setting on for that transaction only. The setting
 * lets the guarded ledgers and consent rows accept the erase's deletes and link-clearing updates (migration 0160_p6_guards).
 */
async function erasing<T>(ctx: Ctx, fn: (tx: Ctx) => Promise<T>): Promise<T> {
  return withTx(ctx, async (tx) => {
    await tx.db.execute(sql`set local ops.erasure = 'on'`);
    return fn(tx);
  });
}

/**
 * Runs fn in one transaction whose first statement turns audit redaction on for that transaction only. The setting lets
 * the audit guard accept updates that replace values with the marker (migration 0160_p6_guards2); nothing else.
 */
async function redacting<T>(ctx: Ctx, fn: (tx: Ctx) => Promise<T>): Promise<T> {
  return withTx(ctx, async (tx) => {
    await tx.db.execute(sql`set local ops.audit_redact = 'on'`);
    return fn(tx);
  });
}

async function loadRequest(ctx: Ctx, id: string, lock = false): Promise<RequestRow | null> {
  const [r] = await rows<RequestRow>(ctx.db, sql`select "id", "name", "kind", "status", "contact_id", "counts", "export_attachment_id", "expires_at",
    "subject_hash", "completed_at", "error" from "deletion_request" where "id" = ${id} and not "is_deleted" ${lock ? sql`for update` : sql``}`);
  return r ?? null;
}
async function requestOrNotFound(ctx: Ctx, id: string): Promise<RequestRow> {
  const r = typeof id === 'string' ? await loadRequest(ctx, id) : null;
  if (!r) throw notFound('data request', String(id));
  return r;
}

/** The person's identifiers, read from the contact (deleted or not). null when the contact does not exist. */
async function personKeys(ctx: Ctx, contactId: string): Promise<PersonKeys | null> {
  const [c] = await rows<Row>(ctx.db, sql`select "name", "first_name", "last_name", "email", "phone", "mobile_phone", "text_number" from "contact" where "id" = ${contactId}`);
  if (!c) return null;
  const emails = [c.email].filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim().toLowerCase());
  const phones = new Set<string>();
  for (const v of [c.phone, c.mobile_phone, c.text_number]) {
    if (typeof v !== 'string' || !v.trim()) continue;
    phones.add(v.trim());
    const parsed = parsePhone(v);
    if ('e164' in parsed) phones.add(parsed.e164);
  }
  const names = [c.name, c.first_name, c.last_name, [c.first_name, c.last_name].filter(Boolean).join(' ')]
    .filter((x): x is string => typeof x === 'string' && x.trim().length >= 2 && x.trim() !== DELETED_NAME).map((x) => x.trim());
  return { contactId, emails, phones: [...phones], names: [...new Set(names)] };
}

/** Rows each handler would touch for this person (handlers that hold no contact data are left out). */
async function preview(ctx: Ctx, p: PersonKeys): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const h of PERSON_HANDLERS) if (h.mode !== 'none') out[h.object] = await countRows(h, ctx, p);
  return out;
}

/** Opens a Pending request and returns rows found per object (counts only). Needs `privacy.manage`. */
export async function openRequest(ctx: Ctx, input: { kind: 'Erase' | 'Export'; contactId: string }): Promise<{ id: string; preview: Record<string, number> }> {
  need(ctx, 'privacy.manage');
  if (input?.kind !== 'Erase' && input?.kind !== 'Export') throw new OpsError('VALIDATION', 'A data request is an Erase or an Export.', 'Pass kind Erase or Export.');
  const contactId = String(input.contactId ?? '');
  return withTx(ctx, async (tx) => {
    const p = await personKeys(tx, contactId);
    if (!p) throw notFound('contact', contactId);
    const counts = await preview(tx, p);
    const row = await create(tx, 'DeletionRequest', {
      Name: `${input.kind} request`, Kind: input.kind, ContactId: contactId, Status: 'Pending', RequestedById: tx.actor.userId, Counts: counts,
    }, { system: true });
    return { id: row.Id as string, preview: counts };
  });
}

/** Confirms an erase and enqueues it. Needs `privacy.confirm` (human). */
export async function confirmErase(ctx: Ctx, id: string): Promise<{ status: string }> {
  need(ctx, 'privacy.confirm');
  if (ctx.channel !== 'Screen') {
    throw new OpsError('PERMISSION_DENIED', 'Erasing a person\'s data is confirmed by a person on the Privacy screen, not through an agent or the API.',
      'Open Settings, Privacy, and confirm the request there.');
  }
  return withTx(ctx, async (tx) => {
    const r = await requestOrNotFound(tx, id);
    if (r.kind !== 'Erase') throw new OpsError('UNSUPPORTED', 'Only an erase request is confirmed; an export runs directly.', 'Run the export instead.');
    if (r.status !== 'Pending' && r.status !== 'Failed') {
      throw new OpsError('CONFLICT', `This request is ${r.status.toLowerCase()}, not pending.`, 'Open a new request if the person asks again.');
    }
    // A failed erase resumes (R14): Running keeps the counts so far, and every handler finds only what is left.
    const retry = r.status === 'Failed';
    const status = retry ? 'Running' : 'Confirmed';
    await update(tx, 'DeletionRequest', r.id, { Status: status, ConfirmedById: tx.actor.userId, ConfirmedAt: tx.now.toISOString(), ...(retry ? { Error: null } : {}) }, { system: true });
    await enqueue(tx, ERASE_JOB, { requestId: r.id }, { dedupeKey: retry ? `${ERASE_JOB}:${r.id}:${randomBytes(8).toString('hex')}` : `${ERASE_JOB}:${r.id}` });
    return { status };
  });
}

/** Cancels a Pending request. Needs `privacy.manage`. */
export async function cancelRequest(ctx: Ctx, id: string): Promise<void> {
  need(ctx, 'privacy.manage');
  await withTx(ctx, async (tx) => {
    const r = await requestOrNotFound(tx, id);
    if (r.status !== 'Pending' && r.status !== 'Confirmed') {
      throw new OpsError('CONFLICT', `This request is ${r.status.toLowerCase()} and can no longer be cancelled.`);
    }
    await update(tx, 'DeletionRequest', r.id, { Status: 'Cancelled' }, { system: true });
  });
}

/** A request's kind, status and counts (no person data). Needs `privacy.manage`. */
export async function getRequest(ctx: Ctx, id: string): Promise<{ id: string; kind: string; status: string; contactId: string | null; counts: Record<string, number>; completedAt: string | null; expiresAt: string | null; error: string | null }> {
  need(ctx, 'privacy.manage');
  const r = await requestOrNotFound(ctx, id);
  const iso = (v: string | Date | null) => (v == null ? null : new Date(v).toISOString());
  return { id: r.id, kind: r.kind, status: r.status, contactId: r.contact_id, counts: r.counts ?? {}, completedAt: iso(r.completed_at), expiresAt: iso(r.expires_at), error: r.error };
}

/** Builds the JSON export as an attachment readable only by `privacy.manage`, expiring after 7 days. */
export async function runExport(ctx: Ctx, id: string): Promise<{ attachmentId: string }> {
  need(ctx, 'privacy.manage');
  return withTx(ctx, async (tx) => {
    const r = await requestOrNotFound(tx, id);
    if (r.kind !== 'Export') throw new OpsError('UNSUPPORTED', 'This is an erase request, not an export.');
    if (r.status !== 'Pending') throw new OpsError('CONFLICT', `This export is ${r.status.toLowerCase()}.`, 'Open a new export request to build a fresh file.');
    const p = r.contact_id ? await personKeys(tx, r.contact_id) : null;
    if (!p) throw notFound('contact', r.contact_id ?? '');
    const objects: Record<string, Record<string, unknown>[]> = {};
    const counts: Record<string, number> = {};
    for (const h of PERSON_HANDLERS) {
      if (h.mode === 'none') continue;
      const found = await h.find(tx, p);
      counts[h.object] = found.length;
      if (found.length) objects[h.object] = await h.export(tx, found);
    }
    const bytes = new TextEncoder().encode(JSON.stringify({ requestId: r.id, contactId: p.contactId, generatedAt: tx.now.toISOString(), objects }, null, 2));
    const key = `attachments/${randomBytes(32).toString('hex')}`;
    const attachmentId = newId(OBJECTS.Attachment!.prefix);
    const now = tx.now.toISOString();
    const fileName = `data-export-${r.id}.json`;
    await blobStore().put(key, bytes, 'application/json');
    // The file hangs off the request, which is no collaboration target: no record read or file route can reach it, so
    // readExport (privacy.manage) is the only way to the bytes.
    await tx.db.execute(sql`insert into "attachment" ("id", "name", "owner_id", "created_date", "created_by_id", "last_modified_date", "last_modified_by_id",
      "system_modstamp", "is_deleted", "target_type", "target_id", "file_name", "content_type", "size_bytes", "storage_key", "sha256")
      values (${attachmentId}, ${fileName}, ${tx.actor.userId}, ${now}::timestamptz, ${tx.actor.userId}, ${now}::timestamptz, ${tx.actor.userId},
      ${now}::timestamptz, false, 'DeletionRequest', ${r.id}, ${fileName}, 'application/json', ${bytes.byteLength}, ${key}, ${createHash('sha256').update(bytes).digest('hex')})`);
    await update(tx, 'DeletionRequest', r.id, {
      Status: 'Done', ExportAttachmentId: attachmentId, ExpiresAt: new Date(tx.now.getTime() + EXPORT_TTL_MS).toISOString(), CompletedAt: now, Counts: counts,
    }, { system: true, action: 'Export' });
    await enqueue(tx, EXPORT_EXPIRE_JOB, { requestId: r.id }, { runAt: new Date(tx.now.getTime() + EXPORT_TTL_MS).toISOString(), dedupeKey: `${EXPORT_EXPIRE_JOB}:${r.id}` });
    return { attachmentId };
  });
}

/** The export file of a Done export request, until it expires. Needs `privacy.manage`. */
export async function readExport(ctx: Ctx, id: string): Promise<{ fileName: string; contentType: string; bytes: Uint8Array }> {
  need(ctx, 'privacy.manage');
  const r = await requestOrNotFound(ctx, id);
  if (r.kind !== 'Export' || r.status !== 'Done' || !r.export_attachment_id) throw notFound('data export', id);
  if (!r.expires_at || new Date(r.expires_at).getTime() <= ctx.now.getTime()) {
    throw new OpsError('NOT_FOUND', 'This export has expired.', 'Open a new export request to build a fresh file.');
  }
  const [a] = await rows<{ file_name: string; content_type: string; storage_key: string }>(ctx.db, sql`select "file_name", "content_type", "storage_key"
    from "attachment" where "id" = ${r.export_attachment_id} and "target_type" = 'DeletionRequest' and "target_id" = ${r.id} and not "is_deleted"`);
  const bytes = a ? await blobStore().get(a.storage_key) : null;
  if (!a || !bytes) throw notFound('data export', id);
  return { fileName: a.file_name, contentType: a.content_type, bytes };
}

/** Keyed hash of the person's email and phone, so a later request can be matched to this one without keeping either. */
function subjectHash(p: PersonKeys): string {
  const e164 = p.phones.filter((x) => x.startsWith('+')).sort();
  return keyedHash(`erased-subject:${[...p.emails].sort().join(',')}|${e164.join(',')}`);
}

const active = (r: RequestRow | null): r is RequestRow & { contact_id: string } =>
  !!r && r.kind === 'Erase' && (r.status === 'Confirmed' || r.status === 'Running') && !!r.contact_id;

/**
 * Redacts the audit rows of the person's records among the next ERASE_BATCH (in id order, after `after`). Returns the
 * last id scanned when the batch was full (more may follow), else null. Values are judged here and replaced in SQL, so
 * a value that stays is never rewritten, and a value already the marker is left alone (a second erase changes nothing).
 */
async function redactAuditBatch(tx: Ctx, p: PersonKeys, scope: string[], after: string): Promise<string | null> {
  const found = await rows<{ id: string; object_type: string; record_name: string | null; before: unknown; after: unknown }>(tx.db, sql`select "id", "object_type",
    "record_name", "before", "after" from "audit_event" where "record_id" in (select jsonb_array_elements_text(${JSON.stringify(scope)}::jsonb)) and "id" > ${after}
    order by "id" limit ${ERASE_BATCH}`);
  const needles = needlesOf(p).map((x) => x.toLowerCase());
  const digits = [...new Set(p.phones.map((x) => x.replace(/\D/g, '')).filter((x) => x.length >= 7).map((x) => x.slice(-10)))];
  const holds = (v: unknown): boolean => {
    if (v == null || v === REDACTED) return false;
    const text = (typeof v === 'string' ? v : JSON.stringify(v)).toLowerCase();
    if (needles.some((n) => text.includes(n))) return true;
    const d = text.replace(/\D/g, '');
    return digits.some((x) => d.includes(x));
  };
  // On the person's own Contact rows every person field goes; elsewhere, any value that holds them.
  const keys = (j: unknown, isContact: boolean): string[] => (j && typeof j === 'object' && !Array.isArray(j)
    ? Object.entries(j as Record<string, unknown>).filter(([k, v]) => v != null && v !== REDACTED && ((isContact && contactPersonKey(k)) || holds(v))).map(([k]) => k)
    : []);
  const changes = found.map((r) => {
    const isContact = r.object_type === 'Contact';
    const rn = r.record_name != null && r.record_name !== REDACTED && (isContact || holds(r.record_name));
    return { id: r.id, rn, bk: keys(r.before, isContact), ak: keys(r.after, isContact) };
  }).filter((c) => c.rn || c.bk.length || c.ak.length);
  if (changes.length) {
    const redactJson = (column: 'before' | 'after', list: 'bk' | 'ak') => sql`case when jsonb_array_length(v.${sql.raw(`"${list}"`)}) = 0 then a.${sql.raw(`"${column}"`)} else
      (select jsonb_object_agg(e.key, case when e.key in (select jsonb_array_elements_text(v.${sql.raw(`"${list}"`)})) then to_jsonb(${REDACTED}::text) else e.value end)
       from jsonb_each(a.${sql.raw(`"${column}"`)}) e) end`;
    await tx.db.execute(sql`update "audit_event" a set
      "record_name" = case when v."rn" then ${REDACTED} else a."record_name" end,
      "before" = ${redactJson('before', 'bk')},
      "after" = ${redactJson('after', 'ak')}
      from jsonb_to_recordset(${JSON.stringify(changes)}::jsonb) as v("id" text, "rn" boolean, "bk" jsonb, "ak" jsonb)
      where a."id" = v."id"`);
  }
  return found.length === ERASE_BATCH ? found.at(-1)!.id : null;
}

/** One audit-redaction run (R10). When nothing is left to scan, enqueues the erase phase. */
async function redactStep(ctx: Ctx, payload: ErasePayload): Promise<void> {
  await redacting(ctx, async (tx) => {
    const r = typeof payload?.requestId === 'string' ? await loadRequest(tx, payload.requestId, true) : null;
    if (!active(r)) return;
    const p = await personKeys(tx, r.contact_id);
    if (!p) throw new OpsError('NOT_FOUND', 'The contact on this erase request no longer exists.');
    if (r.status === 'Confirmed') {
      await tx.db.execute(sql`update "deletion_request" set "status" = 'Running', "counts" = '{}'::jsonb, "last_modified_date" = ${tx.now.toISOString()}::timestamptz,
        "system_modstamp" = ${tx.now.toISOString()}::timestamptz where "id" = ${r.id}`);
    }
    const scope = (await auditedRecordIds(tx, p)).filter((x) => x !== r.id);
    const next = scope.length ? await redactAuditBatch(tx, p, scope, typeof payload.after === 'string' ? payload.after : '') : null;
    await enqueue(tx, ERASE_JOB, next ? { requestId: r.id, after: next } : { requestId: r.id, phase: 'erase' });
  });
}

/** Suppresses each of the person's emails and E.164 numbers that has no live suppression (R11). */
async function suppressErased(tx: Ctx, p: PersonKeys): Promise<void> {
  if (p.emails.length) {
    const live = new Set((await rows<{ a: string }>(tx.db, sql`select lower("email_address") as a from "suppression" where "lifted_at" is null
      and lower("email_address") in (select jsonb_array_elements_text(${JSON.stringify(p.emails)}::jsonb))`)).map((x) => x.a));
    const add = p.emails.filter((e) => !live.has(e));
    if (add.length) await ledger.append(tx, 'Suppression', add.map((e) => ({ EmailAddress: e, Reason: 'Erased' })));
  }
  const numbers = [...new Set(p.phones.filter((x) => x.startsWith('+')))];
  if (numbers.length) {
    const live = new Set((await rows<{ phone: string }>(tx.db, sql`select "phone" from "number_suppression" where "lifted_at" is null
      and "phone" in (select jsonb_array_elements_text(${JSON.stringify(numbers)}::jsonb))`)).map((x) => x.phone));
    const add = numbers.filter((x) => !live.has(x));
    if (add.length) await ledger.append(tx, 'NumberSuppression', add.map((x) => ({ Phone: x, Reason: 'Erased' })));
  }
}

/** One redaction run, erase batch, or the final step. Idempotent: a finished or cancelled request is left alone. */
async function eraseStep(ctx: Ctx, payload: ErasePayload): Promise<void> {
  if (payload?.phase !== 'erase') return redactStep(ctx, payload);
  await erasing(ctx, async (tx) => {
    const r = typeof payload?.requestId === 'string' ? await loadRequest(tx, payload.requestId, true) : null;
    if (!active(r)) return;
    const p = await personKeys(tx, r.contact_id);
    if (!p) throw new OpsError('NOT_FOUND', 'The contact on this erase request no longer exists.');
    const counts: Record<string, number> = r.status === 'Confirmed' ? {} : { ...(r.counts ?? {}) };
    const save = (status: string) => tx.db.execute(sql`update "deletion_request" set "status" = ${status}, "counts" = ${JSON.stringify(counts)}::jsonb,
      "last_modified_date" = ${tx.now.toISOString()}::timestamptz, "system_modstamp" = ${tx.now.toISOString()}::timestamptz where "id" = ${r.id}`);

    for (const h of PERSON_HANDLERS) {
      if (h.mode === 'none' || h.object === 'Contact') continue;
      const ids = await findBatch(h, tx, p, ERASE_BATCH);
      if (!ids.length) continue;
      counts[h.object] = (counts[h.object] ?? 0) + await h.erase(tx, ids, p);
      await save('Running');
      await enqueue(tx, ERASE_JOB, { requestId: r.id, phase: 'erase' });
      return;
    }

    // Everything else is gone: keep the person suppressed, anonymise the contact, then close the request with one audit
    // event (counts only), written after the redaction and never redacted.
    await suppressErased(tx, p);
    const contact = PERSON_HANDLERS.find((h) => h.object === 'Contact')!;
    const ids = await findBatch(contact, tx, p, ERASE_BATCH);
    counts.Contact = (counts.Contact ?? 0) + await contact.erase(tx, ids, p);
    for (const h of PERSON_HANDLERS) if (h.mode !== 'none') counts[h.object] ??= 0;
    const hash = subjectHash(p);
    const now = tx.now.toISOString();
    await tx.db.execute(sql`update "deletion_request" set "status" = 'Done', "counts" = ${JSON.stringify(counts)}::jsonb, "subject_hash" = ${hash},
      "contact_id" = null, "completed_at" = ${now}::timestamptz, "last_modified_date" = ${now}::timestamptz, "system_modstamp" = ${now}::timestamptz
      where "id" = ${r.id}`);
    await audit(tx, 'Update', OBJECTS.DeletionRequest!, r.id, r.name, { Status: r.status }, { Status: 'Done', Counts: counts });
  });
}

/**
 * A database error's text carries the statement's parameters, which here are the person's identifiers. The queue stores
 * a failed job's error, so only the error class and Postgres code leave this module.
 */
async function eraseStepSafely(ctx: Ctx, payload: ErasePayload): Promise<void> {
  try {
    await eraseStep(ctx, payload);
  } catch (e) {
    if (e instanceof OpsError) throw e;
    const err = e as { code?: string; cause?: { code?: string } };
    throw new OpsError('INTERNAL', `An erase batch failed (database code ${String(err.cause?.code ?? err.code ?? 'unknown').slice(0, 10)}); it will be retried.`);
  }
}

register<ErasePayload>(ERASE_JOB, eraseStepSafely, {
  onFailure: async (ctx, payload, _job, error, final) => {
    if (!final || typeof payload?.requestId !== 'string') return;
    const message = (error instanceof OpsError ? error.message : 'The erase stopped with an internal error; it can be confirmed again after the cause is fixed.').slice(0, 500);
    await ctx.db.execute(sql`update "deletion_request" set "status" = 'Failed', "error" = ${message}, "system_modstamp" = ${ctx.now.toISOString()}::timestamptz
      where "id" = ${payload.requestId} and "status" in ('Confirmed', 'Running')`);
  },
});

/** Removes an export's file and its stored bytes once the export has expired (R12). */
async function expireExport(ctx: Ctx, payload: { requestId?: string }): Promise<void> {
  const r = typeof payload?.requestId === 'string' ? await loadRequest(ctx, payload.requestId, true) : null;
  if (!r || r.kind !== 'Export' || !r.export_attachment_id || !r.expires_at) return;
  if (new Date(r.expires_at).getTime() > ctx.now.getTime()) {
    await enqueue(ctx, EXPORT_EXPIRE_JOB, { requestId: r.id }, { runAt: new Date(r.expires_at).toISOString() });
    return;
  }
  const [a] = await rows<{ k: string | null }>(ctx.db, sql`select "storage_key" as k from "attachment" where "id" = ${r.export_attachment_id}`);
  if (a?.k) await blobStore().delete(a.k);
  await ctx.db.execute(sql`delete from "attachment" where "id" = ${r.export_attachment_id} and "target_type" = 'DeletionRequest' and "target_id" = ${r.id}`);
  await ctx.db.execute(sql`update "deletion_request" set "export_attachment_id" = null, "system_modstamp" = ${ctx.now.toISOString()}::timestamptz where "id" = ${r.id}`);
}

register<{ requestId?: string }>(EXPORT_EXPIRE_JOB, expireExport);
