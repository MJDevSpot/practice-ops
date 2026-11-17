import { marketing, OpsError, records, type Ctx } from '../../../../services';

/**
 * What the broadcast screens do, with the caller's context passed in. Kept apart from the 'use server' file so tests can call it
 * with a world() context. Every function goes through the marketing service, which checks the permission again.
 */

type Row = Record<string, unknown>;
export type AbInput = { variants: { key: string; subject?: string; fromName?: string }[]; samplePercent: number; waitMinutes: number };
export interface DraftInput { name: string; medium?: 'Email' | 'Text'; emailId?: string; textTemplateId?: string; audience: { kind: 'segment' | 'list'; id: string }; excludeListIds?: string[]; excludeSegmentIds?: string[]; campaignId?: string }
export interface SetupInput { scheduledAt?: string; recipientTimeZone?: boolean; throttlePerHour?: number; abTest?: AbInput; includeUnengaged?: boolean }
export interface Review {
  summary: string; audience: number; defaultConsentOnly: number; skips: { reason: string; count: number; sentence: string }[];
  /** How many the exclude lists, then the exclude segments, leave out (#41). */
  excluded: { lists: number; segments: number };
}
export interface ExclusionsInput { excludeListIds: string[]; excludeSegmentIds: string[] }

/** Creates the draft. The email must be a Ready marketing email; the service refuses anything else. */
export async function createDraftFor(ctx: Ctx, input: DraftInput): Promise<Row> {
  if (input.medium === 'Text') {
    const t = await records.get(ctx, 'TextTemplate', input.textTemplateId ?? '');
    if (t.Status !== 'Ready') throw new OpsError('VALIDATION', `"${String(t.Name)}" is not approved to send.`, 'Pick a text template marked Ready, or mark it ready first.');
    return marketing.broadcasts.createBroadcast(ctx, {
      name: input.name, medium: 'Text', textTemplateId: input.textTemplateId, excludeListIds: input.excludeListIds, excludeSegmentIds: input.excludeSegmentIds, campaignId: input.campaignId || undefined,
      ...(input.audience.kind === 'segment' ? { segmentId: input.audience.id } : { listId: input.audience.id }),
    });
  }
  const email = await records.get(ctx, 'Email', input.emailId ?? '');
  if (email.Status !== 'Ready') throw new OpsError('VALIDATION', `"${String(email.Name)}" is not ready to send.`, 'Pick an email marked Ready, or finish and check the email first.');
  return marketing.broadcasts.createBroadcast(ctx, {
    name: input.name, emailId: input.emailId, excludeListIds: input.excludeListIds, excludeSegmentIds: input.excludeSegmentIds, campaignId: input.campaignId || undefined,
    ...(input.audience.kind === 'segment' ? { segmentId: input.audience.id } : { listId: input.audience.id }),
  });
}

/** Saves schedule, time zone mode, throttle, A/B test and unengaged setting. Only a draft or paused broadcast can change. */
export async function saveSetupFor(ctx: Ctx, id: string, patch: SetupInput): Promise<Row> {
  return marketing.broadcasts.updateBroadcast(ctx, id, patch);
}

/** Replaces the lists and segments a draft leaves out. Only a draft can change who it reaches. */
export async function saveExclusionsFor(ctx: Ctx, id: string, input: ExclusionsInput): Promise<Row> {
  return marketing.broadcasts.updateBroadcast(ctx, id, { excludeListIds: input.excludeListIds ?? [], excludeSegmentIds: input.excludeSegmentIds ?? [] });
}

/** Step one of approval: the summary only. Nothing is scheduled and nothing is written. */
export async function reviewBroadcastFor(ctx: Ctx, id: string): Promise<Review> {
  const r = await marketing.broadcasts.prepareSchedule(ctx, id);
  const skips = Object.entries(r.skips).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1])
    .map(([reason, count]) => ({ reason, count, sentence: marketing.reports.reasonSentence(reason) }));
  const counts = await marketing.broadcasts.audienceCounts(ctx, id);
  return { summary: r.summary, audience: r.audience, defaultConsentOnly: r.defaultConsentOnly, skips, excluded: { lists: counts.excludedByLists, segments: counts.excludedBySegments } };
}

/** Step two: schedules. Needs marketing.send, which the service checks for the person clicking. */
export const confirmScheduleFor = (ctx: Ctx, id: string): Promise<Row> => marketing.broadcasts.scheduleBroadcast(ctx, id);

/** Exempts one broadcast from the frequency cap. A reason is required and is kept in the audit log. */
export async function exemptCapFor(ctx: Ctx, id: string, reason: string): Promise<Row> {
  if (!String(reason ?? '').trim()) throw new OpsError('VALIDATION', 'Say why this broadcast should skip the frequency cap.', 'Give a short reason; it is kept in the audit log.');
  return marketing.broadcasts.exemptFromCap(ctx, id, reason);
}
export const pauseBroadcastFor = (ctx: Ctx, id: string, reason: string): Promise<Row> => marketing.broadcasts.pauseBroadcast(ctx, id, reason);
export const resumeBroadcastFor = (ctx: Ctx, id: string): Promise<Row> => marketing.broadcasts.resumeBroadcast(ctx, id);
export const cancelBroadcastFor = (ctx: Ctx, id: string): Promise<Row> => marketing.broadcasts.cancelBroadcast(ctx, id);

export const PAGE_SIZE = 25;
/** One page of per-recipient outcomes with plain reason sentences. The service has no offset, so a later page reads further and slices. */
export async function recipientPageFor(ctx: Ctx, id: string, page: number, status?: string): Promise<{ rows: Row[]; hasMore: boolean }> {
  const p = Math.max(1, Math.trunc(page) || 1);
  const all = await marketing.reports.recipientOutcomes(ctx, { broadcastId: id, status: status || undefined, limit: Math.min(p * PAGE_SIZE + 1, 500) });
  return { rows: all.slice((p - 1) * PAGE_SIZE, p * PAGE_SIZE), hasMore: all.length > p * PAGE_SIZE };
}
