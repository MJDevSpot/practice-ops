import { automation, marketing, OpsError, records, type Ctx } from '../../../../services';

/** What the campaign screens do, with the caller's context passed in (tests call these directly). */
type Row = Record<string, unknown>;

/** "1,234.56" or "$1234.56" to whole cents. Anything else, or a negative amount, is refused. */
export function dollarsToCents(text: string): number {
  const t = String(text ?? '').trim().replace(/^\$/, '').replace(/,/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(t)) throw new OpsError('VALIDATION', `"${text}" is not an amount in dollars.`, 'Type a number such as 1500 or 1234.56.');
  const [d, c = ''] = t.split('.');
  return Number(d) * 100 + Number(c.padEnd(2, '0'));
}

export interface CampaignInput { name: string; goal?: string; budgetDollars?: string; startDate?: string; endDate?: string }

/** Creates a campaign. The budget is typed in dollars and stored in cents. */
export async function createCampaignDollars(ctx: Ctx, input: CampaignInput): Promise<Row> {
  const blank = (s?: string) => !s || !s.trim();
  if (input.startDate && input.endDate && input.endDate < input.startDate) throw new OpsError('VALIDATION', 'The end date is before the start date.', 'Pick an end date on or after the start.');
  return marketing.campaigns.createCampaign(ctx, {
    name: input.name,
    ...(blank(input.goal) ? {} : { goal: input.goal!.trim() }),
    ...(blank(input.budgetDollars) ? {} : { budget: dollarsToCents(input.budgetDollars!) }),
    ...(blank(input.startDate) ? {} : { startDate: input.startDate }),
    ...(blank(input.endDate) ? {} : { endDate: input.endDate }),
  });
}

/** What is planned in the month (YYYY-MM): broadcasts by day and active sequences. */
export async function monthCalendarFor(ctx: Ctx, month: string): Promise<Row[]> {
  if (!/^\d{4}-\d{2}$/.test(month)) throw new OpsError('VALIDATION', 'That month is not valid.', 'Use a month like 2026-11.');
  const [y, m] = month.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return marketing.campaigns.campaignCalendar(ctx, { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` });
}

export interface EditInput { campaignId: string; name: string; status: string; startDate: string; endDate: string; budgetDollars: string; goalMetric: string; goalTarget: string }

/** Saves the Edit dialog. Blank dates, budget and goal clear them; the budget is typed in dollars and stored in cents. */
export async function updateCampaignDollars(ctx: Ctx, input: EditInput): Promise<Row> {
  const blank = (s: string) => !s || !s.trim();
  const target = blank(input.goalTarget) ? null : Number(input.goalTarget.trim().replace(/,/g, ''));
  if (target !== null && !Number.isSafeInteger(target)) throw new OpsError('VALIDATION', `"${input.goalTarget}" is not a whole number.`, 'Type a goal target such as 25.');
  return marketing.campaigns.updateCampaign(ctx, {
    campaignId: input.campaignId,
    name: input.name,
    status: input.status as 'Planned',
    startDate: blank(input.startDate) ? null : input.startDate,
    endDate: blank(input.endDate) ? null : input.endDate,
    budget: blank(input.budgetDollars) ? null : dollarsToCents(input.budgetDollars),
    goalMetric: blank(input.goalMetric) ? null : input.goalMetric,
    goalTarget: blank(input.goalMetric) ? null : target,
  });
}

export const MEMBER_PAGE = 25;

/** One page of members with counts by status. */
export async function membersFor(ctx: Ctx, input: { campaignId: string; status?: string; cursor?: string }) {
  return marketing.campaigns.campaignMembers(ctx, { campaignId: input.campaignId, limit: MEMBER_PAGE, ...(input.status ? { status: input.status } : {}), ...(input.cursor ? { cursor: input.cursor } : {}) });
}

/** People whose name or email contains the text (up to 10), for choosing who to add. */
export async function findPeopleFor(ctx: Ctx, text: string): Promise<{ id: string; name: string; email: string }[]> {
  const t = String(text ?? '').trim().slice(0, 100);
  if (t.length < 2) return [];
  const found = await Promise.all(['Name', 'Email'].map((field) =>
    records.query(ctx, 'Contact', { fields: ['Name', 'Email'], where: [{ field, op: 'contains', value: t }], orderBy: [{ field: 'Name' }], limit: 10 }).catch(() => ({ records: [] as Row[] }))));
  const seen = new Map<string, { id: string; name: string; email: string }>();
  for (const r of found.flatMap((f) => f.records)) if (!seen.has(String(r.Id))) seen.set(String(r.Id), { id: String(r.Id), name: String(r.Name ?? ''), email: String(r.Email ?? '') });
  return [...seen.values()].slice(0, 10);
}

/** Adds one person by hand. Sends nothing and gives no consent. */
export async function addMemberFor(ctx: Ctx, campaignId: string, contactId: string): Promise<{ added: number; already: number }> {
  return marketing.memberships.addToCampaign(ctx, { campaignId, contactIds: [contactId] });
}

export async function removeMemberFor(ctx: Ctx, campaignId: string, contactId: string): Promise<{ removed: true }> {
  await marketing.memberships.removeFromCampaign(ctx, { campaignId, contactId });
  return { removed: true };
}

// ── B.1 (#40): assets on the campaign page, add from a list or segment ─────────────────────────────────

export type AssetType = 'Email' | 'Broadcast' | 'Automation' | 'Form' | 'TrackedLink' | 'Sequence';
export const ASSET_TYPES: AssetType[] = ['Email', 'Broadcast', 'Automation', 'Form', 'TrackedLink', 'Sequence'];

/** Where an asset of each type is opened. Tracked links have no page of their own; they live on the Website screen. */
export function assetHref(type: AssetType, id: string): string {
  return type === 'Email' ? `/marketing/emails/${id}` : type === 'Broadcast' ? `/marketing/broadcasts/${id}` : type === 'Automation' ? `/marketing/journeys/${id}`
    : type === 'Form' ? `/marketing/forms/${id}` : type === 'Sequence' ? `/marketing/sequences/${id}` : '/marketing/website';
}

/** Everything tied to the campaign, by type. */
export async function assetsFor(ctx: Ctx, campaignId: string) {
  return marketing.campaigns.campaignAssets(ctx, campaignId);
}

/** Assets of one type that could be tied to this campaign (not already in it), by name, up to 200. Ones in another campaign say which. */
export async function pickableFor(ctx: Ctx, campaignId: string, type: AssetType): Promise<{ id: string; name: string; note: string }[]> {
  if (!ASSET_TYPES.includes(type)) throw new OpsError('VALIDATION', `"${String(type)}" cannot be tied to a campaign.`);
  const where: { field: string; op?: string; value: unknown }[] = [];
  if (type === 'Email') where.push({ field: 'IsTemplate', value: false });
  if (type === 'Automation') where.push({ field: 'Kind', value: 'Journey' });
  if (type === 'Sequence') where.push({ field: 'Kind', value: 'Sales' });
  if (type === 'Broadcast') where.push({ field: 'Status', op: 'in', value: ['Draft', 'Scheduled', 'Paused', 'Cancelled'] });
  if (type === 'Email' || type === 'Form' || type === 'Automation' || type === 'Sequence') where.push({ field: 'Status', op: 'ne', value: 'Archived' });
  const found = await records.query(ctx, type, { fields: ['Name', 'CampaignId'], where: where as never, orderBy: [{ field: 'Name' }], limit: 200 });
  const others = [...new Set(found.records.map((r) => r.CampaignId).filter((c): c is string => typeof c === 'string' && !!c && c !== campaignId))];
  const names = new Map<string, string>();
  if (others.length) {
    const cs = await records.query(ctx, 'Campaign', { fields: ['Name'], where: [{ field: 'Id', op: 'in', value: others }], limit: 200 }).catch(() => ({ records: [] as Row[] }));
    for (const c of cs.records) names.set(String(c.Id), String(c.Name));
  }
  return found.records.filter((r) => r.CampaignId !== campaignId).map((r) => ({
    id: String(r.Id), name: String(r.Name ?? ''), note: typeof r.CampaignId === 'string' && r.CampaignId ? `now in ${names.get(r.CampaignId) ?? 'another campaign'}` : '',
  }));
}

/** Ties an asset to the campaign, or unties it (campaignId null). */
export async function attachFor(ctx: Ctx, input: { campaignId: string | null; type: AssetType; id: string }): Promise<Row> {
  return marketing.campaigns.attachAsset(ctx, input);
}

export interface NewAssetInput { campaignId: string; type: Exclude<AssetType, 'Broadcast'>; name: string; url?: string; emailKind?: 'Designed' | 'Plain' }

/**
 * Creates an asset already tied to the campaign and says where to finish it. Each is created by its own service with
 * its own permission check, then tied; a journey starts with a manual trigger, as on the Journeys screen.
 */
export async function newAssetFor(ctx: Ctx, input: NewAssetInput): Promise<{ id: string; href: string }> {
  const name = String(input.name ?? '').trim();
  if (!name) throw new OpsError('VALIDATION', 'Give it a name.', 'Type a short name so you can find it later.');
  await records.get(ctx, 'Campaign', input.campaignId);
  let id: string;
  if (input.type === 'TrackedLink') {
    id = String((await marketing.links.createTrackedLink(ctx, { name, kind: 'Link', targetUrl: String(input.url ?? '').trim(), campaignId: input.campaignId })).Id);
    return { id, href: assetHref('TrackedLink', id) };
  }
  if (input.type === 'Email') id = String((await marketing.content.createEmail(ctx, { name, kind: input.emailKind === 'Designed' ? 'Designed' : 'Plain', class: 'Marketing' })).Id);
  else if (input.type === 'Form') id = String((await marketing.forms.createForm(ctx, { name })).Id);
  else if (input.type === 'Sequence') id = String((await marketing.sequences.createSequence(ctx, { name, kind: 'Sales' })).Id);
  else if (input.type === 'Automation') id = String((await automation.versions.createAutomation(ctx, { name, kind: 'Journey', subjectType: 'Contact', triggers: [{ id: 't1', kind: 'manual' }] })).Id);
  else throw new OpsError('VALIDATION', `"${String(input.type)}" cannot be created here.`);
  await marketing.campaigns.attachAsset(ctx, { campaignId: input.campaignId, type: input.type, id });
  return { id, href: assetHref(input.type, id) };
}

/** Lists and segments to add people from, by name. */
export async function audiencesFor(ctx: Ctx): Promise<{ lists: { id: string; name: string }[]; segments: { id: string; name: string }[] }> {
  const opt = (r: Row) => ({ id: String(r.Id), name: String(r.Name ?? '') });
  const [lists, segments] = await Promise.all([
    records.query(ctx, 'List', { fields: ['Name'], orderBy: [{ field: 'Name' }], limit: 200 }).catch(() => ({ records: [] as Row[] })),
    records.query(ctx, 'Segment', { fields: ['Name'], orderBy: [{ field: 'Name' }], limit: 200 }).catch(() => ({ records: [] as Row[] })),
  ]);
  return { lists: lists.records.map(opt), segments: segments.records.map(opt) };
}

/** Adds everyone now in a list or a segment (at most 2,000; more is refused, never cut short). Sends nothing and gives no consent. */
export async function addAudienceFor(ctx: Ctx, campaignId: string, from: { listId?: string; segmentId?: string }): Promise<{ added: number; already: number }> {
  if (!from.listId === !from.segmentId) throw new OpsError('VALIDATION', 'Pick one list or one segment.');
  return marketing.memberships.addToCampaign(ctx, { campaignId, ...(from.listId ? { listId: from.listId } : { segmentId: from.segmentId }) });
}
