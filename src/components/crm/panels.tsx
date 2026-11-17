import { ArrowRight } from 'lucide-react';
import Link from 'next/link';
import { collab, crm, has, type Ctx } from '@/services';
import { Card, EmptyState } from '../ui';
import { ActivityEntry } from './activity-entry';
import { ActivityButtons, CommentForm, LogActivityForm, UploadForm } from './client';
import { propertyList, stageNames, userNames, type Prop, type Target } from './record-logic';

type Row = Record<string, unknown>;

/**
 * Properties left, timeline centre, related lists right; one column on a phone. Every column and every block in it may
 * shrink (`min-w-0`): without that a long address or link sets the column's smallest width and it slides over its
 * neighbour.
 */
export function RecordColumns({ left, center, right }: { left: React.ReactNode; center: React.ReactNode; right: React.ReactNode }) {
  return (
    <div className="grid gap-8 lg:grid-cols-[minmax(0,18rem)_minmax(0,1fr)_minmax(0,22rem)] lg:items-start">
      <aside className="flex min-w-0 flex-col gap-8">{left}</aside>
      <div className="flex min-w-0 flex-col gap-8">{center}</div>
      <aside className="flex min-w-0 flex-col gap-8">{right}</aside>
    </div>
  );
}

/** A titled block in a column. */
export function Section({ title, actions, children }: { title: string; actions?: React.ReactNode; children: React.ReactNode }) {
  const id = `h-${title.toLowerCase().replace(/[^a-z]+/g, '-')}`;
  return (
    <section aria-labelledby={id} className="min-w-0">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-2"><h2 id={id} className="text-[19px] text-ink">{title}</h2>{actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}</div>
      {children}
    </section>
  );
}

/** Label and value pairs in a card: the summary at the top of a record. A fact with no value is left out. */
export function Facts({ items, columns = 1 }: { items: ({ label: string; value?: React.ReactNode } | null | false | undefined)[]; columns?: 1 | 2 }) {
  const shown = items.filter((i): i is { label: string; value: React.ReactNode } => !!i && i.value != null && i.value !== '' && i.value !== false);
  if (!shown.length) return <Card className="p-5"><p className="text-[15px] text-ink-soft">Nothing filled in yet.</p></Card>;
  return (
    <Card className="p-5">
      <dl className={columns === 2 ? 'grid gap-x-6 gap-y-3.5 sm:grid-cols-2' : 'grid gap-3.5'}>
        {shown.map((i) => <div key={i.label} className="min-w-0"><dt className="label">{i.label}</dt><dd className="whitespace-pre-line text-[15px] text-ink [overflow-wrap:anywhere]">{i.value}</dd></div>)}
      </dl>
    </Card>
  );
}

/** Label and value pairs from `propertyList`; custom fields come last. */
export async function Properties({ ctx, object, row, omit, extra, title = 'Details' }: { ctx: Ctx; object: string; row: Row; omit?: string[]; extra?: (Prop | { label: string; node: React.ReactNode })[]; title?: string }) {
  const props = await propertyList(ctx, object, row, omit);
  return (
    <Section title={title}>
      <Card className="p-5">
        <dl className="grid gap-3.5">
          {extra?.map((p) => <div key={p.label} className="min-w-0"><dt className="label">{p.label}</dt><dd className="text-[15px] text-ink [overflow-wrap:anywhere]">{'node' in p ? p.node : p.value}</dd></div>)}
          {props.map((p) => <div key={p.label} className="min-w-0"><dt className="label">{p.label}</dt><dd className="whitespace-pre-line text-[15px] text-ink [overflow-wrap:anywhere]">{p.value}</dd></div>)}
        </dl>
      </Card>
    </Section>
  );
}

const when = (r: Row) => String(r.StartAt ?? r.CompletedAt ?? r.CreatedDate ?? '').slice(0, 16).replace('T', ' ');

const FILTERS: { key: string; label: string; type?: 'Email' | 'Call' | 'Meeting' | 'Note' | 'Task' }[] = [
  { key: 'all', label: 'All' }, { key: 'emails', label: 'Emails', type: 'Email' }, { key: 'calls', label: 'Calls', type: 'Call' },
  { key: 'meetings', label: 'Meetings', type: 'Meeting' }, { key: 'notes', label: 'Notes', type: 'Note' }, { key: 'tasks', label: 'Tasks', type: 'Task' },
];

/** Log-activity form and the feed for a Contact, Account or Deal; `before` pages back through older items. */
export async function Timeline({ ctx, target, before, href, show }: { ctx: Ctx; target: Target; before?: string; href: string; show?: string }) {
  if (!has(ctx, 'crm.view')) return null;
  const canManage = has(ctx, 'crm.manage');
  const only = FILTERS.find((f) => f.key === show)?.type;
  const { items, next } = await crm.timeline.timeline(ctx, { type: target.type, id: target.id, before, limit: 25, activityType: only });
  const [names, stages] = await Promise.all([userNames(ctx, items.map((i) => i.record.OwnerId)), target.type === 'Deal' ? stageNames(ctx) : Promise.resolve(new Map<string, string>())]);
  return (
    <>
      {canManage && (
        <Section title="Log activity"><Card className="p-5"><LogActivityForm target={target} /></Card></Section>
      )}
      <Section title="Timeline" actions={
        <nav aria-label="Show on the timeline" className="flex flex-wrap gap-1">
          {FILTERS.map((f) => {
            const on = (f.key === 'all' && !only) || f.type === only;
            return <Link key={f.key} href={f.key === 'all' ? href : `${href}?show=${f.key}`} scroll={false} aria-current={on ? 'true' : undefined}
              className={`rounded-md border px-2.5 py-1 text-[13px] font-semibold ${on ? 'border-ink bg-navy text-white' : 'border-rule bg-surface text-ink hover:border-ink/40'}`}>{f.label}</Link>;
          })}
        </nav>}>
        <Card className="overflow-hidden">
          {items.length === 0 ? <EmptyState title={only ? `No ${FILTERS.find((f) => f.type === only)!.label.toLowerCase()} yet` : 'Nothing logged yet'}>{only === 'Email' ? 'Emails with this record show here once a mailbox is connected in Settings, or when one is logged by hand.' : canManage ? 'Log a call, meeting, note or task above.' : 'Activity on this record will show here.'}</EmptyState> : (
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
                const open = r.Type === 'Task' && r.Status === 'Open';
                const mine = r.OwnerId === ctx.actor.userId;
                const isPrivate = r.Name === 'Private' && !r.Body;
                const text = typeof r.Body === 'string' && r.Body ? r.Body : typeof r.Snippet === 'string' && r.Snippet ? r.Snippet : null;
                return (
                  <ActivityEntry key={`a-${i.id}`} type={String(r.Type ?? '')} subject={String(r.Name ?? '')} text={text}
                    meta={[r.Type, r.Status === 'Open' && r.DueDate ? `due ${r.DueDate}` : null, when(r), mine ? 'You' : names.get(r.OwnerId as string), r.Source && r.Source !== 'Manual' ? r.Source : null].filter(Boolean).join(' · ')}
                    from={typeof r.FromAddress === 'string' ? r.FromAddress : null} participants={Array.isArray(r.Participants) ? (r.Participants as unknown[]).map(String) : []}
                    direction={typeof r.Direction === 'string' ? r.Direction : null} outcome={typeof r.Outcome === 'string' ? r.Outcome : null}>
                    {((open && canManage) || (mine && canManage && !isPrivate)) && (
                      <ActivityButtons target={target} activity={i.id} canComplete={open && canManage} canPrivate={mine && canManage && !isPrivate} />
                    )}
                  </ActivityEntry>
                );
              })}
            </ul>
          )}
        </Card>
        {next && <p className="mt-3 text-right"><Link className="font-semibold text-ink underline decoration-rule decoration-2 underline-offset-4 hover:decoration-navy" href={`${href}?${only ? `show=${show}&` : ''}before=${encodeURIComponent(next)}`}>Older activity</Link></p>}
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
                  <p className="whitespace-pre-line text-[15px] text-ink [overflow-wrap:anywhere]">{String(c.Body ?? '')}</p>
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
                  <a className="min-w-0 font-semibold text-ink underline [overflow-wrap:anywhere] decoration-rule decoration-2 underline-offset-4 hover:decoration-navy" href={`/api/files/${a.Id}`}>{String(a.FileName)}</a>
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
