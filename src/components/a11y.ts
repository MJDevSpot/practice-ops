/** Pure keyboard and message helpers for tabs, focus traps and dialog errors. */

/** The tab to move to for a key press in a tablist, or null when the key is not a tab key. Arrows wrap; Home and End jump. */
export function nextTabIndex(key: string, index: number, count: number): number | null {
  if (count <= 0) return null;
  if (key === 'ArrowRight') return (index + 1) % count;
  if (key === 'ArrowLeft') return (index - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return null;
}

/** Where to send focus on Tab inside a trap of `count` controls when focus is at `active` (-1 means outside). Null: let the browser move it. */
export function trapTabTarget(shift: boolean, active: number, count: number): number | null {
  if (count <= 0) return null;
  if (active < 0) return shift ? count - 1 : 0;
  if (!shift && active === count - 1) return 0;
  if (shift && active === 0) return count - 1;
  return null;
}

/** The text shown in a dialog when a save is refused: the message, then the hint. */
export function formErrorText(e: { message: string; hint?: string }): string {
  return e.hint ? `${e.message} ${e.hint}` : e.message;
}

export const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
