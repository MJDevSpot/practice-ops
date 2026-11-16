/** Package 2.10: brand kit, templates, saved sections and upload actions behind the editor panels. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Ctx } from '../src/platform/context';
import { setBlobStore, type BlobStore } from '../src/platform/collab';
import { create, get, query } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

let current: Ctx;
vi.mock('@/auth/session', () => ({ screenCtx: async () => current }));
vi.mock('@/services', async () => import('../src/services'));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));

import * as actions from '../src/app/(app)/marketing/templates/actions';

let w: World;
const mem = new Map<string, Uint8Array>();
const store: BlobStore = {
  async put(k, b) { mem.set(k, b); },
  async get(k) { return mem.get(k) ?? null; },
  async delete(k) { mem.delete(k); },
};
beforeAll(async () => { w = await world(); setBlobStore(store); });
afterAll(() => setBlobStore(null));
beforeEach(() => { current = w.owner; });

type Res = { ok: true; data: any } | { ok: false; error: { code: string; message: string } };
const code = (r: Res) => (r.ok ? 'OK' : r.error.code);
const ok = (r: Res) => { if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`); return r.data; };
const kit = (over: Record<string, unknown> = {}) => ({ companyName: 'Example Co', postalAddress: '1 High St, London', footerText: 'You are receiving this because you asked.', ...over });

describe('brand kit', () => {
  it('is denied without marketing.configure', async () => {
    const u = await addUser(w, 'PanelContrib', 'Contributor');
    current = u.ctx;
    expect(code(await actions.saveBrandKitAction(kit()))).toBe('PERMISSION_DENIED');
  });
  it('refuses a blank postal address', async () => {
    expect(code(await actions.saveBrandKitAction(kit({ postalAddress: '   ' })))).toBe('VALIDATION');
  });
  it('saves with a postal address', async () => {
    const saved = ok(await actions.saveBrandKitAction(kit({ colors: { primary: '#123456' } })));
    expect(saved.PostalAddress).toBe('1 High St, London');
  });
});

describe('templates and sections', () => {
  const doc = { version: 1, root: ['h'], blocks: { h: { type: 'heading', props: { text: 'Hello', level: 1 } } } };
  it('use template creates an email with the template document', async () => {
    const t = await create(w.owner, 'Email', { Name: 'Tpl A', Kind: 'Designed', Class: 'Marketing', Document: doc, IsTemplate: true });
    const made = ok(await actions.useTemplateAction(t.Id, 'From tpl'));
    const e = await get(w.owner, 'Email', made.id);
    expect(e.IsTemplate).toBe(false);
    expect(e.Document).toEqual(doc);
    expect((await query(w.owner, 'Email', { where: [{ field: 'IsTemplate', value: true }] })).records.some((r) => r.Id === t.Id)).toBe(true);
  });
  it('creates and deletes a saved section', async () => {
    const s = ok(await actions.saveSectionAction({ name: 'Sec A', blocks: { root: ['h'], blocks: doc.blocks } }));
    expect(s.Name).toBe('Sec A');
    ok(await actions.deleteSectionAction(s.Id));
    expect((await query(w.owner, 'SavedSection', {})).records.some((r) => r.Id === s.Id)).toBe(false);
  });
});

describe('asset upload', () => {
  const form = (bytes: Uint8Array) => { const f = new FormData(); f.set('file', new File([bytes as BlobPart], 'big.png', { type: 'image/png' })); return f; };
  it('refuses an image over 1 MB through the action', async () => {
    const big = new Uint8Array(1024 * 1024 + 1);
    big.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1]);
    expect(code(await actions.uploadAssetAction(form(big)))).toBe('VALIDATION');
  });
});
