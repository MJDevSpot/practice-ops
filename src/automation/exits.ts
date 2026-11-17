/**
 * Phase 7 (#42, package B.2): journey exits (reply, meeting, deal created), send window and pause dates.
 * Contract: docs/build/contract/marketing-usability.md.
 */
import { sql, type SQL } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { replyExitChannel } from '../marketing/sequences';
import { withTx, type Ctx } from '../platform/context';
import * as ledger from '../platform/ledger';
import { anyOf, refreshCounters } from './engine';
import type { JourneyExits, JourneyWindow, PauseRange } from './types';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
/** How far ahead the next opening is looked for (pause ranges can be long). */
const SEARCH_DAYS = 400;
const SWITCH = { reply: 'reply', meeting: 'meeting', deal: 'dealCreated' } as const;
const REASON = { reply: 'Replied', meeting: 'Booked', deal: 'DealCreated' } as const;

/** Exits from a JSON value: missing or malformed means every exit off. */
export function journeyExits(v: unknown): JourneyExits {
  const o = v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  return { reply: o.reply === true, meeting: o.meeting === true, dealCreated: o.dealCreated === true, companyWide: o.companyWide === true };
}

/**
 * Cancels the Queued sends (email and text) of these runs, so a run that ended after its send passed the gate never sends.
 * Returns how many were cancelled. Runs on ctx.db.
 */
export async function cancelQueuedSends(ctx: Ctx, runIds: string[]): Promise<number> {
  if (!runIds.length) return 0;
  const queued = await rows<{ id: string }>(ctx.db, sql`select "id" from "send" where "automation_run_id" = ${anyOf(runIds)} and "status" = 'Queued' for update`);
  if (!queued.length) return 0;
  return ledger.update(ctx, 'Send', queued.map((s) => s.id), { Status: 'Cancelled' });
}

/**
 * Exits live journey runs whose automation has the matching exit switched on (contact or whole company), cancelling their
 * Queued sends; a Completed run of such a journey loses only its still-Queued send. `exited` counts live runs only.
 */
export async function journeyExitSignal(ctx: Ctx, signal: {
  kind: 'reply' | 'meeting' | 'deal'; contactIds: string[]; channel?: 'email' | 'text'; at: Date;
  /** Phase 8 (P8.5), replies only: the inbound email's thread (Gmail threadId, Graph conversationId). */
  threadId?: string;
  /** Phase 8 (P8.5), replies only: the inbound email's In-Reply-To and References message ids. */
  messageRefs?: string[];
  /** Phase 8 (P8.5), text replies only: the numbers the text came from; missing means the InboundText rows stored for these contacts at `at`. */
  fromPhones?: string[];
}): Promise<{ exited: number }> {
  const contacts = [...new Set((signal.contactIds ?? []).filter((c) => typeof c === 'string' && c))];
  const sw = SWITCH[signal.kind];
  if (!contacts.length || !sw) return { exited: 0 };
  const at = signal.at instanceof Date && Number.isFinite(signal.at.getTime()) ? signal.at : ctx.now;
  return withTx(ctx, async (tx) => {
    const autos = (await rows<Row>(tx.db, sql`select "id", "exits", "exit_rules", "reply_match" from "automation"
      where not "is_deleted" and jsonb_typeof("exits") = 'object' and "exits"->>${sw} = 'true'`))
      .filter((a) => signal.kind !== 'reply' || !signal.channel || ['any', signal.channel].includes(replyExitChannel(a.exit_rules)));
    if (!autos.length) return { exited: 0 };
    const wide = autos.filter((a) => journeyExits(a.exits).companyWide).map((a) => a.id as string);
    const narrow = autos.filter((a) => !journeyExits(a.exits).companyWide).map((a) => a.id as string);
    let colleagues: string[] = contacts;
    if (wide.length) {
      const found = await rows<{ id: string }>(tx.db, sql`select c2."id" from "contact" c1 join "contact" c2 on c2."account_id" = c1."account_id"
        where c1."id" = ${anyOf(contacts)} and c1."account_id" is not null and not c2."is_deleted"`);
      colleagues = [...new Set([...contacts, ...found.map((r) => r.id)])];
    }
    const since = signal.kind === 'reply' ? sql`and r."entered_at" <= ${at.toISOString()}::timestamptz` : sql``;
    const arm = (autIds: string[], who: string[]) => sql`select r."id", r."automation_id" from "automation_run" r
      where r."automation_id" = ${anyOf(autIds)} and r."status" in ('Active', 'Waiting') and r."contact_id" = ${anyOf(who)} ${since}`;
    const arms = [...(narrow.length ? [arm(narrow, contacts)] : []), ...(wide.length ? [arm(wide, colleagues)] : [])];
    let live = await rows<{ id: string; automation_id: string }>(tx.db, sql`select * from (${sql.join(arms, sql` union `)}) x order by "id"`);
    // A run that already Completed may still hold its last send Queued (not yet handed to deliver): the same signal
    // cancels that send under the same switches and scope; the run itself stays Completed (PM ruling, R5 spirit).
    const doneArm = (autIds: string[], who: string[]) => sql`select r."id", r."automation_id" from "automation_run" r
      where r."automation_id" = ${anyOf(autIds)} and r."status" = 'Completed' and r."contact_id" = ${anyOf(who)} ${since}
        and exists (select 1 from "send" s where s."automation_run_id" = r."id" and s."status" = 'Queued')`;
    const doneArms = [...(narrow.length ? [doneArm(narrow, contacts)] : []), ...(wide.length ? [doneArm(wide, colleagues)] : [])];
    let done = await rows<{ id: string; automation_id: string }>(tx.db, sql`select * from (${sql.join(doneArms, sql` union `)}) x order by "id"`);
    // P8.5: a Thread journey counts only a reply to its own messages (live exit and completed-run cancel alike).
    const threaded = signal.kind === 'reply' ? autos.filter((a) => a.reply_match === 'Thread') : [];
    if (threaded.length) {
      const wideIds = new Set(threaded.filter((a) => journeyExits(a.exits).companyWide).map((a) => a.id as string));
      const m = await replyMatches(tx, signal, contacts, at, threaded.map((a) => a.id as string), wideIds.size ? colleagues : contacts);
      const threadIds = new Set(threaded.map((a) => a.id as string));
      // Just the person: the run itself sent the message replied to. Company-wide: a run of the journey in scope did.
      const counts = (r: { id: string; automation_id: string }) => !threadIds.has(r.automation_id)
        || (wideIds.has(r.automation_id) ? m.autos.has(r.automation_id) : m.runs.has(r.id));
      live = live.filter(counts);
      done = done.filter(counts);
    }
    if (!live.length) {
      await cancelQueuedSends(tx, done.map((r) => r.id));
      return { exited: 0 };
    }
    const runIds = live.map((r) => r.id);
    const exited = await ledger.update(tx, 'AutomationRun', runIds, {
      Status: 'Exited', ExitReason: REASON[signal.kind], ExitedAt: at.toISOString(), WakeAt: null, WaitFor: null,
    });
    await cancelQueuedSends(tx, [...runIds, ...done.map((r) => r.id)]);
    await refreshCounters(tx.db, live.map((r) => r.automation_id));
    return { exited };
  });
}

const REF_MAX = 100;
const REF_LEN = 998; // RFC 5322 line limit
const PHONE_MAX = 10;
/** Message-id forms a Send may hold for an inbound reference: as written, without angle brackets, and the SES message id (local part). */
function refForms(refs: unknown): string[] {
  const out = new Set<string>();
  const list = Array.isArray(refs) ? refs : [];
  for (const raw of list.slice(0, REF_MAX)) {
    if (typeof raw !== 'string') continue;
    // A References header may arrive whole: split it into its ids.
    for (const part of raw.slice(0, REF_LEN * 4).split(/[\s,]+/)) {
      const bare = part.trim().replace(/^<|>$/g, '').slice(0, REF_LEN);
      if (!bare) continue;
      out.add(bare.toLowerCase());
      out.add(`<${bare}>`.toLowerCase());
      const at = bare.lastIndexOf('@');
      if (at > 0 && /(^|\.)amazonses\.com$/i.test(bare.slice(at + 1))) out.add(bare.slice(0, at).toLowerCase());
    }
  }
  return [...out];
}

/**
 * The runs (of these Thread journeys, for these contacts) one of whose Sends the reply answers, and their journeys. Email: the
 * Send's ThreadId is the reply's thread, or the reply's In-Reply-To / References names the Send (its provider message id, the
 * SES message id, or the RFC Message-ID mailbox sync recorded for it). Text: a text Send of the run went to a number the reply
 * came from. Only Sends that left (Sending, Sent, Unknown) can be replied to.
 */
async function replyMatches(ctx: Ctx, signal: { channel?: 'email' | 'text'; threadId?: string; messageRefs?: string[]; fromPhones?: string[] },
  contacts: string[], at: Date, autIds: string[], who: string[]): Promise<{ runs: Set<string>; autos: Set<string> }> {
  const none = { runs: new Set<string>(), autos: new Set<string>() };
  const arms: SQL[] = [];
  if (signal.channel !== 'text') {
    const thread = typeof signal.threadId === 'string' ? signal.threadId.trim().slice(0, 1000) : '';
    const refs = refForms(signal.messageRefs);
    if (thread) arms.push(sql`(coalesce(s."medium", 'Email') = 'Email' and s."thread_id" = ${thread})`);
    if (refs.length) {
      arms.push(sql`(coalesce(s."medium", 'Email') = 'Email' and s."provider_message_id" is not null and (lower(s."provider_message_id") = ${anyOf(refs)}
        or exists (select 1 from "activity" act where act."external_id" = s."provider_message_id" and act."mailbox_connection_id" = s."mailbox_connection_id"
          and not act."is_deleted" and lower(act."external_message_id") = ${anyOf(refs)})))`);
    }
  }
  if (signal.channel !== 'email') {
    let phones = Array.isArray(signal.fromPhones) ? signal.fromPhones.filter((p): p is string => typeof p === 'string' && !!p).slice(0, PHONE_MAX) : null;
    if (!phones) {
      phones = (await rows<{ p: string }>(ctx.db, sql`select distinct "from_phone" as "p" from "inbound_text"
        where "contact_id" = ${anyOf(contacts)} and "received_at" = ${at.toISOString()}::timestamptz`)).map((r) => r.p).slice(0, PHONE_MAX);
    }
    if (phones.length) arms.push(sql`(s."medium" = 'Text' and s."to_phone" = ${anyOf(phones)})`);
  }
  if (!arms.length || !who.length) return none;
  const found = await rows<{ id: string; automation_id: string }>(ctx.db, sql`select distinct r."id", r."automation_id" from "automation_run" r
    join "send" s on s."automation_run_id" = r."id"
    where r."automation_id" = ${anyOf(autIds)} and r."contact_id" = ${anyOf(who)} and s."status" in ('Sending', 'Sent', 'Unknown')
      and (${sql.join(arms, sql` or `)})`);
  return { runs: new Set(found.map((r) => r.id)), autos: new Set(found.map((r) => r.automation_id)) };
}

// ── Window and pause dates ───────────────────────────────────────────────────────────────────────────

/** A Window value, or null when missing or malformed (missing means any time). */
export function parseJourneyWindow(v: unknown): JourneyWindow | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const w = v as Partial<JourneyWindow>;
  if (!Array.isArray(w.days) || !w.days.length || typeof w.startMinute !== 'number' || typeof w.endMinute !== 'number') return null;
  return { days: w.days.map(Number), startMinute: w.startMinute, endMinute: w.endMinute };
}

const DATE_RE = /^\d{4}-\d\d-\d\d$/;
/** PauseDates value: the well-formed ranges only (missing means none). */
export function parsePauseDates(v: unknown): PauseRange[] {
  if (!Array.isArray(v)) return [];
  return v.filter((p): p is PauseRange => !!p && typeof p === 'object' && DATE_RE.test(String((p as PauseRange).from)) && DATE_RE.test(String((p as PauseRange).to)));
}

const fmts = new Map<string, Intl.DateTimeFormat | null>();
function fmt(tz: string): Intl.DateTimeFormat | null {
  if (!fmts.has(tz)) {
    try {
      fmts.set(tz, new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }));
    } catch {
      fmts.set(tz, null);
    }
  }
  return fmts.get(tz)!;
}
/** Minutes to add to UTC to get wall-clock time in `tz` at instant `t`. */
function offsetMin(tz: string, t: number): number {
  const p = Object.fromEntries(fmt(tz)!.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  const wall = Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour! % 24, +p.minute!);
  return Math.round((wall - Math.floor(t / MIN) * MIN) / MIN);
}
const inRange = (m: number, start: number, end: number) => (start === end ? true : start < end ? m >= start && m < end : m >= start || m < end);

/** Whether a send step may run now under the automation's Window and PauseDates, else when to retry. */
export function inWindow(a: Row, now: Date, timeZone: string): { ok: true } | { ok: false; retryAt: Date } {
  const win = parseJourneyWindow(a.window ?? a.Window);
  const pauses = parsePauseDates(a.pause_dates ?? a.PauseDates);
  if (!win && !pauses.length) return { ok: true };
  const tz = timeZone && fmt(timeZone) ? timeZone : 'America/Chicago';
  const t = now.getTime();
  const off = offsetMin(tz, t);
  const local = Math.floor(t / MIN) + off; // local wall-clock minutes since the epoch
  const days = win ? new Set(win.days.map((d) => (d === 0 ? 7 : d))) : null;
  const winOk = (L: number) => {
    if (!win) return true;
    const m = ((L % 1440) + 1440) % 1440;
    const dow = ((Math.floor(L / 1440) + 3) % 7 + 7) % 7 + 1; // 1970-01-01 was a Thursday (ISO 4)
    // A window that wraps midnight belongs to the day it starts on.
    if (win.startMinute > win.endMinute && m < win.endMinute) return days!.has(dow === 1 ? 7 : dow - 1);
    return days!.has(dow) && inRange(m, win.startMinute, win.endMinute);
  };
  const paused = (L: number) => {
    const d = new Date(Math.floor(L / 1440) * DAY).toISOString().slice(0, 10);
    return pauses.some((p) => d >= p.from && d <= p.to);
  };
  const allowed = (L: number) => winOk(L) && !paused(L);
  if (allowed(local)) return { ok: true };
  const day0 = Math.floor(local / 1440);
  let best: number | null = null;
  for (let k = 0; k <= SEARCH_DAYS && best === null; k++) {
    const starts = [0, ...(win ? [win.startMinute] : [])].sort((x, y) => x - y);
    for (const s of starts) {
      const L = (day0 + k) * 1440 + s;
      if (L > local && allowed(L)) { best = L; break; }
    }
  }
  if (best === null) return { ok: false, retryAt: new Date(t + DAY) };
  let at = (best - off) * MIN;
  const off2 = offsetMin(tz, at);
  if (off2 !== off) at = (best - off2) * MIN;
  return { ok: false, retryAt: new Date(Math.max(at, t + MIN)) };
}
