import { has, marketing, OpsError, records, search, type Ctx } from '../../../../services';

/** What the sequence screens do, with the caller's context passed in (see broadcasts/ops.ts). The services re-check every permission. */

type Row = Record<string, unknown>;
export type StepForm = Parameters<typeof marketing.sequences.saveStep>[2];
export interface SkippedContact { contactId: string; reason: string; message: string }
export interface EnrolResult { enrolled: number; skipped: SkippedContact[] }

/** How the sequence screens show a sequence. */
export interface SequenceScreenMode { retired: boolean; statusLabel: string; canEdit: boolean; canSend: boolean; note: string | null }

/**
 * P8.6: a Marketing sequence (retired, #42) is history: it shows as "Retired", read-only, with a note pointing to journeys.
 * A Sales sequence shows its own status; marketing.salesSequences lets a person change it and enrol.
 */
export function sequenceScreenMode(ctx: Ctx, seq: { Kind?: unknown; Status?: unknown }): SequenceScreenMode {
  if (seq.Kind !== 'Sales') {
    return { retired: true, statusLabel: 'Retired', canEdit: false, canSend: false,
      note: 'Marketing sequences are retired. This one is kept to read. Send marketing email over time from a journey.' };
  }
  const sales = has(ctx, 'marketing.salesSequences');
  return { retired: false, statusLabel: String(seq.Status ?? ''), canEdit: sales, canSend: sales, note: null };
}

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

export interface ExitRulesForm { endForCompanyOnReply: boolean; lifecycleStage?: string; listId?: string }
type Rule = { field?: string; op?: string; value?: unknown; inList?: string; any?: Rule[] };

/**
 * The goal rule the exit form writes: leave when the contact reaches a lifecycle stage, or is on a list, or either.
 * Null when neither is chosen.
 */
export function goalFromForm(f: ExitRulesForm): Rule | null {
  const parts: Rule[] = [];
  if (f.lifecycleStage) parts.push({ field: 'LifecycleStage', op: 'eq', value: f.lifecycleStage });
  if (f.listId) parts.push({ inList: f.listId });
  return parts.length === 0 ? null : parts.length === 1 ? parts[0]! : { any: parts };
}

/** Reads a stored goal back into the form. `custom` is true when the rule is one the form cannot show (set by an agent). */
export function formFromGoal(goal: unknown): { lifecycleStage: string; listId: string; custom: boolean } {
  const out = { lifecycleStage: '', listId: '', custom: false };
  if (goal == null) return out;
  const g = goal as Rule;
  const parts = Array.isArray(g.any) ? g.any : [g];
  for (const p of parts) {
    const keys = Object.keys(p ?? {});
    if (p?.field === 'LifecycleStage' && p.op === 'eq' && typeof p.value === 'string' && keys.length === 3 && !out.lifecycleStage) out.lifecycleStage = p.value;
    else if (typeof p?.inList === 'string' && keys.length === 1 && !out.listId) out.listId = p.inList;
    else return { lifecycleStage: '', listId: '', custom: true };
  }
  return out;
}

/** Saves the exit form. A custom rule is left alone unless the form now names a stage or a list. */
export async function setExitRulesFor(ctx: Ctx, id: string, f: ExitRulesForm, keepCustomGoal = false): Promise<Row> {
  const goal = goalFromForm(f);
  return marketing.sequences.setExitRules(ctx, { sequenceId: id, endForCompanyOnReply: f.endForCompanyOnReply, ...(keepCustomGoal && goal === null ? {} : { goal }) });
}
