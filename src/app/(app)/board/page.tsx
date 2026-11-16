import { screenCtx } from '@/auth/session';
import { BoardView } from '@/components/board/board-view';
import type { BoardViewData } from '@/components/board/shared';
import { Card, EmptyState, PageHeader } from '@/components/ui';
import { board, has } from '@/services';

export const metadata = { title: 'Board' };

export default async function BoardPage({ searchParams }: { searchParams: Promise<{ board?: string }> }) {
  const sp = await searchParams;
  const ctx = await screenCtx();
  if (!has(ctx, 'board.view')) {
    return (
      <>
        <PageHeader title="Board" lead="Cards that link to projects, tasks, accounts and web pages." />
        <Card><EmptyState title="You need permission to see the board">Ask an administrator to give you the View board permission.</EmptyState></Card>
      </>
    );
  }
  const view = await board.boardView(ctx, sp.board);
  return <BoardView view={view as unknown as BoardViewData} />;
}
