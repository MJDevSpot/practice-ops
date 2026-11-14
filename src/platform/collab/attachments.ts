/**
 * Attachments on any COLLAB_TARGETS record (package 0.8). Same access rule as comments. Bytes live in the BlobStore
 * under a random StorageKey; they are served only by /api/files/{id} after readAttachment's permission check.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Row } from '../../db/client';
import type { Ctx } from '../context';
import { denied, invalid, notFound, OpsError } from '../errors';
import { OBJECTS } from '../objects';
import { create, get, loadRaw, obj, query, remove } from '../records';
import { blobStore } from './blob';
import { assertTargetReadable, canWriteTarget, type Target } from './comments';

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const ALLOWED_CONTENT_TYPES = [
  'application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'text/plain', 'text/csv',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
] as const;

const BAD_NAME = /[\u0000-\u001f\u007f/\\]/;

/** VALIDATION when over the size limit, the type is not allowed, or the file name is empty or over 255 chars. */
export async function addAttachment(ctx: Ctx, input: Target & { fileName: string; contentType: string; bytes: Uint8Array }): Promise<Row> {
  await assertTargetReadable(ctx, input);
  const { fileName, contentType, bytes } = input;
  if (typeof fileName !== 'string' || fileName.length < 1 || fileName.length > 255 || BAD_NAME.test(fileName)) {
    throw invalid('The file name must be 1 to 255 characters, with no slashes or control characters.', 'Rename the file and upload it again.');
  }
  if (!(ALLOWED_CONTENT_TYPES as readonly string[]).includes(contentType)) {
    throw invalid(`Files of type "${String(contentType).slice(0, 100)}" cannot be attached.`, `Attach one of: ${ALLOWED_CONTENT_TYPES.join(', ')}.`);
  }
  if (!(bytes instanceof Uint8Array)) throw invalid('The file has no content.');
  if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
    throw invalid(`The file is larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB.`, 'Attach a smaller file.');
  }
  const key = `attachments/${randomBytes(32).toString('hex')}`;
  const store = blobStore();
  await store.put(key, bytes, contentType);
  try {
    return await create(ctx, 'Attachment', {
      TargetType: input.targetType, TargetId: input.targetId, Name: fileName, FileName: fileName, ContentType: contentType,
      SizeBytes: bytes.byteLength, StorageKey: key, Sha256: createHash('sha256').update(bytes).digest('hex'),
    }, { system: true });
  } catch (e) {
    await store.delete(key).catch(() => undefined);
    throw e;
  }
}

export async function listAttachments(ctx: Ctx, target: Target): Promise<Row[]> {
  await assertTargetReadable(ctx, target);
  const r = await query(ctx, 'Attachment', {
    where: [{ field: 'TargetType', value: target.targetType }, { field: 'TargetId', value: target.targetId }],
    orderBy: [{ field: 'CreatedDate', dir: 'asc' }, { field: 'Id', dir: 'asc' }],
    limit: 500,
  });
  return r.records;
}

/** Checks access to the target, then loads the bytes. */
export async function readAttachment(ctx: Ctx, id: string): Promise<{ meta: Row; bytes: Uint8Array }> {
  const meta = await get(ctx, 'Attachment', id); // row scope follows the target: NOT_FOUND when it is not visible
  const raw = await loadRaw(ctx, obj('Attachment'), id);
  const key = raw?.StorageKey;
  const bytes = typeof key === 'string' ? await blobStore().get(key) : null;
  if (!bytes) throw notFound('attachment', id);
  return { meta, bytes };
}

/** The uploader, or a holder of the target object's write permission. Soft-deletes the row; the blob stays 30 days. */
export async function deleteAttachment(ctx: Ctx, id: string): Promise<Row> {
  const a = await get(ctx, 'Attachment', id);
  const targetType = a.TargetType as string;
  if (a.CreatedById !== ctx.actor.userId && !canWriteTarget(ctx, targetType)) {
    const perm = OBJECTS[targetType]?.write;
    throw perm ? denied('delete this attachment', perm) : new OpsError('PERMISSION_DENIED', 'Only the uploader can delete this attachment.');
  }
  return remove(ctx, 'Attachment', id, { system: true });
}
