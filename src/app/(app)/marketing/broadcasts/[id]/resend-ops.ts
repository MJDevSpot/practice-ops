import { marketing, records, type Ctx } from '../../../../../services';

/**
 * The resend section's steps (P8.3), with the caller's context passed in (the 'use server' file wraps them). The service
 * checks the permission and every rule; this only shapes input and lists the emails a resend may use.
 */

type Row = Record<string, unknown>;
export interface ResendInput { rule: 'NotOpened' | 'NotClicked'; emailId?: string; subject?: string }
export interface ResendChoice { id: string; name: string }

/** Ready marketing emails other than the one the original sent, by name. */
export async function resendChoicesFor(ctx: Ctx, originalEmailId: string): Promise<ResendChoice[]> {
  const emails = (await records.query(ctx, 'Email', {
    where: [{ field: 'Status', value: 'Ready' }, { field: 'Class', value: 'Marketing' }], fields: ['Name', 'IsTemplate'], orderBy: [{ field: 'Name' }], limit: 200,
  })).records;
  return emails.filter((e) => e.Id !== originalEmailId && !e.IsTemplate).map((e) => ({ id: String(e.Id), name: String(e.Name) }));
}

/** When a resend may be prepared (null when nobody received the broadcast) and the resend it already has, if any. */
export async function resendStatusFor(ctx: Ctx, broadcastId: string): Promise<{ readyAt: string | null; resend: { id: string; name: string; status: string } | null }> {
  return marketing.broadcasts.resendStatus(ctx, broadcastId);
}

/** Prepares the Draft resend; a blank subject or email means none. */
export async function prepareResendFor(ctx: Ctx, broadcastId: string, input: ResendInput): Promise<Row> {
  const subject = typeof input.subject === 'string' && input.subject.trim() ? input.subject.trim().slice(0, 300) : undefined;
  const emailId = typeof input.emailId === 'string' && input.emailId ? input.emailId : undefined;
  return marketing.broadcasts.prepareResend(ctx, {
    broadcastId, rule: input.rule === 'NotClicked' ? 'NotClicked' : 'NotOpened', ...(emailId ? { emailId } : {}), ...(subject ? { subject } : {}),
  });
}
