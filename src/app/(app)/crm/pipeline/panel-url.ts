/** Pure helpers for the deal side panel: the `?deal=` URL state and which clicks on a card open it. */

/** The deal named by `?deal=`, or null. */
export const dealFromSearch = (params: URLSearchParams): string | null => params.get('deal') || null;

/** The pipeline URL with `deal` set (or removed when null), keeping every other query parameter. */
export function withDealParam(pathname: string, params: URLSearchParams, deal: string | null): string {
  const next = new URLSearchParams(params);
  if (deal) next.set('deal', deal); else next.delete('deal');
  const q = next.toString();
  return q ? `${pathname}?${q}` : pathname;
}

/**
 * True when a click on a card should open the panel: the main button, no modifier key (those open the link in a
 * new tab or window), and not on a control. `controlTag` is the tag of the nearest control above the target, if any.
 */
export function clickOpensPanel(e: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }, controlTag: string): boolean {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return false;
  return !['SELECT', 'OPTION', 'BUTTON', 'INPUT', 'TEXTAREA', 'LABEL'].includes(controlTag.toUpperCase());
}
