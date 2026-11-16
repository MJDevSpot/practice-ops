import { marketing, OpsError, records, type Ctx } from '../../../../services';
import type { SegmentRule } from '../../../../marketing/types';

/**
 * What the audience screens do, with the caller's context passed in. Kept apart from the 'use server' file so tests can call it
 * with a world() context. Every function goes through the marketing service or the record verbs, which check permissions again.
 */

type Row = Record<string, unknown>;
export const PAGE_SIZE = 25;

/** Creates a static list. */
export async function createList(ctx: Ctx, input: { name: string; description?: string }): Promise<Row> {
  const name = (input.name ?? '').trim();
  if (!name) throw new OpsError('VALIDATION', 'A list needs a name.', 'Give the list a name and try again.');
  return records.create(ctx, 'List', { Name: name, Kind: 'Static', ...(input.description?.trim() ? { Description: input.description.trim() } : {}) });
}

/** One page of a list's live members (name and email as the caller may see them), newest first. */
export async function listMembersFor(ctx: Ctx, listId: string, page: number): Promise<{ rows: { ContactId: string; Name: string; Email: string; AddedAt: string }[]; hasMore: boolean }> {
  const p = Math.max(1, Math.trunc(page) || 1);
  await records.get(ctx, 'List', listId);
  const found = await records.query(ctx, 'ListMember', {
    fields: ['ContactId', 'AddedAt'], where: [{ field: 'ListId', value: listId }, { field: 'RemovedAt', op: 'isNull' }],
    orderBy: [{ field: 'AddedAt', dir: 'desc' }], limit: PAGE_SIZE, cursor: p > 1 ? Buffer.from(String((p - 1) * PAGE_SIZE)).toString('base64url') : undefined,
  });
  const ids = found.records.map((r) => String(r.ContactId));
  const contacts = ids.length ? await records.query(ctx, 'Contact', { fields: ['Name', 'Email'], where: [{ field: 'Id', op: 'in', value: ids }], limit: PAGE_SIZE }) : { records: [] as Row[] };
  const byId = new Map(contacts.records.map((c) => [String(c.Id), c]));
  return {
    rows: found.records.map((r) => ({
      ContactId: String(r.ContactId), Name: String(byId.get(String(r.ContactId))?.Name ?? 'Hidden contact'),
      Email: String(byId.get(String(r.ContactId))?.Email ?? ''), AddedAt: String(r.AddedAt ?? ''),
    })),
    hasMore: !!found.nextCursor,
  };
}

/** Contacts whose name or email contains the text (up to 10), for adding to a list. */
export async function searchContactsFor(ctx: Ctx, text: string): Promise<{ id: string; name: string; email: string }[]> {
  const q = (text ?? '').trim();
  if (q.length < 2) return [];
  const [byName, byEmail] = await Promise.all(['Name', 'Email'].map((field) =>
    records.query(ctx, 'Contact', { fields: ['Name', 'Email'], where: [{ field, op: 'contains', value: q }], orderBy: [{ field: 'Name' }], limit: 10 })));
  const seen = new Map<string, Row>();
  for (const r of [...byName!.records, ...byEmail!.records]) if (!seen.has(String(r.Id))) seen.set(String(r.Id), r);
  return [...seen.values()].slice(0, 10).map((r) => ({ id: String(r.Id), name: String(r.Name ?? ''), email: String(r.Email ?? '') }));
}

export const addContactsFor = (ctx: Ctx, listId: string, contactIds: string[]) => marketing.lists.addToList(ctx, listId, contactIds, 'Manual');
export const removeContactsFor = (ctx: Ctx, listId: string, contactIds: string[]) => marketing.lists.removeFromList(ctx, listId, contactIds);

/** Step one of a CSV import: reports what would happen and changes nothing. */
export const importDryRun = (ctx: Ctx, input: { listId: string; csv: string }) => marketing.lists.importListCsv(ctx, { listId: input.listId, csv: input.csv, dryRun: true });

/** Step two: imports for real. Needs marketing.import and the wording these people agreed to (it is recorded as their opt-in). */
export async function importConfirm(ctx: Ctx, input: { listId: string; csv: string; consentWording: string }) {
  return marketing.lists.importListCsv(ctx, { listId: input.listId, csv: input.csv, dryRun: false, consentWording: input.consentWording });
}

/** Freezes a segment's current members into a new Snapshot list. */
export const snapshotFor = (ctx: Ctx, segmentId: string, name: string): Promise<Row> => marketing.lists.snapshotSegment(ctx, { segmentId, name: (name ?? '').trim() });

/** Rules are checked first so an error always names the node ("all[1].any[0].op"). */
export function checkRules(rules: unknown): SegmentRule {
  return marketing.segments.validateRules(rules);
}

/** How many contacts the rules match now, with a small sample. */
export async function previewRules(ctx: Ctx, rules: unknown): Promise<{ count: number; sample: Row[] }> {
  return marketing.segments.previewSegment(ctx, { rules: checkRules(rules), sample: 10 });
}

/** Saves a segment: a new one, or the one with `id`. Invalid rules are refused with the path of the bad node. */
export async function saveSegment(ctx: Ctx, input: { id?: string; name: string; description?: string; refreshMinutes?: number; rules: unknown }): Promise<Row> {
  const name = (input.name ?? '').trim();
  if (!name) throw new OpsError('VALIDATION', 'A segment needs a name.', 'Give the segment a name and try again.');
  const rules = checkRules(input.rules);
  const data: Row = { Name: name, Rules: rules, Description: input.description?.trim() || null };
  if (input.refreshMinutes !== undefined) data.RefreshMinutes = input.refreshMinutes;
  return input.id ? records.update(ctx, 'Segment', input.id, data) : records.create(ctx, 'Segment', data);
}

export const refreshFor = (ctx: Ctx, segmentId: string) => marketing.segments.refreshSegment(ctx, segmentId);

export interface BuilderField { name: string; label: string; kind: string; options?: string[] }

/** Fields the rule builder offers: Contact fields, then Account fields as Account.<name>, then custom fields, all as the caller may see them. */
export async function builderFields(ctx: Ctx): Promise<BuilderField[]> {
  const SKIP = new Set(['Id', 'CreatedById', 'LastModifiedById', 'SystemModstamp', 'IsDeleted', 'DeletedDate', 'Custom', 'ImportKey']);
  const SKIP_KINDS = new Set(['Json', 'IdList']);
  const out: BuilderField[] = [];
  for (const object of ['Contact', 'Account'] as const) {
    const d = await records.describeObject(ctx, object);
    const prefix = object === 'Account' ? 'Account.' : '';
    const tag = object === 'Account' ? 'Account: ' : '';
    for (const f of d.fields) {
      if (SKIP.has(f.name) || SKIP_KINDS.has(f.type)) continue;
      out.push({ name: prefix + f.name, label: `${tag}${f.label ?? f.name}`, kind: f.type, options: f.picklistValues ? [...f.picklistValues] : undefined });
    }
    for (const c of (d.customFields ?? []) as { apiName?: string; label?: string; kind?: string; options?: string[] | null }[]) {
      if (c.apiName) out.push({ name: `${prefix}Custom.${c.apiName}`, label: `${tag}${c.label ?? c.apiName}`, kind: c.kind ?? 'Text', options: c.options ?? undefined });
    }
  }
  return out;
}
