import { Download } from 'lucide-react';

/** A download link for a CSV export. Plain anchor, so it works without scripts and is safe in server components. */
export function ExportLink({ href, label }: { href: string; label: string }) {
  return (
    <a
      href={href}
      download
      className="inline-flex h-8 items-center gap-2 rounded-md border border-rule bg-surface px-3 text-[13px] font-semibold text-ink shadow-card transition-all duration-150 hover:border-ink/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink focus-visible:ring-offset-2"
    >
      <Download aria-hidden="true" className="h-4 w-4" />
      {label}
    </a>
  );
}
