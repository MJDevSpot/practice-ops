import Link from 'next/link';
import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { InboxList } from '@/components/marketing/texts/inbox-list';
import { ThreadPanel } from '@/components/marketing/texts/thread-panel';
import { PageHeader, cx } from '@/components/ui';
import { has, OpsError, records } from '@/services';
import { linkContactAction, recordStopAction, replyAction, setStatusAction } from '../actions';
import { inboxFor, threadFor } from '../ops';

export const metadata = { title: 'Text inbox' };

const FILTERS = [{ key: 'New', label: 'New' }, { key: 'Read', label: 'Read' }, { key: 'Archived', label: 'Archived' }] as const;

export default async function InboxPage({ searchParams }: { searchParams: Promise<{ status?: string; mine?: string; id?: string }> }) {
  const sp = await searchParams;
  const ctx = await screenCtx();
  if (!has(ctx, 'texts.view')) notFound();
  const status = FILTERS.find((f) => f.key === sp.status)?.key ?? 'New';
  const mine = sp.mine === '1';
  const { items } = await inboxFor(ctx, { status, assignedToMe: mine });
  let selected: Record<string, unknown> | null = null;
  if (sp.id) {
    selected = items.find((r) => r.Id === sp.id)
      ?? await records.get(ctx, 'InboundText', sp.id).catch((e) => { if (e instanceof OpsError && e.code === 'NOT_FOUND') return null; throw e; });
  }
  const thread = selected ? await threadFor(ctx, String(selected.FromPhone)) : null;
  const href = (o: { status?: string; mine?: boolean; id?: string }) => {
    const q = new URLSearchParams();
    q.set('status', o.status ?? status);
    if (o.mine ?? mine) q.set('mine', '1');
    if (o.id) q.set('id', o.id);
    return `/marketing/texts/inbox?${q}`;
  };
  return (
    <>
      <PageHeader eyebrow={<Link href="/marketing/texts" className="hover:underline">Texts</Link>} title="Text inbox" lead="Texts people sent to the Example Co number." />
      <nav className="mb-4 flex flex-wrap items-center gap-2" aria-label="Filters">
        {FILTERS.map((f) => (
          <Link key={f.key} href={href({ status: f.key })} aria-current={f.key === status ? 'page' : undefined}
            className={cx('rounded-md border px-3 py-1.5 text-[14px] font-semibold', f.key === status ? 'border-navy bg-navy text-white' : 'border-rule bg-surface text-ink')}>{f.label}</Link>
        ))}
        <Link href={href({ mine: !mine })} aria-current={mine ? 'page' : undefined}
          className={cx('ml-2 rounded-md border px-3 py-1.5 text-[14px] font-semibold', mine ? 'border-navy bg-navy text-white' : 'border-rule bg-surface text-ink')}>Assigned to me</Link>
      </nav>
      <div className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <InboxList items={items.map((r) => ({
          id: String(r.Id), contactName: r.ContactName ? String(r.ContactName) : null, phone: String(r.FromPhone),
          body: String(r.Body ?? ''), at: String(r.ReceivedAt), keyword: String(r.Keyword), possibleOptOut: Boolean(r.PossibleOptOut), ambiguous: Boolean(r.Ambiguous),
          href: href({ id: String(r.Id) }), selected: r.Id === sp.id,
        }))} />
        {selected && thread ? (
          <ThreadPanel
            key={String(selected.Id)}
            inbound={{
              id: String(selected.Id), phone: String(selected.FromPhone), contactId: selected.ContactId ? String(selected.ContactId) : null,
              status: String(selected.Status), possibleOptOut: Boolean(selected.PossibleOptOut), ambiguous: Boolean(selected.Ambiguous),
              assignedToId: selected.AssignedToId ? String(selected.AssignedToId) : null,
            }}
            items={thread.items} me={ctx.actor.userId} canReply={has(ctx, 'texts.reply')}
            reply={replyAction} setStatus={setStatusAction} link={linkContactAction} recordStop={recordStopAction}
          />
        ) : (
          <p className="rounded-xl border border-rule bg-surface p-5 text-[15px] text-ink-soft">Pick a text to read the conversation.</p>
        )}
      </div>
    </>
  );
}
