import { need } from '../../../../../platform/context';
import { invalid } from '../../../../../platform/errors';
import { marketing, records, type Ctx } from '../../../../../services';

/**
 * What the text template screens do, with the caller's context passed in. Kept apart from the 'use server' file so tests can
 * call it with a world() context. Each function calls one service (or the record verbs), which check permissions again.
 */
type Row = Record<string, unknown>;
export type PreviewResult = Awaited<ReturnType<typeof marketing.smsContent.previewText>>;

/** Creates a Draft text template (marketing.edit). */
export async function createTextTemplateFor(ctx: Ctx, input: { name: string; body: string; campaignId?: string }): Promise<Row> {
  return marketing.smsContent.createTextTemplate(ctx, input);
}

/** Text templates newest first, with status and version. */
export async function listTextTemplatesFor(ctx: Ctx): Promise<Row[]> {
  const r = await records.query(ctx, 'TextTemplate', { orderBy: [{ field: 'CreatedDate', dir: 'desc' }], limit: 200 });
  return r.records as Row[];
}

/** One text template as the caller may see it. */
export async function textTemplateFor(ctx: Ctx, id: string): Promise<Row> {
  return records.get(ctx, 'TextTemplate', id);
}

/** Saves name, body or the repeat flag of a Draft template; a Ready template is refused. */
export async function saveTextTemplateFor(ctx: Ctx, id: string, patch: { name?: string; body?: string; allowRepeat?: boolean }): Promise<Row> {
  return marketing.smsContent.updateTextTemplate(ctx, id, patch);
}

/** Runs the checks at the worst case and freezes the template as Ready; the result carries CheckResults. */
export async function markTextReadyFor(ctx: Ctx, id: string): Promise<Row> {
  return marketing.smsContent.markTextReady(ctx, id);
}

/** Archives a Draft or Ready template (marketing.edit). Archived templates cannot be picked for new sends. */
export async function archiveTextTemplateFor(ctx: Ctx, id: string): Promise<Row> {
  need(ctx, 'marketing.edit', 'archive text templates');
  const t = await records.get(ctx, 'TextTemplate', id);
  if (t.Status === 'Archived') throw invalid('This text template is already archived.');
  return records.update(ctx, 'TextTemplate', id, { Status: 'Archived' }, { system: true });
}

/** Renders a body or template for sample values or one contact, with the segment count and warnings. Writes nothing. */
export async function previewTextFor(ctx: Ctx, input: { templateId?: string; body?: string; contactId?: string }): Promise<PreviewResult> {
  return marketing.smsContent.previewText(ctx, input);
}

/** The contacts the preview picker offers (the first 50 by name that the caller may read). Empty when the caller may not read contacts. */
export async function contactOptionsFor(ctx: Ctx): Promise<{ id: string; name: string }[]> {
  try {
    const r = await records.query(ctx, 'Contact', { fields: ['Name'], orderBy: [{ field: 'Name' }], limit: 50 });
    return (r.records as Row[]).map((c) => ({ id: String(c.Id), name: String(c.Name ?? 'Unnamed') }));
  } catch {
    return [];
  }
}
