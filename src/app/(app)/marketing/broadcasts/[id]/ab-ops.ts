import { marketing, OpsError, records, type Ctx } from '../../../../../services';

/**
 * The content A/B section's steps, with the caller's context passed in (the 'use server' file wraps them). A variant can change the
 * subject, the sender name or the whole email version. Every chosen version must belong to a Ready email of the broadcast email's class.
 */

type Row = Record<string, unknown>;
export interface AbVariantInput { key: string; subject?: string; fromName?: string; emailVersionId?: string }
export interface AbSetupInput { variants: AbVariantInput[]; samplePercent: number; waitMinutes: number }
export interface AbChoice { versionId: string; emailId: string; emailName: string; versionNumber: number; label: string; current: boolean }

export const AB_MAX_VARIANTS = 5;
const bad = (m: string, hint?: string) => new OpsError('VALIDATION', m, hint);

async function loadDraft(ctx: Ctx, broadcastId: string): Promise<Row> {
  const b = await records.get(ctx, 'Broadcast', broadcastId);
  if (b.Medium === 'Text') throw bad('A text broadcast has no A/B test of whole emails.', 'A/B email versions are for email broadcasts only.');
  if (b.Status !== 'Draft') throw new OpsError('CONFLICT', 'This broadcast is no longer a draft, so its A/B test cannot change.', 'Make the change before the broadcast is scheduled.');
  return b;
}

/** The versions a variant may use: every saved version of the broadcast's own email, and the current version of each other Ready email of the same class. */
export async function abChoicesFor(ctx: Ctx, broadcastId: string): Promise<AbChoice[]> {
  const b = await records.get(ctx, 'Broadcast', broadcastId);
  const own = await records.get(ctx, 'Email', String(b.EmailId ?? ''));
  const cls = own.Class;
  const emails = (await records.query(ctx, 'Email', { where: [{ field: 'Status', value: 'Ready' }, { field: 'Class', value: cls }], orderBy: [{ field: 'Name' }], limit: 200 })).records;
  const out: AbChoice[] = [];
  for (const e of emails) {
    const isOwn = e.Id === own.Id;
    const versions = isOwn
      ? (await records.query(ctx, 'EmailVersion', { where: [{ field: 'EmailId', value: e.Id }], orderBy: [{ field: 'VersionNumber', dir: 'desc' }], limit: 50 })).records
      : e.CurrentVersionId ? [await records.get(ctx, 'EmailVersion', String(e.CurrentVersionId))] : [];
    for (const v of versions) {
      const num = Number(v.VersionNumber);
      const current = v.Id === e.CurrentVersionId;
      out.push({ versionId: String(v.Id), emailId: String(e.Id), emailName: String(e.Name), versionNumber: num, current, label: `${String(e.Name)}, version ${num}${current ? ' (current)' : ''}` });
    }
  }
  return out;
}

/** Saves the A/B test on a draft broadcast. The marketing service validates counts, keys, sample and wait and re-checks the permission. */
export async function saveAbTestFor(ctx: Ctx, broadcastId: string, input: AbSetupInput): Promise<Row> {
  const b = await loadDraft(ctx, broadcastId);
  if (!Array.isArray(input?.variants) || input.variants.length < 2 || input.variants.length > AB_MAX_VARIANTS) {
    throw bad(`An A/B test needs between 2 and ${AB_MAX_VARIANTS} variants.`, 'Add or remove variants.');
  }
  const keys = input.variants.map((v) => String(v?.key ?? '').trim());
  if (new Set(keys).size !== keys.length) throw bad('Each variant needs a different key.', 'Rename the repeated key.');
  const own = await records.get(ctx, 'Email', String(b.EmailId ?? ''));
  const allowed = new Set((await abChoicesFor(ctx, broadcastId)).map((c) => c.versionId));
  for (const v of input.variants) {
    if (!v.emailVersionId) continue;
    if (!allowed.has(v.emailVersionId)) {
      throw bad(`Variant ${String(v.key)} uses an email version that cannot be tested here.`, `Pick a saved version of a Ready ${String(own.Class).toLowerCase()} email.`);
    }
  }
  return marketing.broadcasts.updateBroadcast(ctx, broadcastId, {
    abTest: {
      variants: input.variants.map((v, i) => ({
        key: keys[i]!,
        ...(v.subject?.trim() ? { subject: v.subject.trim() } : {}),
        ...(v.fromName?.trim() ? { fromName: v.fromName.trim() } : {}),
        ...(v.emailVersionId ? { emailVersionId: v.emailVersionId } : {}),
      })),
      samplePercent: input.samplePercent, waitMinutes: input.waitMinutes,
    },
  });
}
