/** Signals in: insert, match to triggers, date scan (package 3.8). The only automation module marketing may import. */
import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import type { EventMatch } from '../marketing/p3-types';
import { withTx, type Ctx } from '../platform/context';
import { col } from '../platform/fields';
import { register, schedule } from '../platform/jobs';
import * as ledger from '../platform/ledger';
import { OBJECTS } from '../platform/objects';
import { registerWriteListener } from '../platform/records';
import { activatorCtx, currentRun, inList, loadAutomations, startRuns, tickAutomations, type Candidate } from './engine';
import type { Signal, TriggerSpec } from './types';

export const SIGNALS_JOB = 'auto.signals';
export const TICK_JOB = 'auto.tick';
export const DATES_JOB = 'auto.dates';
/** Signals at a depth above this are Ignored (loop guard). */
export const MAX_DEPTH = 3;
const PAYLOAD_MAX = 2048;
const DAY = 24 * 60 * 60_000;
const iso = (d: Date) => d.toISOString();

// ── Payload capping: visitor-supplied values are copied capped, never interpreted ───────────────────────

function capValue(v: unknown, depth: number, strMax: number): unknown {
  if (v == null || typeof v === 'number' || typeof v === 'boolean') return v ?? null;
  if (typeof v === 'string') return v.length > strMax ? v.slice(0, strMax) : v;
  if (depth >= 3) return null;
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => capValue(x, depth + 1, strMax));
  if (typeof v === 'object') {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).slice(0, 30).map(([k, x]) => [k.slice(0, 64), capValue(x, depth + 1, strMax)]));
  }
  return String(v).slice(0, strMax);
}

/** A JSON copy of the payload of at most 2 KB. */
export function capPayload(p: Record<string, unknown>): Record<string, unknown> {
  for (const strMax of [512, 128, 32]) {
    const out = capValue(p ?? {}, 0, strMax) as Record<string, unknown>;
    if (JSON.stringify(out).length <= PAYLOAD_MAX) return out;
  }
  const flat = Object.fromEntries(Object.entries(p ?? {}).filter(([, v]) => typeof v !== 'object').slice(0, 20)
    .map(([k, v]) => [k.slice(0, 32), typeof v === 'string' ? v.slice(0, 32) : v]));
  return JSON.stringify(flat).length <= PAYLOAD_MAX ? flat : { truncated: true };
}

// ── Emit ───────────────────────────────────────────────────────────────────────────────────────────

function signalRow(s: Signal, nowIso: string): Row {
  const scope = currentRun();
  const causedBy = s.causedByRunId ?? scope?.runId ?? null;
  const depth = s.depth ?? (scope ? scope.depth + 1 : 0);
  const ignored = depth > MAX_DEPTH;
  return { Kind: s.kind, SubjectType: s.subjectType, SubjectId: s.subjectId, ContactId: s.contactId ?? (s.subjectType === 'Contact' ? s.subjectId : null),
    Payload: capPayload(s.payload), CausedByRunId: causedBy, Depth: depth, Status: ignored ? 'Ignored' : 'Pending',
    OccurredAt: iso(s.at), ProcessedAt: ignored ? nowIso : null, DedupeKey: String(s.dedupeKey).slice(0, 300) };
}

/** Inserts the signal only (no matching in the caller's transaction; pass the transaction ctx); idempotent on dedupeKey. */
export async function emitSignal(ctx: Ctx, signal: Signal): Promise<void> {
  await ledger.upsert(ctx, 'AutomationSignal', [signalRow(signal, iso(ctx.now))], ['DedupeKey'], []);
}

// ── Write listener: record.created and record.changed (cheap: one small read, at most one insert) ────────

const RECORD_OBJECTS = new Set(['Contact', 'Account', 'Deal']);
const canon = (v: unknown) => JSON.stringify(v ?? null);

registerWriteListener(async (ctx, e) => {
  const isLink = e.object === 'ActivityLink' && e.action === 'Create';
  if (!isLink && !(RECORD_OBJECTS.has(e.object) && (e.action === 'Create' || e.action === 'Update'))) return;
  const object = isLink ? 'Activity' : e.object;
  const watched = await rows<{ kind: string; field: string | null }>(ctx.db, sql`select distinct t->>'kind' as "kind", t->>'field' as "field"
    from "automation" a, jsonb_array_elements(a."triggers") t
    where a."status" = 'Active' and not a."is_deleted" and t->>'object' = ${object} and t->>'kind' in ('record.created', 'record.changed')`);
  if (!watched.length) return;
  const a = e.after;
  if (!a) return;
  if (isLink) {
    if (!watched.some((w) => w.kind === 'record.created')) return;
    const type = a.TargetType as string;
    if (!RECORD_OBJECTS.has(type)) return;
    await emitSignal(ctx, { kind: 'record.created', subjectType: type as Signal['subjectType'], subjectId: a.TargetId as string,
      contactId: type === 'Contact' ? (a.TargetId as string) : undefined, payload: { object: 'Activity', id: a.ActivityId },
      dedupeKey: `rc:Activity:${String(a.ActivityId)}:${String(a.TargetId)}`, at: ctx.now });
    return;
  }
  const subjectType = e.object as Signal['subjectType'];
  const contactId = e.object === 'Contact' ? e.id : e.object === 'Deal' ? ((a.PrimaryContactId as string | null) ?? undefined) : undefined;
  if (e.action === 'Create') {
    if (!watched.some((w) => w.kind === 'record.created')) return;
    await emitSignal(ctx, { kind: 'record.created', subjectType, subjectId: e.id, contactId, payload: { object: e.object, id: e.id },
      dedupeKey: `rc:${e.object}:${e.id}`, at: ctx.now });
    return;
  }
  const o = OBJECTS[e.object]!;
  const changes: Record<string, unknown> = {};
  for (const w of watched) {
    if (w.kind !== 'record.changed' || !w.field || !o.fields[w.field] || changes[w.field]) continue;
    if (canon(e.before?.[w.field]) === canon(a[w.field])) continue;
    const fd = o.fields[w.field]!;
    // Hidden and secret values never go into the payload; the change itself still counts.
    changes[w.field] = fd.secret || fd.readPerm ? { hidden: true } : { from: e.before?.[w.field] ?? null, to: a[w.field] ?? null };
  }
  if (!Object.keys(changes).length) return;
  await emitSignal(ctx, { kind: 'record.changed', subjectType, subjectId: e.id, contactId, payload: { object: e.object, id: e.id, changes },
    dedupeKey: `rch:${e.object}:${e.id}:${String(a.SystemModstamp ?? iso(ctx.now))}`, at: ctx.now });
});

// ── Matching ───────────────────────────────────────────────────────────────────────────────────────

/** True when an event payload matches the EventMatch (TextReply `contains` is case-insensitive). Bot events never match. */
export function matchEvent(m: EventMatch | undefined, p: Record<string, unknown>): boolean {
  if (!m || !m.type || p.isBot === true || p.type !== m.type) return false;
  if (m.name && p.name !== m.name) return false;
  if (m.pathPrefix && !String(p.path ?? '').startsWith(m.pathPrefix)) return false;
  if (m.formId && p.formId !== m.formId) return false;
  if (m.linkId && p.linkId !== m.linkId) return false;
  if (m.emailId && p.emailId !== m.emailId) return false;
  // TextReply only: a case-insensitive substring of the (capped) reply body. Visitor text is compared, never interpreted.
  if (m.contains !== undefined && m.contains !== '') {
    if (p.type !== 'TextReply' || typeof m.contains !== 'string' || typeof p.body !== 'string') return false;
    if (!p.body.toLowerCase().includes(m.contains.toLowerCase())) return false;
  }
  return true;
}

function triggerMatches(t: TriggerSpec, s: Row, automationId: string): boolean {
  const p = (s.payload ?? {}) as Record<string, unknown>;
  if (t.kind !== s.kind) return false;
  switch (t.kind) {
    case 'record.created': return !!t.object && p.object === t.object;
    case 'record.changed': {
      if (!t.object || !t.field || p.object !== t.object) return false;
      const ch = (p.changes as Record<string, { from?: unknown; to?: unknown; hidden?: boolean }> | undefined)?.[t.field];
      if (!ch) return false;
      if (t.from !== undefined && (ch.hidden || canon(ch.from) !== canon(t.from))) return false;
      if (t.to !== undefined && (ch.hidden || canon(ch.to) !== canon(t.to))) return false;
      return true;
    }
    case 'segment.entered': case 'segment.exited': return !!t.segmentId && p.segmentId === t.segmentId;
    case 'form.submitted': return !!t.formId && p.formId === t.formId;
    case 'event.received': return matchEvent(t.match, p);
    case 'date.reached': return p.automationId === automationId && p.triggerId === t.id;
    default: return false;
  }
}

/** Email opens, clicks and replies from the Phase 2 MessageEvent ledger become event.received signals (once each). */
async function pullMessageEvents(ctx: Ctx, now: Date): Promise<void> {
  const found = await rows<Row>(ctx.db, sql`select e."id", e."contact_id", e."type", e."occurred_at", e."send_id", s."email_id"
    from "message_event" e left join "send" s on s."id" = e."send_id"
    where e."type" in ('Opened', 'Clicked', 'Replied') and e."contact_id" is not null
      and not coalesce(e."is_bot", false) and not coalesce(e."is_machine_open", false)
      and e."occurred_at" > ${iso(new Date(now.getTime() - 2 * DAY))}::timestamptz and e."occurred_at" <= ${iso(now)}::timestamptz
      and not exists (select 1 from "automation_signal" g where g."dedupe_key" = 'mev:' || e."id")
    order by e."occurred_at", e."id" limit 1000`);
  if (!found.length) return;
  const type: Record<string, string> = { Opened: 'EmailOpen', Clicked: 'EmailClick', Replied: 'EmailReply' };
  await ledger.upsert({ ...ctx, now }, 'AutomationSignal', found.map((e) => signalRow({ kind: 'event.received', subjectType: 'Contact', subjectId: e.contact_id,
    contactId: e.contact_id, payload: { type: type[e.type as string], emailId: e.email_id ?? null, sendId: e.send_id, source: 'Email' },
    dedupeKey: `mev:${String(e.id)}`, at: new Date(e.occurred_at as string) }, iso(now))), ['DedupeKey'], []);
}

/** Matches Pending signals to Active automations' triggers, starting and waking runs (job auto.signals). */
export async function matchSignals(ctx: Ctx, opts?: { now?: Date; limit?: number }): Promise<{ started: number; woken: number; ignored: number }> {
  const now = opts?.now ?? ctx.now;
  const tctx: Ctx = { ...ctx, now };
  const limit = Math.max(1, Math.min(opts?.limit ?? 500, 5000));
  await pullMessageEvents(tctx, now);
  return withTx(tctx, async (tx) => {
    const sigs = await rows<Row>(tx.db, sql`select * from "automation_signal" where "status" = 'Pending'
      order by "occurred_at", "id" limit ${limit} for update skip locked`);
    const out = { started: 0, woken: 0, ignored: 0 };
    if (!sigs.length) return out;
    const matched = new Set<string>();
    const autos = await loadAutomations(tx.db, { activeOnly: true });
    const causes = [...new Set(sigs.map((s) => s.caused_by_run_id as string | null).filter((x): x is string => !!x))];
    const causeAuto = new Map(causes.length ? (await rows<{ id: string; automation_id: string }>(tx.db, sql`select "id", "automation_id" from "automation_run"
      where "id" in ${inList(causes)}`)).map((r) => [r.id, r.automation_id]) : []);

    // Wake runs waiting for an event.
    const evs = sigs.filter((s) => s.kind === 'event.received' && s.contact_id && Number(s.depth ?? 0) <= MAX_DEPTH);
    if (evs.length) {
      const waiting = await rows<Row>(tx.db, sql`select r."id", r."contact_id", r."wait_for", r."automation_id" from "automation_run" r
        join "automation" a on a."id" = r."automation_id"
        where r."status" = 'Waiting' and r."wait_for" is not null and a."status" = 'Active' and r."contact_id" in ${inList(evs.map((s) => s.contact_id as string))}
        for update of r skip locked`);
      for (const r of waiting) {
        const wf = r.wait_for as Row;
        const hit = evs.find((s) => s.contact_id === r.contact_id && causeAuto.get(s.caused_by_run_id as string) !== r.automation_id
          && matchEvent(wf.match as EventMatch, (s.payload ?? {}) as Record<string, unknown>));
        if (!hit) continue;
        await ledger.update(tx, 'AutomationRun', [r.id as string], { Status: 'Active', WakeAt: iso(now), WaitFor: { ...wf, matched: true, signalId: hit.id } });
        matched.add(hit.id as string);
        out.woken++;
      }
    }

    // Start runs.
    for (const a of autos) {
      const cands: Candidate[] = [];
      for (const s of sigs) {
        if (Number(s.depth ?? 0) > MAX_DEPTH || s.subject_type !== a.subject_type) continue;
        if (s.caused_by_run_id && causeAuto.get(s.caused_by_run_id as string) === a.id) continue; // a run never restarts its own automation
        const t = ((a.triggers ?? []) as TriggerSpec[]).find((x) => triggerMatches(x, s, a.id as string));
        if (!t) continue;
        matched.add(s.id as string);
        cands.push({ subjectId: s.subject_id as string, contactId: (s.contact_id as string | null) ?? (a.subject_type === 'Contact' ? s.subject_id : null),
          triggerId: t.id, signalId: s.id as string });
      }
      if (!cands.length) continue;
      const res = await startRuns(tx, a, cands, now, await activatorCtx(tx, a, now));
      out.started += res.entered.length;
      if (res.entered.length) {
        await tx.db.execute(sql`update "automation" set "active" = (select count(*)::int from "automation_run" r where r."automation_id" = ${a.id}
          and r."status" in ('Active', 'Waiting')) where "id" = ${a.id}`);
      }
    }

    const m = sigs.filter((s) => matched.has(s.id as string)).map((s) => s.id as string);
    const ig = sigs.filter((s) => !matched.has(s.id as string)).map((s) => s.id as string);
    if (m.length) await ledger.update(tx, 'AutomationSignal', m, { Status: 'Matched', ProcessedAt: iso(now) });
    if (ig.length) await ledger.update(tx, 'AutomationSignal', ig, { Status: 'Ignored', ProcessedAt: iso(now) });
    out.ignored = ig.length;
    return out;
  });
}

// ── Date scan ──────────────────────────────────────────────────────────────────────────────────────

function localParts(d: Date, tz: string): { date: string; minute: number } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit',
    minute: '2-digit', hourCycle: 'h23' }).formatToParts(d).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minute: Number(parts.hour) * 60 + Number(parts.minute) };
}

/** Emits date.reached signals for records whose date field plus offset falls today (job auto.dates). */
export async function scanDates(ctx: Ctx, now?: Date): Promise<{ emitted: number }> {
  const at = now ?? ctx.now;
  const [s] = await rows<{ tz: string | null }>(ctx.db, sql`select "default_time_zone" as "tz" from "marketing_settings" where "name" = 'default' and not "is_deleted" limit 1`);
  let tz = s?.tz || 'America/Chicago';
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { tz = 'America/Chicago'; }
  const local = localParts(at, tz);
  const autos = await rows<Row>(ctx.db, sql`select "id", "subject_type", "triggers" from "automation" where "status" = 'Active' and not "is_deleted"
    and "triggers" @> '[{"kind": "date.reached"}]'::jsonb order by "id"`);
  let emitted = 0;
  for (const a of autos) {
    const o = OBJECTS[a.subject_type as string];
    if (!o) continue;
    for (const t of (a.triggers ?? []) as TriggerSpec[]) {
      if (t.kind !== 'date.reached' || !t.date) continue;
      const fd = o.fields[t.date.field];
      if (!fd || (fd.kind !== 'Date' && fd.kind !== 'DateTime') || fd.secret) continue;
      if (local.minute < Number(t.date.atMinute ?? 0)) continue;
      const target = new Date(Date.parse(`${local.date}T00:00:00Z`) - Number(t.date.offsetDays ?? 0) * DAY).toISOString().slice(0, 10);
      const c = sql.raw(`"${col(t.date.field)}"`);
      const day = fd.kind === 'Date' ? sql`${c}` : sql`(${c} at time zone ${tz})::date`;
      const contact = o.name === 'Contact' ? sql`"id"` : o.name === 'Deal' ? sql`"primary_contact_id"` : sql`null::text`;
      const found = await rows<{ id: string; contact_id: string | null }>(ctx.db, sql`select "id", ${contact} as "contact_id" from ${sql.raw(`"${o.table}"`)}
        where not "is_deleted" and ${c} is not null and ${day} = ${target}::date order by "id" limit 5000`);
      if (!found.length) continue;
      const ins = await ledger.upsert(ctx, 'AutomationSignal', found.map((r) => signalRow({ kind: 'date.reached', subjectType: o.name as Signal['subjectType'],
        subjectId: r.id, contactId: r.contact_id ?? undefined, payload: { automationId: a.id, triggerId: t.id, field: t.date!.field, date: local.date },
        dedupeKey: `date:${String(a.id)}:${t.id}:${r.id}:${local.date}`, at, depth: 0 }, iso(at))), ['DedupeKey'], []);
      emitted += ins.length;
    }
  }
  return { emitted };
}

// ── Jobs ───────────────────────────────────────────────────────────────────────────────────────────

register(SIGNALS_JOB, async (ctx) => { await matchSignals(ctx); });
register(TICK_JOB, async (ctx) => { await tickAutomations(ctx); });
register(DATES_JOB, async (ctx) => { await scanDates(ctx); });
schedule(SIGNALS_JOB, 1, SIGNALS_JOB);
schedule(TICK_JOB, 1, TICK_JOB);
// Hourly: each subject's signal is emitted once per local day, at the first scan at or after the trigger's minute of day.
schedule(DATES_JOB, 60, DATES_JOB);
