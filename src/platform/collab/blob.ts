/**
 * File storage behind one interface (package 0.8). Local disk for development and tests; Vercel Blob in production,
 * authenticated by BLOB_READ_WRITE_TOKEN or, on Vercel, by OIDC with a connected store's BLOB_STORE_ID (the SDK reads
 * VERCEL_OIDC_TOKEN and BLOB_STORE_ID itself when no token is passed). Keys are random and server-side only: no blob
 * URL ever reaches a client. Production with neither setting refuses (local disk is not durable on Vercel).
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';

export interface BlobStore {
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  /** null when the key does not exist. */
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<void>;
}

/** Only flat names and "attachments/<name>" are keys; anything with "..", a backslash or a leading slash is refused. */
function checkKey(key: string): string {
  if (typeof key !== 'string' || key.includes('..') || key.includes('\\') || key.startsWith('/') || !/^(attachments\/)?[A-Za-z0-9_-]+$/.test(key)) {
    throw new Error('Invalid storage key.');
  }
  return key;
}

const isMissing = (e: unknown) => (e as { code?: string }).code === 'ENOENT';

/** Stores files under `dir` (default .data/blobs). Rejects keys containing path separators or "..". */
export function localDiskStore(dir = '.data/blobs'): BlobStore {
  const root = resolve(dir);
  const pathFor = (key: string) => {
    const p = resolve(join(root, ...checkKey(key).split('/')));
    if (!p.startsWith(root + sep)) throw new Error('Invalid storage key.');
    return p;
  };
  return {
    async put(key, bytes) {
      const p = pathFor(key);
      await mkdir(dirname(p), { recursive: true });
      await writeFile(p, bytes);
    },
    async get(key) {
      const p = pathFor(key);
      try { return new Uint8Array(await readFile(p)); } catch (e) { if (isMissing(e)) return null; throw e; }
    },
    async delete(key) {
      await rm(pathFor(key), { force: true });
    },
  };
}

/**
 * Vercel Blob with private access only (SDK ~2.8). There is no public fallback: a store that cannot hold private blobs
 * fails the upload. The SDK is loaded lazily so local development and tests never touch it.
 */
export function vercelBlobStore(token?: string): BlobStore {
  const sdk = () => import('@vercel/blob');
  // No token: the SDK authenticates by OIDC (VERCEL_OIDC_TOKEN with BLOB_STORE_ID).
  const auth = token ? { token } : {};
  return {
    async put(key, bytes, contentType) {
      const { put } = await sdk();
      await put(checkKey(key), Buffer.from(bytes), { access: 'private', ...auth, contentType, addRandomSuffix: false, allowOverwrite: false });
    },
    async get(key) {
      const { get } = await sdk();
      const r = await get(checkKey(key), { access: 'private', ...auth, useCache: false });
      if (!r || r.statusCode !== 200) return null;
      return new Uint8Array(await new Response(r.stream).arrayBuffer());
    },
    async delete(key) {
      const { del } = await sdk();
      await del(checkKey(key), auth);
    },
  };
}

/**
 * Which store the environment selects: `token` when BLOB_READ_WRITE_TOKEN is set, else `oidc` when BLOB_STORE_ID is set
 * (a connected Vercel Blob store), else `local` outside production. Throws in production with neither, naming both.
 */
export function blobMode(env: Record<string, string | undefined> = process.env): 'token' | 'oidc' | 'local' {
  if (env.BLOB_READ_WRITE_TOKEN?.trim()) return 'token';
  if (env.BLOB_STORE_ID?.trim()) return 'oidc';
  if (env.NODE_ENV !== 'production') return 'local';
  throw new Error('File storage is not configured: set BLOB_STORE_ID (connect a private Vercel Blob store) or BLOB_READ_WRITE_TOKEN. Local disk is not durable on Vercel.');
}

let current: BlobStore | null = null;
let override: BlobStore | null = null;

/** The configured store (memoized). setBlobStore overrides it for tests; null restores the default. */
export function blobStore(): BlobStore {
  if (override) return override;
  if (current) return current;
  const mode = blobMode();
  current = mode === 'token' ? vercelBlobStore(process.env.BLOB_READ_WRITE_TOKEN!.trim()) : mode === 'oidc' ? vercelBlobStore() : localDiskStore();
  return current;
}
export function setBlobStore(s: BlobStore | null): void {
  override = s;
  if (!s) current = null;
}
