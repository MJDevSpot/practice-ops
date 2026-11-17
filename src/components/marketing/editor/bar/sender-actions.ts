'use server';

import { screenCtx } from '@/auth/session';
import { marketing, OpsError, records } from '@/services';

export interface SenderDomainOption { id: string; name: string; isDefault: boolean; senders: { localPart: string; name?: string }[] }
export interface SenderIdentity { sendingDomainId: string | null; fromLocalPart: string | null; sendAsOwner: boolean }
type Result<T> = { ok: true; data: T } | { ok: false; error: { message: string; hint?: string } };

const fail = (e: unknown, what: string): { ok: false; error: { message: string; hint?: string } } => {
  if (e instanceof OpsError) return { ok: false, error: { message: e.message, ...(e.hint ? { hint: e.hint } : {}) } };
  console.error(`[marketing-sender ${what}]`, e);
  return { ok: false, error: { message: `The sender could not be ${what}. Try again.` } };
};

/** Phase 8 (#39): the verified sending domains with their allowed senders, and this email's current choice. Read only. */
export async function senderIdentityAction(emailId: string): Promise<Result<{ options: SenderDomainOption[]; current: SenderIdentity }>> {
  try {
    const ctx = await screenCtx();
    const [options, email] = await Promise.all([marketing.domains.senderOptions(ctx), records.get(ctx, 'Email', emailId)]);
    return {
      ok: true,
      data: {
        options: JSON.parse(JSON.stringify(options)) as SenderDomainOption[],
        current: {
          sendingDomainId: typeof email.SendingDomainId === 'string' ? email.SendingDomainId : null,
          fromLocalPart: typeof email.FromLocalPart === 'string' ? email.FromLocalPart : null, sendAsOwner: email.SendAsOwner === true,
        },
      },
    };
  } catch (e) {
    return fail(e, 'loaded');
  }
}

/** Phase 8 (#39): saves the email's sending domain, from address (allowed senders only) and the send-as-owner switch. */
export async function saveEmailSenderAction(emailId: string, input: { sendingDomainId?: string | null; fromLocalPart?: string | null; sendAsOwner?: boolean }): Promise<Result<SenderIdentity>> {
  try {
    const ctx = await screenCtx();
    const e = await marketing.domains.setEmailSender(ctx, { emailId, ...input });
    return {
      ok: true,
      data: {
        sendingDomainId: typeof e.SendingDomainId === 'string' ? e.SendingDomainId : null,
        fromLocalPart: typeof e.FromLocalPart === 'string' ? e.FromLocalPart : null, sendAsOwner: e.SendAsOwner === true,
      },
    };
  } catch (e) {
    return fail(e, 'saved');
  }
}
