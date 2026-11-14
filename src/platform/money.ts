/** All financial math is integer: cents, minutes, hundredths. No floating point touches a stored figure. */

/** Integer division rounded half up (away from zero for negatives, so adjustments mirror originals). */
export function divRound(n: number, d: number): number {
  if (!Number.isSafeInteger(n) || !Number.isSafeInteger(d) || d <= 0) throw new Error(`divRound(${n}, ${d})`);
  const q = Math.floor((2 * Math.abs(n) + d) / (2 * d));
  return n < 0 ? -q : q;
}

/** Cost in cents for minutes worked at a rate in cents per hour. */
export const laborCost = (minutes: number, centsPerHour: number) => divRound(minutes * centsPerHour, 60);

/** Line total in cents: quantity is stored in hundredths (1.5 → 150). */
export const lineTotal = (quantityHundredths: number, unitPriceCents: number) =>
  divRound(quantityHundredths * unitPriceCents, 100);

/** Split a total across n parts; remainder cents land on the last part so the parts sum exactly. */
export function spreadEven(total: number, n: number): number[] {
  if (n <= 0) return [];
  const each = Math.trunc(total / n);
  const parts = Array.from({ length: n }, () => each);
  parts[n - 1] = total - each * (n - 1);
  return parts;
}

export const fmtMoney = (cents: number | null | undefined, whole = false) =>
  cents == null
    ? '—'
    : (cents / 100).toLocaleString('en-US', {
        style: 'currency', currency: 'USD',
        minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: whole ? 0 : 2,
      });

export const fmtHours = (minutes: number | null | undefined) => {
  if (minutes == null) return '—';
  const a = Math.abs(minutes);
  return `${minutes < 0 ? '-' : ''}${Math.floor(a / 60)}:${String(a % 60).padStart(2, '0')}`;
};

export const fmtPct = (num: number | null | undefined, den: number | null | undefined) =>
  num == null || !den ? '—' : `${((num / den) * 100).toFixed(1)}%`;

/** Parse "1:30", "1.5", "1h 30m", "90m"; a bare whole number ≥ 10 is minutes, otherwise hours. */
export function parseDuration(input: string): number | null {
  const s = input.trim().toLowerCase();
  if (!s) return null;
  let m = /^(\d+):([0-5]\d)$/.exec(s);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  m = /^(?:(\d+(?:\.\d+)?)\s*h(?:ours?|rs?)?)?\s*(?:(\d+)\s*m(?:in(?:ute)?s?)?)?$/.exec(s);
  if (m && (m[1] || m[2])) return Math.round(Number(m[1] ?? 0) * 60) + Number(m[2] ?? 0);
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    return n >= 10 && Number.isInteger(n) ? n : Math.round(n * 60);
  }
  return null;
}

/** Dollars as typed ("4,000", "$4000.50") to integer cents, without floating point. */
export function parseMoney(input: string): number | null {
  const m = /^-?\d+(\.\d{1,2})?$/.exec(input.replace(/[$,\s]/g, ''));
  if (!m) return null;
  const [whole, frac = ''] = m[0].replace('-', '').split('.');
  const cents = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  return m[0].startsWith('-') ? -cents : cents;
}
/** A quantity as typed ("6", "1.5") to integer hundredths. */
export const parseQuantity = (input: string): number | null => (/^\d+(\.\d{1,2})?$/.test(input.trim()) ? parseMoney(input) : null);
export const fmtQty = (hundredths: number | null | undefined) => (hundredths == null ? '—' : String(hundredths / 100));
