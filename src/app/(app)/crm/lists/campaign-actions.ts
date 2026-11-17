'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { marketing, OpsError, records, type Ctx } from '@/services';

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };

async function run<T>(fn: (ctx: Ctx) => Promise<T>): Promise<Result<T>> {
  try {
    const data = await fn(await screenCtx());
    return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { code: e.code, message: e.message, hint: e.hint } };
    console.error('[crm-lists-campaign]', e);
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nobody was added.', hint: 'Try again.' } };
  }
}

/** Planned and active campaigns, by name, for the bulk "Add to campaign" picker (#40). */
export async function openCampaignsAction() {
  return run(async (c) => (await records.query(c, 'Campaign', {
    fields: ['Name', 'Status'], where: [{ field: 'Status', op: 'in', value: ['Planned', 'Active'] }], orderBy: [{ field: 'Name' }], limit: 200,
  })).records.map((r) => ({ id: String(r.Id), name: String(r.Name ?? '') })));
}

/** Adds the ticked contacts to a campaign as Targeted members (at most 2,000). Sends nothing and gives no consent. */
export async function addSelectedToCampaignAction(campaignId: string, contactIds: string[]) {
  return run(async (c) => {
    const r = await marketing.memberships.addToCampaign(c, { campaignId, contactIds });
    revalidatePath('/marketing/campaigns', 'layout');
    return r;
  });
}
