import Link from 'next/link';
import { screenCtx } from '@/auth/session';
import { Card, EmptyState, PageHeader } from '@/components/ui';
import { has, time } from '@/services';
import { ApprovalList } from './approval-list';

export const metadata = { title: 'Approve time' };

export default async function ApprovalsPage() {
  const ctx = await screenCtx();
  const eyebrow = <Link href="/time" className="hover:underline">Time</Link>;

  if (!has(ctx, 'time.approve')) {
    return (
      <>
        <PageHeader title="Approve time" eyebrow={eyebrow} />
        <Card><EmptyState title="You do not have permission to approve time">Ask a user who manages permissions to grant Approve time.</EmptyState></Card>
      </>
    );
  }

  const { autoApprove, groups } = await time.approvalQueue(ctx);
  return (
    <>
      <PageHeader title="Approve time" eyebrow={eyebrow} />
      {autoApprove ? (
        <Card>
          <EmptyState title="Nothing to approve">
            Time is approved automatically. Turn off Auto-approve time in <Link href="/settings?tab=time" className="font-semibold underline">Settings</Link> to review entries first.
          </EmptyState>
        </Card>
      ) : groups.length === 0 ? (
        <Card><EmptyState title="Nothing waiting for approval" /></Card>
      ) : (
        <ApprovalList
          groups={groups.map((g) => ({
            userId: g.userId, userName: g.userName ?? 'Unknown user', weekOf: g.weekOf, totalMinutes: g.totalMinutes,
            entries: g.entries.map((e) => ({
              Id: e.Id, WorkDate: e.WorkDate, DurationMinutes: e.DurationMinutes, ProjectName: e.ProjectName, TaskName: e.TaskName,
              CategoryName: e.CategoryName, Description: e.Description, IsBillable: e.IsBillable, Status: e.Status,
            })),
          }))}
        />
      )}
    </>
  );
}
