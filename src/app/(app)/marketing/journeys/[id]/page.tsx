import { AutomationEditor } from '@/components/automation/pages';

export const metadata = { title: 'Journey' };

export default async function JourneyPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <AutomationEditor id={id} kind="Journey" base="/marketing/journeys" listLabel="Journeys" />;
}
