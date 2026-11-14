/**
 * Address classification for outbound requests (package 0.7). Pure functions; no I/O.
 * Addresses are parsed here rather than matched as strings, so odd spellings (compressed or expanded IPv6,
 * IPv4-mapped IPv6, hex or octal-looking IPv4 that the URL parser has already normalised) cannot slip past.
 */
import { isIP } from 'node:net';

const v4Bytes = (s: string): number[] | null => {
  const p = s.split('.');
  if (p.length !== 4) return null;
  const n = p.map((x) => (/^\d{1,3}$/.test(x) ? Number(x) : NaN));
  return n.every((x) => x >= 0 && x <= 255) ? n : null;
};

/** Eight 16-bit groups of an IPv6 address, or null when it is not a valid IPv6 address. */
function v6Groups(input: string): number[] | null {
  if (isIP(input) !== 6) return null;
  let s = input.toLowerCase();
  const cut = s.lastIndexOf(':') + 1;
  const tail = s.slice(cut);
  if (tail.includes('.')) {
    const b = v4Bytes(tail);
    if (!b) return null;
    s = `${s.slice(0, cut)}${((b[0]! << 8) | b[1]!).toString(16)}:${((b[2]! << 8) | b[3]!).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const all = [...head, ...Array<string>(fill).fill('0'), ...rest].map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : NaN));
  return all.length === 8 && all.every((x) => x >= 0) ? all : null;
}

function blockedV4(b: number[]): boolean {
  const a = b[0]!;
  const c = b[1]!;
  return a === 0 || a === 10 || a === 127 || a >= 224 // this network, private, loopback, multicast and reserved (incl. broadcast)
    || (a === 100 && c >= 64 && c <= 127) // CGNAT 100.64/10
    || (a === 169 && c === 254) // link-local
    || (a === 172 && c >= 16 && c <= 31)
    || (a === 192 && c === 168)
    || (a === 192 && c === 0 && b[2] === 0) // 192.0.0.0/24 protocol assignments
    || (a === 198 && (c === 18 || c === 19)); // benchmarking
}

/**
 * True when a request to this IP literal must be refused: loopback, private, CGNAT, link-local, unique-local,
 * unspecified, multicast, reserved, IPv4-mapped IPv6 (::ffff:0:0/96), and IPv6 forms that embed an IPv4 address
 * (::/96, NAT64, 6to4), which are judged by the embedded address. Anything that is not a valid IP literal is refused.
 */
export function isBlockedAddress(addr: string): boolean {
  const kind = isIP(addr);
  if (kind === 4) { const b = v4Bytes(addr); return !b || blockedV4(b); }
  if (kind !== 6) return true;
  const g = v6Groups(addr);
  if (!g) return true;
  const embedded = (hi: number, lo: number) => blockedV4([hi >> 8, hi & 255, lo >> 8, lo & 255]);
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0 || g[5] === 0xffff)) return true; // ::/96 (incl. :: and ::1) and ::ffff:0:0/96
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return embedded(g[6]!, g[7]!); // NAT64
  if (g[0] === 0x2002) return embedded(g[1]!, g[2]!); // 6to4
  if (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0xdb8)) return true; // Teredo, documentation
  return (g[0]! & 0xfe00) === 0xfc00 // fc00::/7 unique-local
    || (g[0]! & 0xff00) === 0xfe00 // fe00::/8 covers link-local fe80::/10 and deprecated site-local fec0::/10
    || (g[0]! & 0xff00) === 0xff00; // multicast
}
