import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Ctx } from '../src/platform/context';
import { create, query } from '../src/platform/records';
import * as ledger from '../src/platform/ledger';
import { settingsRow } from '../src/marketing/setup';
import { addUser, world, type World } from './helpers';

// The actions import through the "@/" alias and read the signed-in user from screenCtx; the tests point both at a world().
let current: Ctx;
vi.mock('@/auth/session', () => ({ screenCtx: async () => current }));
vi.mock('@/services', async () => import('../src/services'));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));

import * as actions from '../src/app/(app)/settings/mkt-actions';
import * as ops from '../src/app/(app)/settings/mkt-ops';

let w: World;
let plain: Ctx;
beforeAll(async () => {
  w = await world();
  plain = (await addUser(w, 'Viewer', 'Sales')).ctx; // marketing.view only
});
beforeEach(() => { current = w.owner; });

type Res = { ok: true; data: any } | { ok: false; error: { code: string; message: string } };
const ok = (r: Res) => { if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`); return r.data; };
const code = (r: Res) => (r.ok ? 'OK' : r.error.code);
const tag = () => Math.random().toString(36).slice(2, 8);

describe('sending domains', () => {
  it('denies adding a domain without marketing.configure', async () => {
    current = plain;
    expect(code(await actions.addDomainAction({ name: `${tag()}.example.com`, purpose: 'Sending' }))).toBe('PERMISSION_DENIED');
  });

  it('marks a domain Verified only when every record passes the injected resolver', async () => {
    const d = ok(await actions.addDomainAction({ name: `mail.${tag()}.example.com`, purpose: 'Sending' }));
    expect(d.Status).toBe('Pending');
    const records = d.DnsRecords as { host: string; type: string; value: string; purpose: string }[];
    expect(records.length).toBeGreaterThan(3);
    const answer = (host: string, type: string) => records.filter((r) => r.host === host && r.type === type).map((r) => r.value);
    const allGood = async (host: string, type: 'TXT' | 'CNAME' | 'MX') => answer(host, type);
    const oneMissing = async (host: string, type: 'TXT' | 'CNAME' | 'MX') => (host.startsWith('_dmarc.') ? [] : answer(host, type));
    const failed = await ops.checkDnsOp(w.owner, d.Id, { resolve: oneMissing });
    expect(failed.Status).toBe('Failed');
    expect((failed.DnsRecords as { ok: boolean }[]).some((r) => !r.ok)).toBe(true);
    const verified = await ops.checkDnsOp(w.owner, d.Id, { resolve: allGood });
    expect(verified.Status).toBe('Verified');
    expect((verified.DnsRecords as { ok: boolean }[]).every((r) => r.ok)).toBe(true);
  });
});

describe('marketing settings', () => {
  it('converts quiet hours to minutes and rejects a cap of 0', async () => {
    const base = { frequencyCapCount: 3, frequencyCapDays: 7, unengagedSends: 11, softBounceLimit: 5, quietStart: '21:30', quietEnd: '07:15',
      defaultTimeZone: 'America/Chicago', seedList: 'a@example.test\nb@example.test', agentSendThreshold: 0, aiModel: 'claude-sonnet-5-5',
      pauseComplaintPermille: 1, pauseHardBouncePercent: 2, pauseMinSample: 500 };
    const saved = ok(await actions.saveSettingsAction(base));
    expect(saved.QuietStartMinute).toBe(21 * 60 + 30);
    expect(saved.QuietEndMinute).toBe(7 * 60 + 15);
    expect(saved.FrequencyCapCount).toBe(3);
    expect(saved.SeedList).toEqual(['a@example.test', 'b@example.test']);
    expect(code(await actions.saveSettingsAction({ ...base, frequencyCapCount: 0 }))).toBe('VALIDATION');
    expect((await settingsRow(w.owner)).FrequencyCapCount).toBe(3);
  });
});

describe('subscription types', () => {
  it('creates and edits a subscription type', async () => {
    const name = `Product news ${tag()}`;
    const made = ok(await actions.saveSubscriptionTypeAction({ name, publicLabel: 'Product news', description: 'Releases', defaultState: 'NotSubscribed', isActive: true, sortOrder: 5 }));
    expect(made.Name).toBe(name);
    expect(made.DefaultState).toBe('NotSubscribed');
    const edited = ok(await actions.saveSubscriptionTypeAction({ id: made.Id, name, publicLabel: 'News', defaultState: 'NotSubscribed', isActive: false, sortOrder: 6 }));
    expect(edited.PublicLabel).toBe('News');
    expect(edited.IsActive).toBe(false);
    current = plain;
    expect(code(await actions.saveSubscriptionTypeAction({ name: `x ${tag()}`, publicLabel: 'x', defaultState: 'Subscribed' }))).toBe('PERMISSION_DENIED');
  });
});

describe('sender health', () => {
  it('returns rows in date order', async () => {
    const d = await create(w.owner, 'SendingDomain', { Name: `${tag()}.example.com`, Purpose: 'Sending' }, { system: true });
    await ledger.append(w.owner, 'SenderHealthDaily', [
      { SendingDomainId: d.Id, Day: '2026-11-11', Sent: 20 }, { SendingDomainId: d.Id, Day: '2026-11-03', Sent: 10 }, { SendingDomainId: d.Id, Day: '2026-11-07', Sent: 5 },
    ]);
    const rows = ok(await actions.senderHealthAction(d.Id as string));
    expect(rows.map((r: { Day: string }) => r.Day)).toEqual(['2026-11-03', '2026-11-07', '2026-11-11']);
    expect((await query(w.owner, 'SendingDomain', { limit: 1 })).records.length).toBe(1);
  });
});
