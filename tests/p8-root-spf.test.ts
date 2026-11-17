/** Root SPF suggestion: reuse the root's own record, or point at its mail provider; never include amazonses.com for the root. */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { addSendingDomain, verifySendingDomain } from '../src/marketing/domains';
import { create } from '../src/platform/records';
import type { DnsResolver } from '../src/marketing/types';
import { world, type World } from './helpers';

let w: World;
beforeAll(async () => { w = await world(); });

const tag = () => Math.random().toString(36).slice(2, 8);
const GOOGLE = 'v=spf1 include:_spf.google.com ~all';
const MICROSOFT = 'v=spf1 include:spf.protection.outlook.com ~all';
const PLACEHOLDER = 'v=spf1 include:<your mail provider> ~all';

/** A root with the given TXT and MX answers; every other name answers nothing. */
const dns = (root: string, txt: string[], mx: string[]): DnsResolver => async (name, type) => (name === root ? (type === 'TXT' ? txt : type === 'MX' ? mx : []) : []);
type Rec = { host: string; type: string; value: string; purpose: string; ok: boolean; note?: string };
async function add(root: string, resolve: DnsResolver) {
  const d = await addSendingDomain(w.owner, { name: `mail.${root}`, purpose: 'Sending' }, { resolve });
  const recs = d.DnsRecords as Rec[];
  return { d, recs, spf: recs.find((r) => r.purpose === 'Root SPF')! };
}

describe('root SPF suggestion', () => {
  it('reuses an existing root SPF record verbatim, including several includes', async () => {
    const root = `${tag()}.example.com`;
    const existing = 'v=spf1 include:_spf.google.com include:mailgun.org ip4:203.0.113.5 ~all';
    const { spf } = await add(root, dns(root, ['google-site-verification=abc', existing], ['10 aspmx.l.google.com']));
    expect(spf.host).toBe(root);
    expect(spf.value).toBe(existing);
    expect(spf.note ?? '').toMatch(/keep/i);
  });

  it('suggests the Google value when the root MX points at Google', async () => {
    const root = `${tag()}.example.com`;
    const { spf } = await add(root, dns(root, [], ['1 ASPMX.L.GOOGLE.COM.', '5 alt1.aspmx.l.google.com']));
    expect(spf.value).toBe(GOOGLE);
  });

  it('suggests the Google value for googlemail.com MX', async () => {
    const root = `${tag()}.example.com`;
    expect((await add(root, dns(root, [], ['10 aspmx2.googlemail.com']))).spf.value).toBe(GOOGLE);
  });

  it('suggests the Microsoft 365 value when the root MX points at Microsoft', async () => {
    const root = `${tag()}.example.com`;
    const { spf } = await add(root, dns(root, [], [`0 ${root.replace(/\./g, '-')}.mail.protection.outlook.com`]));
    expect(spf.value).toBe(MICROSOFT);
  });

  it('gives a placeholder with a note when the MX is unknown', async () => {
    const root = `${tag()}.example.com`;
    const { spf } = await add(root, dns(root, [], ['10 mx.someprovider.net']));
    expect(spf.value).toBe(PLACEHOLDER);
    expect(spf.note).toMatch(/replace/i);
  });

  it('gives the placeholder and still creates the domain when the resolver throws', async () => {
    const root = `${tag()}.example.com`;
    const { d, spf } = await add(root, async () => { throw new Error('dns down'); });
    expect(d.Status).toBe('Pending');
    expect(spf.value).toBe(PLACEHOLDER);
    expect(spf.note).toMatch(/replace/i);
  });

  it('never suggests amazonses.com for the root, and leaves the bounce SPF alone', async () => {
    for (const [txt, mx] of [[[], []], [[], ['1 aspmx.l.google.com']], [['v=spf1 include:_spf.google.com ~all'], []]] as [string[], string[]][]) {
      const root = `${tag()}.example.com`;
      const { recs, spf } = await add(root, dns(root, txt, mx));
      expect(spf.value).not.toContain('amazonses.com');
      expect(recs.find((r) => r.purpose === 'MAIL FROM SPF')!.value).toBe('v=spf1 include:amazonses.com ~all');
    }
  });

  it('keeps the old behaviour when the domain has no parent', async () => {
    const name = `${tag()}.com`;
    const d = await addSendingDomain(w.owner, { name, purpose: 'Sending' }, { resolve: async () => [] });
    const spf = (d.DnsRecords as Rec[]).find((r) => r.purpose === 'Root SPF')!;
    expect(spf).toMatchObject({ host: name, value: 'v=spf1 include:amazonses.com ~all' });
  });

  it('still verifies a stored record with the old root value when the root has any SPF record', async () => {
    const root = `${tag()}.example.com`;
    const old: Rec = { host: root, type: 'TXT', value: 'v=spf1 include:amazonses.com ~all', purpose: 'Root SPF', ok: false };
    const d = await create(w.owner, 'SendingDomain', { Name: `mail.${root}`, Purpose: 'Sending', Status: 'Pending', DnsRecords: [old], IsDefault: false }, { system: true });
    const out = await verifySendingDomain(w.owner, d.Id as string, { resolve: dns(root, ['v=spf1 include:_spf.google.com ~all'], []), now: new Date('2026-11-12T15:00:00Z') });
    expect(out.Status).toBe('Verified');
  });

  it('reuses an existing root SPF verbatim even when it already includes amazonses.com', async () => {
    const root = `${tag()}.example.com`;
    const existing = 'v=spf1 include:_spf.google.com include:amazonses.com ~all';
    expect((await add(root, dns(root, [existing], []))).spf.value).toBe(existing);
  });

  it('treats a non-array or non-string answer as nothing found', async () => {
    for (const bad of [null, undefined, 'v=spf1 ~all', { length: 1 }, [null, 42, {}], [['v=spf1 include:x ~all']]]) {
      const root = `${tag()}.example.com`;
      const { d, spf } = await add(root, (async () => bad) as unknown as DnsResolver);
      expect(d.Status).toBe('Pending');
      expect(spf.value).toBe(PLACEHOLDER);
      expect(spf.note).toMatch(/replace/i);
    }
  });

  describe('a resolver that never answers', () => {
    afterEach(() => { vi.useRealTimers(); });
    it('is cut off at 3 seconds and the domain is created with the placeholder', async () => {
      const root = `${tag()}.example.com`;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const calls: string[] = [];
      const hang: DnsResolver = (_n, type) => { calls.push(type); return new Promise<string[]>(() => {}); };
      const p = addSendingDomain(w.owner, { name: `mail.${root}`, purpose: 'Sending' }, { resolve: hang });
      await vi.advanceTimersByTimeAsync(3000);
      const d = await p;
      expect([...calls].sort()).toEqual(['MX', 'TXT']); // both asked at once
      const spf = (d.DnsRecords as Rec[]).find((r) => r.purpose === 'Root SPF')!;
      expect(spf.value).toBe(PLACEHOLDER);
      expect(spf.note).toMatch(/replace/i);
    });
  });
});
