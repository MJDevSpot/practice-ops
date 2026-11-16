/** Text segment counting (package 4.2): GSM-7 160/153, extension characters count two, otherwise UCS-2 70/67. */
import type { SegmentCount } from './p4-types';

/** GSM 03.38 basic character set (the escape slot is not a character). */
const GSM_BASIC = new Set(
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà',
);
/** GSM 03.38 extension table: each costs an escape septet plus the character. */
const GSM_EXT = new Set('^{}\\[~]|€');

/** Greedy packing of units into parts of `size`; a unit that does not fit starts the next part, so none is split. */
function partsFor(sizes: number[], size: number): number {
  let parts = 0;
  let used = 0;
  for (const s of sizes) {
    if (parts === 0 || used + s > size) { parts++; used = 0; }
    used += s;
  }
  return parts;
}

/**
 * Counts a text body: encoding (GSM-7 unless any character falls outside the basic and extension sets, then UCS-2 for the
 * whole body), length in septets or UTF-16 code units, number of parts, and the distinct characters that forced UCS-2.
 */
export function countSegments(body: string): SegmentCount {
  const chars = Array.from(body); // by code point, so an emoji is one character here
  const unicodeChars: string[] = [];
  for (const ch of chars) if (!GSM_BASIC.has(ch) && !GSM_EXT.has(ch) && !unicodeChars.includes(ch)) unicodeChars.push(ch);
  if (unicodeChars.length === 0) {
    const sizes = chars.map((ch) => (GSM_EXT.has(ch) ? 2 : 1));
    const total = sizes.reduce((a, b) => a + b, 0);
    return { encoding: 'Gsm7', chars: total, segments: total <= 160 ? Math.min(total, 1) : partsFor(sizes, 153), perSegment: total <= 160 ? 160 : 153, unicodeChars };
  }
  const sizes = chars.map((ch) => ch.length); // UTF-16 code units: 2 for an astral character
  const total = sizes.reduce((a, b) => a + b, 0);
  return { encoding: 'Ucs2', chars: total, segments: total <= 70 ? 1 : partsFor(sizes, 67), perSegment: total <= 70 ? 70 : 67, unicodeChars };
}
