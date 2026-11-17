import { AutomationList } from '@/components/automation/pages';

export const metadata = { title: 'Journeys' };

export default function JourneysPage() {
  return <AutomationList kind="Journey" base="/marketing/journeys" eyebrow="Marketing" title="Journeys" lead="One tool for marketing email over time: lay out the emails, set the gaps between them, add people, start it, and people leave on their own." />;
}
