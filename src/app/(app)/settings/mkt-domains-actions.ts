'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { marketing, OpsError, records, type Ctx } from '@/services';

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };
export type DmarcStep = { step: 'Monitor' | 'Quarantine' | 'Reject'; record: string; ready: boolean; reason: string };
export interface DomainIdentityInput {
  fromLocalPart?: string; fromName?: string; replyTo?: string | null; allowedSenders?: { localPart: string; name?: string }[];
  warmupPlan?: number[] | null; dmarcStage?: 'None' | 'Quarantine' | 'Reject';
}

/** The signed-in user's context; errors come back as plain sentences, never stack traces. */
async function run<T>(fn: (ctx: Ctx) => Promise<T>, revalidate = true): Promise<Result<T>> {
  try {
    const data = await fn(await screenCtx());
    if (revalidate) revalidatePath('/settings');
    return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { code: e.code, message: e.message, hint: e.hint } };
    console.error('[settings mkt-domains]', e);
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}

// Phase 8 (#39). Permissions are enforced by the services: marketing.configure to change a domain, marketing.view to read.
export async function updateDomainIdentityAction(id: string, input: DomainIdentityInput) {
  return run((c) => marketing.domains.updateSendingDomain(c, { domainId: id, ...input }));
}
export async function setDefaultDomainAction(id: string) {
  return run((c) => marketing.domains.setDefaultDomain(c, id));
}
export async function disableDomainAction(id: string) {
  return run((c) => marketing.domains.disableDomain(c, id));
}
export async function removeDomainAction(id: string) {
  return run((c) => marketing.domains.removeDomain(c, id));
}
/** The DMARC steps for one domain, with the exact TXT value for each. Read only. */
export async function dmarcStepsAction(id: string) {
  return run(async (c): Promise<DmarcStep[]> => marketing.domains.dmarcSteps(await records.get(c, 'SendingDomain', id), c.now), false);
}
