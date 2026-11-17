/**
 * Package B.7 (#41, risk): broadcasts leave out segments, and the email suppression and consent screen.
 * Exclude segments remove their current live members at snapshot, after the exclude lists; the review shows both
 * counts; a deleted exclude segment blocks scheduling. Lifting a suppression is a person's confirmed decision with a
 * reason (marketing.manageConsent, and the service's own marketing.liftSuppression); an agent can prepare, never lift.
 */
import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  addSuppressionFor, consentLookupFor, liftSuppressionFor,
} from '../src/app/(app)/marketing/consent/ops';
import { createDraftFor, reviewBroadcastFor, saveExclusionsFor } from '../src/app/(app)/marketing/broadcasts/ops';
import { rows } from '../src/db/client';
import { fakeProvider, setEmailChannel } from '../src/integrations/ses';
import {
  audienceCounts, createBroadcast, pauseBroadcast, prepareSchedule, resumeBroadcast, scheduleBroadcast, snapshotBroadcast, snapshotSeams, snapshotTuning, updateBroadcast,
} from '../src/marketing/broadcast';
import { recordConsent, suppress } from '../src/marketing/consent';
import { addToList } from '../src/marketing/lists';
import { audienceContactIds, refreshSegment } from '../src/marketing/segments';
import { settingsRow } from '../src/marketing/setup';
import { MARKETING_TOOLS } from '../src/mcp/marketing-tools';
import { runTool } from '../src/mcp/tools';
import type { Ctx } from '../src/platform/context';
import { tick } from '../src/platform/jobs';
import { create, get, remove, update } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const NOW = new Date('2026-11-12T15:00:00Z');
const SYS = { system: true } as const;
const INBOX = 'sandbox-inbox@example.test';
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: { code?: string }) => e.code ?? String(e));
const message = (p: Promise<unknown>) => p.then(() => '', (e: { message?: string }) => e.message ?? String(e));

let w: World;
let ctx: Ctx;
let marketer: Ctx; // Marketing preset: manageConsent, but not liftSuppression
let viewer: Ctx; // Contributor: no marketing access
let n = 0;
const ids = {} as Record<string, string>;
let savedInbox: string | undefined;

async function contacts(k: number, lastName = 'Plain'): Promise<{ id: string; email: string }[]> {
  const out: { id: string; email: string }[] = [];
  for (let i = 0; i < k; i++) {
    n += 1;
    const email = `xc${n}@example.test`;
    const c = await create(ctx, 'Contact', { FirstName: `First${n}`, LastName: lastName, Email: email }, SYS);
    out.push({ id: c.Id as string, email });
  }
  return out;
}
async function list(contactIds: string[]): Promise<string> {
  n += 1;
  const l = await create(ctx, 'List', { Name: `Xc list ${n}`, Kind: 'Static' }, SYS);
  if (contactIds.length) await addToList(ctx, l.Id as string, contactIds);
  return l.Id as string;
}
/** A segment of everyone whose LastName is `lastName`, refreshed now. */
async function segment(lastName: string): Promise<string> {
  n += 1;
  const s = await create(ctx, 'Segment', { Name: `Xc seg ${n}`, Rules: { field: 'LastName', op: 'eq', value: lastName } }, SYS);
  await refreshSegment(ctx, s.Id as string);
  return s.Id as string;
}
async function readyEmail(): Promise<string> {
  n += 1;
  const e = await create(ctx, 'Email', { Name: `Xc email ${n}`, Kind: 'Plain', Class: 'Marketing', SubscriptionTypeId: ids.news, Subject: `Hello ${n}` }, SYS);
  const v = await create(ctx, 'EmailVersion', {
    Name: `Xc email ${n} v1`, EmailId: e.Id, VersionNumber: 1, Document: { version: 1, root: [], blocks: {} }, Subject: 'Hello',
    Html: '<html><body><p>Hi</p><a href="https://example.com/x">Read</a></body></html>', Text: 'Hi', Links: ['https://example.com/x'], CheckResults: [],
  }, SYS);
  await update(ctx, 'Email', e.Id as string, { CurrentVersionId: v.Id, Status: 'Ready' }, SYS);
  return e.Id as string;
}
const sendsOf = async (broadcastId: string) =>
  (await rows<{ contact_id: string }>(w.handle.db, sql`select "contact_id" from "send" where "broadcast_id" = ${broadcastId}`)).map((r) => r.contact_id).sort();
const mcp = (): Ctx => ({ ...ctx, channel: 'MCP' as const });
const tool = (name: string) => MARKETING_TOOLS.find((x) => x.name === name)!;
const runMcp = (name: string, args: Record<string, unknown>): Promise<any> => runTool(mcp(), tool(name), args);

beforeAll(async () => {
  w = await world(NOW.toISOString());
  ctx = w.owner;
  marketer = (await addUser(w, 'Marketer', 'Marketing')).ctx;
  viewer = (await addUser(w, 'Viewer', 'Contributor')).ctx;
  const s = await settingsRow(ctx);
  await update(ctx, 'MarketingSettings', s.Id as string, { QuietStartMinute: 0, QuietEndMinute: 0 }, SYS);
  await create(ctx, 'SendingDomain', { Name: 'mail.example.com', Purpose: 'Sending', Status: 'Verified', IsDefault: true }, SYS);
  ids.news = (await create(ctx, 'SubscriptionType', { Name: 'Xc news', PublicLabel: 'News', DefaultState: 'Subscribed' }, SYS)).Id as string;
});
beforeEach(() => {
  savedInbox = process.env.MKT_SANDBOX_INBOX;
  process.env.MKT_SANDBOX_INBOX = INBOX;
  setEmailChannel(fakeProvider());
});
const realRefresh = snapshotSeams.refreshExcludeSegment;
afterEach(() => {
  snapshotSeams.refreshExcludeSegment = realRefresh;
  snapshotTuning.chunk = 2000;
  snapshotTuning.perJob = 10_000;
  if (savedInbox === undefined) delete process.env.MKT_SANDBOX_INBOX;
  else process.env.MKT_SANDBOX_INBOX = savedInbox;
  setEmailChannel(null);
});

describe('audienceContactIds with exclude segments', () => {
  it('removes live segment members after the exclude lists; a member who left the segment is not removed', async () => {
    const keep = await contacts(2, 'XcKeep1');
    const byList = await contacts(1, 'XcKeep1');
    const bySeg = await contacts(2, 'XcOut1');
    const base = await list([...keep, ...byList, ...bySeg].map((c) => c.id));
    const exList = await list(byList.map((c) => c.id));
    const seg = await segment('XcOut1');
    const got = await audienceContactIds(ctx, { listId: base, excludeListIds: [exList], excludeSegmentIds: [seg] });
    expect(got.sort()).toEqual(keep.map((c) => c.id).sort());
    // One leaves the segment (rules no longer match, refresh marks ExitedAt): they are back in the audience.
    await update(ctx, 'Contact', bySeg[0]!.id, { LastName: 'XcKeep1' }, SYS);
    await refreshSegment(ctx, seg);
    const again = await audienceContactIds(ctx, { listId: base, excludeListIds: [exList], excludeSegmentIds: [seg] });
    expect(again.sort()).toEqual([...keep.map((c) => c.id), bySeg[0]!.id].sort());
  });

  it('an unknown exclude segment is NOT_FOUND', async () => {
    const base = await list((await contacts(1)).map((c) => c.id));
    expect(await code(audienceContactIds(ctx, { listId: base, excludeSegmentIds: ['seg_missing'] }))).toBe('NOT_FOUND');
  });
});

describe('broadcast exclude segments', () => {
  it('create and update accept excludeSegmentIds, de-duplicated, draft only', async () => {
    const emailId = await readyEmail();
    const base = await list((await contacts(1)).map((c) => c.id));
    const seg = await segment('XcNobody2');
    expect(await code(createBroadcast(ctx, { name: 'Xc bad seg', emailId, listId: base, excludeSegmentIds: ['seg_missing'] }))).toBe('NOT_FOUND');
    const b = await createBroadcast(ctx, { name: 'Xc ex create', emailId, listId: base, excludeSegmentIds: [seg, seg] });
    expect(b.ExcludeSegmentIds).toEqual([seg]);
    const id = b.Id as string;
    expect((await updateBroadcast(ctx, id, { excludeSegmentIds: null })).ExcludeSegmentIds).toBeNull();
    expect((await updateBroadcast(ctx, id, { excludeSegmentIds: [seg] })).ExcludeSegmentIds).toEqual([seg]);
    await updateBroadcast(ctx, id, { scheduledAt: NOW.toISOString() });
    await scheduleBroadcast(ctx, id);
    expect(await code(updateBroadcast(ctx, id, { excludeSegmentIds: [] }))).toBe('CONFLICT');
  });

  it('the snapshot leaves out current members of an exclude segment (refreshed at snapshot), after the exclude lists', async () => {
    const keep = await contacts(2, 'XcKeep3');
    const byList = await contacts(1, 'XcOut3');
    const bySeg = await contacts(2, 'XcOut3');
    const base = await list([...keep, ...byList, ...bySeg].map((c) => c.id));
    const exList = await list(byList.map((c) => c.id));
    const seg = await segment('XcOut3');
    // Joins the segment's rules after its last refresh: still left out, since the snapshot uses current membership.
    const late = await contacts(1, 'XcOut3');
    await addToList(ctx, base, late.map((c) => c.id));
    const b = await createBroadcast(ctx, { name: 'Xc ex snap', emailId: await readyEmail(), listId: base, excludeListIds: [exList], excludeSegmentIds: [seg] });
    const id = b.Id as string;
    await updateBroadcast(ctx, id, { scheduledAt: NOW.toISOString() });
    await scheduleBroadcast(ctx, id);
    await snapshotBroadcast(ctx, id, NOW);
    expect(await sendsOf(id)).toEqual(keep.map((c) => c.id).sort());
  });

  it('the review shows how many each exclusion removes, lists first', async () => {
    const keep = await contacts(3, 'XcKeep4');
    const both = await contacts(1, 'XcOut4'); // on the exclude list and in the segment: counted under lists
    const bySeg = await contacts(2, 'XcOut4');
    const base = await list([...keep, ...both, ...bySeg].map((c) => c.id));
    const exList = await list(both.map((c) => c.id));
    const seg = await segment('XcOut4');
    const b = await createBroadcast(ctx, { name: 'Xc ex review', emailId: await readyEmail(), listId: base, excludeListIds: [exList], excludeSegmentIds: [seg] });
    const id = b.Id as string;
    expect(await audienceCounts(ctx, id)).toEqual({ base: 6, excludedByLists: 1, excludedBySegments: 2, audience: 3 });
    const p = await prepareSchedule(ctx, id);
    expect(p.audience).toBe(3);
    expect(p.summary).toContain('1 left out by 1 exclude list');
    expect(p.summary).toContain('2 left out by 1 exclude segment');
    const r = await reviewBroadcastFor(ctx, id);
    expect(r.excluded).toEqual({ lists: 1, segments: 2 });
    expect(await code(audienceCounts(viewer, id))).toBe('PERMISSION_DENIED');
  });

  it('a deleted exclude segment blocks scheduling with a plain message; removing it unblocks', async () => {
    const base = await list((await contacts(2, 'XcKeep5')).map((c) => c.id));
    const seg = await segment('XcOut5');
    const segName = String((await get(ctx, 'Segment', seg)).Name);
    const b = await createBroadcast(ctx, { name: 'Xc ex deleted', emailId: await readyEmail(), listId: base, excludeSegmentIds: [seg] });
    const id = b.Id as string;
    await updateBroadcast(ctx, id, { scheduledAt: NOW.toISOString() });
    await remove(ctx, 'Segment', seg);
    expect(await code(scheduleBroadcast(ctx, id))).toBe('CONFLICT');
    expect(await message(scheduleBroadcast(ctx, id))).toContain(`"${segName}" was deleted`);
    expect(await code(prepareSchedule(ctx, id))).toBe('CONFLICT');
    expect((await get(ctx, 'Broadcast', id)).Status).toBe('Draft');
    await updateBroadcast(ctx, id, { excludeSegmentIds: [] });
    expect((await scheduleBroadcast(ctx, id)).Status).toBe('Scheduled');
  });

  it('an exclude segment deleted after scheduling pauses the broadcast at snapshot and sends nothing', async () => {
    const base = await list((await contacts(2, 'XcKeep6')).map((c) => c.id));
    const seg = await segment('XcOut6');
    const b = await createBroadcast(ctx, { name: 'Xc ex late delete', emailId: await readyEmail(), listId: base, excludeSegmentIds: [seg] });
    const id = b.Id as string;
    await updateBroadcast(ctx, id, { scheduledAt: NOW.toISOString() });
    await scheduleBroadcast(ctx, id);
    await remove(ctx, 'Segment', seg);
    expect(await snapshotBroadcast(ctx, id, NOW)).toEqual({ queued: 0, blocked: 0 });
    const after = await get(ctx, 'Broadcast', id);
    expect(after.Status).toBe('Paused');
    expect(String(after.PausedReason)).toContain('deleted');
    expect(await sendsOf(id)).toEqual([]);
  });

  it('the screen draft and exclusions editor pass exclude segments through', async () => {
    const base = await list((await contacts(1, 'XcKeep7')).map((c) => c.id));
    const seg = await segment('XcOut7');
    const d = await createDraftFor(ctx, { name: 'Xc screen draft', emailId: await readyEmail(), audience: { kind: 'list', id: base }, excludeSegmentIds: [seg] });
    expect(d.ExcludeSegmentIds).toEqual([seg]);
    const u = await saveExclusionsFor(ctx, d.Id as string, { excludeListIds: [], excludeSegmentIds: [] });
    expect([u.ExcludeListIds, u.ExcludeSegmentIds]).toEqual([null, null]);
  });

  it('create_broadcast and update_broadcast take excludeSegmentIds; scheduling still needs a person', async () => {
    const base = await list((await contacts(2, 'XcKeep8')).map((c) => c.id));
    const seg = await segment('XcOut8');
    const created = await runMcp('create_broadcast', { name: 'Xc tool bc', emailId: await readyEmail(), listId: base, excludeSegmentIds: [seg] });
    const id = String((created.result ?? created).Id);
    expect((await get(ctx, 'Broadcast', id)).ExcludeSegmentIds).toEqual([seg]);
    await runMcp('update_broadcast', { broadcastId: id, excludeSegmentIds: [] });
    expect((await get(ctx, 'Broadcast', id)).ExcludeSegmentIds).toBeNull();
    const prepared = await runMcp('schedule_broadcast', { broadcastId: id });
    expect(prepared.status).toBe('confirmation_required');
    expect((await get(ctx, 'Broadcast', id)).Status).toBe('Draft');
  });
});

describe('suppression and consent screen', () => {
  it('looks up an address: consent history newest first, state, and suppressions live and lifted', async () => {
    const [c] = await contacts(1, 'XcConsent1');
    await recordConsent(ctx, { address: c!.email, action: 'OptIn', source: 'Manual', wording: 'Agreed at the <b>event</b> {{ contact.FirstName }}' });
    await recordConsent({ ...ctx, now: new Date(NOW.getTime() + 60_000) }, { address: c!.email, action: 'OptOut', source: 'Manual', wording: 'Asked by phone' });
    await suppress(ctx, { address: c!.email, reason: 'Manual', note: 'Bounced by phone' });
    const r = await consentLookupFor(ctx, `  ${c!.email.toUpperCase()} `);
    expect(r.address).toBe(c!.email);
    expect(r.contact?.id).toBe(c!.id);
    expect(r.state.all).toBe('out');
    expect(r.events.map((e) => e.Action)).toEqual(['OptOut', 'OptIn']);
    expect(r.events[1]!.Wording).toBe('Agreed at the <b>event</b> {{ contact.FirstName }}'); // kept as data, verbatim
    expect(r.live?.Reason).toBe('Manual');
    expect(r.suppressions).toHaveLength(1);
    expect(await code(consentLookupFor(ctx, 'not an address'))).toBe('VALIDATION');
    expect(await code(consentLookupFor(viewer, c!.email))).toBe('PERMISSION_DENIED');
  });

  it('adds a manual suppression (marketing.manageConsent); idempotent', async () => {
    const [c] = await contacts(1, 'XcConsent2');
    expect(await code(addSuppressionFor(viewer, { address: c!.email, note: 'x' }))).toBe('PERMISSION_DENIED');
    const s = await addSuppressionFor(marketer, { address: c!.email, note: 'Asked to stop' });
    expect([s.Reason, s.EmailAddress]).toEqual(['Manual', c!.email]);
    await addSuppressionFor(marketer, { address: c!.email, note: 'Again' });
    expect((await consentLookupFor(ctx, c!.email)).suppressions).toHaveLength(1);
  });

  it('lift is a confirmed decision by a person with a reason, needing marketing.manageConsent and the lift permission', async () => {
    const [c] = await contacts(1, 'XcConsent3');
    await suppress(ctx, { address: c!.email, reason: 'Manual' });
    const live = async () => (await consentLookupFor(ctx, c!.email)).live;
    expect(await code(liftSuppressionFor(ctx, { address: c!.email, reason: '', confirmed: true }))).toBe('VALIDATION');
    expect(await code(liftSuppressionFor(ctx, { address: c!.email, reason: 'Asked to start again', confirmed: false }))).toBe('VALIDATION');
    expect(await code(liftSuppressionFor(mcp(), { address: c!.email, reason: 'Asked to start again', confirmed: true }))).toBe('PERMISSION_DENIED');
    expect(await code(liftSuppressionFor(viewer, { address: c!.email, reason: 'Asked to start again', confirmed: true }))).toBe('PERMISSION_DENIED');
    // The Marketing preset may manage consent but not lift (the service's own human permission).
    expect(await code(liftSuppressionFor(marketer, { address: c!.email, reason: 'Asked to start again', confirmed: true }))).toBe('PERMISSION_DENIED');
    // Someone holding the lift permission but not manageConsent is refused too.
    const grants = new Map(ctx.actor.grants);
    grants.delete('marketing.manageConsent');
    const liftOnly: Ctx = { ...ctx, actor: { ...ctx.actor, grants } };
    expect(await code(liftSuppressionFor(liftOnly, { address: c!.email, reason: 'Asked to start again', confirmed: true }))).toBe('PERMISSION_DENIED');
    expect((await live())?.Reason).toBe('Manual');
    const lifted = await liftSuppressionFor(ctx, { address: c!.email, reason: 'Asked to start again', confirmed: true });
    expect(lifted.LiftedAt).toBeTruthy();
    expect(await live()).toBeNull();
    expect(await code(liftSuppressionFor(ctx, { address: c!.email, reason: 'Again', confirmed: true }))).toBe('NOT_FOUND');
  });

  it('an agent can prepare a lift but never lift without a person', async () => {
    const [c] = await contacts(1, 'XcConsent4');
    await suppress(ctx, { address: c!.email, reason: 'Manual' });
    const prepared = await runMcp('lift_suppression', { address: c!.email, note: 'Asked to start again' });
    expect(prepared.status).toBe('confirmation_required');
    expect((await consentLookupFor(ctx, c!.email)).live?.Reason).toBe('Manual');
  });
});

describe('exclude segment refresh fails closed', () => {
  it('a refresh that fails pauses the broadcast with a plain reason and writes no Send; resume retries and snapshots correctly', async () => {
    const keep = await contacts(2, 'XcKeep9');
    const out = await contacts(1, 'XcOut9');
    const base = await list([...keep, ...out].map((c) => c.id));
    const seg = await segment('XcOut9');
    const late = await contacts(1, 'XcOut9'); // matches only after a refresh
    await addToList(ctx, base, late.map((c) => c.id));
    const id = (await createBroadcast(ctx, { name: 'Xc refresh fails', emailId: await readyEmail(), listId: base, excludeSegmentIds: [seg] })).Id as string;
    await updateBroadcast(ctx, id, { scheduledAt: NOW.toISOString() });
    await scheduleBroadcast(ctx, id);
    snapshotSeams.refreshExcludeSegment = async () => { throw new Error('database timeout'); };
    expect(await snapshotBroadcast(ctx, id, NOW)).toEqual({ queued: 0, blocked: 0 });
    const paused = await get(ctx, 'Broadcast', id);
    expect(paused.Status).toBe('Paused');
    expect(String(paused.PausedReason)).toMatch(/could not be brought up to date/);
    expect(String(paused.PausedReason)).not.toContain('database timeout');
    expect(await sendsOf(id)).toEqual([]);
    snapshotSeams.refreshExcludeSegment = realRefresh;
    await resumeBroadcast(ctx, id);
    expect((await get(ctx, 'Broadcast', id)).Status).toBe('Scheduled');
    await snapshotBroadcast(ctx, id, NOW);
    expect(await sendsOf(id)).toEqual(keep.map((c) => c.id).sort());
    expect((await get(ctx, 'Broadcast', id)).Status).toBe('Sending');
  });

  it('across a multi-batch snapshot nobody in an exclude segment is sent to', async () => {
    const keep = await contacts(5, 'XcKeep10');
    const out = await contacts(4, 'XcOut10');
    const base = await list([...keep, ...out].map((c) => c.id));
    const seg = await segment('XcOut10');
    const id = (await createBroadcast(ctx, { name: 'Xc multi batch', emailId: await readyEmail(), listId: base, excludeSegmentIds: [seg] })).Id as string;
    await updateBroadcast(ctx, id, { scheduledAt: NOW.toISOString() });
    await scheduleBroadcast(ctx, id);
    snapshotTuning.chunk = 2;
    await snapshotBroadcast(ctx, id, NOW);
    const sent = await sendsOf(id);
    expect(sent).toEqual(keep.map((c) => c.id).sort());
    for (const o of out) expect(sent).not.toContain(o.id);
  });

  it('only the first pass refreshes: continuation jobs and a resume after a mid-snapshot pause do not refresh again', async () => {
    const keep = await contacts(6, 'XcKeep11');
    const out = await contacts(2, 'XcOut11');
    const base = await list([...keep, ...out].map((c) => c.id));
    const seg = await segment('XcOut11');
    // Earlier tests' snapshot jobs are drained first, so each tick below runs only this broadcast's jobs.
    for (let i = 0; i < 5; i++) await tick(w.handle.db, { now: NOW, limit: 50, budgetMs: 60_000 });
    const id = (await createBroadcast(ctx, { name: 'Xc first only', emailId: await readyEmail(), listId: base, excludeSegmentIds: [seg] })).Id as string;
    await updateBroadcast(ctx, id, { scheduledAt: NOW.toISOString() });
    await scheduleBroadcast(ctx, id);
    let calls = 0;
    snapshotSeams.refreshExcludeSegment = async (c, s, at) => { calls += 1; return realRefresh(c, s, at); };
    snapshotTuning.chunk = 1;
    snapshotTuning.perJob = 2;
    await tick(w.handle.db, { now: NOW, limit: 1, budgetMs: 60_000 });
    expect(calls).toBe(1);
    expect((await sendsOf(id)).length).toBe(2);
    await pauseBroadcast(ctx, id, 'Hold on.');
    for (let i = 0; i < 6; i++) await tick(w.handle.db, { now: NOW, limit: 50, budgetMs: 60_000 });
    await resumeBroadcast(ctx, id);
    for (let i = 0; i < 3; i++) await tick(w.handle.db, { now: NOW, limit: 50, budgetMs: 60_000 });
    expect(calls).toBe(1);
    expect(await sendsOf(id)).toEqual(keep.map((c) => c.id).sort());
  });
});
