'use server';

import { screenCtx } from '@/auth/session';
import { OpsError, records } from '@/services';

export interface AudienceOption { id: string; name: string; lastRefreshedAt?: string | null }
export interface AudienceOptions { segments: AudienceOption[]; lists: AudienceOption[]; stages: string[] }

/**
 * Phase 7 (#35): the segments, lists and lifecycle stages a content rule can name, as the signed-in person may see them.
 * Read only. Segments carry their last refresh time: rules use the segment as of its last refresh.
 */
export async function audienceOptionsAction(): Promise<{ ok: true; data: AudienceOptions } | { ok: false; error: { message: string } }> {
  try {
    const ctx = await screenCtx();
    const seg = await records.query(ctx, 'Segment', { fields: ['Name', 'LastRefreshedAt'], orderBy: [{ field: 'Name' }], limit: 500 });
    const lst = await records.query(ctx, 'List', { fields: ['Name'], orderBy: [{ field: 'Name' }], limit: 500 });
    const stages = records.obj('Contact').fields.LifecycleStage?.values ?? [];
    return {
      ok: true,
      data: {
        segments: seg.records.map((r) => ({ id: String(r.Id), name: String(r.Name ?? r.Id), lastRefreshedAt: (r.LastRefreshedAt as string | null) ?? null })),
        lists: lst.records.map((r) => ({ id: String(r.Id), name: String(r.Name ?? r.Id) })),
        stages: [...stages],
      },
    };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { message: e.message } };
    console.error('[marketing-editor audience]', e);
    return { ok: false, error: { message: 'The segments and lists could not be loaded. Try again.' } };
  }
}
