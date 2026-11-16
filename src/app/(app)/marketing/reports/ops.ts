import { marketing, type Ctx } from '../../../../services';

type Row = Record<string, unknown>;
export const PAGE_SIZE = 100;

/** One page of per-recipient outcomes with plain reason sentences. Reads one extra row to know whether a next page exists. */
export async function recipientPageFor(ctx: Ctx, input: { broadcastId?: string; sequenceId?: string; status?: string; page: number }): Promise<{ rows: Row[]; hasMore: boolean }> {
  const p = Math.max(1, Math.trunc(input.page) || 1);
  const all = await marketing.reports.recipientOutcomes(ctx, {
    broadcastId: input.broadcastId, sequenceId: input.sequenceId, status: input.status || undefined, limit: PAGE_SIZE + 1, offset: (p - 1) * PAGE_SIZE,
  });
  return { rows: all.slice(0, PAGE_SIZE), hasMore: all.length > PAGE_SIZE };
}
