/**
 * AES-256-GCM for secrets stored in the database (package 0.4): webhook secrets now, OAuth tokens later.
 * Key: OPS_ENCRYPTION_KEY, exactly 32 bytes as base64; anything else is rejected when the key is loaded.
 * Outside production, with the variable unset, a fixed development key is used; in production unset throws.
 * Ciphertext format: "v1:" + base64url(12-byte IV) + "." + base64url(tag) + "." + base64url(ciphertext).
 * The version prefix lets keys rotate later; decrypt rejects unknown versions.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { OpsError } from '../platform/errors';

const PREFIX = 'v1:';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const DEV_KEY = createHash('sha256').update('practice-ops-development-encryption-key-not-for-production').digest();

function encryptionKey(): Buffer {
  const v = process.env.OPS_ENCRYPTION_KEY;
  if (v === undefined) {
    if (process.env.NODE_ENV === 'production') {
      throw new OpsError('INTERNAL', 'The encryption key is not configured.', 'Set OPS_ENCRYPTION_KEY to 32 random bytes encoded as base64.');
    }
    return DEV_KEY;
  }
  const key = /^[A-Za-z0-9+/]+={0,2}$/.test(v) ? Buffer.from(v, 'base64') : Buffer.alloc(0);
  if (key.length !== 32) {
    throw new OpsError('INTERNAL', 'The encryption key is not valid.', 'OPS_ENCRYPTION_KEY must be exactly 32 bytes encoded as base64.');
  }
  return key;
}

export function encryptSecret(plain: string): string {
  const key = encryptionKey();
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return `${PREFIX}${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${body.toString('base64url')}`;
}

/** Throws OpsError INTERNAL (message without key material) when the ciphertext is tampered with or the key is wrong. */
export function decryptSecret(ciphertext: string): string {
  const key = encryptionKey();
  const fail = () => new OpsError('INTERNAL', 'A stored secret could not be decrypted.', 'Check that OPS_ENCRYPTION_KEY is the key it was saved with.');
  if (typeof ciphertext !== 'string' || !ciphertext.startsWith(PREFIX)) throw fail();
  const parts = ciphertext.slice(PREFIX.length).split('.');
  if (parts.length !== 3) throw fail();
  try {
    const iv = Buffer.from(parts[0] ?? '', 'base64url');
    const tag = Buffer.from(parts[1] ?? '', 'base64url');
    const body = Buffer.from(parts[2] ?? '', 'base64url');
    if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw fail();
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
  } catch {
    throw fail();
  }
}
