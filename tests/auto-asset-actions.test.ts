/** Package 3.11: per-asset actions. One trigger, one step, fires once per trigger event. */
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { assetActions, setAssetAction } from '../src/automation/asset-actions';
import { tickAutomations } from '../src/automation/engine';
import { emitSignal, matchSignals } from '../src/automation/signals';
import { activateAutomation } from '../src/automation/versions';
import { grantPermission } from '../src/domain/access';
import { uploadAsset } from '../src/marketing/assets';
import { createForm } from '../src/marketing/forms';
import { createTrackedLink } from '../src/marketing/links';
import type { Ctx } from '../src/platform/context';
import { create, get } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const NOW = new Date('2026-11-12T15:00:00Z');
let w: World;
let o: Ctx;
let n = 0;
const tag = () => `t${++n}x${Math.random().toString(36).slice(2, 7)}`;
beforeAll(async () => { w = await world(); o = w.owner; }, 60_000);

const contact = () => create(o, 'Contact', { LastName: `C ${tag()}`, Email: `${tag()}@example.test` });
const fire = (kind: 'form.submitted' | 'event.received', contactId: string, payload: Row, key = `test:${tag()}`) =>
  emitSignal(o, { kind, subjectType: 'Contact', subjectId: contactId, contactId, payload, dedupeKey: key, at: NOW });
const settle = async () => { await matchSignals(o, { now: NOW }); await tickAutomations(o, { now: NOW }); };
const runsOf = (autoId: unknown, contactId: string) =>
  rows(o.db, sql`select "status" from "automation_run" where "automation_id" = ${autoId} and "subject_id" = ${contactId}`);
const inList = async (listId: unknown, contactId: unknown) =>
  (await rows(o.db, sql`select 1 from "list_member" where "list_id" = ${listId} and "contact_id" = ${contactId} and "removed_at" is null`)).length;
const list = () => create(o, 'List', { Name: `L ${tag()}` });
const form = () => createForm(o, { name: `F ${tag()}` });
const triggerOf = (a: Row) => (a.Triggers as Row[])[0]!;

describe('setAssetAction', () => {
  it('a form-submit action adds the contact to a list, one run per submission', async () => {
    const f = await form();
    const l = await list();
    const a = await setAssetAction(o, { asset: { formId: f.Id as string }, step: { type: 'list_add', config: { listId: l.Id } } });
    expect(a).toMatchObject({ Kind: 'AssetAction', SubjectType: 'Contact', Status: 'Active', EntryPolicy: 'ReEnter' });
    expect(triggerOf(a)).toMatchObject({ kind: 'form.submitted', formId: f.Id });
    const c = await contact();
    await fire('form.submitted', c.Id as string, { formId: f.Id, submissionId: 's1' });
    await settle();
    expect(await inList(l.Id, c.Id)).toBe(1);
    expect(await runsOf(a.Id, c.Id as string)).toHaveLength(1);
    await fire('form.submitted', c.Id as string, { formId: f.Id, submissionId: 's2' });
    await settle();
    expect(await runsOf(a.Id, c.Id as string)).toHaveLength(2);
    expect(await inList(l.Id, c.Id)).toBe(1);
  });

  it('a link-click action creates a task for each click', async () => {
    const link = await createTrackedLink(o, { name: `L ${tag()}`, kind: 'Link', targetUrl: 'https://example.com/x' });
    const a = await setAssetAction(o, { asset: { linkId: link.Id as string }, step: { type: 'create_task', config: { title: 'Follow up', ownerRole: 'automation_owner', dueInMinutes: 60 } } });
    expect(a.Status).toBe('Active');
    expect(triggerOf(a)).toMatchObject({ kind: 'event.received', match: { type: 'LinkClick', linkId: link.Id } });
    const c = await contact();
    await fire('event.received', c.Id as string, { type: 'LinkClick', linkId: link.Id });
    await settle();
    const tasks = () => rows(o.db, sql`select x."id" from "activity" x join "activity_link" l on l."activity_id" = x."id" where l."target_id" = ${c.Id} and x."type" = 'Task'`);
    expect(await tasks()).toHaveLength(1);
    await fire('event.received', c.Id as string, { type: 'LinkClick', linkId: link.Id });
    await settle();
    expect(await tasks()).toHaveLength(2);
  });

  it('a replayed signal fires once; a file link triggers on Download', async () => {
    const png = new Uint8Array(40);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 4, 0, 0, 0, 4, 8, 6, 0, 0, 0]);
    const asset = await uploadAsset(o, { fileName: 'sheet.png', contentType: 'image/png', bytes: png });
    const link = await createTrackedLink(o, { name: `L ${tag()}`, kind: 'File', assetId: String(asset.Id) });
    const l = await list();
    const a = await setAssetAction(o, { asset: { linkId: link.Id as string }, step: { type: 'list_add', config: { listId: l.Id } } });
    expect(triggerOf(a)).toMatchObject({ match: { type: 'Download', linkId: link.Id } });
    const c = await contact();
    const key = `same:${tag()}`;
    await fire('event.received', c.Id as string, { type: 'Download', linkId: link.Id }, key);
    await fire('event.received', c.Id as string, { type: 'Download', linkId: link.Id }, key);
    await settle();
    await settle();
    expect(await runsOf(a.Id, c.Id as string)).toHaveLength(1);
    expect(await inList(l.Id, c.Id)).toBe(1);
  });

  it('send and webhook actions stay Draft until a human activates them', async () => {
    const f = await form();
    const send = await setAssetAction(o, { asset: { formId: f.Id as string }, step: { type: 'send_email', config: { emailId: 'x' } } });
    const seq = await setAssetAction(o, { asset: { formId: f.Id as string }, step: { type: 'sequence_enroll', config: { sequenceId: 'x' } } });
    const hook = await setAssetAction(o, { asset: { formId: f.Id as string }, step: { type: 'webhook', config: { url: 'https://example.com/h' } } });
    for (const a of [send, seq, hook]) expect(a.Status).toBe('Draft');
    const c = await contact();
    await fire('form.submitted', c.Id as string, { formId: f.Id });
    await settle();
    expect(await runsOf(hook.Id, c.Id as string)).toHaveLength(0);
    expect((await activateAutomation(o, hook.Id as string)).Status).toBe('Active');
  });

  it('a non-send action stays Draft for a caller without automation.activate, and says so', async () => {
    const f = await form();
    const l = await list();
    const { user } = await addUser(w, `Ed${tag()}`, 'Sales');
    for (const p of ['automation.edit', 'automation.view', 'marketing.edit']) await grantPermission(o, { user: user.Id as string, permission: p as never });
    const ctx = await w.as(user.Email as string);
    const a = await setAssetAction(ctx, { asset: { formId: f.Id as string }, step: { type: 'list_add', config: { listId: l.Id } } });
    expect(a.Status).toBe('Draft');
    expect(String(a.Notice)).toMatch(/activate/i);
  });

  it('replaces the action for the same asset and step type', async () => {
    const f = await form();
    const a1 = await setAssetAction(o, { asset: { formId: f.Id as string }, step: { type: 'list_add', config: { listId: (await list()).Id } } });
    const a2 = await setAssetAction(o, { asset: { formId: f.Id as string }, step: { type: 'list_add', config: { listId: (await list()).Id } } });
    expect(a2.Id).not.toBe(a1.Id);
    expect((await get(o, 'Automation', a1.Id as string)).Status).toBe('Archived');
    expect((await assetActions(o, { formId: f.Id as string })).map((r) => r.Id)).toEqual([a2.Id]);
  });

  it('lists actions by asset only', async () => {
    const f1 = await form();
    const f2 = await form();
    const link = await createTrackedLink(o, { name: `L ${tag()}`, kind: 'Link', targetUrl: 'https://example.com/y' });
    const l = await list();
    const step = { type: 'list_add' as const, config: { listId: l.Id } };
    const a = await setAssetAction(o, { asset: { formId: f1.Id as string }, step });
    const b = await setAssetAction(o, { asset: { linkId: link.Id as string }, step });
    const c = await setAssetAction(o, { asset: { pathPrefix: '/pricing' }, step });
    expect(triggerOf(c)).toMatchObject({ kind: 'event.received', match: { type: 'PageView', pathPrefix: '/pricing' } });
    expect((await assetActions(o, { formId: f1.Id as string })).map((r) => r.Id)).toEqual([a.Id]);
    expect((await assetActions(o, { linkId: link.Id as string })).map((r) => r.Id)).toEqual([b.Id]);
    expect(await assetActions(o, { formId: f2.Id as string })).toEqual([]);
  });

  it('refuses an asset that names no target or several', async () => {
    for (const asset of [{}, { formId: 'a', linkId: 'b' }]) {
      const code = await setAssetAction(o, { asset, step: { type: 'exit', config: {} } }).then(() => 'OK', (e) => e.code);
      expect(code).toBe('VALIDATION');
    }
  });
});
