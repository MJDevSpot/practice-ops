import { beforeAll, describe, expect, it } from 'vitest';
import { coerceBulkValue, DEFAULT_COLUMNS, parseListState } from '../src/app/(app)/crm/lists/logic';
import { crm, records } from '../src/services';
import { addUser, world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

let w: World;
beforeAll(async () => { w = await world(); });

describe('list screen actions (service layer)', () => {
  it('saves a private view that its owner lists and another user does not see', async () => {
    const sam = await addUser(w, 'Sam', 'Delivery lead');
    const mine = await crm.views.saveView(w.owner, { object: 'Contact', name: 'Private leads', viewType: 'List', visibility: 'Private',
      filters: [{ field: 'LifecycleStage', value: 'Lead' }], columns: ['Name', 'Email'], sort: [{ field: 'Name' }] });
    const own = await crm.views.listViews(w.owner, 'Contact');
    expect(own.map((v) => v.Id)).toContain(mine.Id);
    expect((await crm.views.listViews(sam.ctx, 'Contact')).map((v) => v.Id)).not.toContain(mine.Id);
    expect(await code(crm.views.runView(sam.ctx, { view: mine.Id as string }))).toBe('NOT_FOUND');
  });

  it('bulk edit previews with a dry run, then applies the same change', async () => {
    const a = await records.create(w.owner, 'Contact', { LastName: 'BulkA', LifecycleStage: 'Lead' });
    const b = await records.create(w.owner, 'Contact', { LastName: 'BulkB', LifecycleStage: 'Lead' });
    const input = { object: 'Contact' as const, ids: [a.Id as string, b.Id as string], values: { LifecycleStage: 'Customer' } };
    const preview = await crm.views.bulkUpdate(w.owner, { ...input, dryRun: true });
    expect(preview).toEqual({ changed: 2, errors: [] });
    expect((await records.get(w.owner, 'Contact', a.Id as string)).LifecycleStage).toBe('Lead');
    const applied = await crm.views.bulkUpdate(w.owner, { ...input, dryRun: false });
    expect(applied).toEqual(preview);
    expect((await records.get(w.owner, 'Contact', b.Id as string)).LifecycleStage).toBe('Customer');
  });

  it('refuses export without crm.export, and bulk edit without the write permission', async () => {
    const view = await crm.views.saveView(w.owner, { object: 'Contact', name: 'Shared all', viewType: 'List', visibility: 'Shared' });
    const lee = await addUser(w, 'Lee', 'Contributor');
    expect(await code(crm.views.exportView(lee.ctx, view.Id as string))).toBe('PERMISSION_DENIED');
    expect(await code(crm.views.bulkUpdate(lee.ctx, { object: 'Contact', ids: ['con_x'], values: { Title: 'x' }, dryRun: true }))).toBe('PERMISSION_DENIED');
    expect(await crm.views.exportView(w.owner, view.Id as string)).toContain('\r\n');
  });
});

describe('list screen helpers', () => {
  it('coerces bulk values by field kind', () => {
    expect(coerceBulkValue('Integer', '12')).toBe(12);
    expect(coerceBulkValue('Currency', '1500')).toBe(1500);
    expect(coerceBulkValue('Boolean', 'true')).toBe(true);
    expect(coerceBulkValue('Text', '')).toBeNull();
    expect(coerceBulkValue('Text', 'hi')).toBe('hi');
    expect(() => coerceBulkValue('Integer', 'abc')).toThrow(/whole number/);
  });

  it('reads list state from the address, ignoring junk', async () => {
    const s = parseListState({ view: 'v1', filters: JSON.stringify([{ field: 'Status', value: 'Open' }]), cols: 'Name,Amount', sort: 'Amount:desc', cursor: 'abc' });
    expect(s).toMatchObject({ view: 'v1', filters: [{ field: 'Status', value: 'Open' }], columns: ['Name', 'Amount'], sort: [{ field: 'Amount', dir: 'desc' }], cursor: 'abc', edited: true });
    const bad = parseListState({ filters: '{not json' });
    expect(bad.filters).toEqual([]);
    expect(bad.edited).toBe(false);
    expect(DEFAULT_COLUMNS.Contact).toContain('Name');
    // Every default column is a real, readable field of its object, and the three main lists show at least eight.
    for (const object of ['Account', 'Contact', 'Deal'] as const) {
      const fields = new Set((await records.describeObject(w.owner, object)).fields.map((f) => f.name));
      expect(DEFAULT_COLUMNS[object].length).toBeGreaterThanOrEqual(8);
      for (const c of DEFAULT_COLUMNS[object]) expect(fields.has(c), `${object}.${c}`).toBe(true);
    }
  });
});
