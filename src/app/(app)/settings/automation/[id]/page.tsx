import { AutomationEditor } from '@/components/automation/pages';

export const metadata = { title: 'Automation rule' };

export default async function AutomationRulePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <AutomationEditor id={id} kind="Rule" base="/settings/automation" listLabel="Automation rules" eyebrow="Automation rules" />;
}
