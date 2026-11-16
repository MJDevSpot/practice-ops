/** Consent, subscription types, suppression, engagement counter, unsubscribe and preferences (package 2.2). */
import { sql } from 'drizzle-orm';
import { rows, type Db, type Row } from '../db/client';
import { has, need, withTx, type Ctx } from '../platform/context';
import { invalid, notFound, OpsError } from '../platform/errors';
import { systemCtx } from '../platform/jobs';
import * as ledger from '../platform/ledger';
import { OBJECTS } from '../platform/objects';
import { audit, loadRaw } from '../platform/records';
import { CONSENT_SOURCES } from './objects';
import { settingsRow } from './setup';
import { readToken } from './tokens';

type State = 'in' | 'out' | 'default';
type Action = 'OptIn' | 'OptOut' | 'Resubscribe';
type Reason = 'HardBounce' | 'RepeatedSoftBounce' | 'Complaint' | 'Manual' | 'Invalid';

/** The exact words the public pages show; stored verbatim on the ConsentEvent they produce. */
export const WORDING = {
  oneClick: 'One-click unsubscribe from all Example Co marketing email (List-Unsubscribe-Post from the email client).',
  unsubscribeAll: 'Unsubscribe from all Example Co marketing email',
  unsubscribeType: (label: string) => `Unsubscribe from "${label}" only`,
  resubscribeAll: 'Resubscribe to all Example Co marketing email',
  resubscribeType: (label: string) => `Resubscribe to "${label}"`,
  topicOn: (label: string) => `Preference centre: "${label}" turned on`,
  topicOff: (label: string) => `Preference centre: "${label}" turned off`,
  complaint: 'Marked a Example Co email as spam (complaint reported by the mailbox provider).',
} as const;

const lower = (a: string) => String(a ?? '').trim().toLowerCase();
const isoOf = (d: Date) => d.toISOString();

async function contactIdFor(ctx: Ctx, address: string): Promise<{ id: string; name: string } | null> {
  const [c] = await rows<{ id: string; name: string }>(ctx.db,
    sql`select "id", "name" from "contact" where lower("email") = ${address} and not "is_deleted" order by "created_date" limit 1`);
  return c ?? null;
}

async function subscriptionTypes(ctx: Ctx, activeOnly: boolean) {
  return rows<{ id: string; public_label: string; default_state: string; is_active: boolean | null }>(ctx.db,
    sql`select "id", "public_label", "default_state", "is_active" from "subscription_type" where not "is_deleted"
        ${activeOnly ? sql`and coalesce("is_active", true)` : sql``} order by coalesce("sort_order", 0), "name"`);
}

/** Appends one ConsentEvent with no permission check; callers check (people) or hold a verified token (public). */
async function appendConsent(ctx: Ctx, input: { address: string; contactId?: string | null; subscriptionTypeId?: string | null; action: Action; source: string; wording: string; actorId?: string | null }): Promise<Row> {
  const address = lower(input.address);
  if (!input.wording || !input.wording.trim()) throw invalid('Consent needs the wording the person saw or the reason it was recorded.', 'Pass wording.');
  if (!(CONSENT_SOURCES as readonly string[]).includes(input.source)) throw invalid(`Consent source must be one of ${CONSENT_SOURCES.join(', ')}.`);
  if (input.subscriptionTypeId) {
    const [t] = await rows(ctx.db, sql`select 1 from "subscription_type" where "id" = ${input.subscriptionTypeId} and not "is_deleted"`);
    if (!t) throw invalid('That subscription type does not exist.', 'List subscription types and pass one of their ids.');
  }
  const contactId = input.contactId ?? (await contactIdFor(ctx, address))?.id ?? null;
  const [id] = await ledger.append(ctx, 'ConsentEvent', [{
    ContactId: contactId, EmailAddress: address, SubscriptionTypeId: input.subscriptionTypeId || null, Action: input.action,
    Source: input.source, Wording: input.wording, ActorId: input.actorId ?? null, OccurredAt: isoOf(ctx.now),
  }]);
  return (await loadRaw(ctx, OBJECTS.ConsentEvent!, id!, { unscoped: true }))!;
}

/**
 * Appends a ConsentEvent (append-only). OptOut needs marketing.manageConsent. OptIn and Resubscribe for someone else
 * need marketing.liftSuppression (an Import opt-in may instead use marketing.import). An OptIn with Source Import, Agent
 * or Default against a scope whose state is OptOut throws CONFLICT and records nothing. Wording is required and stored
 * verbatim; the address is stored lower-case. A person's change writes one audit event on the matching contact.
 */
export async function recordConsent(ctx: Ctx, input: { address: string; contactId?: string; subscriptionTypeId?: string; action: 'OptIn' | 'OptOut' | 'Resubscribe'; source: string; wording: string }): Promise<Row> {
  const address = lower(input.address);
  if (input.action === 'OptOut') need(ctx, 'marketing.manageConsent', 'record an opt-out');
  else if (address !== lower(ctx.actor.email) && !(input.source === 'Import' && has(ctx, 'marketing.import'))) {
    need(ctx, 'marketing.liftSuppression', 'record an opt-in for someone else');
  }
  return withTx(ctx, async (tx) => {
    if (input.action === 'OptIn' && NON_PERSON_OPT_IN.has(input.source) && (await scopeState(tx, address, input.subscriptionTypeId ?? '')) === 'out') {
      throw new OpsError('CONFLICT', `${address} has opted out${input.subscriptionTypeId ? ' of this subscription type' : ' of all marketing email'}, so an ${input.source} opt-in is not recorded.`,
        'Only the person can resubscribe, through the preference centre, or a person can record a Manual opt-in with their wording.');
    }
    const row = await appendConsent(tx, { ...input, address, actorId: tx.actor.userId });
    if (row.ContactId && tx.channel !== 'Job') {
      const c = await loadRaw(tx, OBJECTS.Contact!, row.ContactId as string, { unscoped: true });
      if (c) await audit(tx, 'Update', OBJECTS.Contact!, c.Id, c.Name, null, { Consent: input.action, SubscriptionTypeId: row.SubscriptionTypeId ?? 'all', Source: input.source });
    }
    return row;
  });
}

/** Sources that act for someone other than the person; their OptIn never overrides an OptOut of the same scope. */
/** Form: a single-opt-in checkbox is treated like Import (Ruling 1); DoubleOptIn is the person's own act. */
const NON_PERSON_OPT_IN = new Set(['Import', 'Agent', 'Default', 'Form', 'LeadGen']); // P5: lead-gen opt-ins never override the person's opt-out

/**
 * Folds one scope's events (oldest first) under the consent precedence ruling. An OptOut holds until the person's
 * Resubscribe, or an OptIn that may clear it: for all-scope only Source Manual; for a type any source but Import,
 * Agent, Default and Form.
 */
function fold(events: { action: string; source: string }[], allScope: boolean): State {
  let st: State = 'default';
  for (const e of events) {
    if (e.action === 'OptOut') st = 'out';
    else if (e.action === 'Resubscribe') st = 'in';
    else if (st !== 'out') st = 'in';
    else if (allScope ? e.source === 'Manual' : !NON_PERSON_OPT_IN.has(e.source)) st = 'in';
  }
  return st;
}

/**
 * Consent per lower-cased address, under the consent precedence ruling (contract, 2.3 section).
 * `all`: the folded all-marketing scope. Each type is 'out' while all is 'out', whatever type events came later;
 * otherwise the type's folded state, else the all-level state, else 'default' (the gate applies DefaultState).
 * No permission check: the gate calls it for every class of send; doors check marketing.view.
 */
export async function consentState(ctx: Ctx, addresses: string[]): Promise<Record<string, { all: 'in' | 'out' | 'default'; types: Record<string, 'in' | 'out' | 'default'> }>> {
  const list = [...new Set(addresses.map(lower).filter(Boolean))];
  const out: Record<string, { all: State; types: Record<string, State> }> = {};
  if (!list.length) return out;
  const types = await subscriptionTypes(ctx, false);
  const evs = await rows<{ address: string; type_id: string; action: string; source: string }>(ctx.db, sql`
    select lower("email_address") as "address", coalesce("subscription_type_id", '') as "type_id", "action", "source"
    from "consent_event" where lower("email_address") in (${sql.join(list.map((a) => sql`${a}`), sql`, `)})
    order by "occurred_at", "created_date", "id"`);
  const by = new Map<string, Map<string, { action: string; source: string }[]>>();
  for (const r of evs) {
    if (!by.has(r.address)) by.set(r.address, new Map());
    const m = by.get(r.address)!;
    if (!m.has(r.type_id)) m.set(r.type_id, []);
    m.get(r.type_id)!.push(r);
  }
  for (const a of list) {
    const ev = by.get(a) ?? new Map<string, { action: string; source: string }[]>();
    const all = fold(ev.get('') ?? [], true);
    const ids = new Set([...types.map((t) => t.id), ...[...ev.keys()].filter(Boolean)]);
    const t: Record<string, State> = {};
    for (const id of ids) t[id] = all === 'out' ? 'out' : ev.has(id) ? fold(ev.get(id)!, false) : all;
    out[a] = { all, types: t };
  }
  return out;
}

/** The folded state of one scope (type id, or '' for all) for one address, ignoring the other scope. */
async function scopeState(ctx: Ctx, address: string, typeId: string): Promise<State> {
  const evs = await rows<{ action: string; source: string }>(ctx.db, sql`select "action", "source" from "consent_event"
    where lower("email_address") = ${address} and coalesce("subscription_type_id", '') = ${typeId} order by "occurred_at", "created_date", "id"`);
  return fold(evs, typeId === '');
}

async function liveRow(ctx: Ctx, address: string): Promise<Row | null> {
  const [r] = await rows<{ id: string }>(ctx.db, sql`select "id" from "suppression" where lower("email_address") = ${address} and "lifted_at" is null limit 1`);
  return r ? loadRaw(ctx, OBJECTS.Suppression!, r.id, { unscoped: true }) : null;
}

/**
 * Idempotent: an address with a live suppression keeps it (one live row per lower-cased address).
 * Needs marketing.manageConsent. A Complaint also appends an OptOut of all (Source Complaint), in the same transaction.
 */
export async function suppress(ctx: Ctx, input: { address: string; reason: 'HardBounce' | 'RepeatedSoftBounce' | 'Complaint' | 'Manual' | 'Invalid'; sourceEventId?: string; note?: string }): Promise<Row> {
  need(ctx, 'marketing.manageConsent', 'suppress an address');
  const address = lower(input.address);
  if (!address) throw invalid('Suppression needs an email address.');
  return withTx(ctx, async (tx) => suppressIn(tx, address, input.reason, input.sourceEventId, input.note));
}

async function suppressIn(tx: Ctx, address: string, reason: Reason, sourceEventId?: string, note?: string): Promise<Row> {
  await ledger.upsert(tx, 'Suppression', [{ EmailAddress: address, Reason: reason, SourceEventId: sourceEventId ?? null, Note: note ?? null }],
    ['EmailAddress'], [], { partial: true });
  if (reason === 'Complaint') {
    const s = (await consentState(tx, [address]))[address]!;
    if (s.all !== 'out') await appendConsent(tx, { address, action: 'OptOut', source: 'Complaint', wording: WORDING.complaint });
  }
  return (await liveRow(tx, address))!;
}

/** Human (marketing.liftSuppression). Marks the live row lifted; audits the matching contact. NOT_FOUND when none is live. */
export async function liftSuppression(ctx: Ctx, input: { address: string; note: string }): Promise<Row> {
  need(ctx, 'marketing.liftSuppression', 'lift a suppression');
  const address = lower(input.address);
  if (!input.note || !input.note.trim()) throw invalid('Say why the suppression is being lifted.', 'Pass a note.');
  return withTx(ctx, async (tx) => {
    const live = await liveRow(tx, address);
    if (!live) throw notFound('Suppression', address);
    await ledger.update(tx, 'Suppression', [live.Id as string], { LiftedAt: isoOf(tx.now), LiftedById: tx.actor.userId });
    const c = await contactIdFor(tx, address);
    if (c) await audit(tx, 'Update', OBJECTS.Contact!, c.id, c.name, { Suppressed: live.Reason }, { Suppressed: null, LiftNote: input.note.trim() });
    return (await loadRaw(tx, OBJECTS.Suppression!, live.Id as string, { unscoped: true }))!;
  });
}

/** Lower-cased address to live suppression reason. No permission check (the gate's read); doors check marketing.view. */
export async function liveSuppressions(ctx: Ctx, addresses: string[]): Promise<Record<string, string>> {
  const list = [...new Set(addresses.map(lower).filter(Boolean))];
  if (!list.length) return {};
  const r = await rows<{ address: string; reason: string }>(ctx.db, sql`select lower("email_address") as "address", "reason" from "suppression"
    where "lifted_at" is null and lower("email_address") in (${sql.join(list.map((a) => sql`${a}`), sql`, `)})`);
  return Object.fromEntries(r.map((x) => [x.address, x.reason]));
}

/**
 * Suppresses (RepeatedSoftBounce) once SoftBounceLimit soft bounces reach the address with no delivery between.
 * Counts MessageEvent rows for sends to the address; the event being noted must already be appended.
 */
export async function noteSoftBounce(ctx: Ctx, address: string, eventId: string): Promise<{ suppressed: boolean; count: number }> {
  const a = lower(address);
  return withTx(ctx, async (tx) => {
    const [r] = await rows<{ n: number }>(tx.db, sql`
      with ev as (select e."type", e."bounce_type", e."occurred_at" from "message_event" e join "send" s on s."id" = e."send_id"
                  where lower(s."to_address") = ${a})
      select count(*)::int as "n" from ev where "type" = 'Bounced' and "bounce_type" = 'Soft'
        and "occurred_at" > coalesce((select max("occurred_at") from ev where "type" = 'Delivered'), '-infinity'::timestamptz)`);
    const count = r?.n ?? 0;
    const limit = Number((await settingsRow(tx)).SoftBounceLimit ?? 5);
    if (count < limit) return { suppressed: false, count };
    await suppressIn(tx, a, 'RepeatedSoftBounce', eventId, `${count} soft bounces with no delivery between`);
    return { suppressed: true, count };
  });
}

/** delivered: SendsSinceEngagement + 1 (null counts as 0); engaged: reset to 0 and set LastEngagedAt (never moves back). */
export async function noteEngagement(ctx: Ctx, contactIds: string[], kind: 'delivered' | 'engaged', at: Date): Promise<void> {
  const ids = [...new Set(contactIds.filter(Boolean))];
  if (!ids.length) return;
  const inList = sql.join(ids.map((id) => sql`${id}`), sql`, `);
  // Computed bookkeeping columns: a plain UPDATE with no audit (CONVENTIONS exception).
  if (kind === 'delivered') {
    await ctx.db.execute(sql`update "contact" set "sends_since_engagement" = coalesce("sends_since_engagement", 0) + 1 where "id" in (${inList})`);
  } else {
    const t = isoOf(at);
    await ctx.db.execute(sql`update "contact" set "sends_since_engagement" = 0,
      "last_engaged_at" = greatest(coalesce("last_engaged_at", ${t}::timestamptz), ${t}::timestamptz) where "id" in (${inList})`);
  }
}

// ── Public (token) ───────────────────────────────────────────────────────────────────────────────

/**
 * Reads an unsubscribe token (2.6 readToken: { sendId, address } signed for 'mkt.unsub') and the Send it names.
 */
async function readUnsub(ctx: Ctx, token: string): Promise<{ sendId: string; address: string; contactId: string | null }> {
  const d = readToken('mkt.unsub', token, ctx.now);
  const bad = () => new OpsError('UNAUTHENTICATED', 'This link is not valid or has expired.', 'Use the link in a more recent email.');
  if (typeof d.sendId !== 'string' || typeof d.address !== 'string') throw bad();
  const [s] = await rows<{ id: string; to_address: string; contact_id: string | null }>(ctx.db,
    sql`select "id", "to_address", "contact_id" from "send" where "id" = ${d.sendId}`);
  if (!s || lower(s.to_address) !== lower(d.address)) throw bad();
  return { sendId: s.id, address: lower(d.address), contactId: s.contact_id };
}

async function publicCtx(db: Db, now?: Date): Promise<Ctx> {
  return systemCtx(db, now ?? new Date());
}

/**
 * Public: one-click (RFC 8058 POST) or the unsubscribe page; no session, the signed token is the authority.
 * Idempotent: nothing is appended when the address is already out at that scope. Returns the type ids now out.
 */
export async function applyUnsubscribe(db: Db, token: string, input: { scope: 'all' | string; oneClick: boolean; now?: Date }): Promise<{ address: string; types: string[] }> {
  const ctx = await publicCtx(db, input.now);
  const t = await readUnsub(ctx, token);
  return withTx(ctx, async (tx) => {
    const types = await subscriptionTypes(tx, true);
    const before = (await consentState(tx, [t.address]))[t.address]!;
    const source = input.oneClick ? 'OneClick' : 'PreferenceCentre';
    let changed = false;
    if (input.scope === 'all') {
      if (before.all !== 'out') {
        await appendConsent(tx, { address: t.address, contactId: t.contactId, action: 'OptOut', source, wording: input.oneClick ? WORDING.oneClick : WORDING.unsubscribeAll });
        changed = true;
      }
    } else {
      const type = types.find((x) => x.id === input.scope);
      if (!type) throw invalid('That subscription is not available.', 'Choose one of the topics listed on the page.');
      if (before.types[type.id] !== 'out') {
        await appendConsent(tx, { address: t.address, contactId: t.contactId, subscriptionTypeId: type.id, action: 'OptOut', source, wording: WORDING.unsubscribeType(type.public_label) });
        changed = true;
      }
    }
    if (changed) {
      const [s] = await rows<{ unsubscribed_at: unknown; broadcast_id: string | null }>(tx.db, sql`select "unsubscribed_at", "broadcast_id" from "send" where "id" = ${t.sendId}`);
      if (s && s.unsubscribed_at == null) {
        await ledger.update(tx, 'Send', [t.sendId], { UnsubscribedAt: isoOf(tx.now) });
        // Bookkeeping counter on the broadcast (computed column, no audit), once per send.
        if (s.broadcast_id) await tx.db.execute(sql`update "broadcast" set "unsubscribed" = coalesce("unsubscribed", 0) + 1 where "id" = ${s.broadcast_id}`);
      }
    }
    const after = (await consentState(tx, [t.address]))[t.address]!;
    return { address: t.address, types: types.filter((x) => after.types[x.id] === 'out').map((x) => x.id) };
  });
}

/** Public: each active subscription type's PublicLabel and whether the address receives it (default → DefaultState). */
export async function preferences(db: Db, token: string): Promise<{ address: string; types: { id: string; label: string; state: 'in' | 'out' }[] }> {
  const ctx = await publicCtx(db);
  const t = await readUnsub(ctx, token);
  const types = await subscriptionTypes(ctx, true);
  const s = (await consentState(ctx, [t.address]))[t.address]!;
  return {
    address: t.address,
    types: types.map((x) => {
      const st = s.types[x.id] ?? 'default';
      return { id: x.id, label: x.public_label, state: st === 'default' ? (x.default_state === 'Subscribed' ? 'in' : 'out') : st };
    }),
  };
}

/**
 * Public: saves the preference centre. Appends events only for topics whose shown state changes. Resubscribe (all, or a
 * topic that was turned off) writes a new ConsentEvent with the wording shown. Turning a topic on while unsubscribed
 * from all counts as resubscribing to all; topics in `types` then keep exactly the state the person chose.
 */
export async function savePreferences(db: Db, token: string, input: { types: Record<string, boolean>; resubscribeAll?: boolean; now?: Date }): Promise<void> {
  const ctx = await publicCtx(db, input.now);
  const t = await readUnsub(ctx, token);
  await withTx(ctx, async (tx) => {
    const types = await subscriptionTypes(tx, true);
    const known = new Map(types.map((x) => [x.id, x]));
    for (const id of Object.keys(input.types)) if (!known.has(id)) throw invalid('That subscription is not available.', 'Reload the page and try again.');
    const base = { address: t.address, contactId: t.contactId, source: 'PreferenceCentre' } as const;
    let s = (await consentState(tx, [t.address]))[t.address]!;
    const wantsAny = Object.values(input.types).some(Boolean);
    if (s.all === 'out' && (input.resubscribeAll || wantsAny)) {
      await appendConsent(tx, { ...base, action: 'Resubscribe', wording: WORDING.resubscribeAll });
      s = (await consentState(tx, [t.address]))[t.address]!;
    } else if (input.resubscribeAll && s.all !== 'in') {
      await appendConsent(tx, { ...base, action: 'Resubscribe', wording: WORDING.resubscribeAll });
      s = (await consentState(tx, [t.address]))[t.address]!;
    }
    for (const [id, want] of Object.entries(input.types)) {
      const x = known.get(id)!;
      const st = s.types[id] ?? 'default';
      const shown = st === 'default' ? x.default_state === 'Subscribed' : st === 'in';
      if (shown === want) continue;
      if (want) await appendConsent(tx, { ...base, subscriptionTypeId: id, action: st === 'out' ? 'Resubscribe' : 'OptIn', wording: WORDING.topicOn(x.public_label) });
      else await appendConsent(tx, { ...base, subscriptionTypeId: id, action: 'OptOut', wording: WORDING.topicOff(x.public_label) });
    }
  });
}

/** Resubscribe from the unsubscribe page: all, or one topic. Wording is the button text shown. */
export async function resubscribe(db: Db, token: string, input: { scope: 'all' | string; now?: Date }): Promise<void> {
  if (input.scope === 'all') return savePreferences(db, token, { types: {}, resubscribeAll: true, now: input.now });
  const ctx = await publicCtx(db, input.now);
  const t = await readUnsub(ctx, token);
  await withTx(ctx, async (tx) => {
    const type = (await subscriptionTypes(tx, true)).find((x) => x.id === input.scope);
    if (!type) throw invalid('That subscription is not available.', 'Choose one of the topics listed on the page.');
    const s = (await consentState(tx, [t.address]))[t.address]!;
    if (s.types[type.id] === 'in') return;
    await appendConsent(tx, { address: t.address, contactId: t.contactId, subscriptionTypeId: type.id, action: 'Resubscribe', source: 'PreferenceCentre', wording: WORDING.resubscribeType(type.public_label) });
  });
}
