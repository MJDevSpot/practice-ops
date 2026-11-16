/** Website booking intake endpoint (package 3.B1). Wrapped by publicRoute in intake/route.ts. */
import { ingestBooking } from '../../../marketing/booking-intake';
import { OpsError } from '../../../platform/errors';
import type { PublicHandler } from '../../../public/route';

const BODY_MAX = 16 * 1024;

/** POST /p/book/intake: signed booking from the website worker; the raw body is what the signature covers. */
export const intakePost: PublicHandler = async (req, h) => {
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (declared > BODY_MAX) throw new OpsError('VALIDATION', 'The booking body is too large.');
  const text = await req.text();
  return ingestBooking(h.db, text, req.headers.get('x-ops-signature'), { now: h.now });
};
