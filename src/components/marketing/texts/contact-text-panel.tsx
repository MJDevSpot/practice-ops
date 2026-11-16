import Link from 'next/link';
import type { ReactNode } from 'react';
import { screenCtx } from '@/auth/session';
import { RelatedList, Section } from '@/components/crm/panels';
import { has } from '@/services';
import { contactTextFor } from '@/app/(app)/marketing/texts/ops';
import { stamp } from './mask';

const STATE = { in: 'Agreed to texts', out: 'Opted out', none: 'No consent on record' } as const;

/** Contact page panel: the text number, consent state, any holds, the last 5 messages (plain text) and a link to the thread. */
export async function ContactTextPanel({ id }: { id: string }): Promise<ReactNode> {
  const ctx = await screenCtx();
  if (!has(ctx, 'texts.view')) return null;
  const view = await contactTextFor(ctx, id).catch(() => null);
  if (!view) return null;
  const last = view.recent.find((m) => m.direction === 'in');
  return (
    <Section title="Texts">
      <div className="rounded-xl border border-rule bg-surface p-4 shadow-card">
        <p className="num text-[15px]">{view.phone}</p>
        <p className="mt-1 text-[14px] text-ink-soft">{STATE[view.state]}{view.suppressions.length ? ` · On hold: ${view.suppressions.join(', ')}` : ''}</p>
        <p className="mt-2 flex gap-4 text-[14px]">
          {last && <Link className="font-semibold text-navy hover:underline" href={`/marketing/texts/inbox?status=${encodeURIComponent('Read')}&id=${encodeURIComponent(last.id)}`}>Open thread</Link>}
          <Link className="font-semibold text-navy hover:underline" href={`/marketing/texts/consent?contact=${encodeURIComponent(id)}`}>Consent</Link>
        </p>
      </div>
      <RelatedList empty="No texts yet.">
        {view.recent.map((m) => (
          <li key={`${m.direction}${m.id}`} className="px-5 py-2 text-[14px]">
            <div className="whitespace-pre-wrap break-words">{m.direction === 'in' ? 'In: ' : 'Out: '}{m.body}</div>
            <div className="num text-[13px] text-ink-soft">{stamp(m.at)}{m.direction === 'out' ? ` · ${m.status}` : ''}</div>
          </li>
        ))}
      </RelatedList>
    </Section>
  );
}
