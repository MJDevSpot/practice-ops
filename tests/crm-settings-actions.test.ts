import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Ctx } from '../src/platform/context';
import { create, query } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

// The actions import through the "@/" alias and read the signed-in user from screenCtx; the tests point both at a world().
let current: Ctx;
vi.mock('@/auth/session', () => ({ screenCtx: async () => current }));
vi.mock('@/services', async () => import('../src/services'));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));

import * as actions from '../src/app/(app)/settings/crm-actions';

let w: World;
beforeAll(async () => { w = await world(); });
beforeEach(() => { current = w.owner; });

type Res = { ok: true; data: any } | { ok: false; error: { code: string; message: string } };
const ok = (r: Res) => { if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`); return r.data; };
const code = (r: Res) => (r.ok ? 'OK' : r.error.code);
const tag = () => Math.random().toString(36).slice(2, 8);

describe('pipelines and stages', () => {
  it('creates a pipeline with its stages, and a stage with required fields', async () => {
    const name = `Renewals ${tag()}`;
    const made = ok(await actions.createPipelineAction({ name, isDefault: false, stages: [
      { name: 'Open', probability: 20, group: 'Open', forecastCategory: 'Pipeline', requiredFields: [] },
      { name: 'Won', probability: 100, group: 'Won', forecastCategory: 'Closed', requiredFields: ['Amount'] },
    ] }));
    expect(made.pipeline.Name).toBe(name);
    expect(made.stages.map((s: { Name: string }) => s.Name)).toEqual(['Open', 'Won']);
    const added = ok(await actions.createStageAction({ pipeline: made.pipeline.Id, name: 'Review', probability: 50, group: 'Open', forecastCategory: 'Best case', requiredFields: ['Amount', 'PrimaryContactId'] }));
    expect(added.RequiredFields).toEqual(['Amount', 'PrimaryContactId']);
  });

  it('refuses to delete a stage that still has deals, with the hook message', async () => {
    const made = ok(await actions.createPipelineAction({ name: `Hold ${tag()}`, stages: [{ name: 'Only', probability: 10, group: 'Open', forecastCategory: 'Pipeline' }] }));
    const acct = await create(w.owner, 'Account', { Name: `Acme ${tag()}` });
    await create(w.owner, 'Deal', { Name: 'Held', AccountId: acct.Id, CloseDate: '2026-12-31', PipelineId: made.pipeline.Id, StageId: made.stages[0].Id });
    const r = await actions.deleteStageAction(made.stages[0].Id);
    expect(code(r)).toBe('CONFLICT');
  });
});

describe('service catalog', () => {
  it('refuses a product with a unit that is not on the contract line list, and takes a valid one', async () => {
    const bad = await actions.saveProductAction({ name: `Bad ${tag()}`, unit: 'Parsec' });
    expect(code(bad)).toBe('VALIDATION');
    const good = ok(await actions.saveProductAction({ name: `Good ${tag()}`, unit: 'hour', defaultUnitPrice: 15000 }));
    expect(good.Unit).toBe('Hour');
    const edit = await actions.saveProductAction({ id: good.Id, unit: 'Parsec' });
    expect(code(edit)).toBe('VALIDATION');
  });
});

describe('CSV import', () => {
  const csv = (e: string) => `First Name,Last Name,Email\r\nAda,Lovelace,${e}\r\nGrace,Hopper,grace.${e}\r\n`;
  const mapping = { 'First Name': 'FirstName', 'Last Name': 'LastName', Email: 'Email' };
  const count = async () => (await query(w.owner, 'Contact', { limit: 500 })).records.length;

  it('parses, dry-runs without writing, then creates contacts', async () => {
    const parsed = ok(await actions.parseCsvAction(csv('ada@example.com')));
    expect(parsed.header).toEqual(['First Name', 'Last Name', 'Email']);
    expect(parsed.rows).toBe(2);
    const before = await count();
    const text = csv(`ada${tag()}@example.com`);
    const dry = ok(await actions.importCsvAction({ object: 'Contact', csv: text, mapping, onDuplicate: 'skip', dryRun: true }));
    expect(dry.created).toBe(2);
    expect(await count()).toBe(before);
    const real = ok(await actions.importCsvAction({ object: 'Contact', csv: text, mapping, onDuplicate: 'skip', dryRun: false }));
    expect(real.created).toBe(2);
    expect(await count()).toBe(before + 2);
  });

  it('describes the importable fields of an object', async () => {
    const d = ok(await actions.importFieldsAction('Contact'));
    expect(d.fields.map((f: { name: string }) => f.name)).toContain('Email');
  });

  it('is refused without crm.import', async () => {
    const { ctx } = await addUser(w, `Sal${tag()}`, 'Sales');
    current = ctx;
    const r = await actions.importCsvAction({ object: 'Contact', csv: csv('x@example.com'), mapping, onDuplicate: 'skip', dryRun: true });
    expect(code(r)).toBe('PERMISSION_DENIED');
  });
});

describe('mailbox', () => {
  it('reports not configured, with the variable names, when the environment is empty', async () => {
    for (const k of ['GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET', 'OPS_BASE_URL']) vi.stubEnv(k, '');
    const s = ok(await actions.mailboxStatusAction());
    expect(s.configured).toBe(false);
    expect(s.envVars).toEqual(expect.arrayContaining(['GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET', 'OPS_BASE_URL']));
    vi.unstubAllEnvs();
  });
});
