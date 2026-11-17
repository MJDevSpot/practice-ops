'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { OpsError, type Ctx } from '@/services';
import {
  addAudienceFor, addMemberFor, attachFor, audiencesFor, createCampaignDollars, findPeopleFor, membersFor, monthCalendarFor, newAssetFor, pickableFor, removeMemberFor,
  updateCampaignDollars, type AssetType, type CampaignInput, type EditInput, type NewAssetInput,
} from './ops';

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };

async function run<T>(fn: (ctx: Ctx) => Promise<T>): Promise<Result<T>> {
  try {
    const data = await fn(await screenCtx());
    revalidatePath('/marketing/campaigns', 'layout');
    return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { code: e.code, message: e.message, hint: e.hint } };
    console.error('[marketing-campaigns]', e);
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}

export async function createCampaignAction(input: CampaignInput) {
  return run((c) => createCampaignDollars(c, input));
}
export async function calendarAction(month: string) {
  return run((c) => monthCalendarFor(c, month));
}
export async function updateCampaignAction(input: EditInput) {
  return run((c) => updateCampaignDollars(c, input));
}
export async function membersAction(input: { campaignId: string; status?: string; cursor?: string }) {
  return run((c) => membersFor(c, input));
}
export async function findPeopleAction(text: string) {
  return run((c) => findPeopleFor(c, text));
}
export async function addMemberAction(campaignId: string, contactId: string) {
  return run((c) => addMemberFor(c, campaignId, contactId));
}
export async function removeMemberAction(campaignId: string, contactId: string) {
  return run((c) => removeMemberFor(c, campaignId, contactId));
}
export async function pickableAction(campaignId: string, type: AssetType) {
  return run((c) => pickableFor(c, campaignId, type));
}
export async function attachAction(input: { campaignId: string | null; type: AssetType; id: string }) {
  return run((c) => attachFor(c, input));
}
export async function newAssetAction(input: NewAssetInput) {
  return run((c) => newAssetFor(c, input));
}
export async function audiencesAction() {
  return run((c) => audiencesFor(c));
}
export async function addAudienceAction(campaignId: string, from: { listId?: string; segmentId?: string }) {
  return run((c) => addAudienceFor(c, campaignId, from));
}
