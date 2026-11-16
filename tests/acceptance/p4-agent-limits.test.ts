/**
 * Phase 4 acceptance check 5 (package 4.X): agent limits, all through runTool as an MCP actor. An agent drafts a text
 * template and a text broadcast with no confirm; scheduling the broadcast and replying to a person who texted in each
 * return confirmation_required and change nothing, and the jobs send nothing, until a person confirms with the token.
 * Phase 4 tools are looked up by name in TOOLS (create_text_template, mark_text_ready and reply_to_text come from 4.M);
 * text broadcasts use the existing broadcast tools.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rows, type Row } from '../../src/db/client';
import { snapshotBroadcast } from '../../src/marketing/broadcast';
import { addToList } from '../../src/marketing/lists';
import { runTool, TOOLS } from '../../src/mcp/tools';
import type { Ctx } from '../../src/platform/context';
import { create } from '../../src/platform/records';
import { at, code, MARKETING_TABLES, MIN, NOW, SYS, tableHashes } from './kit';
import {
  acceptedFor, contactByEmail, dispatchAt, fillForm, P4_TABLES, setupTexts, teardownTexts, textForm, textIn, when, type P4Kit,
} from './p4-helpers';

let k: P4Kit;
let mcp: Ctx;
const tool = (name: string) => {
  const t = TOOLS.find((x) => x.name === name);
  if (!t) throw new Error(`no MCP tool ${name}`);
  return t;
};
const run = (name: string, args: Record<string, unknown>, now = NOW): Promise<any> => runTool(when(mcp, now), tool(name), args);
/** Everything a confirm protects: marketing and Phase 4 tables and contacts (confirmation tokens are the tool layer's own). */
const state = () => tableHashes(k.db, [...new Set([...MARKETING_TABLES, ...P4_TABLES, 'contact'])]);
/** Prepares, checks nothing changed and the jobs send nothing, refuses a wrong token, then confirms. */
async function confirmed(name: string, args: Record<string, unknown>, now: Date): Promise<any> {
  const before = await state();
  const sentBefore = k.fake.accepted().length;
  const prepared = await run(name, args, now);
  expect(prepared.status, name).toBe('confirmation_required');
  expect(typeof prepared.confirmation_token).toBe('string');
  expect(await state(), `${name} changed something before the confirm`).toEqual(before);
  await dispatchAt(k.ctx, new Date(now.getTime() + MIN));
  expect(k.fake.accepted()).toHaveLength(sentBefore);
  expect(await state()).toEqual(before);
  expect(await code(run(name, { ...args, confirmation_token: 'cft_not_a_real_token' }, now))).toBe('CONFIRMATION_INVALID');
  const done = await run(name, { ...args, confirmation_token: prepared.confirmation_token }, now);
  expect(done.status, name).toBe('done');
  expect(await code(run(name, { ...args, confirmation_token: prepared.confirmation_token }, now))).toBe('CONFIRMATION_INVALID');
  return done;
}
/** A consented, confirmed contact (opted in through the form, confirmation Sent). */
async function texter(email: string, typed: string): Promise<{ id: string; phone: string }> {
  const form = await textForm(k.ctx, k.ids.news);
  const [first, last] = email.split('@')[0]!.split('.');
  expect((await fillForm(k.db, form, { email, first, last, mobile: typed, sms: 'on' }, NOW)).status).toBe('Accepted');
  await dispatchAt(k.ctx, NOW);
  const c = (await contactByEmail(k.db, email))!;
  return { id: c.id as string, phone: c.text_number as string };
}
async function list(contactIds: string[]): Promise<string> {
  const l = await create(k.ctx, 'List', { Name: `Agent list ${contactIds.length}-${Date.now()}`, Kind: 'Static' }, SYS);
  await addToList(k.ctx, l.Id as string, contactIds);
  return l.Id as string;
}

beforeAll(async () => {
  k = await setupTexts();
  mcp = await k.w.as('owner@example.test', 'MCP');
  expect(mcp.channel).toBe('MCP');
}, 60_000);
afterAll(() => teardownTexts());

describe('agent limits for texts', () => {
  it('an agent drafts and approves a text template with no confirm, and nothing is sent', async () => {
    const before = k.fake.accepted().length;
    const created = await run('create_text_template', { name: 'Agent invite', body: 'Hi {{ contact.FirstName }}, join us Friday for the Q4 ops workshop.' });
    expect(created.status).toBeUndefined();
    const t = (created.result ?? created) as Row;
    expect(t).toMatchObject({ Status: 'Draft' });
    const ready = await run('mark_text_ready', { templateId: t.Id });
    expect(ready.status).toBeUndefined();
    expect((ready.result ?? ready) as Row).toMatchObject({ Status: 'Ready' });
    expect(k.fake.accepted()).toHaveLength(before);
  });

  it('an agent drafts a text template and a text broadcast with no confirm; scheduling waits for a person and sends nothing until then', async () => {
    const { db, fake } = k;
    const p = await texter('scheduled.blast@fabrikam-labs.example', '(512) 730-1189');
    const before = await state();
    const tpl = await run('create_text_template', { name: 'Agent blast', body: 'Last call for Friday’s workshop seats, {{ contact.FirstName }}.' }, at(2 * MIN));
    const templateId = ((tpl.result ?? tpl) as Row).Id as string;
    expect((await run('mark_text_ready', { templateId }, at(2 * MIN))).status).toBeUndefined();
    const listId = await list([p.id]);
    const created = await run('create_broadcast', { name: 'Agent text blast', medium: 'Text', textTemplateId: templateId, listId }, at(3 * MIN));
    expect(created.status).toBeUndefined();
    const b = (created.result ?? created) as Row;
    expect(b).toMatchObject({ Medium: 'Text', TextTemplateId: templateId, Status: 'Draft' });
    expect(await state()).not.toEqual(before); // drafting needs no confirm
    const id = b.Id as string;
    const sendAt = at(30 * MIN);
    expect((await run('update_broadcast', { broadcastId: id, scheduledAt: sendAt.toISOString() }, at(5 * MIN))).status).toBeUndefined();

    const done = await confirmed('schedule_broadcast', { broadcastId: id }, at(10 * MIN));
    expect(done.result).toMatchObject({ Status: 'Scheduled', ApprovedById: mcp.actor.userId });
    expect(String(JSON.stringify(done.confirmed))).toContain('text template');
    // Once a person has confirmed, the snapshot and dispatch send it.
    expect(await snapshotBroadcast(k.ctx, id, sendAt)).toEqual({ queued: 1, blocked: 0 });
    await dispatchAt(k.ctx, sendAt);
    expect((await rows<Row>(db, sql`select "status" from "send" where "broadcast_id" = ${id}`)).map((r) => r.status)).toEqual(['Sent']);
    expect(acceptedFor(fake, p.phone)).toHaveLength(2); // confirmation and the broadcast
  });

  it('a reply to a person who texted in waits for a person’s confirm and sends nothing until then', async () => {
    const { db, fake } = k;
    const p = await texter('asked.a.question@fabrikam-labs.example', '(512) 730-1190');
    const question = await textIn(db, fake, p.phone, 'Is there parking at the venue?', at(40 * MIN));
    const args = { inboundTextId: question.id as string, body: 'Yes, free parking in the garage on 5th Street.' };
    const done = await confirmed('reply_to_text', args, at(41 * MIN));
    expect(done.result).toBeTruthy();
    const replies = await rows<Row>(db, sql`select * from "send" where "origin" = 'Reply' and "to_phone" = ${p.phone}`);
    expect(replies).toEqual([expect.objectContaining({ status: 'Queued', text_body: args.body })]);
    await dispatchAt(k.ctx, at(42 * MIN));
    const got = acceptedFor(fake, p.phone);
    expect(got[got.length - 1]!.body).toBe(`[to ${p.phone}] ${args.body}`);
  });
});
