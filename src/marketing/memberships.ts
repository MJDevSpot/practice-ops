/**
 * What one contact belongs to on the marketing side: static lists (call lists included), segments, sequences and
 * campaigns, plus the two single-contact actions the contact page offers. Reads go through the record service as the
 * caller, so nothing here shows more than the Audiences, Sequences and Campaigns screens do.
 */
import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { need, withTx, type Ctx } from '../platform/context';
import { invalid, notFound } from '../platform/errors';
import * as ledger from '../platform/ledger';
import { OBJECTS } from '../platform/objects';
import { audit, get, query, rowScope } from '../platform/records';
import { noteCampaignActivity } from './campaigns';

export interface ContactMemberships {
  lists: { id: string; name: string; purpose: string; kind: string; addedAt: string | null }[];
  segments: { id: string; name: string; enteredAt: string | null }[];
  sequences: { enrollmentId: string; id: string; name: string; kind: string; status: string; stepNumber: number | null; exitReason: string | null; enrolledAt: string | null }[];
  campaigns: { id: string; name: string; status: string; campaignStatus: string | null }[];
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : v instanceof Date ? v.toISOString() : null);

async function named(ctx: Ctx, object: string, ids: unknown[], fields: string[]): Promise<Map<string, Row>> {
  const want = [...new Set(ids.filter((i): i is string => typeof i === 'string' && i !== ''))];
  const out = new Map<string, Row>();
  if (!want.length) return out;
  const r = await query(ctx, object, { fields, where: [{ field: 'Id', op: 'in', value: want }], limit: 500 }).catch(() => ({ records: [] as Row[] }));
  for (const row of r.records) out.set(row.Id as string, row);
  return out;
}

/** Everything the contact is in now, and the sequences they have been through. Needs marketing.view. */
export async function contactMemberships(ctx: Ctx, contactId: string): Promise<ContactMemberships> {
  need(ctx, 'marketing.view', 'see lists, sequences and campaigns');
  await get(ctx, 'Contact', contactId);
  const mine = [{ field: 'ContactId', value: contactId }];
  const [lm, sm, en, cm] = await Promise.all([
    query(ctx, 'ListMember', { where: [...mine, { field: 'RemovedAt', op: 'isNull' }], limit: 500 }),
    query(ctx, 'SegmentMember', { where: [...mine, { field: 'ExitedAt', op: 'isNull' }], limit: 500 }),
    query(ctx, 'Enrollment', { where: mine, orderBy: [{ field: 'EnrolledAt', dir: 'desc' }], limit: 100 }),
    query(ctx, 'CampaignMember', { where: mine, limit: 500 }),
  ]);
  const [lists, segments, sequences, campaigns] = await Promise.all([
    named(ctx, 'List', lm.records.map((r) => r.ListId), ['Name', 'Kind', 'Purpose']),
    named(ctx, 'Segment', sm.records.map((r) => r.SegmentId), ['Name']),
    named(ctx, 'Sequence', en.records.map((r) => r.SequenceId), ['Name', 'Kind', 'Status']),
    named(ctx, 'Campaign', cm.records.map((r) => r.CampaignId), ['Name', 'Status']),
  ]);
  const byName = <T extends { name: string }>(xs: T[]) => xs.sort((a, b) => a.name.localeCompare(b.name));
  return {
    lists: byName(lm.records.flatMap((r) => {
      const l = lists.get(r.ListId as string);
      return l ? [{ id: l.Id as string, name: String(l.Name), purpose: String(l.Purpose ?? 'Marketing'), kind: String(l.Kind), addedAt: str(r.AddedAt) }] : [];
    })),
    segments: byName(sm.records.flatMap((r) => {
      const s = segments.get(r.SegmentId as string);
      return s ? [{ id: s.Id as string, name: String(s.Name), enteredAt: str(r.EnteredAt) }] : [];
    })),
    sequences: en.records.flatMap((r) => {
      const s = sequences.get(r.SequenceId as string);
      return s ? [{
        enrollmentId: r.Id as string, id: s.Id as string, name: String(s.Name), kind: String(r.Kind), status: String(r.Status),
        stepNumber: r.StepNumber == null ? null : Number(r.StepNumber), exitReason: str(r.ExitReason), enrolledAt: str(r.EnrolledAt),
      }] : [];
    }),
    campaigns: byName(cm.records.flatMap((r) => {
      const c = campaigns.get(r.CampaignId as string);
      return c ? [{ id: c.Id as string, name: String(c.Name), status: String(r.Status), campaignStatus: str(c.Status) }] : [];
    })),
  };
}

/** The most people one add may name (Ruling R4: refused with a plain message, never cut short). */
const ADD_LIMIT = 2000;

/** Current members of a list or segment the caller can see, as contact ids the caller can see (at most `cap` + 1 read). */
async function audienceIds(ctx: Ctx, kind: 'List' | 'Segment', id: string, cap: number): Promise<string[]> {
  await get(ctx, kind, id);
  const co = OBJECTS.Contact!;
  const scope = [sql`not "is_deleted"`, ...rowScope(ctx, co)];
  const inner = kind === 'List'
    ? sql`select "contact_id" from "list_member" where "list_id" = ${id} and "removed_at" is null`
    : sql`select "contact_id" from "segment_member" where "segment_id" = ${id} and "exited_at" is null`;
  const found = await rows<{ id: string }>(ctx.db, sql`select "id" from ${sql.raw(`"${co.table}"`)}
    where ${sql.join(scope, sql` and `)} and "id" in (${inner}) order by "id" limit ${cap + 1}`);
  return found.map((r) => r.id);
}

/**
 * Adds contacts to a campaign (marketing.edit): by id, and the current members of a list and of a segment, together
 * counted once. New members are Targeted with Source Manual. Someone already in the campaign, at any status and from
 * any source, is left exactly as they are and counted in `already`. More than 2,000 people in one add is refused with a
 * plain message and nobody is added (Ruling R4: never cut short). Adding is not consent and sends nothing.
 */
export async function addToCampaign(ctx: Ctx, input: { campaignId: string; contactIds?: string[]; listId?: string; segmentId?: string }): Promise<{ added: number; already: number }> {
  need(ctx, 'marketing.edit', 'add people to campaigns');
  const tooMany = (n: number) => invalid(`That is ${n.toLocaleString('en-US')}${n > ADD_LIMIT + 1 ? '' : ' or more'} people; one add takes at most ${ADD_LIMIT.toLocaleString('en-US')}.`,
    'Add them in smaller groups, for example a smaller list or a narrower segment.');
  const given = [...new Set(input.contactIds ?? [])];
  if (given.length > ADD_LIMIT) throw tooMany(given.length);
  const campaign = await get(ctx, 'Campaign', input.campaignId);
  if (campaign.Status === 'Completed' || campaign.Status === 'Cancelled') throw invalid(`"${campaign.Name}" is ${String(campaign.Status).toLowerCase()}; nobody can be added to it.`, 'Pick a planned or active campaign.');
  const ids = new Set(given);
  for (const [kind, id] of [['List', input.listId], ['Segment', input.segmentId]] as const) {
    if (!id) continue;
    const found = await audienceIds(ctx, kind, id, ADD_LIMIT);
    if (found.length > ADD_LIMIT) throw tooMany(found.length);
    for (const c of found) ids.add(c);
    if (ids.size > ADD_LIMIT) throw tooMany(ids.size);
  }
  for (const id of given) await get(ctx, 'Contact', id);
  const all = [...ids];
  const added = await noteCampaignActivity(ctx, { campaignId: campaign.Id as string, contactIds: all, status: 'Targeted', source: 'Manual' });
  return { added, already: all.length - added };
}

/**
 * Takes someone out of a campaign (marketing.edit). Only a member added by hand (Source Manual) whose status is still Targeted can be removed; one who
 * came from a send, a form, a journey or an import, or whose row predates the Source column, is refused, because their
 * history is real. Writes one audit event on the campaign.
 */
export async function removeFromCampaign(ctx: Ctx, input: { campaignId: string; contactId: string }): Promise<void> {
  need(ctx, 'marketing.edit', 'remove people from campaigns');
  const campaign = await get(ctx, 'Campaign', input.campaignId);
  await withTx(ctx, async (tx) => {
    const [m] = await rows<{ id: string; source: string | null; status: string }>(tx.db, sql`select "id", "source", "status" from "campaign_member" where "campaign_id" = ${campaign.Id} and "contact_id" = ${input.contactId} for update`);
    if (!m) throw notFound('CampaignMember', input.contactId);
    if (m.source !== 'Manual') throw invalid('Only people you added by hand can be removed from a campaign.', 'This person is here because of something that happened (a send, a form, a journey or an import), so their record stays.');
    if (m.status !== 'Targeted') throw invalid(`This person is already ${m.status.toLowerCase()} in the campaign, so they cannot be removed.`, 'Removing them would erase history that reports and attribution use. Only someone you added by hand who has had no activity can be removed.');
    await ledger.remove(tx, 'CampaignMember', [m.id]);
    await audit(tx, 'RemoveMember', OBJECTS.Campaign!, campaign.Id as string, campaign.Name as string, null, { ContactId: input.contactId });
  });
}
