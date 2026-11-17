'use client';

import { useEffect, useId, useRef } from 'react';
import { Button } from '@/components/ui';

/** A modal confirm. Escape and the Cancel button close it; the confirm button is Signal Gold only when the choice is a human decision. */
export function ConfirmDialog({ title, children, confirmLabel, onConfirm, onCancel, pending, disabled, tone = 'decision' }: {
  title: string; children: React.ReactNode; confirmLabel: string; onConfirm: () => void; onCancel: () => void;
  pending?: boolean; disabled?: boolean; tone?: 'decision' | 'danger' | 'primary';
}) {
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { box.current?.focus(); }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape' && !pending) onCancel(); };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [onCancel, pending]);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink/40 p-4" onClick={() => { if (!pending) onCancel(); }}>
      <div ref={box} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={id} className="max-h-[90dvh] w-full max-w-lg overflow-y-auto rounded-xl outline-none border border-rule bg-surface p-6 shadow-card" onClick={(e) => e.stopPropagation()}>
        <h2 id={id} className="text-[20px] text-ink">{title}</h2>
        <div className="mt-3 space-y-3 text-[15px] text-ink">{children}</div>
        <div className="mt-6 flex justify-end gap-2">
          <Button variant="ghost" onClick={onCancel} disabled={pending}>Cancel</Button>
          <Button variant={tone} onClick={onConfirm} disabled={pending || disabled}>{pending ? 'Working…' : confirmLabel}</Button>
        </div>
      </div>
    </div>
  );
}
