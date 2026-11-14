import { randomBytes } from 'node:crypto';

const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** Prefixed, time-sortable Id: `prj_01JD3K…` (ULID body). The prefix names the object. */
export function newId(prefix: string, now = Date.now()): string {
  let t = now;
  let time = '';
  for (let i = 0; i < 10; i++) {
    time = B32[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const r = randomBytes(16);
  let rand = '';
  for (let i = 0; i < 16; i++) rand += B32[r[i]! % 32];
  return `${prefix}_${time}${rand}`;
}

export const looksLikeId = (s: string) => /^[a-z]{3}_[0-9A-HJKMNP-TV-Z]{26}$/.test(s);
