/**
 * Package 6.S: the privacy, retention and alert settings screens' server actions. Each refuses without its permission,
 * the erase confirmation needs privacy.confirm and the typed word, a retention save below the floor returns the hook's
 * message, and a threshold save converts percent to basis points.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { grantPermission } from '../src/domain/access';
import type { Ctx } from '../src/platform/context';
import { create, get, query } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

// The actions read the signed-in user from screenCtx; the tests point it at a world().
let current: Ctx;
vi.mock('@/auth/session', () => ({ screenCtx: async () => current }));
vi.mock('@/services', async () => import('../src/services'));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));

import * as alertActions from '../src/app/(app)/settings/alerts/actions';
import * as privacyActions from '../src/app/(app)/settings/privacy/actions';
import * as retentionActions from '../src/app/(app)/settings/retention/actions';

type Res = { ok: true; data: any } | { ok: false; error: { code: string; message: string; hint?: string } };
const ok = (r: Res) => { if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`); return r.data; };
const code = (r: Res) => (r.ok ? 'OK' : r.error.code);
const bad = (r: Res) => { if (r.ok) throw new Error('expected a refusal'); return r.error; };

let w: World;
let plain: Ctx; // Sales: none of the Phase 6 permissions
let manager: Ctx; // privacy.manage only
let contactId: string;
let n = 0;

beforeAll(async () => {
  w = await world();
  plain = (await addUser(w, 'Plain', 'Sales')).ctx;
  const { user } = await addUser(w, 'Manny', 'Sales');
  await grantPermission(w.owner, { user: user.Id as string, permission: 'privacy.manage' });
  manager = await w.as('manny@example.test');
  const c = await create(w.owner, 'Contact', { FirstName: 'Pat', LastName: 'Sample', Email: 'pat.sample@example.test' }, { system: true });
  contactId = c.Id as string;
});
beforeEach(() => { current = w.owner; });

const openErase = async () => ok(await privacyActions.openRequestAction({ kind: 'Erase', contactId })) as { id: string };

describe('privacy actions refuse without privacy.manage', () => {
  it('search, open, cancel, export and download are all refused', async () => {
    current = plain;
    expect(code(await privacyActions.searchContactsAction('pat'))).toBe('PERMISSION_DENIED');
    expect(code(await privacyActions.openRequestAction({ kind: 'Export', contactId }))).toBe('PERMISSION_DENIED');
    expect(code(await privacyActions.cancelRequestAction('dlr_x'))).toBe('PERMISSION_DENIED');
    expect(code(await privacyActions.runExportAction('dlr_x'))).toBe('PERMISSION_DENIED');
    expect(code(await privacyActions.downloadExportAction('dlr_x'))).toBe('PERMISSION_DENIED');
    expect(code(await privacyActions.confirmEraseAction({ id: 'dlr_x', word: 'ERASE' }))).toBe('PERMISSION_DENIED');
  });

  it('opens and cancels a request for a manager, showing counts and a display name only', async () => {
    current = manager;
    const found = ok(await privacyActions.searchContactsAction('Pat')) as { id: string; name: string }[];
    expect(found.some((c) => c.id === contactId)).toBe(true);
    expect(Object.keys(found[0]!).sort()).toEqual(['id', 'name']);
    const r = ok(await privacyActions.openRequestAction({ kind: 'Erase', contactId })) as { id: string; preview: Record<string, number> };
    expect(r.preview.Contact).toBe(1);
    ok(await privacyActions.cancelRequestAction(r.id));
    expect((await get(w.owner, 'DeletionRequest', r.id)).Status).toBe('Cancelled');
  });
});

describe('confirming an erase', () => {
  it('is refused without privacy.confirm even with the word typed', async () => {
    const { id } = await openErase();
    current = manager;
    expect(code(await privacyActions.confirmEraseAction({ id, word: 'ERASE' }))).toBe('PERMISSION_DENIED');
    expect((await get(w.owner, 'DeletionRequest', id)).Status).toBe('Pending');
  });

  it('is refused without the exact typed word', async () => {
    const { id } = await openErase();
    for (const word of ['', 'erase', 'ERASE ', 'YES']) {
      expect(code(await privacyActions.confirmEraseAction({ id, word }))).toBe('VALIDATION');
    }
    expect((await get(w.owner, 'DeletionRequest', id)).Status).toBe('Pending');
  });

  it('confirms with privacy.confirm and the word ERASE', async () => {
    const { id } = await openErase();
    const r = ok(await privacyActions.confirmEraseAction({ id, word: 'ERASE' })) as { status: string };
    expect(r.status).toBe('Confirmed');
    expect((await get(w.owner, 'DeletionRequest', id)).Status).toBe('Confirmed');
  });
});

describe('retention actions', () => {
  const policy = async (target: string) => (await query(w.owner, 'RetentionPolicy', { where: [{ field: 'Target', value: target }] })).records[0]!;

  it('refuse save and preview without ops.configure', async () => {
    current = plain;
    const p = await policy('WebEvent');
    expect(code(await retentionActions.saveRetentionAction({ id: p.Id as string, days: 400, enabled: false }))).toBe('PERMISSION_DENIED');
    expect(code(await retentionActions.previewRetentionAction('WebEvent'))).toBe('PERMISSION_DENIED');
  });

  it('returns the hook message for a save below the floor and keeps the old value', async () => {
    const p = await policy('Send');
    const err = bad(await retentionActions.saveRetentionAction({ id: p.Id as string, days: 100, enabled: false }));
    expect(err.code).toBe('VALIDATION');
    expect(err.message).toBe('A Send retention policy must keep at least 365 days.');
    expect((await get(w.owner, 'RetentionPolicy', p.Id as string)).Days).toBe(p.Days);
    const web = await policy('WebEvent');
    expect(bad(await retentionActions.saveRetentionAction({ id: web.Id as string, days: 29, enabled: false })).message).toContain('at least 30 days');
  });

  it('saves a valid period and toggle, and previews a count', async () => {
    const p = await policy('WebSession');
    const saved = ok(await retentionActions.saveRetentionAction({ id: p.Id as string, days: 500, enabled: true }));
    expect(saved.Days).toBe(500);
    expect(saved.Enabled).toBe(true);
    const prev = ok(await retentionActions.previewRetentionAction('WebSession')) as { wouldRemove: number };
    expect(typeof prev.wouldRemove).toBe('number');
  });
});

describe('alert threshold actions', () => {
  const threshold = async (metric: string) => (await query(w.owner, 'AlertThreshold', { where: [{ field: 'Metric', value: metric }] })).records[0]!;

  it('refuse a save without ops.configure', async () => {
    current = plain;
    const t = await threshold('BounceRate');
    expect(code(await alertActions.saveThresholdAction({ id: t.Id as string, warnPercent: 2, pausePercent: 5, minVolume: 100, enabled: true }))).toBe('PERMISSION_DENIED');
  });

  it('converts percent to basis points', async () => {
    const t = await threshold('ComplaintRate');
    const saved = ok(await alertActions.saveThresholdAction({ id: t.Id as string, warnPercent: 0.1, pausePercent: 0.35, minVolume: 750, enabled: false }));
    expect(saved.WarnBps).toBe(10);
    expect(saved.PauseBps).toBe(35);
    expect(saved.MinVolume).toBe(750);
    expect(saved.Enabled).toBe(false);
    const whole = ok(await alertActions.saveThresholdAction({ id: t.Id as string, warnPercent: 2.5, pausePercent: 5, minVolume: 750, enabled: true }));
    expect([whole.WarnBps, whole.PauseBps]).toEqual([250, 500]);
  });

  it('refuses a warn level at or above the pause level, a negative minimum and over 100 percent', async () => {
    const t = await threshold('BlockRate');
    const id = t.Id as string;
    expect(code(await alertActions.saveThresholdAction({ id, warnPercent: 5, pausePercent: 5, minVolume: 100, enabled: true }))).toBe('VALIDATION');
    expect(code(await alertActions.saveThresholdAction({ id, warnPercent: 1, pausePercent: 2, minVolume: -1, enabled: true }))).toBe('VALIDATION');
    expect(code(await alertActions.saveThresholdAction({ id, warnPercent: 1, pausePercent: 101, minVolume: 10, enabled: true }))).toBe('VALIDATION');
    expect(++n).toBe(1);
  });
});
