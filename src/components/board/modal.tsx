'use client';

import { X } from 'lucide-react';
import { useEffect, useId, useRef } from 'react';
import { Button, cx } from '@/components/ui';

/** A native dialog: Escape closes it, focus stays inside, and clicking the dimmed area closes it. */
export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: React.ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      aria-modal="true"
      onClose={onClose}
      onClick={(e) => { if (e.target === e.currentTarget) ref.current?.close(); }}
      className={cx('m-auto max-h-[92vh] w-[calc(100vw-1.5rem)] overflow-y-auto rounded-xl border border-rule bg-surface p-0 text-ink shadow-pop backdrop:bg-ink/40', wide ? 'max-w-3xl' : 'max-w-xl')}
    >
      <div className="p-5">
        <div className="mb-4 flex items-start justify-between gap-3">
          <h2 id={titleId} className="min-w-0 text-[22px] text-ink">{title}</h2>
          <Button variant="ghost" size="sm" aria-label="Close" onClick={() => ref.current?.close()}><X className="size-4" aria-hidden /></Button>
        </div>
        {children}
      </div>
    </dialog>
  );
}
