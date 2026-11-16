/**
 * Phase 5 acceptance check 5 (package 5.X): tokens are never stored or shown in plain. Real-length Google, Meta and
 * LinkedIn tokens go through connect (all three), a refresh near expiry (Google), a refused refresh (LinkedIn: Needs
 * attention, a notification, an error) and disconnect (all three). Afterwards no column of any table (audit rows and
 * notifications included) holds any fixture token, and no returned value, error, screen output or MCP tool output does.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listAccountsFor, listUploadsFor } from '../../src/app/(app)/marketing/ads/ops';
import { rows, type Row } from '../../src/db/client';
import { disconnect } from '../../src/marketing/ads';
import { importSpend } from '../../src/marketing/ads-import';
import { AD_PLATFORMS } from '../../src/marketing/ads-objects';
import type { AdPlatform } from '../../src/marketing/ads-types';
import { P5_TOOLS } from '../../src/mcp/p5-tools';
import { runTool } from '../../src/mcp/tools';
import { addUser } from '../helpers';
import { restoreEnv, setEnv, setup, type Kit } from './kit';
import { connect, fakes, install, leaked, spendSeed, TOKENS, tokenHits, uninstall } from './p5-helpers';

let k: Kit;
const accounts = {} as Record<AdPlatform, string>;
const outputs: unknown[] = [];
const soon = new Date(Date.parse('2026-11-12T15:02:00Z')).toISOString(); // inside the 5-minute refresh window at NOW

beforeAll(async () => {
  setEnv();
  k = await setup();
  install('Google', { tokens: { ...TOKENS.Google, expiresAt: soon }, spend: spendSeed('Google', '2026-11-05', 7) });
  install('Meta');
  install('LinkedIn', { tokens: { ...TOKENS.LinkedIn, expiresAt: soon }, revoked: true });
  // LinkedIn is connected by Mia (Marketing), so the refused refresh notifies her (notify skips the acting user).
  const mia = (await addUser(k.w, 'Mia', 'Marketing')).ctx;
  for (const p of AD_PLATFORMS) accounts[p] = await connect(p === 'LinkedIn' ? mia : k.ctx, p);
}, 120_000);
afterAll(() => { uninstall(); restoreEnv(); });

const account = async (p: AdPlatform) => (await rows<Row>(k.w.handle.db, sql`select * from "ad_account" where "id" = ${accounts[p]}`))[0]!;

describe('tokens', () => {
  it('connect seals every token: only ciphertext is stored', async () => {
    for (const p of AD_PLATFORMS) {
      const a = await account(p);
      expect(String(a.token_ciphertext)).not.toMatch(/^(ya29\.|EAA|AQ)/);
      expect(a.token_ciphertext).toBeTruthy();
    }
    expect(await tokenHits(k.w.handle.db)).toEqual([]);
  });

  it('a refresh near expiry re-seals; a refused refresh sets Needs attention, notifies, and the error holds no token', async () => {
    outputs.push(await importSpend(k.ctx, accounts.Google, { from: '2026-11-05', to: '2026-11-11' }));
    expect(fakes.Google.calls.filter((c) => c.method === 'refresh')).toHaveLength(1);
    expect(new Date((await account('Google')).token_expires_at as string).getUTCFullYear()).toBe(2030);

    const err = await importSpend(k.ctx, accounts.LinkedIn, { from: '2026-11-05', to: '2026-11-11' }).then(() => null, (e: unknown) => e);
    expect(err).toMatchObject({ code: 'TOKEN_REVOKED' });
    outputs.push(err);
    expect(leaked(err)).toEqual([]);
    expect(await account('LinkedIn')).toMatchObject({ status: 'Needs attention' });
    const notes = await rows<Row>(k.w.handle.db, sql`select * from "notification" where "target_id" = ${accounts.LinkedIn}`);
    expect(notes).toHaveLength(1);
    expect(await tokenHits(k.w.handle.db)).toEqual([]);
  });

  it('screen and MCP outputs hold no token', async () => {
    outputs.push(await listAccountsFor(k.ctx), await listUploadsFor(k.ctx, {}));
    const mcp = await k.w.as('owner@example.test', 'MCP');
    for (const name of ['list_ad_accounts', 'ad_spend', 'list_ad_campaigns', 'conversion_uploads']) {
      const t = P5_TOOLS.find((x) => x.name === name);
      expect(t, name).toBeTruthy();
      const args: Record<string, unknown> = name === 'ad_spend' ? { from: '2026-11-01', to: '2026-11-11' } : {};
      outputs.push(await runTool(mcp, t!, args));
    }
    expect(leaked(outputs)).toEqual([]);
  });

  it('disconnect wipes the ciphertext; afterwards no table, audit row or notification holds a token', async () => {
    for (const p of AD_PLATFORMS) {
      const r = await disconnect(k.ctx, accounts[p]);
      outputs.push(r);
      expect((await account(p)).token_ciphertext).toBeNull();
    }
    expect(leaked(outputs)).toEqual([]);
    const [audits] = await rows<{ n: number }>(k.w.handle.db, sql`select count(*)::int as n from "audit_event" where "object_type" = 'AdAccount'`);
    expect(audits!.n).toBeGreaterThan(0); // scanned below with every other table
    expect(await tokenHits(k.w.handle.db)).toEqual([]);
  });
});
