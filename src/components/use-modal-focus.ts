'use client';

import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { FOCUSABLE, trapTabTarget } from './a11y';

/**
 * Makes an inline alertdialog behave as a modal: focus moves in on open (to `[data-autofocus]`, else the first control), Tab stays inside,
 * Escape calls onClose, and focus returns to the trigger on close. `trigger` names the opener when it may be disabled by the time the dialog mounts.
 */
export function useModalFocus<T extends HTMLElement>(onClose: () => void, trigger?: RefObject<HTMLElement | null>) {
  const ref = useRef<T>(null);
  const [opener] = useState<HTMLElement | null>(() => (typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null)));
  useEffect(() => {
    const root = ref.current;
    if (root && !root.contains(document.activeElement)) {
      const target = root.querySelector<HTMLElement>('[data-autofocus]') ?? root.querySelector<HTMLElement>(FOCUSABLE);
      (target ?? root).focus();
    }
    const back = () => trigger?.current ?? opener;
    return () => { setTimeout(() => back()?.focus?.(), 0); };
  }, [trigger, opener]);
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === 'Escape') { e.stopPropagation(); onClose(); return; }
    if (e.key !== 'Tab') return;
    const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE));
    const to = trapTabTarget(e.shiftKey, items.indexOf(document.activeElement as HTMLElement), items.length);
    if (to !== null) { e.preventDefault(); items[to]?.focus(); }
  };
  return { ref, onKeyDown };
}
