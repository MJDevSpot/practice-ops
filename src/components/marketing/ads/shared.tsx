'use client';

import { Button } from '@/components/ui';
import { useModalFocus } from '@/components/use-modal-focus';

export type Row = Record<string, unknown>;
export type Opt = { id: string; name: string };
export type Result<T> = Promise<{ ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } }>;

export const text = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
export const dollars = (cents: unknown) => (Number(cents ?? 0) / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
export const when = (v: unknown) => (v ? `${new Date(text(v)).toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'never');

/** An inline confirm box. Everything shown is plain text (third-party names are never rendered as HTML). */
export function ConfirmBox({ title, lines, busy, onConfirm, onCancel }: { title: string; lines: string[]; busy: boolean; onConfirm: () => void; onCancel: () => void }) {
  const { ref, onKeyDown } = useModalFocus<HTMLDivElement>(onCancel);
  return (
    <div ref={ref} onKeyDown={onKeyDown} role="alertdialog" aria-modal="true" aria-label={title} tabIndex={-1} className="my-3 rounded-md border border-rule bg-surface p-4 text-left shadow-card">
      <p className="mb-2 text-[15px] font-semibold text-ink">{title}</p>
      <ul className="mb-3 list-disc pl-5 text-[15px] text-ink-soft">{lines.map((l) => <li key={l}>{l}</li>)}</ul>
      <div className="flex gap-2">
        <Button variant="decision" size="sm" disabled={busy} onClick={onConfirm}>Confirm</Button>
        <Button size="sm" data-autofocus="" disabled={busy} onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  );
}
