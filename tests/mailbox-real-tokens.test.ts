import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rows } from '../src/db/client';
import { finishConnect, setMailboxProvider, startConnect, syncConnection, type MailboxProvider, type Tokens } from '../src/integrations/mailbox';
import { decryptSecret } from '../src/public/crypto';
import { world, type World } from './helpers';

/**
 * Tokens the size Google really issues. The first production connect failed because every other mailbox test used
 * short fake tokens: a real access token is about 250 characters, a refresh token about 100 and the granted scope
 * about 150, so the encrypted token JSON is well over 500 characters.
 */
const ENV = { GOOGLE_OAUTH_CLIENT_ID: 'fixture-client.apps.googleusercontent.com', GOOGLE_OAUTH_CLIENT_SECRET: 'fixture-client-secret', OPS_BASE_URL: 'https://ops.example.test' };
const saved: Record<string, string | undefined> = {};
beforeEach(() => { for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; process.env[k] = v; } });
afterEach(() => { for (const k of Object.keys(ENV)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
afterAll(() => setMailboxProvider(null));

const SCOPE = 'openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.readonly';
const realistic = (n: number): Tokens => ({
  accessToken: `ya29.${String(n)}${'A'.repeat(1024)}`, // Google documents access tokens of up to 2048 bytes
  refreshToken: `1//0${'r'.repeat(508)}`, // and refresh tokens of up to 512 bytes
  expiresAt: '2099-01-01T00:00:00.000Z', scope: SCOPE,
});

let w: World;
beforeAll(async () => { w = await world(); });

describe('mailbox connect with tokens the size Google issues', () => {
  it('stores them encrypted, reads them back whole, and keeps working after a refresh', async () => {
    let issued = 0;
    const provider: MailboxProvider = {
      name: 'Google',
      authUrl: (state) => `https://fake.example/auth?state=${encodeURIComponent(state)}`,
      async exchangeCode() { return { ...realistic(++issued), email: 'owner@example.test' }; },
      async refresh(t) { return { ...realistic(++issued), refreshToken: t.refreshToken }; },
      async revoke() { /* nothing to revoke in the fake */ },
      async listMessages() { return { items: [], cursor: 'done', done: true }; },
      async getBody() { return null; },
      async listEvents() { return { items: [], cursor: 'done', done: true }; },
    };
    setMailboxProvider(provider);

    const state = new URL(await startConnect(w.owner)).searchParams.get('state')!;
    const conn = await finishConnect(w.owner, { code: 'fixture-code', state });
    expect(conn.Status).toBe('Connected');

    const read = async () => {
      const [r] = await rows<{ token_ciphertext: string }>(w.handle.db, sql`select "token_ciphertext" from "mailbox_connection" where "id" = ${conn.Id}`);
      return { ciphertext: r!.token_ciphertext, tokens: JSON.parse(decryptSecret(r!.token_ciphertext)) as Tokens };
    };
    const first = await read();
    expect(first.ciphertext.length).toBeGreaterThan(500); // the old Text limit
    expect(first.tokens).toEqual(realistic(1));

    // An expired access token is refreshed during sync and the new, equally long tokens are saved.
    await w.handle.db.execute(sql`update "mailbox_connection" set "token_expires_at" = '2000-01-01T00:00:00Z' where "id" = ${conn.Id}`);
    const expired = { ...first.tokens, expiresAt: '2000-01-01T00:00:00.000Z' };
    const { encryptSecret } = await import('../src/public/crypto');
    await w.handle.db.execute(sql`update "mailbox_connection" set "token_ciphertext" = ${encryptSecret(JSON.stringify(expired))} where "id" = ${conn.Id}`);
    await syncConnection(w.owner, conn.Id as string);
    const second = await read();
    expect(second.tokens.accessToken).toBe(realistic(2).accessToken);
    expect(second.tokens.refreshToken).toBe(first.tokens.refreshToken);
  });
});

describe('what Settings says after the connect flow', () => {
  it('has a plain message for each outcome and nothing when there is no result', async () => {
    const { mailboxNotice } = await import('../src/app/(app)/settings/mailbox-notice');
    expect(mailboxNotice(undefined)).toBeNull();
    expect(mailboxNotice({ outcome: 'connected' })).toMatchObject({ ok: true });
    expect(mailboxNotice({ outcome: 'cancelled' })).toMatchObject({ ok: false });
    expect(mailboxNotice({ outcome: 'error', code: 'CONFLICT' })!.text).toMatch(/another user/);
    expect(mailboxNotice({ outcome: 'error', code: 'VALIDATION' })!.text).toMatch(/could not be saved/);
    expect(mailboxNotice({ outcome: 'error', code: 'SOMETHING_NEW' })!.text).toMatch(/SOMETHING_NEW/);
  });
});
