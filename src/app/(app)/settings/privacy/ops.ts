import { need } from '../../../../platform/context';
import { invalid } from '../../../../platform/errors';
import { has, ops, records, type Ctx } from '../../../../services';

/**
 * What the Privacy settings section does, with the caller's context passed in. Everything needs privacy.manage; confirming an
 * erase also needs privacy.confirm and the typed word. A request shows the contact's display name only while it is open.
 */
type Row = Record<string, unknown>;

export interface RequestView {
  id: string; kind: string; status: string; contactName: string | null; counts: Record<string, number>;
  createdAt: string; completedAt: string | null; expiresAt: string | null; error: string | null;
}
export interface PrivacyView { requests: RequestView[]; canConfirm: boolean }

/** The word a person types to confirm a permanent erase. */
export const CONFIRM_WORD = 'ERASE';

const day = (v: unknown): string | null => (v ? String(v).slice(0, 10) : null);

/** Requests, newest first, with counts and dates (privacy.manage). */
export async function privacyView(ctx: Ctx): Promise<PrivacyView> {
  need(ctx, 'privacy.manage', 'see data requests');
  const list = (await records.query(ctx, 'DeletionRequest', { orderBy: [{ field: 'CreatedDate', dir: 'desc' }], limit: 100 })).records as Row[];
  const open = list.filter((r) => ['Pending', 'Confirmed', 'Running'].includes(String(r.Status)) && r.ContactId);
  const names = new Map<string, string>();
  if (open.length) {
    try {
      const found = await records.query(ctx, 'Contact', { fields: ['Name'], where: [{ field: 'Id', op: 'in', value: [...new Set(open.map((r) => String(r.ContactId)))] }], limit: 100 });
      for (const c of found.records) names.set(String(c.Id), String(c.Name ?? ''));
    } catch { /* the caller cannot read contacts: the request shows without a name */ }
  }
  return {
    canConfirm: has(ctx, 'privacy.confirm'),
    requests: list.map((r) => ({
      id: String(r.Id), kind: String(r.Kind), status: String(r.Status),
      contactName: open.includes(r) ? names.get(String(r.ContactId)) ?? null : null,
      counts: (r.Counts as Record<string, number> | null) ?? {},
      createdAt: day(r.CreatedDate) ?? '', completedAt: day(r.CompletedAt), expiresAt: day(r.ExpiresAt), error: r.Error ? String(r.Error) : null,
    })),
  };
}

/** Finds contacts by name for the picker. Returns the id and display name only (privacy.manage). */
export async function searchContactsFor(ctx: Ctx, q: string): Promise<{ id: string; name: string }[]> {
  need(ctx, 'privacy.manage', 'look up a person');
  const term = String(q ?? '').trim().slice(0, 80);
  if (term.length < 2) throw invalid('Type at least two letters of the name.');
  const found = await records.query(ctx, 'Contact', { fields: ['Name'], where: [{ field: 'Name', op: 'contains', value: term }], orderBy: [{ field: 'Name' }], limit: 10 });
  return found.records.map((c) => ({ id: String(c.Id), name: String(c.Name ?? '') }));
}

/** Confirms an erase. Checks privacy.confirm first, then the typed word, then hands over to the privacy service. */
export async function confirmEraseFor(ctx: Ctx, input: { id: string; word: string }): Promise<{ status: string }> {
  need(ctx, 'privacy.confirm', 'confirm a data erase');
  if (input?.word !== CONFIRM_WORD) throw invalid(`Type ${CONFIRM_WORD} in capital letters to confirm.`, 'Nothing was erased.');
  return ops.privacy.confirmErase(ctx, input.id);
}

/** The export file as base64, for the browser to save (privacy.manage, checked by the service). */
export async function downloadExportFor(ctx: Ctx, id: string): Promise<{ fileName: string; contentType: string; base64: string }> {
  const f = await ops.privacy.readExport(ctx, id);
  return { fileName: f.fileName, contentType: f.contentType, base64: Buffer.from(f.bytes).toString('base64') };
}
