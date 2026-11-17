/** Package B.8 (#37): content A/B (whole-version variants) screen steps. No network. */
import { beforeAll, describe, expect, it } from 'vitest';
import { abChoicesFor, saveAbTestFor } from '../src/app/(app)/marketing/broadcasts/[id]/ab-ops';
import { createBroadcast } from '../src/marketing/broadcast';
import type { Ctx } from '../src/platform/context';
import { create, get, update } from '../src/platform/records';
import { world, type World } from './helpers';

const SYS = { system: true } as const;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: { code?: string }) => e.code ?? String(e));

let w: World;
let ctx: Ctx;
let n = 0;
let typeId = '';

async function email(opts: { cls?: 'Marketing' | 'Operational'; ready?: boolean } = {}): Promise<{ emailId: string; versionId: string; v2: string }> {
  n += 1;
  const e = await create(ctx, 'Email', { Name: `Ab email ${n}`, Kind: 'Plain', Class: opts.cls ?? 'Marketing', SubscriptionTypeId: typeId, Subject: `Hello ${n}` }, SYS);
  const mk = (num: number) => create(ctx, 'EmailVersion', {
    Name: `Ab email ${n} v${num}`, EmailId: e.Id, VersionNumber: num, Document: { version: 1, root: [], blocks: {} }, Subject: `S${num}`,
    Html: '<html><body><p>Hi</p></body></html>', Text: 'Hi', Links: [], CheckResults: [],
  }, SYS).then((r) => r.Id as string);
  const v1 = await mk(1);
  const v2 = await mk(2);
  await update(ctx, 'Email', e.Id as string, { CurrentVersionId: v2, Status: opts.ready === false ? 'Draft' : 'Ready' }, SYS);
  return { emailId: e.Id as string, versionId: v1, v2 };
}
async function draft() {
  const a = await email();
  n += 1;
  const l = await create(ctx, 'List', { Name: `Ab list ${n}`, Kind: 'Static' }, SYS);
  const b = await createBroadcast(ctx, { name: `Ab bc ${n}`, emailId: a.emailId, listId: l.Id as string });
  return { id: b.Id as string, ...a };
}

beforeAll(async () => {
  w = await world();
  ctx = w.owner;
  typeId = (await create(ctx, 'SubscriptionType', { Name: 'Ab news', PublicLabel: 'News', DefaultState: 'Subscribed' }, SYS)).Id as string;
});

describe('content A/B save', () => {
  it('saves version variants, sender names and sample settings as the AbTest JSON', async () => {
    const d = await draft();
    const other = await email();
    await saveAbTestFor(ctx, d.id, {
      variants: [{ key: 'A', emailVersionId: d.versionId }, { key: 'B', emailVersionId: other.v2, fromName: ' Pat at Example Co ' }, { key: 'C', subject: ' Third ' }],
      samplePercent: 20, waitMinutes: 120,
    });
    const b = await get(ctx, 'Broadcast', d.id);
    expect(b.AbTest).toEqual({
      variants: [{ key: 'A', emailVersionId: d.versionId }, { key: 'B', fromName: 'Pat at Example Co', emailVersionId: other.v2 }, { key: 'C', subject: 'Third' }],
      samplePercent: 20, waitMinutes: 120,
    });
  });

  it('refuses a version from a different-class email, a draft email, a missing version, and bad shapes', async () => {
    const d = await draft();
    const op = await email({ cls: 'Operational' });
    const notReady = await email({ ready: false });
    const ab = (v: { key: string; emailVersionId?: string }[]) => ({ variants: v, samplePercent: 10, waitMinutes: 60 });
    expect(await code(saveAbTestFor(ctx, d.id, ab([{ key: 'A' }, { key: 'B', emailVersionId: op.v2 }])))).toBe('VALIDATION');
    expect(await code(saveAbTestFor(ctx, d.id, ab([{ key: 'A' }, { key: 'B', emailVersionId: notReady.v2 }])))).toBe('VALIDATION');
    expect(await code(saveAbTestFor(ctx, d.id, ab([{ key: 'A' }, { key: 'B', emailVersionId: 'emv_missing' }])))).toBe('VALIDATION');
    expect(await code(saveAbTestFor(ctx, d.id, ab([{ key: 'A' }])))).toBe('VALIDATION');
    expect(await code(saveAbTestFor(ctx, d.id, ab([{ key: 'A' }, { key: 'A' }])))).toBe('VALIDATION');
    expect((await get(ctx, 'Broadcast', d.id)).AbTest).toBeNull();
  });

  it('refuses once the broadcast is no longer a Draft', async () => {
    const d = await draft();
    await update(ctx, 'Broadcast', d.id, { Status: 'Paused' }, SYS);
    const ab = { variants: [{ key: 'A', emailVersionId: d.versionId }, { key: 'B', emailVersionId: d.v2 }], samplePercent: 10, waitMinutes: 60 };
    expect(await code(saveAbTestFor(ctx, d.id, ab))).toBe('CONFLICT');
    await update(ctx, 'Broadcast', d.id, { Status: 'Scheduled' }, SYS);
    expect(await code(saveAbTestFor(ctx, d.id, ab))).toBe('CONFLICT');
  });
});

describe('version choices', () => {
  it('lists the email versions, and other Ready same-class emails current versions only', async () => {
    const d = await draft();
    const other = await email();
    const op = await email({ cls: 'Operational' });
    const draftEmail = await email({ ready: false });
    const c = await abChoicesFor(ctx, d.id);
    const ids = c.map((x) => x.versionId);
    expect(ids).toEqual(expect.arrayContaining([d.versionId, d.v2, other.v2]));
    expect(ids).not.toContain(other.versionId);
    expect(ids).not.toContain(op.v2);
    expect(ids).not.toContain(draftEmail.v2);
    expect(c.find((x) => x.versionId === d.versionId)?.label).toMatch(/version 1/i);
  });
});
