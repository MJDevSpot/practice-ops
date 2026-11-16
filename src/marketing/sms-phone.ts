/** Phone numbers for texts (package 4.2): NANP parsing to E.164, area-code time zones, Contact.TextNumber. No dependencies. */
import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import type { Ctx } from '../platform/context';
import { col } from '../platform/fields';
import { registerWriteListener } from '../platform/records';
import type { ParsedPhone } from './p4-types';

/** Area codes by zone, space separated. Codes that span zones carry the zone of the majority of their numbers. */
const ZONE_CODES: Record<string, string> = {
  'America/New_York': `201 202 203 207 212 215 216 220 223 229 231 234 239 240 248 252 260 267 269 272 276 283 301 302 304 305 313 315 317 321 326 327 330
    332 336 339 347 351 352 363 380 386 401 404 407 410 412 413 419 423 434 440 443 445 463 470 475 478 484 502 508 513 516 517 518 540 551 561 567
    570 571 574 582 585 586 603 606 607 609 610 614 616 617 631 640 645 646 656 667 678 679 680 681 686 689 703 704 706 717 718 724 727 728 732 734
    740 743 754 757 762 765 770 771 772 774 781 786 802 803 804 810 812 813 814 828 835 838 839 843 845 848 854 856 857 859 860 862 863 864 865 878
    904 906 908 910 912 914 917 919 929 930 934 937 941 943 947 948 954 959 973 978 980 984 989`,
  'America/Chicago': `205 210 214 217 218 219 224 225 228 251 254 256 262 270 274 281 308 309 312 314 316 318 319 320 325 331 334 337 346 361 364 402 405 409
    414 417 430 432 448 469 479 501 504 507 512 515 531 534 539 563 572 573 580 601 605 608 612 615 618 620 629 630 636 641 651 659 660 662 682 701
    708 712 713 715 726 731 737 763 769 773 779 785 806 815 816 817 830 832 847 850 870 872 901 903 913 918 920 931 936 938 940 945 952 956 972 975
    979 985`,
  'America/Denver': '208 303 307 385 406 435 505 575 719 720 801 915 970 983 986',
  'America/Phoenix': '480 520 602 623 928',
  'America/Los_Angeles': `206 209 213 253 279 310 323 341 360 408 415 424 425 442 458 503 509 510 530 541 559 562 564 619 626 628 650 657 661 669 702 707
    714 725 747 760 775 805 818 820 831 840 858 909 916 925 949 951 971`,
  'America/Anchorage': '907',
  'Pacific/Honolulu': '808',
  // US territories
  'America/Puerto_Rico': '787 939',
  'America/St_Thomas': '340',
  'Pacific/Guam': '671',
  'Pacific/Saipan': '670',
  'Pacific/Pago_Pago': '684',
  // Canada
  'America/St_Johns': '709 879',
  'America/Halifax': '428 506 782 902',
  'America/Toronto': `226 249 263 289 343 354 365 367 382 416 418 437 438 450 468 514 519 548 579 581 613 647 683 705 742 753 807 819 873 905 942`,
  'America/Winnipeg': '204 431 584',
  'America/Regina': '306 474 639',
  'America/Edmonton': '368 403 587 780 825 867',
  'America/Vancouver': '236 250 257 604 672 778',
  // Caribbean and Atlantic NANP countries (not US, not Canada)
  'America/Nassau': '242', 'America/Barbados': '246', 'America/Anguilla': '264', 'America/Antigua': '268', 'America/Tortola': '284',
  'America/Cayman': '345', 'Atlantic/Bermuda': '441', 'America/Grenada': '473', 'America/Grand_Turk': '649', 'America/Jamaica': '658 876',
  'America/Montserrat': '664', 'America/Lower_Princes': '721', 'America/St_Lucia': '758', 'America/Dominica': '767', 'America/St_Vincent': '784',
  'America/Santo_Domingo': '809 829 849', 'America/Port_of_Spain': '868', 'America/St_Kitts': '869',
};
const codes = (s: string) => s.split(/\s+/).filter(Boolean);
const CANADA = new Set(codes('204 226 236 249 250 257 263 289 306 343 354 365 367 368 382 403 416 418 428 431 437 438 450 468 474 506 514 519 548 579 581 584 587 604 613 639 647 672 683 705 709 742 753 778 780 782 807 819 825 867 873 879 902 905 942'));
const OTHER = new Set(codes('242 246 264 268 284 345 441 473 649 658 664 721 758 767 784 809 829 849 868 869 876'));
const ZONES = new Map<string, string>();
for (const [zone, list] of Object.entries(ZONE_CODES)) for (const code of codes(list)) if (!ZONES.has(code)) ZONES.set(code, zone);
/** Toll-free, premium, personal and other non-geographic codes: not a mobile number, never textable here. */
const NON_GEOGRAPHIC = new Set(codes('456 500 521 522 523 524 525 526 527 528 529 533 544 566 577 588 600 622 700 710 800 833 844 855 866 877 888 900'));

/** Static NANP map, IANA zone names. */
export function zoneForAreaCode(areaCode: string): string | undefined {
  return ZONES.get(areaCode);
}

const ONLY_NANP = 'Only US and Canada (+1) numbers are supported';
const isN11 = (s: string) => s[1] === '1' && s[2] === '1';

/** NANP rules: area and exchange codes, N11, 555-01xx fiction range; extensions dropped. */
export function parsePhone(raw: string, defaultCountry?: 'US'): ParsedPhone | { error: string } {
  void defaultCountry;
  let s = String(raw ?? '').trim();
  if (!s) return { error: 'The phone number is blank.' };
  const ext = s.search(/(?:ext(?:ension)?\.?|x|#)/i);
  if (ext >= 0) s = s.slice(0, ext).trim();
  const plus = s.startsWith('+');
  if (/[^\d\s.()+-]/.test(s) || /\+/.test(s.slice(1))) return { error: 'The phone number has letters or symbols; use digits only.' };
  let d = s.replace(/\D/g, '');
  if (!d) return { error: 'The phone number has no digits.' };
  if (plus) {
    if (!d.startsWith('1')) return { error: `${ONLY_NANP}; this number has another country code.` };
    if (d.length < 11) return { error: 'The phone number is too short: a +1 number has 10 digits after the 1.' };
    if (d.length > 11) return { error: 'The phone number is too long: a +1 number has 10 digits after the 1.' };
    d = d.slice(1);
  } else if (d.startsWith('00')) {
    return { error: `${ONLY_NANP}; this looks like an international number.` };
  } else if (d.length === 11) {
    if (!d.startsWith('1')) return { error: `${ONLY_NANP}; an 11-digit number must start with 1.` };
    d = d.slice(1);
  } else if (d.length < 10) {
    return { error: `The phone number is too short (${d.length} digits); it needs the 3-digit area code and 7 digits.` };
  } else if (d.length > 11) {
    return { error: `The phone number is too long (${d.length} digits); put an x before any extension.` };
  }
  const area = d.slice(0, 3);
  const exch = d.slice(3, 6);
  const line = d.slice(6);
  if (!/^[2-9]/.test(area) || isN11(area)) return { error: `The area code ${area} is not valid; it cannot start with 0 or 1 or be a service code like 911.` };
  if (NON_GEOGRAPHIC.has(area)) return { error: `The area code ${area} is toll-free or non-geographic, not a mobile number.` };
  if (!/^[2-9]/.test(exch) || isN11(exch)) return { error: `The exchange ${exch} is not valid; it cannot start with 0 or 1 or be a service code like 911.` };
  if (exch === '555' && line >= '0100' && line <= '0199') return { error: 'The number 555-01xx is reserved for fiction, not a real phone.' };
  const country: ParsedPhone['country'] = CANADA.has(area) ? 'CA' : OTHER.has(area) ? 'OTHER' : 'US';
  const timeZone = zoneForAreaCode(area);
  return { e164: `+1${d}`, country, areaCode: area, ...(timeZone ? { timeZone } : {}) };
}

// ── Contact.TextNumber ─────────────────────────────────────────────────────────────────────────────

interface TextFields { textNumber: string | null; issue: string | null }
/** What TextNumber and PhoneIssue should hold: MobilePhone first, else Phone; a reason only when a number was given and none parses. */
function textFields(mobile: unknown, phone: unknown): TextFields {
  const given = [mobile, phone].map((v) => (typeof v === 'string' ? v.trim() : '')).filter(Boolean);
  let issue: string | null = null;
  for (const raw of given) {
    const p = parsePhone(raw);
    if (!('error' in p)) return { textNumber: p.e164, issue: null };
    issue ??= p.error;
  }
  return { textNumber: null, issue };
}

const c = (f: string) => sql.raw(`"${col(f)}"`);
/** Computed bookkeeping columns: written without audit, as Phase 3 mirrors scores onto Contact. */
async function store(ctx: Ctx, id: string, f: TextFields): Promise<void> {
  await ctx.db.execute(sql`update "contact" set ${c('TextNumber')} = ${f.textNumber}, ${c('PhoneIssue')} = ${f.issue} where "id" = ${id}`);
}

let unsubscribe: (() => void) | null = null;
/**
 * Keeps Contact.TextNumber and PhoneIssue current: on create, and when Phone or MobilePhone changes. Idempotent (a second
 * call returns the same unsubscribe). The PM calls it where Phase 3 listeners are imported; tests call it directly.
 */
export function registerTextNumberListener(): () => void {
  if (unsubscribe) return unsubscribe;
  const off = registerWriteListener(async (ctx, e) => {
    if (e.object !== 'Contact' || !e.after || (e.action !== 'Create' && e.action !== 'Update')) return;
    if (e.action === 'Update' && e.before && e.before.Phone === e.after.Phone && e.before.MobilePhone === e.after.MobilePhone) return;
    const f = textFields(e.after.MobilePhone, e.after.Phone);
    if ((e.after.TextNumber ?? null) === f.textNumber && (e.after.PhoneIssue ?? null) === f.issue) return;
    await store(ctx, e.id, f);
  });
  unsubscribe = () => { off(); unsubscribe = null; };
  return unsubscribe;
}

/**
 * Resumable backfill of Contact.TextNumber and PhoneIssue. Walks live contacts by id, fixes those whose stored values differ
 * from what their phones give, and stops after `limit` fixes (default 500). Contacts already right are skipped, so a later
 * call carries on where the last stopped and a finished run changes nothing. `invalid` counts fixed contacts with a reason.
 */
export async function backfillTextNumbers(ctx: Ctx, opts?: { limit?: number }): Promise<{ updated: number; invalid: number }> {
  const limit = Math.max(1, Math.floor(opts?.limit ?? 500));
  const BATCH = 200;
  let after = '';
  let updated = 0;
  let invalid = 0;
  for (;;) {
    const batch = await rows<Row>(ctx.db, sql`select "id", ${c('Phone')} as "phone", ${c('MobilePhone')} as "mobile", ${c('TextNumber')} as "tn", ${c('PhoneIssue')} as "pi"
      from "contact" where not "is_deleted" and "id" > ${after} order by "id" limit ${BATCH}`);
    if (batch.length === 0) break;
    for (const r of batch) {
      after = r.id as string;
      const f = textFields(r.mobile, r.phone);
      if ((r.tn ?? null) === f.textNumber && (r.pi ?? null) === f.issue) continue;
      await store(ctx, after, f);
      updated++;
      if (f.issue) invalid++;
      if (updated >= limit) return { updated, invalid };
    }
    if (batch.length < BATCH) break;
  }
  return { updated, invalid };
}
