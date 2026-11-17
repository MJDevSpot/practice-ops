/**
 * The logic behind /api/mailbox/connect and /api/mailbox/callback, kept here so it is testable without Next.
 * Every URL is built from OPS_BASE_URL; request Host and forwarding headers are never read (amendment D).
 */
import type { Ctx } from '../../platform/context';
import { errorResponse } from '../../platform/collab/http';
import { OpsError } from '../../platform/errors';
import { baseUrl, configured, missingSettings, type ProviderKind } from './config';
import { finishConnect, startConnect } from './index';
import { startReconnect } from './send';

const notConfigured = (kind: ProviderKind = 'Google') => Response.json({
  ok: false,
  error: {
    code: 'UNAVAILABLE', message: kind === 'Microsoft' ? 'Microsoft 365 mailboxes are not set up on this deployment.' : 'Mailbox sync is not configured on this deployment.',
    hint: `Set ${missingSettings(kind).join(', ')}.`,
  },
}, { status: 503 });
const redirect = (location: string) => new Response(null, { status: 302, headers: { Location: location, 'Cache-Control': 'no-store' } });

/**
 * 302 to the provider's consent screen for the signed-in user, or 503 when not configured. `?reconnect=<id>` re-consents
 * one of the caller's own connections to add sending, `?calendar=<id>` to add calendar access for bookings (startReconnect;
 * the connection's own provider); otherwise it starts a new connect with Google, or Microsoft 365 for `?provider=microsoft`
 * (503 naming the missing Azure settings when those are not set).
 */
export async function connectResponse(req: Request, getCtx: () => Promise<Ctx>): Promise<Response> {
  const params = new URL(req.url).searchParams;
  const kind: ProviderKind = params.get('provider')?.toLowerCase() === 'microsoft' ? 'Microsoft' : 'Google';
  const reconnect = params.get('reconnect');
  const calendar = params.get('calendar');
  if (!configured()) return notConfigured(kind);
  if (!reconnect && !calendar && !configured(process.env, kind)) return notConfigured(kind);
  try {
    const ctx = await getCtx();
    if (calendar) return redirect(await startReconnect(ctx, calendar, 'calendar'));
    return redirect(reconnect ? await startReconnect(ctx, reconnect) : await startConnect(ctx, kind));
  } catch (e) {
    return errorResponse(e, 'mailbox/connect');
  }
}

/** Finishes OAuth for the signed-in user, then 302 to the CRM tab of Settings with `mailbox=connected|cancelled|error&code=…`, which the tab shows as a notice. */
export async function callbackResponse(req: Request, getCtx: () => Promise<Ctx>): Promise<Response> {
  if (!configured()) return notConfigured();
  const settings = (q: string) => redirect(`${baseUrl()}/settings?tab=crm&mailbox=${q}`);
  const params = new URL(req.url).searchParams;
  if (params.get('error')) return settings('cancelled');
  const code = params.get('code');
  const state = params.get('state');
  if (!code || !state) return settings('error&code=VALIDATION');
  try {
    await finishConnect(await getCtx(), { code, state });
    return settings('connected');
  } catch (e) {
    if (e instanceof OpsError) {
      // Our own error text (a field name, a fixed sentence): safe to log, and the only trace of why a connect failed.
      console.error('[mailbox/callback]', e.code, e.message);
      return settings(`error&code=${encodeURIComponent(e.code)}`);
    }
    console.error('[mailbox/callback]', e instanceof Error ? e.name : 'unknown error'); // never the error text: it could carry provider data
    return settings('error&code=INTERNAL');
  }
}
