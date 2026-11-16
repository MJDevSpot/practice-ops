import { beforeAll, describe, expect, it } from 'vitest';
import { revokePermission } from '../src/domain/access';
import { expensesCsv, periodReportCsv, timeEntriesCsv, toCsv } from '../src/domain/exports';
import { logTime } from '../src/domain/time';
import { query } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

let w: World;
beforeAll(async () => {
  w = await world();
  await logTime(w.owner, { project: 'Admin', category: 'Admin', minutes: 90, date: '2026-11-05', description: '=HYPERLINK("http://x.test","a, b")' });
});
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

describe('toCsv', () => {
  it('neutralises formulas, quotes awkward cells and uses CRLF', () => {
    const csv = toCsv(['A', 'B'], [['=1+1', 'x, "y"'], ['-5', 12], ['@sum', null]]);
    expect(csv).toBe('A,B\r\n\'=1+1,"x, ""y"""\r\n\'-5,12\r\n\'@sum,\r\n');
  });
});

describe('exports', () => {
  it('refuse anyone without close.export', async () => {
    const { ctx } = await addUser(w, 'Pia', 'Contributor');
    expect(await code(periodReportCsv(ctx, '2026-11'))).toBe('PERMISSION_DENIED');
    expect(await code(timeEntriesCsv(ctx, { from: '2026-11-01', to: '2026-11-30' }))).toBe('PERMISSION_DENIED');
    expect(await code(expensesCsv(ctx, '2026-11'))).toBe('PERMISSION_DENIED');
  });

  it('leave cost columns out for someone without money.viewCost', async () => {
    const { user } = await addUser(w, 'Ravi', 'Bookkeeper');
    await revokePermission(w.owner, { user: user.Id, permission: 'money.viewCost' });
    const ctx = await w.as('ravi@example.test');
    const time = await timeEntriesCsv(ctx, { from: '2026-11-01', to: '2026-11-30' });
    expect(time.csv.split('\r\n')[0]).not.toMatch(/Cost/);
    const report = await periodReportCsv(ctx, '2026-11');
    expect(report.csv.split('\r\n')[0]).not.toMatch(/Cost|Margin/);
    expect(report.csv.split('\r\n')[0]).toMatch(/Revenue/);
    expect((await expensesCsv(ctx, '2026-11')).csv.split('\r\n')[0]).not.toMatch(/Amount/);
    const full = await timeEntriesCsv(w.owner, { from: '2026-11-01', to: '2026-11-30' });
    expect(full.csv.split('\r\n')[0]).toMatch(/Cost rate per hour,Cost/);
  });

  it('neutralise formulas typed into a description', async () => {
    const { csv } = await timeEntriesCsv(w.owner, { from: '2026-11-01', to: '2026-11-30' });
    expect(csv).toContain(`"'=HYPERLINK(""http://x.test"",""a, b"")"`);
    expect(csv).not.toMatch(/,=HYPERLINK/);
  });

  it('write an Export audit row', async () => {
    const { filename } = await expensesCsv(w.owner, '2026-11');
    expect(filename).toBe('ops-expenses-2026-11.csv');
    const { records } = await query(w.owner, 'AuditEvent', { where: [{ field: 'Action', value: 'Export' }] });
    expect(records.some((r) => String(r.RecordId).startsWith('expenses:2026-11'))).toBe(true);
    expect(records.length).toBeGreaterThan(0);
  });

  it('check dates and ranges in plain English', async () => {
    expect(await code(timeEntriesCsv(w.owner, { from: '2026-13-01', to: '2026-11-30' }))).toBe('VALIDATION');
    expect(await code(timeEntriesCsv(w.owner, { from: '2026-11-30', to: '2026-11-01' }))).toBe('VALIDATION');
    expect(await code(timeEntriesCsv(w.owner, { from: '2025-01-01', to: '2026-11-30' }))).toBe('VALIDATION');
    expect(await code(periodReportCsv(w.owner, '2026-1'))).toBe('VALIDATION');
    expect(await code(expensesCsv(w.owner, 'November'))).toBe('VALIDATION');
  });
});
