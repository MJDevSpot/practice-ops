import { notFound } from 'next/navigation';
import { portalCtx } from '@/auth/portal-session';
import { Card, EmptyState, PageHeader } from '@/components/ui';
import { portalProject } from '@/portal/service';
import { OpsError } from '@/services';
import { RequestForm } from './request-form';

export const metadata = { title: 'Project' };

export default async function PortalProject({ params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  const p = await portalCtx();
  const view = await portalProject(p, project).catch((e) => { if (e instanceof OpsError && e.code === 'NOT_FOUND') notFound(); throw e; });
  const top = view.tasks.filter((t) => !t.ParentId);
  const children = (id: string) => view.tasks.filter((t) => t.ParentId === id);
  const stages = view.stages.map((s) => ({ name: s, tasks: top.filter((t) => t.Status === s) })).filter((s) => s.tasks.length > 0);
  const waiting = top.filter((t) => t.WaitingOnYou);
  return (
    <>
      <PageHeader title={view.project.Name}
        lead={view.waitingOnYou > 0 ? `${view.waitingOnYou === 1 ? '1 item is' : `${view.waitingOnYou} items are`} waiting on you.` : 'Nothing is waiting on you right now.'} />

      {waiting.length > 0 && (
        <section aria-label="Waiting on you" className="mb-8">
          <Card className="overflow-hidden ring-1 ring-gold/60">
            <ul className="divide-y divide-rule-soft">
              {waiting.map((t) => (
                <li key={t.Id} className="px-5 py-3.5">
                  <div className="text-[15px] font-semibold">{t.Title}</div>
                  {t.Description && <p className="mt-1 whitespace-pre-line text-[14px] text-ink-soft">{t.Description}</p>}
                </li>
              ))}
            </ul>
          </Card>
        </section>
      )}

      <div className="grid gap-8 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
        <div className="space-y-6">
          {stages.length === 0 && <Card><EmptyState title="Nothing shared yet">Work appears here as Example Co shares it with you. You can add a request on the right.</EmptyState></Card>}
          {stages.map((s) => (
            <section key={s.name} aria-label={s.name}>
              <h2 className="mb-2 text-[16px] text-ink">{s.name} <span className="num text-ink-soft">{s.tasks.length}</span></h2>
              <Card className="overflow-hidden">
                <ul className="divide-y divide-rule-soft">
                  {s.tasks.map((t) => (
                    <li key={t.Id} className="px-5 py-3.5">
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <div className="text-[15px] font-semibold">{t.Title}</div>
                        <div className="num text-[13px] text-ink-soft">{t.CompletedDate ? `Done ${t.CompletedDate}` : t.DueDate ? `Due ${t.DueDate}` : ''}</div>
                      </div>
                      {t.Description && <p className="mt-1 whitespace-pre-line text-[14px] text-ink-soft">{t.Description}</p>}
                      {children(t.Id).length > 0 && (
                        <ul className="mt-2 space-y-1 border-l-2 border-rule pl-3">
                          {children(t.Id).map((c) => <li key={c.Id} className="text-[14px]">{c.Title} <span className="text-ink-soft">· {c.Status}</span></li>)}
                        </ul>
                      )}
                    </li>
                  ))}
                </ul>
              </Card>
            </section>
          ))}
        </div>

        <aside className="space-y-6">
          <section aria-labelledby="h-request">
            <h2 id="h-request" className="mb-2 text-[16px] text-ink">Add a request</h2>
            <Card className="p-5"><RequestForm projectId={view.project.Id} /></Card>
          </section>
          {view.agreement && (
            <section aria-labelledby="h-agreement">
              <h2 id="h-agreement" className="mb-2 text-[16px] text-ink">Agreement</h2>
              <Card className="p-5">
                <div className="text-[15px] font-semibold">{view.agreement.Name}</div>
                <div className="num mt-0.5 text-[13px] text-ink-soft">{view.agreement.StartDate}{view.agreement.EndDate ? ` to ${view.agreement.EndDate}` : ''}</div>
                {view.agreement.Lines.length > 0 && (
                  <ul className="mt-3 space-y-1.5 text-[14px]">
                    {view.agreement.Lines.map((l) => (
                      <li key={l.Name} className="flex items-baseline justify-between gap-3">
                        <span>{l.Name}</span>
                        {l.Unit !== 'Month' && l.Unit !== 'Fixed' && <span className="num text-ink-soft">{l.Delivered} of {l.Quantity}</span>}
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
            </section>
          )}
        </aside>
      </div>
    </>
  );
}
