/**
 * The logic behind /api/mailbox/connect and /api/mailbox/callback, kept here so it is testable without Next.
 * Every URL is built from OPS_BASE_URL; request Host and forwarding headers are never read (amendment D).
 */
import type { Ctx } from '../../platform/context';
import { errorResponse } from '../../platform/collab/http';
import { OpsError } from '../../platform/errors';
import { baseUrl, configured, missingMailboxSettings } from './config';
import { finishConnect, startConnect } from './index';

const notConfigured = () => Response.json({
  ok: false,
  error: { code: 'UNAVAILABLE', message: 'Mailbox sync is not configured on this deployment.', hint: `Set ${missingMailboxSettings().join(', ')}.` },
}, { status: 503 });
const redirect = (location: string) => new Response(null, { status: 302, headers: { Location: location, 'Cache-Control': 'no-store' } });

/** 302 to the provider's consent screen for the signed-in user, or 503 when not configured. */
export async function connectResponse(_req: Request, getCtx: () => Promise<Ctx>): Promise<Response> {
  if (!configured()) return notConfigured();
  try {
    return redirect(await startConnect(await getCtx()));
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
