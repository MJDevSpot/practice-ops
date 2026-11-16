/**
 * Shared fixtures for the Phase 3 acceptance suite (package 3.X), on top of the Phase 2 kit: tracking switched on,
 * intake secrets, a live hosted form, the visitor's browser (collect with consent), journey graphs, and the Phase 3
 * table list for replay hashes. No network: email, Turnstile and Google are fakes behind their seams.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { rows, type Row } from '../../src/db/client';
import { enrolManually, setTickFault, tickAutomations } from '../../src/automation/engine';
import { AUTO_OBJECTS } from '../../src/automation/objects';
import { activateAutomation, createAutomation, saveGraph } from '../../src/automation/versions';
import type { AutomationGraph, Step } from '../../src/automation/types';
import { finishConnect, startConnect, type GoogleFetch } from '../../src/integrations/mailbox';
import { HONEYPOT_FIELD, renderToken } from '../../src/integrations/turnstile';
import { createForm, publishForm, updateForm } from '../../src/marketing/forms';
import { P3_OBJECTS } from '../../src/marketing/p3-objects';
import type { FormField } from '../../src/marketing/p3-types';
import { trackingSettingsRow } from '../../src/marketing/setup';
import { collect } from '../../src/marketing/tracking';
import type { Ctx } from '../../src/platform/context';
import { update } from '../../src/platform/records';
import { ENV, MARKETING_TABLES, NOW, readyEmail, SYS } from './kit';

export const SITE = 'https://www.example.com';
export const LINKS = ENV.OPS_BASE_URL!;
export const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
export const FORM_SECRET = 'form-intake-secret-fixture-0123456789abcdef';
export const BOOKING_SECRET = 'booking-intake-secret-fixture-0123456789abcdef';
export const WORDING = 'Yes, send me Example Co’s monthly insights. I can unsubscribe at any time — see our privacy notice.';
/** A Turnstile response token the length Cloudflare issues. */
export const TURNSTILE_TOKEN = `0.${'zB7kLq2xN9vR4tYp'.repeat(48)}.${'a1b2c3d4'.repeat(8)}`;

const P3_ENV: Record<string, string> = { OPS_FORM_INTAKE_SECRET: FORM_SECRET, OPS_BOOKING_INTAKE_SECRET: BOOKING_SECRET };
const saved: Record<string, string | undefined> = {};
/** Intake secrets on top of the kit environment (call after kit.setEnv, restore before kit.restoreEnv). */
export function setP3Env(): void { for (const [k, v] of Object.entries(P3_ENV)) { saved[k] = process.env[k]; process.env[k] = v; } }
export function restoreP3Env(): void { for (const k of Object.keys(P3_ENV)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }

let n = 0;
export const tag = () => `x${++n}${randomBytes(3).toString('hex')}`;
/** A 22-character id like the script's fo_vid and fo_sid. */
export const id22 = () => randomBytes(16).toString('base64url').slice(0, 22);
export const clientKey = () => randomBytes(12).toString('base64url');
export const ipOf = (i: number) => `203.0.113.${(i % 250) + 1}`;

/** Every Phase 3 table (forms, tracking, scoring, booking, automation), registry and ledger. */
export const P3_TABLES = [...P3_OBJECTS, ...AUTO_OBJECTS].map((o) => o.table);
/** What a replay must leave unchanged: Phase 2 and 3 marketing tables, CRM tables they touch, and the audit log. */
export const REPLAY_TABLES = [...new Set([...MARKETING_TABLES, ...P3_TABLES, 'contact', 'account', 'deal', 'activity', 'activity_link', 'notification', 'audit_event'])];

/** Turns website tracking on (it ships off). */
export async function enableTracking(ctx: Ctx): Promise<void> {
  const s = await trackingSettingsRow(ctx);
  await update(ctx, 'TrackingSettings', s.Id as string, { Enabled: true }, SYS);
}

export const FIELDS: FormField[] = [
  { id: 'email', type: 'email', label: 'Work email', maps: 'Email', required: true },
  { id: 'first', type: 'text', label: 'First name', maps: 'FirstName' },
  { id: 'last', type: 'text', label: 'Last name', maps: 'LastName' },
  { id: 'company', type: 'text', label: 'Company', maps: 'Department' },
  { id: 'message', type: 'textarea', label: 'How can we help?', maxLength: 2000 },
  { id: 'src', type: 'hidden', label: 'Source', hiddenSource: 'utm_source' },
  { id: 'consent', type: 'consent', label: 'Monthly insights' },
];

/** A Live form on the subscription type, embeddable from the website, honeypot unless `UseTurnstile`. */
export async function liveForm(ctx: Ctx, typeId: string, extra: Row = {}): Promise<Row> {
  const f = await createForm(ctx, { name: `Contact us ${tag()}`, fields: FIELDS });
  await updateForm(ctx, f.Id as string, {
    ConsentWording: WORDING, SubscriptionTypeId: typeId, AllowedOrigins: ['www.example.com'], SuccessMessage: 'Thanks, we will be in touch.', UseTurnstile: false, ...extra,
  });
  return publishForm(ctx, f.Id as string);
}

/** The browser submit input for a hosted form page, rendered 20 s before `now`. */
export function hostedSubmit(form: Row, values: Record<string, unknown>, opts: { visitorId?: string; now?: Date; ip?: string; botToken?: string; renderedAt?: string; pageUrl?: string } = {}) {
  const now = opts.now ?? NOW;
  return {
    key: form.Key as string, values: { [HONEYPOT_FIELD]: '', ...values }, renderedAt: opts.renderedAt ?? renderToken(new Date(now.getTime() - 20_000)), clientKey: clientKey(),
    ip: opts.ip ?? ipOf(++n), origin: LINKS, pageUrl: opts.pageUrl ?? `${LINKS}/p/f/${String(form.Key)}`, referrer: `${SITE}/pricing`, now,
    visitorId: opts.visitorId, botToken: opts.botToken,
  };
}

/** A realistic ~2 KB website-worker intake body. */
export function intakeBody(formKey: string, email: string, extra: Row = {}): string {
  const message = `We run a 40-person consultancy and are evaluating how to tighten our pipeline reporting. ${'Context about our current tooling and goals. '.repeat(30)}`.slice(0, 1600);
  return JSON.stringify({
    formKey, values: { email, first: 'Riley', last: 'Intake', company: 'Northwind Aero', message, consent: true },
    utm: { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'brand' }, pageUrl: `${SITE}/contact?utm_source=google&utm_medium=cpc&email=leak@x.test`,
    submittedAt: new Date(NOW.getTime() - 10_000).toISOString(), ...extra,
  });
}
/** `X-Ops-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, t + '.' + body)>`. */
export function sign(body: string, at: Date, secret: string): string {
  const t = Math.floor(at.getTime() / 1000);
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
}

/** One browser: a visitor id, a session id and its consent; `view` posts page views (or other events) to collect. */
export function browser(db: Ctx['db'], opts: { userAgent?: string; ip?: string } = {}) {
  const b = {
    vid: id22(), sid: id22(), consent: 'granted' as string,
    async send(events: { type: string; url: string; name?: string; referrer?: string; props?: Record<string, string> }[], when: Date) {
      return collect(db, {
        v: 1, vid: b.vid, sid: b.sid, consent: b.consent,
        events: events.map((e) => ({ ...e, at: when.getTime(), key: `k${id22()}` })),
      }, { userAgent: opts.userAgent ?? CHROME, ip: opts.ip ?? '198.51.100.23', origin: SITE, now: when });
    },
    view(url: string, when: Date, referrer?: string) { return b.send([{ type: 'PageView', url, referrer }], when); },
  };
  return b;
}

/** A linear graph: each step's `next` is the following one (explicit `next`, branches and exits are kept). */
export function chain(...steps: (Omit<Step, 'id'> & { id?: string })[]): AutomationGraph {
  const ids = steps.map((s, i) => s.id ?? `s${i + 1}`);
  const out: Record<string, Step> = {};
  steps.forEach((s, i) => {
    const st: Step = { ...s, id: ids[i]!, config: s.config ?? {} };
    if (!st.next && !st.yes && i < steps.length - 1 && st.type !== 'exit') st.next = ids[i + 1];
    out[ids[i]!] = st;
  });
  return { start: ids[0]!, steps: out };
}

export const runsOf = (db: Ctx['db'], autId: string) => rows<Row>(db, sql`select * from "automation_run" where "automation_id" = ${autId} order by "entry_number", "id"`);
export const logsOf = (db: Ctx['db'], runId: string) => rows<Row>(db, sql`select "step_id", "outcome", "detail", "send_id", "record_id", "step_key", "version_number"
  from "automation_step_log" where "run_id" = ${runId} order by "occurred_at", "id"`);
export const contactsByEmail = (db: Ctx['db'], email: string) => rows<Row>(db, sql`select * from "contact" where lower("email") = ${email.toLowerCase()} and not "is_deleted"`);
export const count = async (db: Ctx['db'], table: string, where = sql`true`) =>
  Number((await rows<{ n: number }>(db, sql`select count(*)::int as n from ${sql.raw(`"${table}"`)} where ${where}`))[0]!.n);

// ── Check 4: the engine at scale (shared by p3-scale.test.ts and p3-scale.full.test.ts) ──────────────────────────

/** What the scale run measured; the test files assert on it. */
export interface ScaleResult {
  statuses: { status: string; n: number }[];
  sends: { n: number; runs: number; dup: number; second: number; origin: string };
  logs: { step_id: string; outcome: string; version_number: number; n: number; runs: number }[];
  departments: { department: string; n: number }[];
  crashes: number[];
  waitingBeforeEdit: number;
  ms: { enrol: number; sends: number; finish: number };
}

/**
 * `n` contacts enter a three-step journey (send the welcome, wait 30 minutes, set a field). A crash is injected after
 * the send step's log row 15% of the way through, and after the set_field log row 7% of the way through; each crashed
 * batch is replayed after its lease. While every run waits, the graph is edited: a different email on the step all runs
 * have passed, a new value on the step none has reached.
 */
export async function runP3Scale(kit: { w: { handle: { db: Ctx['db'] } }; ctx: Ctx; ids: { news: string } }, n: number): Promise<ScaleResult> {
  const { ctx, ids } = kit;
  const db = kit.w.handle.db;
  const t0 = Date.now();
  const stamp = NOW.toISOString();
  await db.execute(sql`insert into "contact" ("id", "name", "first_name", "last_name", "email", "created_date", "last_modified_date", "system_modstamp", "is_deleted", "owner_id", "created_by_id", "last_modified_by_id")
    select 'con_p3scale' || lpad(g::text, 6, '0'), 'Scale ' || g, 'Scale', 'Person ' || g, 'scale' || g || '@scale.example',
      ${stamp}::timestamptz, ${stamp}::timestamptz, ${stamp}::timestamptz, false, ${ctx.actor.userId}, ${ctx.actor.userId}, ${ctx.actor.userId}
    from generate_series(1, ${n}) g`);
  const first = await readyEmail(ctx, ids.news);
  const second = await readyEmail(ctx, ids.news);
  const graph = (emailId: string, value: string): AutomationGraph => ({
    start: 'm', steps: {
      m: { id: 'm', type: 'send_email', config: { emailId }, next: 'w' },
      w: { id: 'w', type: 'wait', config: { minutes: 30 }, next: 'f' },
      f: { id: 'f', type: 'set_field', config: { field: 'Department', value } },
    },
  });
  const a = await createAutomation(ctx, { name: 'Scale journey', kind: 'Journey', subjectType: 'Contact', triggers: [{ id: 'm', kind: 'manual' }], graph: graph(first.emailId, 'Version one') });
  const aut = (await activateAutomation(ctx, a.Id as string)).Id as string;
  const subjects = (await rows<{ id: string }>(db, sql`select "id" from "contact" where "id" like 'con_p3scale%' order by "id"`)).map((r) => r.id);
  const entered = (await enrolManually(ctx, { automationId: aut, subjectIds: subjects, now: NOW })).entered;
  if (entered !== n) throw new Error(`expected ${n} entrants, got ${entered}`);
  const tEnrol = Date.now();

  const crashes: number[] = [];
  /** Ticks at `now` until nothing is due, counting injected crashes. */
  const drain = async (now: Date) => {
    for (let i = 0; i < Math.ceil(n / 2000) + 4; i++) {
      try {
        const r = await tickAutomations(ctx, { now, limit: 2000 });
        if (r.advanced + r.completed + r.exited + r.failed === 0) return;
      } catch (e) {
        if (!String(e).includes('simulated crash')) throw e;
        crashes.push(now.getTime() - NOW.getTime());
        setTickFault(null);
      }
    }
  };
  const crashAt = (stepId: string, nth: number) => {
    let seen = 0;
    setTickFault((point, _run, s) => { if (point === 'afterLog' && s === stepId && ++seen === nth) throw new Error('simulated crash'); });
  };
  const at = (min: number) => new Date(NOW.getTime() + min * 60_000);

  crashAt('m', Math.max(1, Math.floor(n * 0.15)));
  await drain(NOW); // every send step; the crashed batch stays leased at its send
  await drain(at(11)); // the crashed batch replays past its logged sends
  const tSends = Date.now();
  const [w] = await rows<{ w: number }>(db, sql`select count(*)::int as w from "automation_run"
    where "automation_id" = ${aut} and "status" = 'Waiting' and "current_step_id" = 'w'`);
  await saveGraph({ ...ctx, now: at(12) }, aut, graph(second.emailId, 'Version two'), 'new email and value');
  crashAt('f', Math.max(1, Math.floor(n * 0.07)));
  await drain(at(45));
  await drain(at(56));
  setTickFault(null);

  const inRuns = sql`"automation_run_id" in (select "id" from "automation_run" where "automation_id" = ${aut})`;
  const statuses = await rows<{ status: string; n: number }>(db, sql`select "status", count(*)::int as n from "automation_run" where "automation_id" = ${aut} group by 1 order by 1`);
  const [sends] = await rows<ScaleResult['sends']>(db, sql`select count(*)::int as n, count(distinct "automation_run_id")::int as runs,
    (select count(*)::int from (select 1 from "send" where ${inRuns} group by "automation_run_id", "automation_step_id" having count(*) > 1) d) as dup,
    count(*) filter (where "email_id" = ${second.emailId})::int as second, min("origin") as origin from "send" where ${inRuns}`);
  const logs = await rows<ScaleResult['logs'][number]>(db, sql`select "step_id", "outcome", "version_number", count(*)::int as n, count(distinct "run_id")::int as runs
    from "automation_step_log" where "automation_id" = ${aut} group by 1, 2, 3 order by 1, 2, 3`);
  const departments = await rows<{ department: string; n: number }>(db, sql`select "department", count(*)::int as n from "contact" where "id" like 'con_p3scale%' group by 1`);
  return { statuses, sends: sends!, logs, departments, crashes, waitingBeforeEdit: w!.w, ms: { enrol: tEnrol - t0, sends: tSends - tEnrol, finish: Date.now() - tSends } };
}

export const READ_SCOPE = 'openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.readonly';
export const SEND_SCOPE = `${READ_SCOPE} https://www.googleapis.com/auth/gmail.send`;
export const FULL_SCOPE = `${SEND_SCOPE} https://www.googleapis.com/auth/calendar.events`;
const fixture = (name: string): unknown => JSON.parse(readFileSync(join(__dirname, '..', 'fixtures', 'google', name), 'utf8'));
const ERR = (status: number, reason: string, message: string) => ({ error: { errors: [{ domain: 'global', reason, message }], code: status, message } });

// ── Google-shaped fake transport: tokens, free/busy, events insert/get/delete, and the Phase 1 sync reads ─────────
let issued = 0;
const accessToken = () => `ya29.a0AfB_byC${String(++issued).padStart(4, '0')}${'x7Kq2Lm9'.repeat(30)}`;
const refreshToken = () => `1//0g${String(issued).padStart(4, '0')}${'Zr8Tn3Wq'.repeat(14)}`;
const idToken = (email: string) =>
  `eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.${Buffer.from(JSON.stringify({ iss: 'https://accounts.google.com', email, email_verified: true })).toString('base64url')}.c2ln`;
interface Call { method: string; url: URL; body: string; auth?: string }
/** The fake Google's state: every request, the granted scope for the next connect, busy times and stored events. */
export const g = { calls: [] as Call[], grant: { email: 'seller@example.test', scope: FULL_SCOPE }, busy: [] as { start: string; end: string }[], events: new Map<string, Row>() };
const gjson = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
export const EVENTS_URL = '/calendar/v3/calendars/primary/events';
/** Google as the real adapter sees it: tokens, free/busy, events insert/get/delete, and the Phase 1 sync reads. */
export const googleFetch: GoogleFetch = async (input, init) => {
  const url = new URL(input);
  const call: Call = { method: init.method, url, body: init.body ?? '', auth: init.headers?.Authorization };
  g.calls.push(call);
  const p = url.pathname;
  if (url.host === 'oauth2.googleapis.com' && p === '/token') {
    const form = new URLSearchParams(call.body);
    if (form.get('grant_type') === 'authorization_code') {
      return gjson(200, { access_token: accessToken(), expires_in: 3599, refresh_token: refreshToken(), scope: g.grant.scope, token_type: 'Bearer', id_token: idToken(g.grant.email) });
    }
    return gjson(200, { access_token: accessToken(), expires_in: 3599, scope: g.grant.scope, token_type: 'Bearer' });
  }
  if (url.host === 'www.googleapis.com' && p === '/calendar/v3/freeBusy' && init.method === 'POST') {
    const req = JSON.parse(call.body) as { timeMin: string; timeMax: string };
    return gjson(200, { kind: 'calendar#freeBusy', timeMin: req.timeMin, timeMax: req.timeMax, calendars: { primary: { busy: g.busy } } });
  }
  if (url.host === 'www.googleapis.com' && p === EVENTS_URL && init.method === 'POST') {
    const body = JSON.parse(call.body) as Row;
    const id = body.id as string;
    if (g.events.has(id)) return gjson(409, ERR(409, 'duplicate', 'The requested identifier already exists.'));
    const ev = {
      kind: 'calendar#event', etag: '"3417845201234000"', id, status: 'confirmed', summary: body.summary, description: body.description,
      htmlLink: `https://www.google.com/calendar/event?eid=${Buffer.from(id).toString('base64url')}`, start: body.start, end: body.end,
      attendees: (body.attendees as { email: string }[]).map((a) => ({ email: a.email, responseStatus: 'needsAction' })),
      iCalUID: `${id}@google.com`, organizer: { email: g.grant.email, self: true }, reminders: { useDefault: true }, eventType: 'default',
      ...(body.conferenceData ? { hangoutLink: 'https://meet.google.com/abc-defg-hij', conferenceData: {
        entryPoints: [{ entryPointType: 'video', uri: 'https://meet.google.com/abc-defg-hij', label: 'meet.google.com/abc-defg-hij' }],
        conferenceSolution: { key: { type: 'hangoutsMeet' }, name: 'Google Meet' }, conferenceId: 'abc-defg-hij' } } : {}),
    };
    g.events.set(id, ev);
    return gjson(200, ev);
  }
  const one = new RegExp(`^${EVENTS_URL}/([^/]+)$`).exec(p);
  if (url.host === 'www.googleapis.com' && one) {
    const id = decodeURIComponent(one[1]!);
    if (init.method === 'GET') return g.events.has(id) ? gjson(200, g.events.get(id)) : gjson(404, ERR(404, 'notFound', 'Not Found'));
    if (init.method === 'DELETE') { g.events.delete(id); return gjson(204, undefined); }
  }
  if (init.method === 'GET' && url.host === 'gmail.googleapis.com') {
    if (p === '/gmail/v1/users/me/profile') return gjson(200, fixture('gmail-profile.json'));
    if (p === '/gmail/v1/users/me/messages') {
      return gjson(200, fixture(url.searchParams.get('pageToken') === 'page-token-2' ? 'gmail-messages-list-page2.json' : 'gmail-messages-list-page1.json'));
    }
    const m = /^\/gmail\/v1\/users\/me\/messages\/([0-9a-f]+)$/.exec(p);
    const metadata = fixture('gmail-messages-metadata.json') as Record<string, unknown>;
    if (m) return metadata[m[1]!] ? gjson(200, metadata[m[1]!]) : gjson(404, fixture('gmail-history-not-found.json'));
  }
  if (init.method === 'GET' && url.host === 'www.googleapis.com' && p === EVENTS_URL) return gjson(200, fixture('calendar-events.json'));
  throw new Error(`unexpected request ${init.method} ${input}`);
};
export const inserts = () => g.calls.filter((c) => c.method === 'POST' && c.url.pathname === EVENTS_URL);

/** Connects a Google mailbox the way the routes do, with the fake granting `scope`; returns the connection id. */
export async function connectGoogle(ctx: Ctx, scope: string, email: string): Promise<string> {
  g.grant = { email, scope };
  const state = new URL(await startConnect(ctx)).searchParams.get('state')!;
  return (await finishConnect(ctx, { code: 'fixture-code', state })).Id as string;
}
