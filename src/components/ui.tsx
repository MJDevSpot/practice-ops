import clsx from 'clsx';
import { CircleCheck, CircleDashed, CircleDot, CirclePause, CircleX, Lock, Waypoints } from 'lucide-react';
import Link from 'next/link';

export const cx = clsx;

type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'ghost' | 'decision' | 'danger'; size?: 'sm' | 'md' };
/** `decision` is Signal Gold and is reserved for a human decision: approve, confirm, close. Never a default. */
export function Button({ variant = 'secondary', size = 'md', className, ...p }: ButtonProps) {
  return (
    <button
      {...p}
      className={cx(
        'inline-flex select-none items-center justify-center gap-2 rounded-md font-semibold transition-all duration-150 active:translate-y-px disabled:pointer-events-none disabled:opacity-50',
        size === 'sm' ? 'h-8 px-3 text-[13px]' : 'h-10 px-4 text-[15px]',
        variant === 'primary' && 'bg-navy text-white shadow-card hover:bg-navy-soft',
        variant === 'secondary' && 'border border-rule bg-surface text-ink shadow-card hover:border-ink/40',
        variant === 'ghost' && 'text-ink hover:bg-ink/[0.06]',
        variant === 'decision' && 'bg-gold text-on-gold shadow-card ring-1 ring-inset ring-ink/15 hover:brightness-[1.04]',
        variant === 'danger' && 'border border-signal/30 bg-surface text-signal hover:bg-signal-wash',
        className,
      )}
    />
  );
}

export function Card({ className, ...p }: React.HTMLAttributes<HTMLDivElement>) {
  return <div {...p} className={cx('rounded-xl border border-rule bg-surface shadow-card', className)} />;
}

export function PageHeader({ title, lead, eyebrow, actions }: { title: string; lead?: React.ReactNode; eyebrow?: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <header className="mb-8 flex flex-wrap items-end justify-between gap-4">
      <div className="min-w-0">
        {eyebrow && <div className="mb-1.5 text-[13px] font-semibold uppercase tracking-wider text-ink-soft">{eyebrow}</div>}
        <h1 className="text-[30px] leading-tight text-ink md:text-[34px]">{title}</h1>
        {lead && <p className="mt-1.5 max-w-2xl text-[17px] text-ink-soft">{lead}</p>}
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </header>
  );
}

export function Stat({ label, value, sub, tone }: { label: string; value: React.ReactNode; sub?: React.ReactNode; tone?: 'negative' }) {
  return (
    <div className="min-w-0 px-5 py-4">
      <div className="text-[12px] font-semibold uppercase tracking-wider text-ink-soft">{label}</div>
      <div className={cx('num mt-1 truncate font-display text-[26px] font-extrabold leading-none', tone === 'negative' ? 'text-signal' : 'text-ink')}>{value}</div>
      {sub && <div className="num mt-1.5 text-[13px] text-ink-soft">{sub}</div>}
    </div>
  );
}

const STATUS: Record<string, { icon: typeof CircleDot; cls: string }> = {
  Active: { icon: CircleDot, cls: 'bg-ink/[0.07] text-ink' },
  Open: { icon: CircleDot, cls: 'bg-ink/[0.07] text-ink' },
  'In review': { icon: CircleDot, cls: 'bg-gold-wash text-ink' },
  'In progress': { icon: CircleDot, cls: 'bg-ink/[0.07] text-ink' },
  Approved: { icon: CircleCheck, cls: 'bg-ink/[0.07] text-ink' },
  Done: { icon: CircleCheck, cls: 'bg-cloud-deep text-ink-soft' },
  Completed: { icon: CircleCheck, cls: 'bg-cloud-deep text-ink-soft' },
  Closed: { icon: Lock, cls: 'bg-navy text-white' },
  Locked: { icon: Lock, cls: 'bg-navy text-white' },
  'On hold': { icon: CirclePause, cls: 'bg-cloud-deep text-ink-soft' },
  'Waiting on client': { icon: CirclePause, cls: 'bg-cloud-deep text-ink-soft' },
  Cancelled: { icon: CircleX, cls: 'bg-cloud-deep text-ink-soft line-through' },
};
/** Meaning never rides on color alone: every status is a word with an icon. */
export function StatusBadge({ status }: { status: string | null | undefined }) {
  if (!status) return null;
  const s = STATUS[status] ?? { icon: CircleDashed, cls: 'bg-cloud-deep text-ink-soft' };
  return (
    <span className={cx('inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-[13px] font-semibold', s.cls)}>
      <s.icon className="size-3.5" aria-hidden />
      {status}
    </span>
  );
}

/** Sky marks AI-supported work: anything created through the MCP carries this. */
export function ViaAgent({ label = 'via agent' }: { label?: string }) {
  return (
    <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full bg-sky-wash px-2 py-0.5 text-[12px] font-semibold text-ink ring-1 ring-inset ring-sky/60">
      <Waypoints className="size-3" aria-hidden />
      {label}
    </span>
  );
}

/** The one hand-drawn flight path. It appears on empty states and nowhere else. */
export function EmptyState({ title, children, action }: { title: string; children?: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center px-6 py-14 text-center">
      <svg viewBox="0 0 220 70" className="mb-5 h-16 w-52 text-ink" fill="none" aria-hidden>
        <path d="M6 54c22-2 30-30 52-28s14 30 38 26 26-36 52-38c14-1 24 6 34 10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeDasharray="1 7" />
        <path d="M184 12l28 12-22 6-4 14-8-18z" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
        <path d="M190 30l22-6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
      <h3 className="text-[19px] text-ink">{title}</h3>
      {children && <p className="mt-1.5 max-w-md text-[15px] text-ink-soft">{children}</p>}
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}

export function RecordLink({ href, children }: { href: string; children: React.ReactNode }) {
  return <Link href={href} className="font-semibold text-ink underline decoration-rule decoration-2 underline-offset-4 transition-colors hover:decoration-navy">{children}</Link>;
}

/** Placeholder shown while a screen loads: a title bar plus `rows` card rows, announced to screen readers as "Loading". */
export function LoadingSkeleton({ rows = 5, stats = 0 }: { rows?: number; stats?: number }) {
  return (
    <div aria-busy="true" aria-live="polite" className="animate-pulse">
      <span className="sr-only">Loading</span>
      <div className="mb-8 space-y-3" aria-hidden>
        <div className="h-8 w-56 rounded-md bg-ink/[0.08]" />
        <div className="h-4 w-80 max-w-full rounded bg-ink/[0.06]" />
      </div>
      {stats > 0 && (
        <div className="mb-6 grid gap-px overflow-hidden rounded-xl border border-rule bg-rule-soft sm:grid-cols-2 lg:grid-cols-4" aria-hidden>
          {Array.from({ length: stats }, (_, i) => <div key={i} className="h-24 bg-surface" />)}
        </div>
      )}
      <div className="overflow-hidden rounded-xl border border-rule bg-surface shadow-card" aria-hidden>
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="flex items-center gap-4 border-t border-rule-soft px-4 py-4 first:border-t-0">
            <div className="h-4 w-1/3 rounded bg-ink/[0.08]" />
            <div className="h-4 w-1/5 rounded bg-ink/[0.06]" />
            <div className="ml-auto h-4 w-16 rounded bg-ink/[0.06]" />
          </div>
        ))}
      </div>
    </div>
  );
}

export function Meter({ value, max, label }: { value: number; max: number; label: string }) {
  const pct = max > 0 ? Math.min(100, Math.round((value / max) * 100)) : 0;
  return (
    <div className="flex items-center gap-2.5" role="img" aria-label={`${label}: ${pct}%`}>
      <div className="h-1.5 w-24 overflow-hidden rounded-full bg-cloud-deep"><div className="h-full rounded-full bg-navy transition-[width] duration-500" style={{ width: `${pct}%` }} /></div>
      <span className="num text-[13px] text-ink-soft">{pct}%</span>
    </div>
  );
}
