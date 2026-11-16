/** Asset library on the blob store, served under /p/mkt/a/ (package 2.A). */
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { rows, type Db, type Row } from '../db/client';
import { need, type Ctx } from '../platform/context';
import { invalid } from '../platform/errors';
import { blobStore } from '../platform/collab';
import { OBJECTS } from '../platform/objects';
import { create, get } from '../platform/records';
import { linksBase } from './tokens';

export const MAX_ASSET_BYTES = 1024 * 1024;
export const ASSET_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;

/**
 * The blob store is private, so a stored asset has no public address of its own. BlobUrl holds this internal reference
 * (`https://<INTERNAL_HOST>/<key>`) and the public route streams the bytes from the store. A BlobUrl on any other
 * host (a store with public blobs) is redirected to instead.
 */
const INTERNAL_HOST = 'blob.ops.internal';

const u16be = (b: Uint8Array, i: number) => (b[i]! << 8) | b[i + 1]!;
const u16le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8);
const u32be = (b: Uint8Array, i: number) => ((b[i]! << 24) >>> 0) + (b[i + 1]! << 16) + (b[i + 2]! << 8) + b[i + 3]!;
const ascii = (b: Uint8Array, i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));

/** Width and height from the file header of the declared type; null when the header does not match or is unreadable. */
export function imageSize(type: string, b: Uint8Array): { width: number; height: number } | null {
  const ok = (width: number, height: number) => (width > 0 && height > 0 ? { width, height } : null);
  if (type === 'image/png') {
    if (b.length < 24 || b[0] !== 0x89 || ascii(b, 1, 3) !== 'PNG' || ascii(b, 12, 4) !== 'IHDR') return null;
    return ok(u32be(b, 16), u32be(b, 20));
  }
  if (type === 'image/gif') {
    if (b.length < 10 || !/^GIF8[79]a$/.test(ascii(b, 0, 6))) return null;
    return ok(u16le(b, 6), u16le(b, 8));
  }
  if (type === 'image/jpeg') {
    if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1]!;
      if (m === 0xff) { i++; continue; }
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return ok(u16be(b, i + 7), u16be(b, i + 5));
      i += 2 + u16be(b, i + 2);
    }
    return null;
  }
  if (type === 'image/webp') {
    if (b.length < 30 || ascii(b, 0, 4) !== 'RIFF' || ascii(b, 8, 4) !== 'WEBP') return null;
    const kind = ascii(b, 12, 4);
    if (kind === 'VP8X') return ok((b[24]! | (b[25]! << 8) | (b[26]! << 16)) + 1, (b[27]! | (b[28]! << 8) | (b[29]! << 16)) + 1);
    if (kind === 'VP8 ') return b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a ? ok(u16le(b, 26) & 0x3fff, u16le(b, 28) & 0x3fff) : null;
    if (kind === 'VP8L') {
      if (b[20] !== 0x2f) return null;
      return ok(1 + (b[21]! | ((b[22]! & 0x3f) << 8)), 1 + ((b[22]! >> 6) | (b[23]! << 2) | ((b[24]! & 0x0f) << 10)));
    }
    return null;
  }
  return null;
}

/** Images only (PNG, JPEG, GIF, WebP), 1 MB max; width and height are read from the file header. */
export async function uploadAsset(ctx: Ctx, input: { fileName: string; contentType: string; bytes: Uint8Array; altText?: string }): Promise<Row> {
  need(ctx, 'marketing.edit', 'upload marketing images');
  const type = String(input.contentType ?? '').toLowerCase();
  if (!(ASSET_TYPES as readonly string[]).includes(type)) {
    throw invalid(`Files of type "${String(input.contentType).slice(0, 100)}" cannot be used as email images.`, `Upload one of: ${ASSET_TYPES.join(', ')}.`);
  }
  if (!(input.bytes instanceof Uint8Array) || input.bytes.byteLength === 0) throw invalid('The file has no content.');
  if (input.bytes.byteLength > MAX_ASSET_BYTES) throw invalid('The image is larger than 1 MB.', 'Resize or compress it and upload again.');
  const size = imageSize(type, input.bytes);
  if (!size) throw invalid(`This file is not a readable ${type.slice(6).toUpperCase()} image.`, 'Check the file type and upload again.');
  const name = (input.fileName ?? '').split(/[\\/]/).pop()?.trim().slice(0, 200) || 'image';
  const key = `mkt-asset-${randomBytes(24).toString('hex')}`;
  const store = blobStore();
  await store.put(key, input.bytes, type);
  try {
    return await create(ctx, 'MarketingAsset', {
      Name: name, BlobUrl: `https://${INTERNAL_HOST}/${key}`, ContentType: type, SizeBytes: input.bytes.byteLength,
      Width: size.width, Height: size.height, AltText: input.altText?.trim() || null,
    }, { system: true });
  } catch (e) {
    await store.delete(key).catch(() => undefined);
    throw e;
  }
}

/** Public URL on the links base (the app host until a Links domain is verified). */
export async function assetUrl(ctx: Ctx, assetId: string): Promise<string> {
  const a = await get(ctx, 'MarketingAsset', assetId);
  return `${await linksBase(ctx)}/p/mkt/a/${a.Id}`;
}

const CACHE = 'public, max-age=31536000, immutable';

/** Public response for /p/mkt/a/<id>: a 302 to a public BlobUrl, the stored bytes for an internal one, or 404. */
export async function assetResponse(db: Db, id: string): Promise<Response> {
  const table = OBJECTS.MarketingAsset!.table;
  const [a] = await rows<{ blob_url: string; content_type: string }>(db, sql`select "blob_url", "content_type" from ${sql.raw(`"${table}"`)}
    where "id" = ${id} and not "is_deleted" limit 1`);
  const missing = () => new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=60' } });
  if (!a) return missing();
  let url: URL;
  try { url = new URL(a.blob_url); } catch { return missing(); }
  if (url.hostname !== INTERNAL_HOST) return new Response(null, { status: 302, headers: { location: url.toString(), 'cache-control': CACHE } });
  const bytes = await blobStore().get(url.pathname.slice(1));
  if (!bytes) return missing();
  return new Response(bytes as unknown as BodyInit, {
    status: 200,
    headers: { 'content-type': a.content_type, 'cache-control': CACHE, 'content-length': String(bytes.byteLength), 'x-content-type-options': 'nosniff' },
  });
}

