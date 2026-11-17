import { records, type Ctx } from '../../../../../services';

/** The sequences the contact page's "Enrol in a sequence" dialog offers: Sales only, not archived (marketing email over time is a journey). */
export async function salesSequenceOptions(ctx: Ctx): Promise<Record<string, unknown>[]> {
  return records.query(ctx, 'Sequence', { fields: ['Name', 'Kind', 'Status'], where: [{ field: 'Kind', op: 'eq', value: 'Sales' }], orderBy: [{ field: 'Name' }], limit: 500 })
    .then((r) => r.records.filter((s) => s.Status !== 'Archived'), () => []);
}
