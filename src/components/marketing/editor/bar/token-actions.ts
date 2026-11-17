'use server';

import { screenCtx } from '@/auth/session';
import type { TokenDef } from '@/marketing/types';
import { has, marketing, OpsError } from '@/services';

const { mergeDefaults, saveMergeDefaults, tokenCatalog } = marketing.tokenCatalog;

export interface TokenOptions { tokens: TokenDef[]; defaults: Record<string, string> }
type Result<T> = { ok: true; data: T } | { ok: false; error: { message: string; hint?: string } };

const fail = (e: unknown, what: string): { ok: false; error: { message: string; hint?: string } } => {
  if (e instanceof OpsError) return { ok: false, error: { message: e.message, ...(e.hint ? { hint: e.hint } : {}) } };
  console.error(`[marketing-tokens ${what}]`, e);
  return { ok: false, error: { message: `The tokens could not be ${what}. Try again.` } };
};

/**
 * Phase 7 (#36): the tokens the signed-in person may insert (their field visibility applied) and the default fallbacks
 * from marketing settings. Read only; needs marketing.view.
 */
export async function tokenOptionsAction(): Promise<Result<TokenOptions>> {
  try {
    const ctx = await screenCtx();
    if (!has(ctx, 'marketing.view')) return { ok: false, error: { message: 'Seeing personalisation tokens needs the marketing view permission.' } };
    return { ok: true, data: { tokens: await tokenCatalog(ctx), defaults: await mergeDefaults(ctx) } };
  } catch (e) {
    return fail(e, 'loaded');
  }
}

/** Phase 7 (#36): replaces the default fallbacks. Needs marketing.configure; each value is plain text of at most 100 characters. */
export async function saveTokenDefaultsAction(defaults: Record<string, string>): Promise<Result<Record<string, string>>> {
  try {
    const ctx = await screenCtx();
    return { ok: true, data: await saveMergeDefaults(ctx, defaults) };
  } catch (e) {
    return fail(e, 'saved');
  }
}
