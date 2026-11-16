import { AutomationList } from '@/components/automation/pages';

export const metadata = { title: 'Journeys' };

export default function JourneysPage() {
  return <AutomationList kind="Journey" base="/marketing/journeys" eyebrow="Marketing" title="Journeys" lead="A flow of waits, branches, emails and actions that each contact follows after a trigger." />;
}
