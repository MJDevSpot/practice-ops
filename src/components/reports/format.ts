/** How report cells read on screen. Everything returned is plain text; report text is never rendered as markup. */
export interface Col { key: string; label: string; type: string }
export type Result<T> = Promise<{ ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } }>;

const RATE_KEYS = new Set(['leadToDeal', 'dealToWon']);
const usd = (cents: number) => (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

/** One cell as text: cents as dollars, rates as percentages, empty as a dash. */
export function cellText(col: Col, v: unknown): string {
  if (v === null || v === undefined || v === '') return '\u2014';
  if (typeof v === 'number') {
    if (col.type === 'Currency') return usd(v);
    if (RATE_KEYS.has(col.key)) return `${(v * 100).toFixed(1)}%`;
    return Number.isInteger(v) ? v.toLocaleString('en-US') : v.toLocaleString('en-US', { maximumFractionDigits: 2 });
  }
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (typeof v === 'string') return v.length > 300 ? `${v.slice(0, 300)}\u2026` : v;
  return JSON.stringify(v).slice(0, 300);
}

/** Basis points as a percentage, for attribution weights. */
export const bpText = (bp: number) => `${(bp / 100).toFixed(bp % 100 === 0 ? 0 : 1)}%`;

/** The text column to label bars and the numeric columns to plot, from a result's columns. */
export function plottable(columns: Col[]): { label: number; values: number[] } | null {
  const numeric = columns.map((c, i) => (['Integer', 'Currency', 'Number', 'Duration', 'Quantity'].includes(c.type) ? i : -1)).filter((i) => i >= 0);
  if (!numeric.length || columns.length < 2) return null;
  const label = columns.findIndex((_, i) => !numeric.includes(i));
  return { label: label < 0 ? 0 : label, values: numeric };
}
