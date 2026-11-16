/** Shared by the /api/files routes: the standard error envelope with no stack traces. */
import { OpsError, type ErrorCode } from '../errors';

const STATUS: Record<ErrorCode, number> = {
  PERMISSION_DENIED: 403, NOT_FOUND: 404, VALIDATION: 400, AMBIGUOUS: 409, CONFLICT: 409, PERIOD_CLOSED: 409,
  CONFIRMATION_REQUIRED: 409, CONFIRMATION_INVALID: 409, UNAUTHENTICATED: 401, UNSUPPORTED: 422, RATE_LIMITED: 429, UNAVAILABLE: 503,
  INTERNAL: 500,
  TOKEN_REVOKED: 409, // Phase 5: an ad platform refused the stored token; reconnect.
};

/** Turns any thrown value into the envelope {ok:false, error:{code,message,hint}}; unknown errors are logged and reported as INTERNAL. */
export function errorResponse(e: unknown, route: string): Response {
  if (e instanceof OpsError) {
    return Response.json({ ok: false, error: { code: e.code, message: e.message, hint: e.hint } }, { status: STATUS[e.code] ?? 500 });
  }
  console.error(`[${route}]`, e);
  return Response.json({ ok: false, error: { code: 'INTERNAL', message: 'Something went wrong on our side.', hint: 'Try again in a moment.' } }, { status: 500 });
}
