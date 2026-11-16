/** Double opt-in tokens and confirmation (package 3.2). */
import { sql } from 'drizzle-orm';
import { rows, type Db, type Row } from '../db/client';
import { withTx } from '../platform/context';
import { OpsError } from '../platform/errors';
import { systemCtx } from '../platform/jobs';
import * as ledger from '../platform/ledger';
import { OBJECTS } from '../platform/objects';
import { loadRaw } from '../platform/records';
import { signToken, verifyToken } from '../public/tokens';
import { consentState, recordConsent } from './consent';
import { validateFields } from './forms';
import { applyFormActions, formSubmittedSignal } from './submit';

const PURPOSE = 'p3.doi';
const TTL_SECONDS = 7 * 86_400;
/** Stored when a double opt-in form has no consent checkbox: the confirmation itself is the person's act. */
const FALLBACK_WORDING = 'Confirmed the subscription by following the link in the confirmation email.';

const lower = (s: unknown) => String(s ?? '').trim().toLowerCase();
const bad = () => new OpsError('UNAUTHENTICATED', 'This link is not valid or has expired.', 'Submit the form again to get a new confirmation email.');

/** The signed confirmation token for one submission and address (purpose p3.doi, 7 days). */
export function doiToken(submissionId: string, address: string): string {
  return signToken(PURPOSE, { s: submissionId, a: lower(address) }, TTL_SECONDS);
}

/** Confirms once: records OptIn Source DoubleOptIn, which clears an opt-out of that type but never an all-scope one. */
export async function confirmDoubleOptIn(db: Db, token: string, now?: Date): Promise<{ address: string; confirmed: boolean; globalOptOut: boolean }> {
  const at = now ?? new Date();
  const d = verifyToken<{ s?: unknown; a?: unknown }>(PURPOSE, token, at);
  if (typeof d.s !== 'string' || typeof d.a !== 'string' || !d.s || !d.a) throw bad();
  const subId = d.s;
  const address = d.a;
  const sys = await systemCtx(db, at);
  const sub = await loadRaw(sys, OBJECTS.FormSubmission!, subId, { unscoped: true });
  if (!sub || (sub.Status !== 'PendingConfirm' && sub.Status !== 'Confirmed') || !sub.ContactId) throw bad();
  const form = await loadRaw(sys, OBJECTS.Form!, String(sub.FormId), { unscoped: true });
  if (!form) throw bad();
  const ef = validateFields(form.Fields).find((f) => f.type === 'email');
  if (!ef || lower((sub.Values as Row | null)?.[ef.id]) !== address) throw bad();
  const globalOut = async () => (await consentState(sys, [address]))[address]?.all === 'out';
  if (sub.Status === 'Confirmed') return { address, confirmed: true, globalOptOut: await globalOut() };

  const contactId = String(sub.ContactId);
  const done = await withTx(sys, async (tx) => {
    const [locked] = await rows<{ status: string }>(tx.db, sql`select "status" from "form_submission" where "id" = ${subId} for update`);
    if (locked?.status !== 'PendingConfirm') return false;
    const typeId = typeof form.SubscriptionTypeId === 'string' && form.SubscriptionTypeId ? form.SubscriptionTypeId : undefined;
    const wording = String(sub.ConsentWording || form.ConsentWording || FALLBACK_WORDING);
    const ev = await recordConsent(tx, { address, contactId, subscriptionTypeId: typeId, action: 'OptIn', source: 'DoubleOptIn', wording });
    await ledger.update(tx, 'FormSubmission', [subId], { Status: 'Confirmed', ConfirmedAt: at.toISOString(), ConsentEventId: ev.Id });
    await formSubmittedSignal(tx, form, subId, contactId);
    return true;
  });
  if (done) await applyFormActions(sys, form, contactId);
  return { address, confirmed: true, globalOptOut: await globalOut() };
}
