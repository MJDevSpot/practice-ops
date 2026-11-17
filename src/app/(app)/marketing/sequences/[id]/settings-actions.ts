'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { marketing, OpsError, type Ctx } from '@/services';

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };

/** The signed-in user's context; errors come back as plain sentences. The services re-check every permission. */
async function run<T>(fn: (ctx: Ctx) => Promise<T>): Promise<Result<T>> {
  try {
    const data = await fn(await screenCtx());
    revalidatePath('/marketing/sequences', 'layout');
    return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { code: e.code, message: e.message, hint: e.hint } };
    console.error('[marketing-sequence-settings]', e);
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}

/** Saves a sales sequence's window, cap, pace and campaign (#33). */
export async function saveSequenceSettingsAction(input: {
  sequenceId: string; sendWindow: { days: number[]; startMinute: number; endMinute: number } | null; mailboxDailyCap: number; paceMinutes: number; campaignId: string | null; reEnrol?: 'Never' | 'AfterEnd';
}) {
  return run((c) => marketing.sequences.updateSequenceSettings(c, {
    sequenceId: input.sequenceId, sendWindow: input.sendWindow, mailboxDailyCap: input.mailboxDailyCap, paceMinutes: input.paceMinutes, campaignId: input.campaignId,
    ...(input.reEnrol ? { reEnrol: input.reEnrol } : {}),
  }));
}

/** Sets a mailbox's daily cap across all its sequences (Q2): its owner, or someone with marketing.configure. */
export async function saveMailboxCapAction(input: { mailboxConnectionId: string; dailySendCap: number }) {
  return run((c) => marketing.sequences.setMailboxDailyCap(c, input));
}
