import { ChevronDown, Mail, NotebookPen, Phone, SquareCheck, Users } from 'lucide-react';

const ICON = { Call: Phone, Meeting: Users, Email: Mail, Note: NotebookPen, Task: SquareCheck } as const;

export interface ActivityEntryProps {
  type: string; subject: string;
  /** The small line under the subject: type, time, owner. */
  meta: string;
  /** The stored body, or the snippet when no body is kept. */
  text?: string | null;
  from?: string | null; participants?: string[]; direction?: string | null; outcome?: string | null;
  /** Tighter spacing for the deal side panel. */
  dense?: boolean;
  /** Buttons shown under the entry whether it is open or closed. */
  children?: React.ReactNode;
}

/**
 * One activity on a timeline. An entry with text or email addresses opens in place: closed it shows two lines of the
 * text, open it shows who it was from and to and the whole text. It is a native disclosure, so it works with the
 * keyboard and needs no script. Long addresses and links wrap anywhere so an entry never widens its column.
 */
export function ActivityEntry({ type, subject, meta, text, from, participants = [], direction, outcome, dense, children }: ActivityEntryProps) {
  const Icon = ICON[type as keyof typeof ICON] ?? NotebookPen;
  const to = participants.filter((p) => p && p !== from);
  const expandable = !!text || !!from || to.length > 0;
  const head = (
    <div className="flex items-start gap-3">
      <Icon className="mt-1 size-4 shrink-0 text-ink-soft" aria-hidden />
      <div className="min-w-0 flex-1">
        <div className="font-semibold [overflow-wrap:anywhere]">{subject}</div>
        <div className="num text-[13px] text-ink-soft [overflow-wrap:anywhere]">{meta}</div>
        {text && <p className={`mt-1 line-clamp-2 text-ink-soft [overflow-wrap:anywhere] group-open:hidden ${dense ? 'text-[14px]' : 'text-[15px]'}`}>{text}</p>}
      </div>
      {expandable && <ChevronDown className="mt-1 size-4 shrink-0 text-ink-soft transition-transform group-open:rotate-180" aria-hidden />}
    </div>
  );
  const pad = dense ? 'py-2' : 'px-5 py-3';
  if (!expandable) {
    return (
      <li className={`min-w-0 ${pad}`}>
        {head}
        {outcome && <p className="ml-7 mt-1 text-[14px] text-ink-soft">Outcome: {outcome}</p>}
        {children && <div className="ml-7 mt-2">{children}</div>}
      </li>
    );
  }
  return (
    <li className={`min-w-0 ${pad}`}>
      <details className="group min-w-0">
        <summary className="-mx-2 cursor-pointer list-none rounded-md px-2 py-1 hover:bg-ink/[0.04] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink [&::-webkit-details-marker]:hidden">
          <span className="sr-only">{type === 'Email' ? 'Show or hide this email: ' : 'Show or hide the details: '}</span>
          {head}
        </summary>
        <div className="ml-7 mt-2 rounded-lg border border-rule-soft bg-cloud/60 p-3">
          {(from || to.length > 0 || direction) && (
            <dl className="mb-2 grid gap-1 text-[14px]">
              {direction && <div className="flex gap-2"><dt className="w-10 shrink-0 text-ink-soft">Kind</dt><dd>{direction === 'Inbound' ? 'Received' : direction === 'Outbound' ? 'Sent' : direction}</dd></div>}
              {from && <div className="flex gap-2"><dt className="w-10 shrink-0 text-ink-soft">From</dt><dd className="min-w-0 [overflow-wrap:anywhere]">{from}</dd></div>}
              {to.length > 0 && <div className="flex gap-2"><dt className="w-10 shrink-0 text-ink-soft">{type === 'Meeting' ? 'With' : 'To'}</dt><dd className="min-w-0 [overflow-wrap:anywhere]">{to.join(', ')}</dd></div>}
            </dl>
          )}
          {text ? <p className="whitespace-pre-line text-[15px] text-ink [overflow-wrap:anywhere]">{text}</p> : <p className="text-[14px] text-ink-soft">No text is kept for this item.</p>}
        </div>
      </details>
      {outcome && <p className="ml-7 mt-1 text-[14px] text-ink-soft">Outcome: {outcome}</p>}
      {children && <div className="ml-7 mt-2">{children}</div>}
    </li>
  );
}
