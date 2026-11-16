import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { rows } from '../src/db/client';
import { create, get, update } from '../src/platform/records';
import { backfillTextNumbers, parsePhone, registerTextNumberListener, zoneForAreaCode } from '../src/marketing/sms-phone';
import { countSegments } from '../src/marketing/sms-segments';
import { world, type World } from './helpers';

const ok = (raw: string) => {
  const p = parsePhone(raw);
  if ('error' in p) throw new Error(`${raw}: ${p.error}`);
  return p;
};
const err = (raw: string) => {
  const p = parsePhone(raw);
  if (!('error' in p)) throw new Error(`${raw} should not parse`);
  return p.error;
};

describe('parsePhone', () => {
  it('normalises every common format to E.164', () => {
    for (const raw of ['(512) 867-5309', '512.867.5309', '+1 512 867 5309', '1-512-867-5309', ' 512 867 5309 ', '+1(512)867-5309', '5128675309', '15128675309']) {
      expect(ok(raw)).toEqual({ e164: '+15128675309', country: 'US', areaCode: '512', timeZone: 'America/Chicago' });
    }
  });
  it('drops extensions', () => {
    for (const raw of ['512-867-5309 x22', '(512) 867-5309 ext. 410', '512.867.5309 ext 7', '+1 512 867 5309 #12', '512 867 5309x1']) {
      expect(ok(raw).e164).toBe('+15128675309');
    }
  });
  it('rejects N11 area codes and exchanges, with a reason', () => {
    expect(err('911 867 5309')).toMatch(/area code/i);
    expect(err('(411) 867-5309')).toMatch(/area code/i);
    expect(err('512 911 5309')).toMatch(/exchange|prefix/i);
    expect(err('512 411 5309')).toMatch(/exchange|prefix/i);
  });
  it('rejects area codes and exchanges that start with 0 or 1', () => {
    expect(err('012 867 5309')).toMatch(/area code/i);
    expect(err('112 867 5309')).toMatch(/area code/i);
    expect(err('512 067 5309')).toMatch(/exchange|prefix/i);
    expect(err('512 167 5309')).toMatch(/exchange|prefix/i);
  });
  it('rejects the 555-0100 to 555-0199 fiction range but not other 555 numbers', () => {
    expect(err('512 555 0100')).toMatch(/fiction|reserved|555/i);
    expect(err('(512) 555-0142')).toMatch(/fiction|reserved|555/i);
    expect(err('512 555 0199')).toMatch(/fiction|reserved|555/i);
    expect(ok('512 555 0200').e164).toBe('+15125550200');
    expect(ok('512 555 1212').e164).toBe('+15125551212');
  });
  it('rejects short and long numbers', () => {
    expect(err('867-5309')).toMatch(/short|digits/i);
    expect(err('512 867 530')).toMatch(/short|digits/i);
    expect(err('512 867 5309 00')).toMatch(/long|digits/i);
    expect(err('512 867 53090')).toMatch(/\+1|country|start with 1/i);
    expect(err('+1 512 867 53099')).toMatch(/long|digits/i);
    expect(err('')).toMatch(/empty|blank|no number|digits/i);
  });
  it('rejects other country codes and junk', () => {
    expect(err('+44 20 7946 0958')).toMatch(/\+1|country|US and Canada/i);
    expect(err('+52 55 1234 5678')).toMatch(/\+1|country|US and Canada/i);
    expect(err('0044 20 7946 0958')).toMatch(/\+1|country|area code|digits/i);
    expect(err('call me maybe')).toMatch(/digit|letter|number/i);
  });
  it('rejects toll-free and other non-geographic area codes', () => {
    for (const raw of ['800 867 5309', '888 867 5309', '900 867 5309', '700 867 5309', '500 867 5309', '600 867 5309']) {
      expect(err(raw)).toMatch(/toll|non-geographic|mobile|text/i);
    }
  });
  it('tells Canada from the United States by area code', () => {
    expect(ok('416 867 5309')).toEqual({ e164: '+14168675309', country: 'CA', areaCode: '416', timeZone: 'America/Toronto' });
    expect(ok('604-867-5309').country).toBe('CA');
    expect(ok('212 867 5309').country).toBe('US');
    expect(ok('907 867 5309').country).toBe('US');
  });
});

describe('zoneForAreaCode', () => {
  it('maps codes in every continental zone, Alaska and Hawaii', () => {
    expect(zoneForAreaCode('212')).toBe('America/New_York');
    expect(zoneForAreaCode('305')).toBe('America/New_York');
    expect(zoneForAreaCode('312')).toBe('America/Chicago');
    expect(zoneForAreaCode('512')).toBe('America/Chicago');
    expect(zoneForAreaCode('303')).toBe('America/Denver');
    expect(zoneForAreaCode('801')).toBe('America/Denver');
    expect(zoneForAreaCode('602')).toBe('America/Phoenix');
    expect(zoneForAreaCode('213')).toBe('America/Los_Angeles');
    expect(zoneForAreaCode('206')).toBe('America/Los_Angeles');
    expect(zoneForAreaCode('907')).toBe('America/Anchorage');
    expect(zoneForAreaCode('808')).toBe('Pacific/Honolulu');
  });
  it('maps territories and Canada', () => {
    expect(zoneForAreaCode('787')).toBe('America/Puerto_Rico');
    expect(zoneForAreaCode('902')).toBe('America/Halifax');
    expect(zoneForAreaCode('709')).toBe('America/St_Johns');
    expect(zoneForAreaCode('306')).toBe('America/Regina');
    expect(zoneForAreaCode('780')).toBe('America/Edmonton');
    expect(zoneForAreaCode('604')).toBe('America/Vancouver');
    expect(zoneForAreaCode('204')).toBe('America/Winnipeg');
    expect(zoneForAreaCode('647')).toBe('America/Toronto');
  });
  it('knows nothing about non-geographic or unknown codes', () => {
    for (const a of ['800', '500', '600', '700', '900', '888', '000', 'abc', '51']) expect(zoneForAreaCode(a)).toBeUndefined();
  });
});

describe('countSegments', () => {
  it('counts plain GSM-7 text as 160 single, 153 per part', () => {
    expect(countSegments('')).toMatchObject({ encoding: 'Gsm7', chars: 0, segments: 0 });
    expect(countSegments('a'.repeat(160))).toEqual({ encoding: 'Gsm7', chars: 160, segments: 1, perSegment: 160, unicodeChars: [] });
    expect(countSegments('a'.repeat(161))).toMatchObject({ encoding: 'Gsm7', chars: 161, segments: 2, perSegment: 153 });
    expect(countSegments('a'.repeat(306))).toMatchObject({ segments: 2, perSegment: 153 });
    expect(countSegments('a'.repeat(307))).toMatchObject({ segments: 3 });
  });
  it('counts GSM extension characters as two', () => {
    for (const ch of '^{}\\[~]|€') expect(countSegments(ch)).toMatchObject({ encoding: 'Gsm7', chars: 2, segments: 1 });
    expect(countSegments('a'.repeat(159) + '€')).toMatchObject({ chars: 161, segments: 2, perSegment: 153 });
    expect(countSegments('a'.repeat(158) + '€')).toMatchObject({ chars: 160, segments: 1, perSegment: 160 });
  });
  it('accepts the GSM basic set including accents and line breaks', () => {
    expect(countSegments('Café ñ ü £ $ ¥ è é ù ì ò Ç Ø ø Å å Δ Φ Γ Λ Ω Π Ψ Σ Θ Ξ Æ æ ß É ¡ ¿ Ä Ö Ñ Ü § à\r\n')).toMatchObject({ encoding: 'Gsm7' });
  });
  it('switches the whole message to UCS-2 for one emoji, 70 single and 67 per part', () => {
    expect(countSegments('Hi 😀')).toEqual({ encoding: 'Ucs2', chars: 5, segments: 1, perSegment: 70, unicodeChars: ['😀'] });
    expect(countSegments('a'.repeat(69) + '😀')).toMatchObject({ encoding: 'Ucs2', chars: 71, segments: 2, perSegment: 67 });
    expect(countSegments('a'.repeat(70))).toMatchObject({ encoding: 'Gsm7', segments: 1 });
    expect(countSegments('é'.repeat(70) + '’')).toMatchObject({ encoding: 'Ucs2', chars: 71, segments: 2, perSegment: 67 });
    expect(countSegments('a'.repeat(133) + '’')).toMatchObject({ encoding: 'Ucs2', chars: 134, segments: 2 });
    expect(countSegments('a'.repeat(134) + '’')).toMatchObject({ encoding: 'Ucs2', chars: 135, segments: 3 });
  });
  it('returns distinct non-GSM characters in order of first appearance, an emoji as one', () => {
    expect(countSegments('“hi” 😀 😀 “x” — ✓').unicodeChars).toEqual(['“', '”', '😀', '—', '✓']);
  });
  it('never splits a surrogate pair or an extension character across parts', () => {
    // 66 units fill part 1 to 66; the emoji needs 2, so it starts part 2
    expect(countSegments('a'.repeat(66) + '😀' + 'b'.repeat(66))).toMatchObject({ encoding: 'Ucs2', chars: 134, segments: 3 });
    expect(countSegments('a'.repeat(152) + '€' + 'b'.repeat(152))).toMatchObject({ encoding: 'Gsm7', chars: 306, segments: 3 });
  });
  it('handles a 1,600 character body', () => {
    expect(countSegments('a'.repeat(1600))).toMatchObject({ encoding: 'Gsm7', chars: 1600, segments: 11, perSegment: 153 });
    expect(countSegments('ab😀 '.repeat(400))).toMatchObject({ encoding: 'Ucs2', chars: 2000, perSegment: 67, segments: 30 });
  });
});

describe('Contact.TextNumber', () => {
  let w: World;
  let stop: () => void = () => undefined;
  const text = async (id: string) => {
    const c = await get(w.owner, 'Contact', id);
    return { TextNumber: (c.TextNumber as string | null) ?? '', PhoneIssue: (c.PhoneIssue as string | null) ?? '' };
  };
  const mk = (last: string, extra: Record<string, unknown> = {}) => create(w.owner, 'Contact', { LastName: last, ...extra });
  const auditCount = async () => Number((await rows<{ n: string }>(w.handle.db, sql`select count(*)::text as n from "audit_event"`))[0]!.n);
  let early: Record<string, string> = {};

  beforeAll(async () => {
    w = await world();
    // The marketing namespace registers the listener globally (PM wiring); drop it so these contacts predate it.
    registerTextNumberListener()();
    // contacts that exist before the listener does
    early = {
      mobile: (await mk('EarlyMobile', { MobilePhone: '(512) 867-5309', Phone: '212 867 5309' })).Id as string,
      phoneOnly: (await mk('EarlyPhone', { Phone: '1-212-867-5309 x4' })).Id as string,
      fallback: (await mk('EarlyFallback', { MobilePhone: '867-5309', Phone: '604 867 5309' })).Id as string,
      bad: (await mk('EarlyBad', { Phone: '512 555 0142' })).Id as string,
      foreign: (await mk('EarlyForeign', { MobilePhone: '+44 20 7946 0958' })).Id as string,
      none: (await mk('EarlyNone')).Id as string,
    };
  });
  afterAll(() => { stop(); registerTextNumberListener(); });

  it('leaves existing contacts blank until backfilled', async () => {
    expect(await text(early.mobile!)).toEqual({ TextNumber: '', PhoneIssue: '' });
  });

  it('backfills existing contacts: MobilePhone first, else Phone, reason when neither parses', async () => {
    const audits = await auditCount();
    expect(await backfillTextNumbers(w.owner)).toEqual({ updated: 5, invalid: 2 });
    expect(await auditCount()).toBe(audits);
    expect(await text(early.mobile!)).toEqual({ TextNumber: '+15128675309', PhoneIssue: '' });
    expect(await text(early.phoneOnly!)).toEqual({ TextNumber: '+12128675309', PhoneIssue: '' });
    expect(await text(early.fallback!)).toEqual({ TextNumber: '+16048675309', PhoneIssue: '' });
    const bad = await text(early.bad!);
    expect(bad.TextNumber).toBe('');
    expect(bad.PhoneIssue).not.toBe('');
    const foreign = await text(early.foreign!);
    expect(foreign.TextNumber).toBe('');
    expect(foreign.PhoneIssue).toMatch(/\+1|country|US and Canada/i);
    expect(await text(early.none!)).toEqual({ TextNumber: '', PhoneIssue: '' });
  });

  it('is idempotent', async () => {
    expect(await backfillTextNumbers(w.owner)).toEqual({ updated: 0, invalid: 0 });
  });

  it('resumes: a limit stops early and the next call carries on where the last stopped', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await mk(`Resume${i}`, { MobilePhone: `737 867 53${10 + i}` })).Id as string);
    expect((await backfillTextNumbers(w.owner, { limit: 2 })).updated).toBe(2);
    expect((await backfillTextNumbers(w.owner, { limit: 2 })).updated).toBe(2);
    expect((await backfillTextNumbers(w.owner, { limit: 2 })).updated).toBe(1);
    expect(await backfillTextNumbers(w.owner, { limit: 2 })).toEqual({ updated: 0, invalid: 0 });
    for (let i = 0; i < 5; i++) expect((await text(ids[i]!)).TextNumber).toBe(`+173786753${10 + i}`);
  });

  it('skips deleted contacts', async () => {
    const id = (await mk('Deleted', { MobilePhone: '512 867 5399' })).Id as string;
    await w.handle.db.execute(sql`update "contact" set "is_deleted" = true where "id" = ${id}`);
    expect(await backfillTextNumbers(w.owner)).toEqual({ updated: 0, invalid: 0 });
  });

  it('listener sets TextNumber on create', async () => {
    stop = registerTextNumberListener();
    const a = await mk('NewMobile', { MobilePhone: '+1 (415) 867-5309' });
    expect(await text(a.Id as string)).toEqual({ TextNumber: '+14158675309', PhoneIssue: '' });
    const b = await mk('NewBad', { Phone: '12345' });
    const t = await text(b.Id as string);
    expect(t.TextNumber).toBe('');
    expect(t.PhoneIssue).not.toBe('');
    expect(await text((await mk('NewNone')).Id as string)).toEqual({ TextNumber: '', PhoneIssue: '' });
  });

  it('listener follows MobilePhone and Phone changes, and clears the issue when fixed', async () => {
    const id = (await mk('Changer', { Phone: '312 867 5309' })).Id as string;
    expect((await text(id)).TextNumber).toBe('+13128675309');
    await update(w.owner, 'Contact', id, { MobilePhone: '415 867 5309' });
    expect((await text(id)).TextNumber).toBe('+14158675309');
    await update(w.owner, 'Contact', id, { MobilePhone: '000' });
    expect((await text(id)).TextNumber).toBe('+13128675309');
    await update(w.owner, 'Contact', id, { MobilePhone: '', Phone: '312 555 0123' });
    const bad = await text(id);
    expect(bad.TextNumber).toBe('');
    expect(bad.PhoneIssue).not.toBe('');
    await update(w.owner, 'Contact', id, { Phone: '(312) 867-5309' });
    expect(await text(id)).toEqual({ TextNumber: '+13128675309', PhoneIssue: '' });
  });

  it('listener ignores other updates and writes no audit event of its own', async () => {
    const id = (await mk('Quiet', { MobilePhone: '206 867 5309' })).Id as string;
    const n = async () => Number((await rows<{ n: string }>(w.handle.db, sql`select count(*)::text as n from "audit_event" where "record_id" = ${id}`))[0]!.n);
    expect(await n()).toBe(1);
    await update(w.owner, 'Contact', id, { Title: 'Chief' });
    expect(await n()).toBe(2);
    expect((await text(id)).TextNumber).toBe('+12068675309');
  });
});
