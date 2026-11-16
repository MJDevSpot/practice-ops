import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { completeTask, logActivity, markPrivate } from '../src/crm/activity';
import { dealPanel } from '../src/crm/deals';
import { addDealContact, addDealLine, createQuote } from '../src/crm/quotes';
import { rows } from '../src/db/client';
import { grantPermission } from '../src/domain/access';
import type { Ctx } from '../src/platform/context';
import { create } from '../src/platform/records';
import { clickOpensPanel, dealFromSearch, withDealParam } from '../src/app/(app)/crm/pipeline/panel-url';
import { world, type World } from './helpers';

type Row = Record<string, unknown>;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

let w: World;
let accountId: string;
beforeAll(async () => {
  w = await world();
  accountId = (await create(w.owner, 'Account', { Name: 'Panel Client' })).Id as string;
});

async function userWith(name: string, perms: string[]): Promise<Ctx> {
  const email = `${name.toLowerCase()}@example.test`;
  const u = await create(w.owner, 'User', { FirstName: name, Email: email, UserType: 'Employee' });
  for (const permission of perms) await grantPermission(w.owner, { user: u.Id as string, permission });
  return w.as(email);
}
async function newDeal(ctx: Ctx, name: string): Promise<Row> {
  const [r] = await rows<{ pid: string; sid: string }>(w.handle.db, sql`select p."id" as pid, s."id" as sid from "pipeline" p join "pipeline_stage" s on s."pipeline_id" = p."id" where p."is_default" and s."name" = 'Qualification'`);
  return create(ctx, 'Deal', { Name: name, AccountId: accountId, PipelineId: r!.pid, StageId: r!.sid, CloseDate: '2026-12-15', Amount: 500000, Description: 'Roll out the thing.' });
}
const note = (ctx: Ctx, deal: Row, subject: string, extra: Partial<Parameters<typeof logActivity>[1]> = {}) =>
  logActivity(ctx, { type: 'Note', subject, body: `${subject} body`, links: [{ type: 'Deal', ref: deal.Id as string }], ...extra });

describe('dealPanel', () => {
  it('refuses a caller without crm.view', async () => {
    const deal = await newDeal(w.owner, 'Refused');
    const nobody = await userWith('Nobody', []);
    expect(await code(dealPanel(nobody, deal.Id as string))).toBe('PERMISSION_DENIED');
  });

  it('hides another owner\'s deal without viewAll, shows it with viewAll', async () => {
    const deal = await newDeal(w.owner, 'Owners only');
    const plain = await userWith('Plain', ['crm.view']);
    expect(await code(dealPanel(plain, deal.Id as string))).toBe('NOT_FOUND');
    const all = await userWith('Viewer', ['crm.view', 'crm.viewAll']);
    expect(await code(dealPanel(all, deal.Id as string))).toBe('OK');
    expect(await code(dealPanel(w.owner, 'no-such-deal'))).toBe('NOT_FOUND');
  });

  it('composes header, description, lines with total, quotes, account and contacts', async () => {
    const deal = await newDeal(w.owner, 'Full panel');
    const contact = await create(w.owner, 'Contact', { LastName: 'Buyer', FirstName: 'Bea', AccountId: accountId, Email: 'bea@client.test', Phone: '555-0100' });
    await addDealContact(w.owner, { deal: deal.Id as string, contact: contact.Id as string, role: 'Champion' });
    await addDealLine(w.owner, { deal: deal.Id as string, name: 'Build', unit: 'Hour', quantity: 10, unitPrice: 15000 });
    await addDealLine(w.owner, { deal: deal.Id as string, name: 'Run', unit: 'Hour', quantity: 2, unitPrice: 5000 });
    await createQuote(w.owner, { deal: deal.Id as string, fromDealLines: true });
    const p = await dealPanel(w.owner, deal.Id as string);
    expect(p.deal).toMatchObject({ Id: deal.Id, Name: 'Full panel', Description: 'Roll out the thing.', Amount: 500000, CloseDate: '2026-12-15', StageName: 'Qualification' });
    expect(p.deal.OwnerName).toBeTruthy();
    expect(p.lines.map((l) => l.Name)).toEqual(['Build', 'Run']);
    expect(p.total).toBe(p.lines.reduce((n, l) => n + Number(l.TotalPrice), 0));
    expect(p.total).toBeGreaterThan(0);
    expect(p.quotes).toHaveLength(1);
    expect(p.quotes[0]).toMatchObject({ Status: 'Draft', TotalAmount: p.total });
    expect(p.quotes[0]!.QuoteNumber).toBeTruthy();
    expect(p.account).toMatchObject({ Id: accountId, Name: 'Panel Client' });
    expect(p.contacts).toEqual([expect.objectContaining({ ContactId: contact.Id, Name: 'Bea Buyer', Role: 'Champion', Email: 'bea@client.test', Phone: '555-0100' })]);
    expect(p.canManage).toBe(true);
  });

  it('leaves priced fields out without money.viewRevenue', async () => {
    const deal = await newDeal(w.owner, 'Priced');
    await addDealLine(w.owner, { deal: deal.Id as string, name: 'Build', unit: 'Hour', quantity: 1, unitPrice: 9000 });
    await createQuote(w.owner, { deal: deal.Id as string, fromDealLines: true });
    const u = await userWith('NoMoney', ['crm.view', 'crm.viewAll']);
    const p = await dealPanel(u, deal.Id as string);
    expect('Amount' in p.deal).toBe(false);
    expect(p.total).toBeNull();
    expect(p.lines).toHaveLength(1);
    for (const l of p.lines) { expect('UnitPrice' in l).toBe(false); expect('TotalPrice' in l).toBe(false); }
    expect(p.quotes).toHaveLength(1);
    expect('TotalAmount' in p.quotes[0]!).toBe(false);
    expect(p.canManage).toBe(false);
  });

  it('shows a private activity only as markPrivate leaves it', async () => {
    const deal = await newDeal(w.owner, 'Private');
    const secret = await note(w.owner, deal, 'Salary talk', { body: 'confidential words' });
    await markPrivate(w.owner, secret.Id as string);
    const viewer = await userWith('Peek', ['crm.view', 'crm.viewAll']);
    const p = await dealPanel(viewer, deal.Id as string);
    const item = p.activity.find((i) => i.kind === 'activity' && i.id === secret.Id);
    expect(item).toMatchObject({ kind: 'activity', subject: 'Private' });
    expect(JSON.stringify(p)).not.toContain('confidential');
    expect(JSON.stringify(p)).not.toContain('Salary');
  });

  it('puts open tasks first, apart from the activity list', async () => {
    const deal = await newDeal(w.owner, 'Tasks');
    const t1 = await logActivity(w.owner, { type: 'Task', subject: 'Send proposal', dueDate: '2026-11-20', links: [{ type: 'Deal', ref: deal.Id as string }] });
    const done = await logActivity(w.owner, { type: 'Task', subject: 'Old task', links: [{ type: 'Deal', ref: deal.Id as string }] });
    await completeTask(w.owner, { activity: done.Id as string });
    await note(w.owner, deal, 'A note');
    const p = await dealPanel(w.owner, deal.Id as string);
    expect(p.tasks.map((t) => t.id)).toEqual([t1.Id]);
    expect(p.tasks[0]).toMatchObject({ subject: 'Send proposal', dueDate: '2026-11-20' });
    const subjects = p.activity.flatMap((i) => (i.kind === 'activity' ? [i.subject] : []));
    expect(subjects).toContain('A note');
    expect(subjects).toContain('Old task');
    expect(subjects).not.toContain('Send proposal');
  });

  it('returns at most 10 activity items, newest first', async () => {
    const deal = await newDeal(w.owner, 'Busy');
    for (let i = 0; i < 14; i++) await note(w.owner, deal, `Note ${i}`, { startAt: `2026-10-${String(i + 1).padStart(2, '0')}T10:00:00Z` });
    const p = await dealPanel(w.owner, deal.Id as string);
    expect(p.activity.length).toBeLessThanOrEqual(10);
    expect(p.activity).toHaveLength(10);
    const notes = p.activity.filter((i) => i.kind === 'activity');
    expect(notes[0]).toMatchObject({ subject: 'Note 13' });
    expect(p.hasMore).toBe(true);
  });
});

describe('panel url and click helpers', () => {
  it('reads and writes ?deal= without touching other params', () => {
    expect(dealFromSearch(new URLSearchParams('pipeline=p1&deal=dea_1'))).toBe('dea_1');
    expect(dealFromSearch(new URLSearchParams('pipeline=p1'))).toBeNull();
    expect(dealFromSearch(new URLSearchParams('deal='))).toBeNull();
    expect(withDealParam('/crm/pipeline', new URLSearchParams('pipeline=p1'), 'dea_2')).toBe('/crm/pipeline?pipeline=p1&deal=dea_2');
    expect(withDealParam('/crm/pipeline', new URLSearchParams('pipeline=p1&deal=dea_1'), null)).toBe('/crm/pipeline?pipeline=p1');
    expect(withDealParam('/crm/pipeline', new URLSearchParams('deal=dea_1'), null)).toBe('/crm/pipeline');
  });

  it('opens the panel on a plain click, not on controls or modified clicks', () => {
    const plain = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };
    expect(clickOpensPanel(plain, 'DIV')).toBe(true);
    expect(clickOpensPanel(plain, 'SELECT')).toBe(false);
    expect(clickOpensPanel(plain, 'OPTION')).toBe(false);
    expect(clickOpensPanel(plain, 'BUTTON')).toBe(false);
    expect(clickOpensPanel({ ...plain, ctrlKey: true }, 'DIV')).toBe(false);
    expect(clickOpensPanel({ ...plain, button: 1 }, 'DIV')).toBe(false);
  });
});
