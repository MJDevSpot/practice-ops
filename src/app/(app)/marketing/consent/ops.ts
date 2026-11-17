import { has, marketing, OpsError, records, type Ctx } from '../../../../services';

/**
 * What the email suppression and consent screen does (#41), with the caller's context passed in. Kept apart from the
 * 'use server' file so tests can call it with a world() context. Writes go through the existing consent services only
 * (suppress, liftSuppression), which check their permissions again and write the audit they always write.
 */

type Row = Record<string, unknown>;
type State = 'in' | 'out' | 'default';
export interface EmailConsentLookup {
  address: string;
  contact: { id: string; name: string } | null;
  state: { all: State; types: { id: string; label: string; state: State }[] };
  /** The live suppression, if any. */
  live: Row | null;
  /** Every suppression of the address, live and lifted, newest first. */
  suppressions: Row[];
  /** Consent events, newest first (at most 200). Wording is shown as plain text, never interpreted. */
  events: Row[];
}

const ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const NOTE_MAX = 500;

/** A trimmed, lower-cased address, or VALIDATION. */
function addressOf(raw: string): string {
  const a = String(raw ?? '').trim().toLowerCase();
  if (!a || a.length > 254 || !ADDRESS.test(a)) throw new OpsError('VALIDATION', 'That is not an email address.', 'Type the full address, such as name@example.com.');
  return a;
}
function needView(ctx: Ctx): void {
  if (!has(ctx, 'marketing.view')) throw new OpsError('PERMISSION_DENIED', 'You do not have permission to look up email consent.', 'Ask an owner for marketing view access.');
}
function needManage(ctx: Ctx, what: string): void {
  if (!has(ctx, 'marketing.manageConsent')) {
    throw new OpsError('PERMISSION_DENIED', `You do not have permission to ${what}.`, 'Ask an owner for the Record opt-outs and add manual suppressions permission.');
  }
}

/** Consent history, consent state per subscription type, and suppressions for one address (marketing.view). */
export async function consentLookupFor(ctx: Ctx, rawAddress: string): Promise<EmailConsentLookup> {
  needView(ctx);
  const address = addressOf(rawAddress);
  const [events, supp, state, types, contacts] = await Promise.all([
    records.query(ctx, 'ConsentEvent', { where: [{ field: 'EmailAddress', value: address }], orderBy: [{ field: 'OccurredAt', dir: 'desc' }], limit: 200 }),
    records.query(ctx, 'Suppression', { where: [{ field: 'EmailAddress', value: address }], orderBy: [{ field: 'CreatedDate', dir: 'desc' }], limit: 50 }),
    marketing.consent.consentState(ctx, [address]),
    records.query(ctx, 'SubscriptionType', { fields: ['Name', 'PublicLabel'], orderBy: [{ field: 'Name' }], limit: 100 }),
    records.query(ctx, 'Contact', { fields: ['FirstName', 'LastName', 'Email'], where: [{ field: 'Email', op: 'eq', value: address }], limit: 1 })
      .then((r) => r.records, () => [] as Row[]),
  ]);
  const s = state[address] ?? { all: 'default' as const, types: {} };
  const c = contacts[0];
  const suppressions = supp.records as Row[];
  return {
    address,
    contact: c ? { id: String(c.Id), name: [c.FirstName, c.LastName].filter(Boolean).join(' ') || address } : null,
    state: { all: s.all, types: types.records.map((t) => ({ id: String(t.Id), label: String(t.PublicLabel ?? t.Name), state: s.types[String(t.Id)] ?? s.all })) },
    live: suppressions.find((x) => !x.LiftedAt) ?? null,
    suppressions,
    events: events.records as Row[],
  };
}

/** Adds a Manual suppression with a note (marketing.manageConsent). An address already suppressed keeps its suppression. */
export async function addSuppressionFor(ctx: Ctx, input: { address: string; note: string }): Promise<Row> {
  needManage(ctx, 'suppress an address');
  const note = String(input.note ?? '').trim().slice(0, NOTE_MAX);
  return marketing.consent.suppress(ctx, { address: addressOf(input.address), reason: 'Manual', note: note || undefined });
}

/**
 * Lifts the live suppression: a person's confirmed decision on this screen, with a reason. Needs
 * marketing.manageConsent here and the service's own marketing.liftSuppression. Refused through any other door.
 */
export async function liftSuppressionFor(ctx: Ctx, input: { address: string; reason: string; confirmed: boolean }): Promise<Row> {
  if (ctx.channel !== 'Screen') throw new OpsError('PERMISSION_DENIED', 'Only a person on the consent screen can lift a suppression here.', 'Use lift_suppression, which waits for a person to confirm.');
  needManage(ctx, 'lift a suppression');
  const reason = String(input.reason ?? '').trim().slice(0, NOTE_MAX);
  if (!reason) throw new OpsError('VALIDATION', 'Say why it is safe to email this address again.', 'Give a short reason; it is kept in the audit log.');
  if (input.confirmed !== true) throw new OpsError('VALIDATION', 'Lifting a suppression needs your confirmation.', 'Confirm the lift in the dialog.');
  return marketing.consent.liftSuppression(ctx, { address: addressOf(input.address), note: reason });
}
