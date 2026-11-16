import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { Card, EmptyState, PageHeader, RecordLink } from '@/components/ui';
import { clientView, OpsError } from '@/services';

export const metadata = { title: 'Client preview' };

/** Exactly what the client can see of this project: built only from the client projection, never from the task records. */
export default async function ClientPreview({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await screenCtx();
  const view = await clientView.clientView(ctx, id).catch((e) => { if (e instanceof OpsError && e.code === 'NOT_FOUND') notFound(); throw e; });
  const top = view.tasks.filter((t) => !t.ParentId);
  const children = (parent: string) => view.tasks.filter((t) => t.ParentId === parent);
  const stages = view.stages.map((s) => ({ name: s, tasks: top.filter((t) => t.Status === s) })).filter((s) => s.tasks.length > 0);
  return (
    <>
      <PageHeader eyebrow={<RecordLink href={`/projects/${view.project.Id}`}>{view.project.Name}</RecordLink>} title="Client preview"
        lead={<>This is everything the client can see of this project: {view.tasks.length === 1 ? '1 shared task' : `${view.tasks.length} shared tasks`}{view.waitingOnYou > 0 ? `, ${view.waitingOnYou} waiting on them` : ''}. Tasks you have not shared are not here.</>} />
      {view.tasks.length === 0 ? (
        <Card><EmptyState title="Nothing is shared yet">Every task starts internal. Open the project, press “Internal” on a task, and choose to share it.</EmptyState></Card>
      ) : (
        <div className="space-y-6">
          {stages.map((s) => (
            <section key={s.name} aria-label={s.name}>
              <h2 className="mb-2 text-[16px] text-ink">{s.name} <span className="num text-ink-soft">{s.tasks.length}</span></h2>
              <Card className="overflow-hidden">
                <ul className="divide-y divide-rule-soft">
                  {s.tasks.map((t) => (
                    <li key={t.Id} className="px-5 py-3.5">
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <div className="text-[15px] font-semibold">{t.Title}</div>
                        <div className="num text-[13px] text-ink-soft">
                          {t.WaitingOnYou && <span className="mr-2 rounded-full bg-gold px-2 py-0.5 font-semibold text-on-gold">Waiting on you</span>}
                          {t.CompletedDate ? `Done ${t.CompletedDate}` : t.DueDate ? `Due ${t.DueDate}` : ''}
                        </div>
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
      )}
    </>
  );
}
