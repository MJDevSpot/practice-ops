import Link from 'next/link';
import { Card, cx, EmptyState } from '@/components/ui';
import { maskPhone, preview, stamp } from './mask';

export interface InboxRow {
  id: string; contactName: string | null; phone: string; body: string; at: string;
  keyword: string; possibleOptOut: boolean; ambiguous: boolean; href: string; selected: boolean;
}

const Badge = ({ children, tone }: { children: React.ReactNode; tone: 'plain' | 'warn' }) => (
  <span className={cx('rounded-full px-2 py-0.5 text-[12px] font-semibold', tone === 'warn' ? 'bg-signal-wash text-signal' : 'bg-ink/[0.07] text-ink-soft')}>{children}</span>
);

/** Inbox rows: who, the first 120 characters as plain text, when, and badges. */
export function InboxList({ items }: { items: InboxRow[] }) {
  if (items.length === 0) return <Card><EmptyState title="No texts here">Texts people send to the Example Co number show up in this list.</EmptyState></Card>;
  return (
    <Card className="overflow-hidden">
      <ul className="divide-y divide-rule">
        {items.map((r) => (
          <li key={r.id}>
            <Link href={r.href} className={cx('block px-4 py-3 hover:bg-ink/[0.04]', r.selected && 'bg-ink/[0.06]')}>
              <div className="flex items-center justify-between gap-3">
                <span className="truncate text-[15px] font-semibold text-ink">{r.contactName ?? maskPhone(r.phone)}</span>
                <span className="num whitespace-nowrap text-[13px] text-ink-soft">{stamp(r.at)}</span>
              </div>
              <p className="mt-0.5 break-words text-[14px] text-ink-soft">{preview(r.body)}</p>
              {(r.keyword !== 'None' || r.possibleOptOut || r.ambiguous) && (
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {r.keyword !== 'None' && <Badge tone="plain">Keyword: {r.keyword}</Badge>}
                  {r.possibleOptOut && <Badge tone="warn">Possible opt-out</Badge>}
                  {r.ambiguous && <Badge tone="warn">Ambiguous</Badge>}
                </div>
              )}
            </Link>
          </li>
        ))}
      </ul>
    </Card>
  );
}
