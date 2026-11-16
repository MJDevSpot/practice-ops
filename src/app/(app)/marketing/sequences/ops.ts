import { marketing, OpsError, records, search, type Ctx } from '../../../../services';

/** What the sequence screens do, with the caller's context passed in (see broadcasts/ops.ts). The services re-check every permission. */

type Row = Record<string, unknown>;
export type StepForm = Parameters<typeof marketing.sequences.saveStep>[2];
export interface SkippedContact { contactId: string; reason: string; message: string }
export interface EnrolResult { enrolled: number; skipped: SkippedContact[] }

export const createSequenceFor = (ctx: Ctx, input: { name: string; kind: 'Marketing' | 'Sales'; subscriptionTypeId?: string }): Promise<Row> =>
  marketing.sequences.createSequence(ctx, input);

/** Adds or changes one step. The service refuses it unless the sequence is Draft or Paused ("Pause the sequence to edit it"). */
export const saveStepFor = (ctx: Ctx, sequenceId: string, step: StepForm): Promise<Row> => marketing.sequences.saveStep(ctx, sequenceId, step);
export const activateSequenceFor = (ctx: Ctx, id: string): Promise<Row> => marketing.sequences.activateSequence(ctx, id);
export const pauseSequenceFor = (ctx: Ctx, id: string): Promise<Row> => marketing.sequences.pauseSequence(ctx, id);

/** Enrols the contacts and returns the ones left out, each with a plain sentence. */
export async function enrolFor(ctx: Ctx, input: { sequenceId: string; contactIds: string[]; mailboxConnectionId?: string }): Promise<EnrolResult> {
  const r = await marketing.sequences.enroll(ctx, input);
  return { enrolled: r.enrolled, skipped: r.skipped.map((s) => ({ ...s, message: marketing.reports.reasonSentence(s.reason) })) };
}

/** Enrols every member of a list (up to 2,000 at a time). */
export async function enrolListFor(ctx: Ctx, input: { sequenceId: string; listId: string; mailboxConnectionId?: string }): Promise<EnrolResult> {
  const ids = await marketing.segments.audienceContactIds(ctx, { listId: input.listId });
  if (!ids.length) throw new OpsError('VALIDATION', 'That list has no contacts to enrol.', 'Pick a list with members.');
  if (ids.length > 2000) throw new OpsError('VALIDATION', `That list has ${ids.length} contacts; enrol at most 2,000 at a time.`, 'Use a smaller list.');
  return enrolFor(ctx, { sequenceId: input.sequenceId, contactIds: ids, mailboxConnectionId: input.mailboxConnectionId });
}

/** Contacts matching the typed text, for the enrol picker. */
export async function searchContactsFor(ctx: Ctx, q: string): Promise<{ id: string; name: string; email: string | null }[]> {
  const term = q.trim();
  if (term.length < 2) return [];
  const hits = (await search.search(ctx, term, { objects: ['Contact'], limit: 8 })).results;
  const out: { id: string; name: string; email: string | null }[] = [];
  for (const h of hits) {
    const c = await records.get(ctx, 'Contact', h.Id);
    out.push({ id: h.Id, name: String(c.Name ?? h.Name), email: (c.Email as string | null) ?? null });
  }
  return out;
}

export const pauseEnrollmentFor = (ctx: Ctx, ids: string[]): Promise<number> => marketing.sequences.pauseEnrollment(ctx, ids);
export const restartFor = (ctx: Ctx, ids: string[], step: number): Promise<number> => marketing.sequences.restartFromStep(ctx, ids, step);
export async function exitFor(ctx: Ctx, id: string, reason: string): Promise<{ exited: true }> {
  if (!String(reason ?? '').trim()) throw new OpsError('VALIDATION', 'Say why this contact is leaving the sequence.', 'Give a short reason; it is kept in the audit log.');
  await marketing.sequences.exitEnrollment(ctx, id, reason);
  return { exited: true };
}
