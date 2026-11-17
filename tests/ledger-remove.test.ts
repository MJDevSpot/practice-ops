import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { rows } from '../src/db/client';
import * as ledger from '../src/platform/ledger';
import { world, type World } from './helpers';

let w: World;
beforeAll(async () => { w = await world(); });

describe('ledger.remove (Phase 7)', () => {
  it('deletes rows of an allowed ledger object by id', async () => {
    const [id] = await ledger.append(w.owner, 'CampaignMember', [{ CampaignId: 'cmp_x', ContactId: 'con_x', Status: 'Targeted', Source: 'Manual' }]);
    expect(await ledger.remove(w.owner, 'CampaignMember', [id!])).toBe(1);
    expect(await rows(w.handle.db, sql`select "id" from "campaign_member" where "id" = ${id}`)).toHaveLength(0);
  });
  it('refuses a ledger object outside the allow-list, an append-only one and a non-ledger object', async () => {
    await expect(ledger.remove(w.owner, 'SegmentMember', ['x'])).rejects.toThrow(/cannot be deleted/);
    await expect(ledger.remove(w.owner, 'AutomationStepLog', ['x'])).rejects.toThrow(/append-only/);
    await expect(ledger.remove(w.owner, 'Contact', ['x'])).rejects.toThrow(/not a ledger object/);
  });
});
