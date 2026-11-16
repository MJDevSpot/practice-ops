'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { OpsError, type Ctx } from '@/services';
import { contactChoices, moveDealFor, panelFor } from './board';

export type Result<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string; hint?: string; details?: Record<string, unknown> } };

/** Same envelope as the other screen actions, plus `details` so the board can read `details.missing`. */
async function run<T>(fn: (ctx: Ctx) => Promise<T>): Promise<Result<T>> {
  try {
    const data = await fn(await screenCtx());
    return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { code: e.code, message: e.message, hint: e.hint, details: e.details } };
    console.error(e);
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}

/** Moves a deal; `values` carries the fields a stage requires. A VALIDATION error lists them in details.missing. */
export async function moveDealAction(input: { deal: string; stage: string; values?: Record<string, unknown> }) {
  const r = await run((c) => moveDealFor(c, input));
  if (r.ok) revalidatePath('/crm/pipeline');
  return r;
}

/** The deal side panel's data in one call. PERMISSION_DENIED or NOT_FOUND come back as an error the panel can show. */
export const dealPanelAction = async (deal: string) => run((c) => panelFor(c, deal));

/** Contacts for the "primary contact" choice in the missing-fields form. */
export const contactChoicesAction = async () => run((c) => contactChoices(c));
