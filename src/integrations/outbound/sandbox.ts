/** The sandbox redirect (package 2.1). Enforced here, not left to configuration. */
import { OpsError } from '../../platform/errors';
import type { OutboundMessage } from '../../marketing/types';

/**
 * Production only when VERCEL_ENV === 'production'. Elsewhere rewrites To to MKT_SANDBOX_INBOX (throws UNAVAILABLE if
 * unset), drops Cc and Bcc, and prefixes the subject with the original address. No setting turns it off.
 */
export function sandboxRedirect(msg: OutboundMessage, env: Record<string, string | undefined> = process.env): { msg: OutboundMessage; redirected: boolean } {
  if (env.VERCEL_ENV === 'production') return { msg, redirected: false };
  const inbox = env.MKT_SANDBOX_INBOX?.trim();
  if (!inbox) {
    throw new OpsError('UNAVAILABLE', 'Email cannot be sent from a non-production environment without a sandbox inbox.',
      'Set MKT_SANDBOX_INBOX to an address you control; every message outside production is redirected there.');
  }
  const headers = Object.fromEntries(Object.entries(msg.headers).filter(([k]) => !['cc', 'bcc'].includes(k.toLowerCase())));
  const { cc: _cc, bcc: _bcc, ...rest } = msg; // never carry other recipients out of a sandbox
  return { msg: { ...rest, to: inbox, subject: `[sandbox: ${msg.to}] ${msg.subject}`, headers }, redirected: true };
}
