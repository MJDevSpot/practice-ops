import { SITE } from '@/site/config';
import { SignOutButton } from '@clerk/nextjs';
import { redirect } from 'next/navigation';
import { portalCtx } from '@/auth/portal-session';
import { CLERK_ENABLED, DEV_AUTH, screenCtx } from '@/auth/session';
import { Shell } from '@/components/shell';
import { Button, Card, EmptyState } from '@/components/ui';
import { core, has, OpsError, records, time, today, type Ctx } from '@/services';

export const dynamic = 'force-dynamic';

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  let ctx: Ctx;
  try {
    ctx = await screenCtx();
  } catch (e) {
    if (!(e instanceof OpsError) || e.code !== 'UNAUTHENTICATED') throw e;
    // A client contact who lands on a staff address belongs in the portal.
    const client = await portalCtx().catch(() => null);
    if (client) redirect('/portal');
    // Signed in to Clerk, but not a Practice Ops user. Say so plainly and offer the way out.
    return (
      <main className="mx-auto flex min-h-dvh max-w-xl items-center px-4">
        <Card className="w-full">
          <EmptyState title="You have not been added to Practice Ops" action={CLERK_ENABLED ? <SignOutButton><Button>Sign out</Button></SignOutButton> : undefined}>
            {e.hint}
          </EmptyState>
        </Card>
      </main>
    );
  }
  const names = async (object: string, where: records.Filter[] = [], need?: boolean) =>
    need === false ? [] : (await records.query(ctx, object, { fields: ['Name'], where, orderBy: [{ field: 'Name' }], limit: 300 })).records.map((r) => ({ Id: r.Id as string, Name: r.Name as string }));
  const [timer, period, projects, categories, accounts, contracts, users] = await Promise.all([
    time.getTimer(ctx),
    core.periodFor(ctx, today(ctx)),
    names('Project', [{ field: 'Status', value: 'Active' }], has(ctx, 'projects.view')),
    (await records.query(ctx, 'TimeCategory', { fields: ['Name'], where: [{ field: 'IsActive', value: true }], orderBy: [{ field: 'SortOrder' }] })).records.map((r) => ({ Id: r.Id as string, Name: r.Name as string })),
    names('Account', [], has(ctx, 'crm.view')),
    names('Contract', [], has(ctx, 'contracts.view')),
    DEV_AUTH ? records.query(ctx, 'User', { fields: ['Name', 'Email'], orderBy: [{ field: 'CreatedDate' }] }) : null,
  ]);
  return (
    <Shell
      user={{ name: ctx.actor.name, email: ctx.actor.email }}
      period={{ name: period.Name, status: period.Status }}
      timer={timer ? { ProjectName: timer.ProjectName, TaskName: timer.TaskName, StartedAt: timer.StartedAt } : null}
      data={{ projects, categories, accounts, contracts }}
      devUsers={users ? users.records.map((u) => ({ Email: u.Email, Name: u.Name })) : null}
      signOut={CLERK_ENABLED ? <SignOutButton><button className="mt-2 text-white/70 underline decoration-white/30 underline-offset-4 hover:text-white">Sign out</button></SignOutButton> : null}
    >
      {SITE.banner && <p role="status" className="mb-4 rounded-lg border border-rule bg-cloud px-4 py-2 text-[14px] text-ink">{SITE.banner}</p>}
      {children}
    </Shell>
  );
}
