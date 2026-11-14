import { describe, expect, it } from 'vitest';
import { missingMailboxSettings } from '../src/integrations/mailbox/config';
import { blobMode } from '../src/platform/collab/blob';

describe('blobMode', () => {
  it('prefers a read-write token, then OIDC with a connected store id, then local disk outside production', () => {
    expect(blobMode({ BLOB_READ_WRITE_TOKEN: 'vercel_blob_rw_x', BLOB_STORE_ID: 'store_1', NODE_ENV: 'production' })).toBe('token');
    expect(blobMode({ BLOB_STORE_ID: 'store_1', NODE_ENV: 'production' })).toBe('oidc');
    expect(blobMode({ NODE_ENV: 'development' })).toBe('local');
    expect(blobMode({ BLOB_READ_WRITE_TOKEN: '  ', NODE_ENV: 'test' })).toBe('local');
  });
  it('refuses in production with neither setting, naming both', () => {
    expect(() => blobMode({ NODE_ENV: 'production' })).toThrow(/BLOB_STORE_ID.*BLOB_READ_WRITE_TOKEN/);
  });
});

describe('missingMailboxSettings', () => {
  const FULL = {
    GOOGLE_OAUTH_CLIENT_ID: 'id', GOOGLE_OAUTH_CLIENT_SECRET: 'secret', OPS_BASE_URL: 'https://ops.example.test',
    OPS_SIGNING_SECRET: 's'.repeat(40), OPS_ENCRYPTION_KEY: 'k', NODE_ENV: 'production',
  };
  it('lists exactly the names that are missing, never values', () => {
    expect(missingMailboxSettings(FULL)).toEqual([]);
    expect(missingMailboxSettings({ ...FULL, OPS_ENCRYPTION_KEY: '' })).toEqual(['OPS_ENCRYPTION_KEY']);
    expect(missingMailboxSettings({ ...FULL, OPS_SIGNING_SECRET: undefined, GOOGLE_OAUTH_CLIENT_SECRET: '' }))
      .toEqual(['GOOGLE_OAUTH_CLIENT_SECRET', 'OPS_SIGNING_SECRET']);
    expect(missingMailboxSettings({ ...FULL, OPS_BASE_URL: 'ops.example.test' })).toEqual(['OPS_BASE_URL']);
    expect(missingMailboxSettings({ NODE_ENV: 'production' })).toEqual([
      'GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET', 'OPS_BASE_URL', 'OPS_SIGNING_SECRET', 'OPS_ENCRYPTION_KEY',
    ]);
    expect(JSON.stringify(missingMailboxSettings({ ...FULL, GOOGLE_OAUTH_CLIENT_ID: '' }))).not.toContain('secret');
  });
  it('outside production the signing and encryption keys have development defaults', () => {
    expect(missingMailboxSettings({ ...FULL, OPS_SIGNING_SECRET: '', OPS_ENCRYPTION_KEY: '', NODE_ENV: 'development' })).toEqual([]);
  });
});
