import { AutomationList } from '@/components/automation/pages';

export const metadata = { title: 'Automation rules' };

export default function AutomationRulesPage() {
  return <AutomationList kind="Rule" base="/settings/automation" eyebrow="Settings" title="Automation rules" lead="Rules that act on deals and accounts when something changes: create a task, set a field, notify the owner." />;
}
