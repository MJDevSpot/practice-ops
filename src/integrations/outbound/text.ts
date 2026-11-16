/**
 * The only path from Ops to a text provider (package 4.1). Checks the gate ticket, applies the sandbox redirect, calls
 * the channel. Only this file imports src/integrations/twilio; only dispatch.ts calls deliverText.
 */
import type { Ctx } from '../../platform/context';
import { OpsError } from '../../platform/errors';
import { assertTicket } from '../../marketing/gate';
import type { GateTicket } from '../../marketing/types';
import type { OutboundText } from '../../marketing/p4-types';

export { getTextChannel, setTextChannel } from '../twilio';
// Webhook verification and fake-provider constants for src/marketing/sms-inbound.ts (only this file imports twilio).
export { verifyTwilioSignature, FAKE_TWILIO_ACCOUNT_SID, FAKE_TWILIO_AUTH_TOKEN, FAKE_TEXT_NUMBER } from '../twilio';

export interface TextChannel { name: 'Twilio'; send(msg: OutboundText): Promise<{ providerMessageId: string }> }

/** The only path to a text provider: checks the ticket, applies the sandbox redirect, calls the channel. */
export async function deliverText(ctx: Ctx, ticket: GateTicket, sendId: string, channel: TextChannel, msg: OutboundText): Promise<{ providerMessageId: string; redirected: boolean }> {
  assertTicket(ticket, sendId, msg.to, ctx.now);
  const r = sandboxRedirectText({ ...msg, tags: { ...msg.tags, send_id: sendId } });
  const sent = await channel.send(r.msg);
  return { providerMessageId: sent.providerMessageId, redirected: r.redirected };
}

/** Production only when VERCEL_ENV === 'production'. Elsewhere To becomes MKT_SMS_SANDBOX_NUMBER (refuses if unset) and
 *  the body is prefixed with the original number. Not configurable off. */
export function sandboxRedirectText(msg: OutboundText, env: Record<string, string | undefined> = process.env): { msg: OutboundText; redirected: boolean } {
  if (env.VERCEL_ENV === 'production') return { msg, redirected: false };
  const sandbox = env.MKT_SMS_SANDBOX_NUMBER?.trim();
  if (!sandbox) {
    throw new OpsError('UNAVAILABLE', 'Texts cannot be sent from a non-production environment without a sandbox number.',
      'Set MKT_SMS_SANDBOX_NUMBER to a mobile number you control; every text outside production is redirected there.');
  }
  return { msg: { ...msg, to: sandbox, body: `[to ${msg.to}] ${msg.body}`, tags: { ...msg.tags, redirectedFrom: msg.to } }, redirected: true };
}
