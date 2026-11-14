import { ArrowRight, Mail, NotebookPen, Phone, SquareCheck, Users } from 'lucide-react';
import Link from 'next/link';
import { collab, crm, has, type Ctx } from '@/services';
import { Card, EmptyState } from '../ui';
import { ActivityButtons, CommentForm, LogActivityForm, UploadForm } from './client';
import { propertyList, stageNames, userNames, type Prop, type Target } from './record-logic';

type Row = Record<string, unknown>;

/** Properties left, timeline centre, related lists right; one column on a phone. */
export function RecordColumns({ left, center, right }: { left: React.ReactNode; center: React.ReactNode; right: React.ReactNode }) {
  return (
    <div className="grid gap-8 lg:grid-cols-[minmax(0,17rem)_minmax(0,1fr)_minmax(0,19rem)]">
      <aside className="grid content-start gap-8">{left}</aside>
      <div className="grid content-start gap-8">{center}</div>
      <aside className="grid content-start gap-8">{right}</aside>
    </div>
  );
}

/** A titled block in a column. */
export function Section({ title, actions, children }: { title: string; actions?: React.ReactNode; children: React.ReactNode }) {
  const id = `h-${title.toLowerCase().replace(/[^a-z]+/g, '-')}`;
  return (
    <section aria-labelledby={id}>
      <div className="mb-3 flex items-center justify-between gap-3"><h2 id={id} className="text-[19px] text-ink">{title}</h2>{actions}</div>
      {children}
    </section>
  );
}

/** Label and value pairs from `propertyList`; custom fields come last. */
export async function Properties({ ctx, object, row, omit, extra }: { ctx: Ctx; object: string; row: Row; omit?: string[]; extra?: (Prop | { label: string; node: React.ReactNode })[] }) {
  const props = await propertyList(ctx, object, row, omit);
  return (
    <Section title="Details">
      <Card className="p-5">
        <dl className="grid gap-3.5">
          {extra?.map((p) => <div key={p.label}><dt className="label">{p.label}</dt><dd className="text-[15px] text-ink">{'node' in p ? p.node : p.value}</dd></div>)}
          {props.map((p) => <div key={p.label}><dt className="label">{p.label}</dt><dd className="whitespace-pre-line break-words text-[15px] text-ink">{p.value}</dd></div>)}
        </dl>
      </Card>
    </Section>
  );
}

const ICON = { Call: Phone, Meeting: Users, Email: Mail, Note: NotebookPen, Task: SquareCheck } as const;
const when = (r: Row) => String(r.StartAt ?? r.CompletedAt ?? r.CreatedDate ?? '').slice(0, 16).replace('T', ' ');

/** Log-activity form and the feed for a Contact, Account or Deal; `before` pages back through older items. */
export async function Timeline({ ctx, target, before, href }: { ctx: Ctx; target: Target; before?: string; href: string }) {
  if (!has(ctx, 'crm.view')) return null;
  const canManage = has(ctx, 'crm.manage');
  const { items, next } = await crm.timeline.timeline(ctx, { type: target.type, id: target.id, before, limit: 25 });
  const [names, stages] = await Promise.all([userNames(ctx, items.map((i) => i.record.OwnerId)), target.type === 'Deal' ? stageNames(ctx) : Promise.resolve(new Map<string, string>())]);
  return (
    <>
      {canManage && (
        <Section title="Log activity"><Card className="p-5"><LogActivityForm target={target} /></Card></Section>
      )}
      <Section title="Timeline">
        <Card className="overflow-hidden">
          {items.length === 0 ? <EmptyState title="Nothing logged yet">{canManage ? 'Log a call, meeting, note or task above.' : 'Activity on this record will show here.'}</EmptyState> : (
            <ul className="divide-y divide-rule-soft">
              {items.map((i) => {
                const r = i.record;
                if (i.kind === 'stage') {
                  const from = r.FromStageId ? stages.get(r.FromStageId as string) : null;
                  return (
                    <li key={`s-${i.id}`} className="flex items-start gap-3 px-5 py-3">
                      <ArrowRight className="mt-1 size-4 shrink-0 text-ink-soft" aria-hidden />
                      <div className="min-w-0 text-[15px]">
                        <div>Moved {from ? <>from <b>{from}</b> </> : null}to <b>{stages.get(r.ToStageId as string) ?? 'a stage'}</b></div>
                        <div className="num text-[13px] text-ink-soft">{when({ CreatedDate: i.at })}</div>
                      </div>
                    </li>
                  );
                }
                const Icon = ICON[r.Type as keyof typeof ICON] ?? NotebookPen;
                const open = r.Type === 'Task' && r.Status === 'Open';
                const mine = r.OwnerId === ctx.actor.userId;
                const isPrivate = r.Name === 'Private' && !r.Body;
                return (
                  <li key={`a-${i.id}`} className="flex items-start gap-3 px-5 py-3">
                    <Icon className="mt-1 size-4 shrink-0 text-ink-soft" aria-hidden />
                    <div className="min-w-0 flex-1">
                      <div className="font-semibold break-words">{String(r.Name ?? '')}</div>
                      <div className="num text-[13px] text-ink-soft">
                        {[r.Type, r.Status === 'Open' && r.DueDate ? `due ${r.DueDate}` : null, when(r), mine ? 'You' : names.get(r.OwnerId as string), r.Source && r.Source !== 'Manual' ? r.Source : null].filter(Boolean).join(' · ')}
                      </div>
                      {typeof r.Body === 'string' && r.Body && <p className="mt-1 whitespace-pre-line break-words text-[15px] text-ink">{r.Body}</p>}
                      {!r.Body && typeof r.Snippet === 'string' && r.Snippet && <p className="mt-1 break-words text-[15px] text-ink-soft">{r.Snippet}</p>}
                      {typeof r.Outcome === 'string' && r.Outcome && <p className="mt-1 text-[14px] text-ink-soft">Outcome: {r.Outcome}</p>}
                      {((open && canManage) || (mine && canManage && !isPrivate)) && (
                        <div className="mt-2"><ActivityButtons target={target} activity={i.id} canComplete={open && canManage} canPrivate={mine && canManage && !isPrivate} /></div>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
        {next && <p className="mt-3 text-right"><Link className="font-semibold text-ink underline decoration-rule decoration-2 underline-offset-4 hover:decoration-navy" href={`${href}?before=${encodeURIComponent(next)}`}>Older activity</Link></p>}
      </Section>
    </>
  );
}

/** Comments and attachments on a Contact, Account or Deal. Forms show only to people who may write the record. */
export async function Discussion({ ctx, target }: { ctx: Ctx; target: Target }) {
  const t = { targetType: target.type, targetId: target.id };
  const [comments, files] = await Promise.all([collab.listComments(ctx, t), collab.listAttachments(ctx, t)]);
  const names = await userNames(ctx, comments.records.map((c) => c.CreatedById));
  const canWrite = collab.canWriteTarget(ctx, target.type);
  return (
    <>
      <Section title="Comments">
        <Card className="p-5">
          {comments.records.length === 0 ? <p className="text-[15px] text-ink-soft">No comments yet.</p> : (
            <ul className="grid gap-3.5">
              {comments.records.map((c) => (
                <li key={c.Id as string}>
                  <div className="num text-[13px] text-ink-soft">{c.CreatedById === ctx.actor.userId ? 'You' : names.get(c.CreatedById as string) ?? 'Someone'} · {String(c.CreatedDate ?? '').slice(0, 16).replace('T', ' ')}</div>
                  <p className="whitespace-pre-line break-words text-[15px] text-ink">{String(c.Body ?? '')}</p>
                </li>
              ))}
            </ul>
          )}
          {canWrite && <CommentForm target={target} />}
        </Card>
      </Section>
      <Section title="Attachments">
        <Card className="p-5">
          {files.length === 0 ? <p className="text-[15px] text-ink-soft">No files attached.</p> : (
            <ul className="grid gap-2">
              {files.map((a) => (
                <li key={a.Id as string} className="flex items-baseline justify-between gap-3 text-[15px]">
                  <a className="min-w-0 break-words font-semibold text-ink underline decoration-rule decoration-2 underline-offset-4 hover:decoration-navy" href={`/api/files/${a.Id}`}>{String(a.FileName)}</a>
                  <span className="num shrink-0 text-[13px] text-ink-soft">{Math.max(1, Math.round(Number(a.SizeBytes) / 1024))} KB</span>
                </li>
              ))}
            </ul>
          )}
          {canWrite && <UploadForm target={target} />}
        </Card>
      </Section>
    </>
  );
}

/** One related-list row: a link with a small second line and an optional badge. */
export function RelatedList({ empty, children }: { empty: string; children: React.ReactNode[] }) {
  return (
    <Card className="overflow-hidden">
      {children.length === 0 ? <p className="px-5 py-4 text-[15px] text-ink-soft">{empty}</p> : <ul className="divide-y divide-rule-soft">{children}</ul>}
    </Card>
  );
}
