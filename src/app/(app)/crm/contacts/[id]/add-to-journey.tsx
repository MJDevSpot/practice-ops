import { screenCtx } from '@/auth/session';
import { ActionDialog } from '@/components/crm/client';
import type { Target } from '@/components/crm/record-logic';
import { has, records } from '@/services';
import { addToJourneyAction } from './journey-action';

/** "Journey" button for the contact page: lists the running contact journeys and starts this contact in the one chosen. Hidden without automation.activate or when none is running. */
export async function AddToJourney({ target }: { target: Target }) {
  const ctx = await screenCtx();
  if (!has(ctx, 'automation.activate')) return null;
  const list = await records.query(ctx, 'Automation', {
    fields: ['Name'], where: [{ field: 'Kind', op: 'eq', value: 'Journey' }, { field: 'SubjectType', op: 'eq', value: 'Contact' }, { field: 'Status', op: 'eq', value: 'Active' }],
    orderBy: [{ field: 'Name' }], limit: 200,
  }).then((r) => r.records, () => []);
  if (list.length === 0) return null;
  return (
    <ActionDialog target={target} action={addToJourneyAction} title="Add to a journey" trigger="Journey" done="Added to the journey"
      lead="The contact starts at the first step now. The journey's entry rules and suppression still apply, and its emails still go through the consent checks."
      fields={[{ name: 'journey', label: 'Journey', type: 'select', required: true, options: list.map((j) => ({ value: String(j.Id), label: String(j.Name) })) }]} />
  );
}
