import { redirect } from 'next/navigation';
import { portalCtx } from '@/auth/portal-session';
import { Card, EmptyState, PageHeader, RecordLink } from '@/components/ui';
import { portalHome } from '@/portal/service';

export const metadata = { title: 'Your projects' };

export default async function PortalHome() {
  const p = await portalCtx();
  const home = await portalHome(p);
  if (home.projects.length === 1) redirect(`/portal/${home.projects[0]!.Id}`);
  return (
    <>
      <PageHeader title={`Hello, ${home.you.Name.split(' ')[0]}`} lead={`Your work with Example Co for ${home.you.Company}.`} />
      <Card className="overflow-hidden">
        {home.projects.length === 0 ? <EmptyState title="No projects yet">When Example Co shares a project with you it appears here.</EmptyState> : (
          <ul className="divide-y divide-rule-soft">
            {home.projects.map((pr) => (
              <li key={pr.Id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
                <RecordLink href={`/portal/${pr.Id}`}>{pr.Name}</RecordLink>
                <span className="num text-[14px] text-ink-soft">
                  {pr.waitingOnYou > 0 && <span className="mr-3 rounded-full bg-gold px-2 py-0.5 font-semibold text-on-gold">{pr.waitingOnYou} waiting on you</span>}
                  {pr.open} open of {pr.sharedTasks}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}
