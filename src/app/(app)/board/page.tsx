import { Card, EmptyState, PageHeader } from '@/components/ui';

export const metadata = { title: 'Board' };

export default function Page() {
  return (
    <>
      <PageHeader title="Board" lead="The internal kanban: cards that link to projects, tasks, accounts and Basecamp items." />
      <Card><EmptyState title="The board arrives in build phase 5">Its tables, permissions and default columns are already in the database. Screens and agent tools ship together in that phase.</EmptyState></Card>
    </>
  );
}
