/** Static lists, CSV list import, snapshots (package 2.4). */
import { sql } from 'drizzle-orm';
import { rows, type Db, type Row } from '../db/client';
import { parseCsv } from '../crm/data';
import { dryRun, need, withTx, type Ctx } from '../platform/context';
import { invalid } from '../platform/errors';
import * as ledger from '../platform/ledger';
import { OBJECTS } from '../platform/objects';
import { audit, create, get, update } from '../platform/records';
import { refreshSegment } from './segments';

const LIST_SOURCES = ['Manual', 'Import', 'Snapshot', 'Agent', 'Form'] as const;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_IMPORT_ROWS = 50_000;
const tbl = (name: string) => sql.raw(`"${OBJECTS[name]!.table}"`);
const inList = (ids: string[]) => sql.join(ids.map((id) => sql`${id}`), sql`, `);
const chunks = <T>(xs: T[], size = 500): T[][] => Array.from({ length: Math.ceil(xs.length / size) }, (_, i) => xs.slice(i * size, i * size + size));

/** The list as the caller can see it; refuses Snapshot lists for membership changes. */
async function staticList(ctx: Ctx, listId: string): Promise<Row> {
  const list = await get(ctx, 'List', listId);
  if (list.Kind !== 'Static') throw invalid(`"${list.Name}" is a snapshot list; its members are frozen.`, 'Add contacts to a static list instead.');
  return list;
}

async function liveCount(ctx: Ctx, listId: string): Promise<number> {
  const [r] = await rows<{ n: number }>(ctx.db, sql`select count(*)::int as n from ${tbl('ListMember')} where "list_id" = ${listId} and "removed_at" is null`);
  return r!.n;
}

/** Writes MemberCount (system update: audited on the list when it changes). */
async function syncCount(ctx: Ctx, listId: string): Promise<void> {
  await update(ctx, 'List', listId, { MemberCount: await liveCount(ctx, listId) }, { system: true });
}

/** Adds live contacts to a list without permission checks; re-adding a removed member clears RemovedAt. */
async function addMembers(ctx: Ctx, listId: string, contactIds: string[], source: string): Promise<{ added: number; already: number }> {
  const ids = [...new Set(contactIds)];
  if (ids.length === 0) return { added: 0, already: 0 };
  const live = new Set<string>();
  const current = new Set<string>();
  for (const part of chunks(ids)) {
    for (const r of await rows<{ id: string }>(ctx.db, sql`select "id" from ${tbl('Contact')} where not "is_deleted" and "id" in (${inList(part)})`)) live.add(r.id);
    for (const r of await rows<{ contact_id: string }>(ctx.db, sql`select "contact_id" from ${tbl('ListMember')}
      where "list_id" = ${listId} and "removed_at" is null and "contact_id" in (${inList(part)})`)) current.add(r.contact_id);
  }
  const missing = ids.filter((id) => !live.has(id));
  if (missing.length) throw invalid(`${missing.length} of these contacts do not exist or were deleted.`, 'Check the contact Ids.', { missing: missing.slice(0, 20) });
  const toAdd = ids.filter((id) => !current.has(id));
  const at = ctx.now.toISOString();
  await ledger.upsert(ctx, 'ListMember', toAdd.map((id) => ({ ListId: listId, ContactId: id, AddedAt: at, RemovedAt: null, Source: source })),
    ['ListId', 'ContactId'], ['AddedAt', 'RemovedAt', 'Source']);
  return { added: toAdd.length, already: ids.length - toAdd.length };
}

/** Adds contacts to a static list (marketing.edit). Re-adding a removed member makes it live again. Keeps MemberCount. */
export async function addToList(ctx: Ctx, listId: string, contactIds: string[], source?: string): Promise<{ added: number; already: number }> {
  need(ctx, 'marketing.edit', 'change lists');
  const src = source ?? 'Manual';
  if (!LIST_SOURCES.includes(src as never)) throw invalid(`"${src}" is not a list member source.`, `Use one of ${LIST_SOURCES.join(', ')}.`);
  return withTx(ctx, async (tx) => {
    const list = await staticList(tx, listId);
    const res = await addMembers(tx, list.Id, contactIds, src);
    if (res.added) await syncCount(tx, list.Id);
    return res;
  });
}

/** Removes contacts from a static list (marketing.edit): sets RemovedAt on live members. Keeps MemberCount. */
export async function removeFromList(ctx: Ctx, listId: string, contactIds: string[]): Promise<{ removed: number }> {
  need(ctx, 'marketing.edit', 'change lists');
  return withTx(ctx, async (tx) => {
    const list = await staticList(tx, listId);
    const ids = [...new Set(contactIds)];
    let removed = 0;
    for (const part of chunks(ids)) {
      const hit = await rows<{ id: string }>(tx.db, sql`select "id" from ${tbl('ListMember')}
        where "list_id" = ${list.Id} and "removed_at" is null and "contact_id" in (${inList(part)})`);
      removed += await ledger.update(tx, 'ListMember', hit.map((r) => r.id), { RemovedAt: tx.now.toISOString() });
    }
    if (removed) await syncCount(tx, list.Id);
    return { removed };
  });
}

const norm = (h: string) => h.trim().toLowerCase().replace(/[\s_-]+/g, '');

/**
 * Human (marketing.import). Header row with Email (required), FirstName, LastName, Company (optional). Matches live contacts
 * by lower-cased email, creates the rest (LastName defaults to the address when blank; Company links an existing account
 * with that exact name), adds every matched or created contact to the list and records an Import OptIn ConsentEvent with
 * the wording given (required unless dryRun). Addresses repeated in the file count once. dryRun changes nothing.
 * Consent precedence (advisor ruling, rule 3): an address whose latest all-scope event, or latest event for any subscription
 * type, is OptOut gets no Import OptIn. It is still matched or created and added to the list (the gate blocks the send),
 * counted in `optedOut` and listed in `skipped` with its row. The import does not fail.
 */
export async function importListCsv(ctx: Ctx, input: { listId: string; csv: string; dryRun?: boolean; consentWording?: string }): Promise<{ matched: number; created: number; duplicates: number; optedOut: number; errors: { row: number; message: string }[]; skipped: { row: number; message: string }[] }> {
  need(ctx, 'marketing.import', 'import contact lists');
  const wording = input.consentWording?.trim() ?? '';
  if (!input.dryRun && !wording) {
    throw invalid('An import needs the consent wording these people agreed to.', 'Pass consentWording with the exact words shown when they opted in.');
  }
  const table = parseCsv(input.csv);
  const header = (table[0] ?? []).map(norm);
  const at = (name: string) => header.indexOf(name);
  const ix = { email: at('email'), first: at('firstname'), last: at('lastname'), company: at('company') };
  if (ix.email < 0) throw invalid('The CSV needs a header row with an Email column.', 'Optional columns: FirstName, LastName, Company.');
  if (table.length - 1 > MAX_IMPORT_ROWS) throw invalid(`The CSV has more than ${MAX_IMPORT_ROWS} rows.`, 'Split the file and import each part.');

  const errors: { row: number; message: string }[] = [];
  const people = new Map<string, { row: number; first: string; last: string; company: string }>();
  let duplicates = 0;
  table.slice(1).forEach((cells, i) => {
    const row = i + 2;
    if (cells.every((c) => !c.trim())) return;
    const cell = (k: number) => (k >= 0 ? (cells[k] ?? '').trim() : '');
    const email = cell(ix.email).toLowerCase();
    if (!email) { errors.push({ row, message: 'Email is blank.' }); return; }
    if (!EMAIL.test(email) || email.length > 254) { errors.push({ row, message: 'Email is not a valid address.' }); return; }
    if (people.has(email)) { duplicates++; return; }
    people.set(email, { row, first: cell(ix.first), last: cell(ix.last), company: cell(ix.company) });
  });

  const run = async (tx: Ctx) => {
    const list = await staticList(tx, input.listId);
    const emails = [...people.keys()];
    const found = new Map<string, string>();
    for (const part of chunks(emails)) {
      const hit = await rows<{ id: string; e: string }>(tx.db, sql`select distinct on (lower("email")) "id", lower("email") as e from ${tbl('Contact')}
        where not "is_deleted" and lower("email") in (${inList(part)}) order by lower("email"), "created_date", "id"`);
      for (const r of hit) found.set(r.e, r.id);
    }
    const accounts = new Map<string, string | null>();
    const accountFor = async (name: string): Promise<string | null> => {
      if (!name) return null;
      const key = name.toLowerCase();
      if (!accounts.has(key)) {
        const hit = await rows<{ id: string }>(tx.db, sql`select "id" from ${tbl('Account')} where not "is_deleted" and lower("name") = ${key} limit 2`);
        accounts.set(key, hit.length === 1 ? hit[0]!.id : null);
      }
      return accounts.get(key)!;
    };
    let created = 0;
    const ids = new Map<string, string>();
    for (const [email, p] of people) {
      const existing = found.get(email);
      if (existing) { ids.set(email, existing); continue; }
      try {
        const accountId = await accountFor(p.company);
        // A savepoint per row, so one refused contact does not abort the whole import transaction.
        const c = await tx.db.transaction((t) => create({ ...tx, db: t as unknown as Db, inTx: true }, 'Contact', {
          Email: email, FirstName: p.first || null, LastName: p.last || email, AccountId: accountId,
        }, { system: true }));
        ids.set(email, c.Id);
        created++;
      } catch (e) {
        if (!(e instanceof Error && 'code' in e && (e as { code: string }).code === 'VALIDATION')) throw e;
        errors.push({ row: p.row, message: e.message });
      }
    }
    const contactIds = [...ids.values()];
    await addMembers(tx, list.Id, contactIds, 'Import');
    if (contactIds.length) await syncCount(tx, list.Id);
    const out = await optedOutAddresses(tx, [...ids.keys()]);
    const skipped = [...ids.keys()].filter((e) => out.has(e))
      .map((e) => ({ row: people.get(e)!.row, message: `${e} opted out of ${out.get(e)}; added to the list, but no Import opt-in was recorded.` }))
      .sort((a, b) => a.row - b.row);
    const when = tx.now.toISOString();
    const consenting = [...ids].filter(([email]) => !out.has(email));
    if (wording && consenting.length) {
      await ledger.append(tx, 'ConsentEvent', consenting.map(([email, id]) => ({
        ContactId: id, EmailAddress: email, Action: 'OptIn', Source: 'Import', Wording: wording, ActorId: tx.actor.userId, OccurredAt: when,
      })));
    }
    const result = { matched: ids.size - created, created, duplicates, optedOut: skipped.length, errors: errors.sort((a, b) => a.row - b.row), skipped };
    await audit(tx, 'Import', OBJECTS.List!, list.Id, list.Name, null,
      { Matched: result.matched, Created: created, Duplicates: duplicates, OptedOut: skipped.length, Errors: errors.length });
    return result;
  };
  return input.dryRun ? dryRun(ctx, run) : withTx(ctx, run);
}

/**
 * Addresses (lower-cased) whose latest ConsentEvent for some scope (all marketing, or one subscription type) is OptOut,
 * mapped to a plain description of that scope. One query over consent_event.
 */
async function optedOutAddresses(ctx: Ctx, emails: string[]): Promise<Map<string, string>> {
  if (emails.length === 0) return new Map();
  const found = await rows<{ e: string; type_name: string | null; scoped: boolean }>(ctx.db, sql`
    select l.e, st."name" as type_name, l.subscription_type_id is not null as scoped from (
      select distinct on (lower("email_address"), coalesce("subscription_type_id", '')) lower("email_address") as e, "subscription_type_id", "action"
      from ${tbl('ConsentEvent')}
      where lower("email_address") in (select jsonb_array_elements_text(${JSON.stringify(emails)}::jsonb))
      order by lower("email_address"), coalesce("subscription_type_id", ''), "occurred_at" desc, "created_date" desc, "id" desc
    ) l left join ${tbl('SubscriptionType')} st on st."id" = l.subscription_type_id
    where l."action" = 'OptOut' order by l.e, scoped`);
  const out = new Map<string, string>();
  for (const r of found) if (!out.has(r.e)) out.set(r.e, r.scoped ? `"${r.type_name ?? 'a subscription type'}"` : 'all marketing email');
  return out;
}

/** Refreshes the segment, then freezes its live members into a new Snapshot list (marketing.edit). Returns the list. */
export async function snapshotSegment(ctx: Ctx, input: { segmentId: string; name: string }): Promise<Row> {
  need(ctx, 'marketing.edit', 'snapshot segments');
  return withTx(ctx, async (tx) => {
    const seg = await get(tx, 'Segment', input.segmentId);
    await refreshSegment(tx, seg.Id);
    const list = await create(tx, 'List', { Name: input.name, Kind: 'Snapshot', SourceSegmentId: seg.Id, Description: `Members of ${seg.Name} at ${tx.now.toISOString()}.` });
    const members = await rows<{ contact_id: string }>(tx.db, sql`select sm."contact_id" from ${tbl('SegmentMember')} sm
      join ${tbl('Contact')} c on c."id" = sm."contact_id" and not c."is_deleted"
      where sm."segment_id" = ${seg.Id} and sm."exited_at" is null order by sm."contact_id"`);
    await addMembers(tx, list.Id, members.map((m) => m.contact_id), 'Snapshot');
    await syncCount(tx, list.Id);
    return get(tx, 'List', list.Id);
  });
}
