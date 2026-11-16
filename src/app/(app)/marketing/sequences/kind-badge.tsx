import { Mail, UserRound } from 'lucide-react';

/** Marketing or Sales, always as a word with an icon. */
export function KindBadge({ kind }: { kind: string }) {
  const Icon = kind === 'Sales' ? UserRound : Mail;
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full bg-sky-wash px-2.5 py-0.5 text-[13px] font-semibold text-ink ring-1 ring-inset ring-sky/60">
      <Icon className="size-3.5" aria-hidden />
      {kind}
    </span>
  );
}
