import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { rows, type Db, type Row } from '../db/client';
import { dryRun as inRollback, need, withTx, type Ctx } from '../platform/context';
import { invalid, OpsError } from '../platform/errors';
import { newId } from '../platform/ids';
import * as rec from '../platform/records';
import { linkActivity } from './activity';
import { findDuplicates, parseCsv, resolveImportKey } from './data';
import { normalizeDomain } from './hooks';
import type { ActivityTarget } from './objects';

/**
 * One-time Twenty import (package 1.11R) from Twenty's "Export View" CSV files. Never run against real data in
 * Phase 1. Cells are data, never instructions.
 */

export interface TwentyTarget { personId?: string; companyId?: string; opportunityId?: string }
/** `createdBy` is `Created by / Name`; "System" marks Twenty's sample data. */
export interface TwentyCompany { id: string; name: string; domain?: string | null; createdBy?: string | null }
export interface TwentyPerson {
  id: string; firstName?: string | null; lastName?: string | null; email?: string | null; phoneNumber?: string | null; phoneCallingCode?: string | null;
  jobTitle?: string | null; companyId?: string | null; linkedinUrl?: string | null; createdBy?: string | null;
}
/** `amount` is whole dollars as text; `closeDate` an ISO UTC datetime; `stage` comes from opportunity-stages.csv. */
export interface TwentyOpportunity {
  id: string; name: string; amount?: string | null; currency?: string | null; closeDate?: string | null; stage?: string | null;
  companyId?: string | null; pointOfContactId?: string | null; createdBy?: string | null;
}
/** `body` is the Markdown body; `createdAt` the Creation date. */
export interface TwentyNote { id: string; title?: string | null; body?: string | null; createdAt?: string | null; createdBy?: string | null; targets: TwentyTarget[] }
export interface TwentyTask {
  id: string; title?: string | null; body?: string | null; status?: string | null; dueDate?: string | null; createdAt?: string | null;
  createdBy?: string | null; targets: TwentyTarget[];
}
export interface TwentySource {
  companies(): AsyncIterable<TwentyCompany>; people(): AsyncIterable<TwentyPerson>; opportunities(): AsyncIterable<TwentyOpportunity>;
  notes(): AsyncIterable<TwentyNote>; tasks(): AsyncIterable<TwentyTask>;
}
type ObjectKey = 'companies' | 'people' | 'opportunities' | 'notes' | 'tasks';
type Counts = { source: number; created: number; updated: number; matchedExisting: number; skipped: number; errors: { id: string; message: string }[] };
export interface ReconciliationReport {
  dryRun: boolean;
  objects: Record<ObjectKey, Counts>;
  /** References to records that are not in the export or did not import. A deal or contact with one is skipped; a note or
   * task keeps its other targets and is skipped only when none resolves. */
  unresolved: { object: string; id: string; reference: string }[];
  /** Rows skipped as Twenty sample data: created by System, or every target is such a row. */
  system: { object: string; id: string; reason: 'System row' | 'Only System targets' }[];
  /** Twenty opportunity ids created in a Lost stage with LostReason "Other" (Twenty has no lost reason). */
  lostReasonDefaulted: string[];
  /** Twenty person ids with no Last Name, imported with First Name as LastName. */
  lastNameFromFirst: string[];
  /** Values cut to the field's limit. `length` is the original length. */
  truncated: { object: string; id: string; field: string; length: number }[];
}

/** Twenty's opportunity stages onto the seeded Sales pipeline. */
export const DEFAULT_STAGE_MAP: Readonly<Record<string, string>> = Object.freeze({
  Qualified: 'Qualification', Discovery: 'Discovery', Proposal: 'Proposal', Resolution: 'Negotiation', Won: 'Won', Lost: 'Lost',
});
export const DEFAULT_PIPELINE = 'Sales';
const LONG_TEXT_MAX = 20000; // records.ts: the LongText limit
const TEXT_MAX = 500;
const ZONE = 'America/Chicago';

// ── Reading the export ────────────────────────────────────────────────────────────────────────────

const FILES = {
  companies: 'company.csv', people: 'person.csv', opportunities: 'opportunity.csv', stages: 'opportunity-stages.csv',
  notes: 'note.csv', noteTargets: 'note-targets.csv', tasks: 'task.csv', taskTargets: 'task-targets.csv',
} as const;
/** The eight file names an export may contain. */
export const TWENTY_FILE_NAMES: readonly string[] = Object.freeze(Object.values(FILES));

type Cells = (header: string) => string | undefined;

/** File name -> CSV text. */
export type TwentyFiles = Record<string, string>;

/** The rows of one export file as header-name lookups. A missing file has no rows; a file without an Id column is refused. */
function readTable(files: TwentyFiles, file: string): Cells[] {
  const raw = files[file];
  if (raw == null) return [];
  const [head, ...body] = parseCsv(raw);
  if (!head) return [];
  const at = new Map(head.map((h, i) => [h.trim(), i]));
  if (!at.has('Id')) throw invalid(`${file} has no Id column.`, 'Export the view again from Twenty with its Id column.');
  return body
    .filter((r) => r.some((v) => v.trim() !== ''))
    .map((r) => (h: string) => { const i = at.get(h); return i == null ? undefined : r[i]; });
}

const TARGET_KINDS: Record<string, keyof TwentyTarget> = { company: 'companyId', person: 'personId', opportunity: 'opportunityId' };

/** Id -> targets, from a targets file ("company:<id>;person:<id>;opportunity:<id>"). */
function readTargets(files: TwentyFiles, file: string): Map<string, TwentyTarget[]> {
  const out = new Map<string, TwentyTarget[]>();
  for (const r of readTable(files, file)) {
    const id = r('Id')?.trim();
    if (!id) continue;
    const list = out.get(id) ?? [];
    for (const part of (r('Targets') ?? '').split(';')) {
      const s = part.trim();
      if (!s) continue;
      const i = s.indexOf(':');
      const kind = i > 0 ? TARGET_KINDS[s.slice(0, i).trim().toLowerCase()] : undefined;
      const ref = i > 0 ? s.slice(i + 1).trim() : '';
      if (!kind || !ref) throw invalid(`${file}: the target "${s}" of ${id} is not company:, person: or opportunity: followed by an id.`, 'Check the targets file.');
      list.push({ [kind]: ref });
    }
    out.set(id, list);
  }
  return out;
}

/** Twenty's CSV export as text, by file name (names and headers in docs: phase1-twenty-export-spec). A missing file has no records. */
export function textSource(files: TwentyFiles): TwentySource {
  const id = (r: Cells) => r('Id')?.trim() ?? '';
  return {
    async *companies() {
      for (const r of readTable(files, FILES.companies)) {
        yield { id: id(r), name: r('Name') ?? '', domain: r('Domain Name / Link URL'), createdBy: r('Created by / Name') };
      }
    },
    async *people() {
      for (const r of readTable(files, FILES.people)) {
        yield {
          id: id(r), firstName: r('Name / First Name'), lastName: r('Name / Last Name'), email: r('Emails / Primary Email'),
          phoneNumber: r('Phones / Primary Phone Number'), phoneCallingCode: r('Phones / Primary Phone Calling Code'), jobTitle: r('Job Title'),
          companyId: r('Company Id'), linkedinUrl: r('Linkedin / Link URL'), createdBy: r('Created by / Name'),
        };
      }
    },
    async *opportunities() {
      const stages = new Map((readTable(files, FILES.stages)).map((r) => [id(r), r('Stage')?.trim()]));
      for (const r of readTable(files, FILES.opportunities)) {
        yield {
          id: id(r), name: r('Name') ?? '', amount: r('Amount / Amount'), currency: r('Amount / Currency'), closeDate: r('Close date'),
          stage: stages.get(id(r)), companyId: r('Company Id'), pointOfContactId: r('Point of Contact Id'), createdBy: r('Created by / Name'),
        };
      }
    },
    async *notes() {
      const targets = readTargets(files, FILES.noteTargets);
      for (const r of readTable(files, FILES.notes)) {
        yield { id: id(r), title: r('Title'), body: r('Body / Markdown'), createdAt: r('Creation date'), createdBy: r('Created by / Name'), targets: targets.get(id(r)) ?? [] };
      }
    },
    async *tasks() {
      const targets = readTargets(files, FILES.taskTargets);
      for (const r of readTable(files, FILES.tasks)) {
        yield {
          id: id(r), title: r('Title'), body: r('Body / Markdown'), status: r('Status'), dueDate: r('Due Date'), createdAt: r('Creation date'),
          createdBy: r('Created by / Name'), targets: targets.get(id(r)) ?? [],
        };
      }
    },
  };
}

/** Reads Twenty's CSV export in `dir`: the files that exist, handed to `textSource`. A missing file has no records. */
export function fileSource(dir: string): TwentySource {
  let loaded: Promise<TwentyFiles> | undefined;
  const files = () => loaded ??= (async () => {
    const out: TwentyFiles = {};
    for (const name of TWENTY_FILE_NAMES) {
      try {
        out[name] = await readFile(join(dir, name), 'utf8');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
    }
    return out;
  })();
  const via = async function* <T>(pick: (s: TwentySource) => AsyncIterable<T>) { yield* pick(textSource(await files())); };
  return {
    companies: () => via((s) => s.companies()), people: () => via((s) => s.people()), opportunities: () => via((s) => s.opportunities()),
    notes: () => via((s) => s.notes()), tasks: () => via((s) => s.tasks()),
  };
}

// ── Value rules ───────────────────────────────────────────────────────────────────────────────────

const sys = { system: true } as const;
const keyOf = (id: string) => `twenty:${id}`;
const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const clean = (o: Row): Row => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
/** A person's first and last name compared loosely: lower case, punctuation dropped, spaces collapsed. */
const nameKey = (first: unknown, last: unknown): string =>
  [first, last].map((x) => (typeof x === 'string' ? x : '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/g, ' ').trim()).join('|');
const isSystem = (createdBy: unknown) => text(createdBy) === 'System';

const chicago = new Intl.DateTimeFormat('en-CA', { timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
/** The calendar date in America/Chicago of an ISO datetime (a bare date stays as it is). */
function chicagoDate(v: unknown, label: string): string | undefined {
  const s = text(v);
  if (!s) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const t = Date.parse(s);
  if (Number.isNaN(t)) throw invalid(`${label} "${s}" is not a date.`, 'Twenty exports ISO dates; check the file.');
  return chicago.format(new Date(t));
}

/** Whole dollars as text -> cents. USD or no currency only. */
function cents(amount: unknown, currency: unknown): number | undefined {
  const a = text(amount);
  const cur = text(currency)?.toUpperCase();
  if (a && cur && cur !== 'USD') throw invalid(`The amount is in ${cur}; only USD amounts can be imported.`, 'Convert the amount in Twenty first.');
  if (!a) return undefined;
  const n = Number(a.replace(/[$,\s]/g, ''));
  if (!Number.isFinite(n)) throw invalid(`The amount "${a}" is not a number.`, 'Fix the amount in Twenty.');
  return Math.round(n * 100);
}

function phone(p: TwentyPerson): string | undefined {
  const number = text(p.phoneNumber);
  if (!number) return undefined;
  const code = text(p.phoneCallingCode);
  return code ? `${code} ${number}` : number;
}

/** A link URL as an http(s) address; Twenty stores some without a scheme. */
function url(v: unknown): string | undefined {
  const s = text(v);
  if (!s) return undefined;
  return /^https?:\/\//i.test(s) ? s : `https://${s.replace(/^\/+/, '')}`;
}

type Note = { field: string; length: number };
/** Cuts `v` to `max` characters and notes the cut. */
function cap(v: string | undefined, max: number, field: string, notes: Note[]): string | undefined {
  if (v == null || v.length <= max) return v;
  notes.push({ field, length: v.length });
  return v.slice(0, max).trimEnd();
}

/** Runs fn in a savepoint, so a row that fails leaves the rest of the import's transaction usable. */
const savepoint = <T>(ctx: Ctx, fn: (sp: Ctx) => Promise<T>): Promise<T> =>
  ctx.db.transaction((sp) => fn({ ...ctx, db: sp as unknown as Db, inTx: true }));

type Outcome = {
  kind: 'created' | 'updated' | 'matched' | 'skipped'; unresolved?: string[]; systemOnly?: boolean;
  lastNameFromFirst?: boolean; lostReasonDefaulted?: boolean; truncated?: Note[];
};

/**
 * Imports companies, people, opportunities, notes and tasks from `source` into `pipeline` (default "Sales") with
 * `stageMap` laid over DEFAULT_STAGE_MAP. Rows are matched by ImportKey (`twenty:<id>`, following merges), then by
 * exact email or domain; a rerun updates and never duplicates. A deal found by ImportKey keeps its stage, pipeline and
 * forecast category: Twenty sets the stage only when it creates the deal. System rows are skipped. Row failures (an
 * unmapped stage, a stage's required fields, no account or contact) are reported, never bypassed; the one sanctioned
 * default is LostReason "Other" on a Lost deal. A dry run executes everything and rolls back, so it reports exactly
 * what apply would. Apply is one transaction.
 */
export async function importTwenty(ctx: Ctx, input: { source: TwentySource; stageMap?: Record<string, string>; pipeline?: string; dryRun: boolean }): Promise<ReconciliationReport> {
  need(ctx, 'crm.import');
  if (input.stageMap != null && (typeof input.stageMap !== 'object' || Array.isArray(input.stageMap))) {
    throw invalid('The stage map must map Twenty stage names to stage names.', 'Pass an object such as {"Qualified": "Qualification"}.');
  }
  const stageMap: Record<string, string> = { ...DEFAULT_STAGE_MAP, ...input.stageMap };
  const pipelineName = text(input.pipeline) ?? DEFAULT_PIPELINE;

  const run = async (tx: Ctx): Promise<ReconciliationReport> => {
    const pipeline = await rec.resolve(tx, 'Pipeline', pipelineName);
    const stageRows = await rows<{ id: string; name: string; stage_group: string }>(tx.db, sql`select "id", "name", "stage_group" from "pipeline_stage" where "pipeline_id" = ${pipeline.Id as string} and not "is_deleted"`);
    const stages = new Map(stageRows.map((s) => [s.name, s]));

    const report: ReconciliationReport = {
      dryRun: input.dryRun,
      objects: Object.fromEntries((['companies', 'people', 'opportunities', 'notes', 'tasks'] as const).map((k) =>
        [k, { source: 0, created: 0, updated: 0, matchedExisting: 0, skipped: 0, errors: [] }])) as unknown as ReconciliationReport['objects'],
      unresolved: [], system: [], lostReasonDefaulted: [], lastNameFromFirst: [], truncated: [],
    };
    // Twenty id -> local id, for records this run created, updated or matched (including ones that kept another ImportKey).
    const ids = { Account: new Map<string, string>(), Contact: new Map<string, string>(), Deal: new Map<string, string>() };
    // Twenty ids skipped as System data, so references to them are dropped rather than reported as unresolved.
    const skipped = { Account: new Set<string>(), Contact: new Set<string>(), Deal: new Set<string>() };

    /** The local record for a Twenty id: made or matched in this run, else found by ImportKey (a merged record gives its survivor). */
    const local = async (t: Ctx, object: keyof typeof ids, id: string): Promise<string | null> =>
      ids[object].get(id) ?? ((await resolveImportKey(t, object, keyOf(id)))?.Id as string | undefined) ?? null;

    async function each<T extends { id: string; createdBy?: string | null }>(name: ObjectKey, object: keyof typeof skipped | null, items: AsyncIterable<T>, one: (t: Ctx, item: T) => Promise<Outcome>): Promise<void> {
      const c = report.objects[name];
      let n = 0;
      for await (const item of items) {
        n++;
        c.source++;
        const id = typeof item?.id === 'string' && item.id ? item.id : `(record ${n})`;
        if (id === item?.id && isSystem(item.createdBy)) {
          c.skipped++;
          if (object) skipped[object].add(id);
          report.system.push({ object: name, id, reason: 'System row' });
          continue;
        }
        let out: Outcome;
        try {
          if (id !== item.id) throw invalid('The record has no id.');
          out = await savepoint(tx, (sp) => one(sp, item));
        } catch (e) {
          if (!(e instanceof OpsError)) throw e;
          c.errors.push({ id, message: e.message });
          continue;
        }
        for (const reference of out.unresolved ?? []) report.unresolved.push({ object: name, id, reference });
        if (out.systemOnly) {
          if (object) skipped[object].add(id);
          report.system.push({ object: name, id, reason: 'Only System targets' });
        }
        if (out.lastNameFromFirst) report.lastNameFromFirst.push(id);
        if (out.lostReasonDefaulted) report.lostReasonDefaulted.push(id);
        for (const x of out.truncated ?? []) report.truncated.push({ object: name, id, ...x });
        if (out.kind === 'created') c.created++;
        else if (out.kind === 'updated') c.updated++;
        else if (out.kind === 'matched') c.matchedExisting++;
        else c.skipped++;
      }
    }

    /**
     * Resolves references. A reference to a skipped System row is dropped; one that points at nothing comes back
     * as `label:id`. `systemOnly` is true when there were references and every one was a System row.
     */
    async function refs(t: Ctx, list: { label: string; object: keyof typeof ids; id: string | null | undefined }[]) {
      const found: { label: string; object: keyof typeof ids; id: string }[] = [];
      const missing: string[] = [];
      let wanted = 0;
      for (const r of list) {
        const ref = text(r.id);
        if (!ref) continue;
        wanted++;
        if (skipped[r.object].has(ref)) continue;
        const hit = await local(t, r.object, ref);
        if (hit) found.push({ label: r.label, object: r.object, id: hit });
        else missing.push(`${r.label}:${ref}`);
      }
      const by = (label: string) => found.find((f) => f.label === label)?.id;
      return { found, by, missing, systemOnly: wanted > 0 && !found.length && !missing.length };
    }

    // Companies -> Accounts (Account has no LinkedIn field)
    await each('companies', 'Account', input.source.companies(), async (t, c) => {
      const name = text(c.name);
      if (!name) throw invalid('The company has no name.');
      const values = clean({ Name: name, Domain: normalizeDomain(c.domain) ?? undefined });
      const key = keyOf(c.id);
      const hit = await resolveImportKey(t, 'Account', key);
      if (hit) {
        ids.Account.set(c.id, hit.Id as string);
        if (hit.ImportKey !== key) return { kind: 'matched' }; // merged away: the survivor stands as it is
        await rec.update(t, 'Account', hit.Id as string, values);
        return { kind: 'updated' };
      }
      const [dup] = (await findDuplicates(t, { object: 'Account', values })).filter((d) => d.reason === 'domain');
      if (dup) {
        const existing = await rec.get(t, 'Account', dup.id);
        if (existing.ImportKey == null) await rec.update(t, 'Account', dup.id, { ImportKey: key });
        ids.Account.set(c.id, dup.id);
        return { kind: 'matched' };
      }
      // Account names are unique, so an account with the same name (case and spacing ignored) is the same account.
      // It keeps its own values; only an empty ImportKey and an empty Domain are filled.
      const [same] = await rows<{ id: string }>(t.db, sql`select "id" from "account" where not "is_deleted"
        and lower(regexp_replace(btrim("name"), '\\s+', ' ', 'g')) = ${name.toLowerCase().replace(/\s+/g, ' ')} order by "created_date" limit 1`);
      if (same) {
        const existing = await rec.get(t, 'Account', same.id);
        const fill = clean({ ImportKey: existing.ImportKey == null ? key : undefined, Domain: existing.Domain == null ? values.Domain : undefined });
        if (Object.keys(fill).length) await rec.update(t, 'Account', same.id, fill);
        ids.Account.set(c.id, same.id);
        return { kind: 'matched' };
      }
      ids.Account.set(c.id, (await rec.create(t, 'Account', { ...values, ImportKey: key })).Id as string);
      return { kind: 'created' };
    });

    // People -> Contacts
    await each('people', 'Contact', input.source.people(), async (t, p) => {
      const last = text(p.lastName);
      const first = text(p.firstName);
      if (!last && !first) throw invalid('The person has no name.');
      const r = await refs(t, [{ label: 'companyId', object: 'Account', id: p.companyId }]);
      if (r.missing.length) return { kind: 'skipped', unresolved: r.missing };
      const values = clean({
        FirstName: last ? first : undefined, LastName: last ?? first, Email: text(p.email), Phone: phone(p), Title: text(p.jobTitle),
        LinkedInUrl: url(p.linkedinUrl), AccountId: r.by('companyId'),
      });
      const named = { lastNameFromFirst: !last };
      const key = keyOf(p.id);
      const hit = await resolveImportKey(t, 'Contact', key);
      if (hit) {
        ids.Contact.set(p.id, hit.Id as string);
        if (hit.ImportKey !== key) return { kind: 'matched', ...named };
        await rec.update(t, 'Contact', hit.Id as string, values);
        return { kind: 'updated', ...named };
      }
      const [dup] = (await findDuplicates(t, { object: 'Contact', values })).filter((d) => d.reason === 'email');
      if (dup) {
        const existing = await rec.get(t, 'Contact', dup.id);
        if (existing.ImportKey == null) await rec.update(t, 'Contact', dup.id, { ImportKey: key });
        ids.Contact.set(p.id, dup.id);
        return { kind: 'matched', ...named };
      }
      // Same person already on this account (an earlier entry or a hand-made one): match by name, never across accounts.
      const accountId = values.AccountId as string | undefined;
      if (accountId) {
        const want = nameKey(values.FirstName, values.LastName);
        const o = rec.obj('Contact');
        const kin = await rows<{ id: string; first_name: string | null; last_name: string | null }>(t.db,
          sql`select "id", "first_name", "last_name" from "contact" where ${sql.join([sql`not "is_deleted"`, ...rec.rowScope(t, o), sql`"account_id" = ${accountId}`], sql` and `)} order by "created_date", "id"`);
        const same = kin.find((k) => nameKey(k.first_name, k.last_name) === want);
        if (same) {
          const existing = await rec.get(t, 'Contact', same.id);
          const fill = clean(Object.fromEntries((['Email', 'Phone', 'Title', 'LinkedInUrl'] as const)
            .filter((f) => existing[f] == null || existing[f] === '').map((f) => [f, values[f]])));
          if (existing.ImportKey == null) fill.ImportKey = key;
          if (Object.keys(fill).length) await rec.update(t, 'Contact', same.id, fill);
          ids.Contact.set(p.id, same.id);
          return { kind: 'matched', ...named };
        }
      }
      ids.Contact.set(p.id, (await rec.create(t, 'Contact', { ...values, ImportKey: key })).Id as string);
      return { kind: 'created', ...named };
    });

    // Opportunities -> Deals (stage requirements are enforced by the Deal hook)
    await each('opportunities', 'Deal', input.source.opportunities(), async (t, o) => {
      const r = await refs(t, [
        { label: 'companyId', object: 'Account', id: o.companyId }, { label: 'pointOfContactId', object: 'Contact', id: o.pointOfContactId },
      ]);
      if (r.missing.length) return { kind: 'skipped', unresolved: r.missing };
      if (r.systemOnly) return { kind: 'skipped', systemOnly: true };
      const account = r.by('companyId');
      const contact = r.by('pointOfContactId');
      if (!account && !contact) throw invalid('A deal needs an account or a contact, and this opportunity has neither.', 'Add a company or a point of contact in Twenty.');
      const truncated: Note[] = [];
      const values = clean({
        Name: cap(text(o.name), TEXT_MAX, 'Name', truncated), AccountId: account, PrimaryContactId: contact,
        Amount: cents(o.amount, o.currency), CloseDate: chicagoDate(o.closeDate, 'The close date'),
      });
      const key = keyOf(o.id);
      const hit = await resolveImportKey(t, 'Deal', key);
      if (hit) {
        // Stage, pipeline and forecast category belong to Practice Ops once the deal exists.
        await rec.update(t, 'Deal', hit.Id as string, values);
        ids.Deal.set(o.id, hit.Id as string);
        return { kind: 'updated', truncated };
      }
      const from = text(o.stage);
      if (!from) throw invalid('The opportunity has no stage in opportunity-stages.csv.', 'Add its stage to that file.');
      const stageName = Object.hasOwn(stageMap, from) ? stageMap[from] : undefined;
      if (!stageName) throw invalid(`The stage "${from}" is not in the stage map.`, 'Add it to the stage map file.');
      const stage = stages.get(stageName);
      if (!stage) throw invalid(`The stage map sends "${from}" to "${stageName}", which is not a stage of the pipeline "${pipelineName}".`, 'Fix the stage map file.');
      const lost = stage.stage_group === 'Lost';
      ids.Deal.set(o.id, (await rec.create(t, 'Deal', {
        ...values, PipelineId: pipeline.Id, StageId: stage.id, ...(lost ? { LostReason: 'Other' } : {}), ImportKey: key,
      })).Id as string);
      return { kind: 'created', lostReasonDefaulted: lost, truncated };
    });

    /**
     * Notes and tasks -> Activities with links. Targets that resolve are linked; ones that point at nothing are listed in
     * `unresolved` and dropped. The row is skipped only when no target resolves.
     */
    async function activity(t: Ctx, a: TwentyNote | TwentyTask, type: 'Note' | 'Task'): Promise<Outcome> {
      const wanted = (a.targets ?? []).flatMap((x) => [
        { label: 'person', object: 'Contact' as const, id: x.personId }, { label: 'company', object: 'Account' as const, id: x.companyId },
        { label: 'opportunity', object: 'Deal' as const, id: x.opportunityId },
      ]).filter((r) => text(r.id));
      if (!wanted.length) throw invalid('The record is not linked to a person, company or opportunity.', 'Link it to one in Twenty.');
      const r = await refs(t, wanted);
      if (!r.found.length) return r.missing.length ? { kind: 'skipped', unresolved: r.missing } : { kind: 'skipped', systemOnly: true };
      const links: { type: ActivityTarget; id: string }[] = r.found.map((f) => ({ type: f.object, id: f.id }));

      const truncated: Note[] = [];
      const body = cap(text(a.body?.replace(/\r\n?/g, '\n')), LONG_TEXT_MAX, 'Body', truncated);
      const firstLine = body?.split('\n').map((l) => l.trim()).find(Boolean)?.slice(0, 80);
      const title = cap(text(a.title), TEXT_MAX, 'Name', truncated) ?? firstLine ?? type;
      let when: Row;
      let status: 'Open' | 'Completed' = 'Completed';
      if (type === 'Task') {
        const task = a as TwentyTask;
        status = text(task.status)?.toUpperCase() === 'DONE' ? 'Completed' : 'Open';
        when = { DueDate: chicagoDate(task.dueDate, 'The due date') ?? chicagoDate(task.createdAt, 'The creation date') };
      } else {
        when = { StartAt: text(a.createdAt) };
      }
      const values = clean({ Name: title, Body: body ?? null, Status: status, ...when });
      const key = keyOf(a.id);
      const hit = await resolveImportKey(t, 'Activity', key);
      let id: string;
      if (hit) {
        id = hit.Id as string;
        await rec.update(t, 'Activity', id, values);
      } else {
        need(t, 'crm.manage', 'create activities');
        id = (await rec.create(t, 'Activity', { ...values, Type: type, Source: 'Import', ImportKey: key }, sys)).Id as string;
      }
      await linkActivity(t, { activity: id, links }, sys); // a person also links that person's account
      return { kind: hit ? 'updated' : 'created', truncated, unresolved: r.missing };
    }
    await each('notes', null, input.source.notes(), (t, n) => activity(t, n, 'Note'));
    await each('tasks', null, input.source.tasks(), (t, n) => activity(t, n, 'Task'));
    if (!input.dryRun) {
      // Counts only: no file contents, ids or names.
      const o = rec.obj('Deal');
      const n = (k: ObjectKey) => ({ source: report.objects[k].source, created: report.objects[k].created, updated: report.objects[k].updated, matchedExisting: report.objects[k].matchedExisting, skipped: report.objects[k].skipped, errors: report.objects[k].errors.length });
      await rec.audit(tx, 'Import', o, newId('imp', tx.now.getTime()), 'Twenty import', null, {
        companies: n('companies'), people: n('people'), opportunities: n('opportunities'), notes: n('notes'), tasks: n('tasks'),
        unresolved: report.unresolved.length, system: report.system.length, lostReasonDefaulted: report.lostReasonDefaulted.length,
        lastNameFromFirst: report.lastNameFromFirst.length, truncated: report.truncated.length,
      });
    }
    return report;
  };
  return input.dryRun ? inRollback(ctx, run) : withTx(ctx, run);
}
