/** Package B.1 (#40, risk-marked on submit.ts and the tools): campaigns as the hub. */
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { createAutomation } from '../src/automation/versions';
import { HONEYPOT_FIELD, renderToken, setBotVerifier } from '../src/integrations/turnstile';
import { attachAsset, campaignAssets, campaignCalendar, campaignMembers, createCampaign, FORM_MEMBER_JOB, noteCampaignActivity, retryFormMembership } from '../src/marketing/campaigns';
import { createForm, publishForm, updateForm } from '../src/marketing/forms';
import { createTrackedLink } from '../src/marketing/links';
import { addToCampaign } from '../src/marketing/memberships';
import type { FormField } from '../src/marketing/p3-types';
import { formSubmittedSignal, submitForm } from '../src/marketing/submit';
import { MU_TOOLS } from '../src/mcp/mu-tools';
import { withTx, type Ctx } from '../src/platform/context';
import { tick } from '../src/platform/jobs';
import * as ledger from '../src/platform/ledger';
import { create, get } from '../src/platform/records';
import { createDraftFor } from '../src/app/(app)/marketing/broadcasts/ops';
import { createTextTemplateFor, markTextReadyFor } from '../src/app/(app)/marketing/texts/templates/ops';
import { addAudienceFor, assetsFor, newAssetFor, pickableFor } from '../src/app/(app)/marketing/campaigns/ops';
import { makeAccount, makeContact, uniq } from './fixtures';
import { addUser, world, type World } from './helpers';

const SYS = { system: true } as const;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => (e as { code?: string }).code ?? String(e));
const LINKS = 'https://ops.example.test';
const env = { ...process.env };

let w: World;
let ctx: Ctx;
let acct: string;
let n = 0;
beforeAll(async () => { w = await world(); ctx = w.owner; acct = (await makeAccount(w)).Id as string; });
beforeEach(() => { process.env.OPS_BASE_URL = LINKS; process.env.MKT_SANDBOX_INBOX = 'sandbox@example.test'; setBotVerifier(null); });
afterEach(() => { process.env = { ...env }; setBotVerifier(null); });

const campaign = async (extra: Record<string, unknown> = {}) => (await createCampaign(ctx, { name: uniq('Hub'), ...extra })).Id as string;
const member = async (campaignId: string, contactId: string) =>
  (await rows<Row>(ctx.db, sql`select "status", "source", "first_at" from "campaign_member" where "campaign_id" = ${campaignId} and "contact_id" = ${contactId}`));
const memberCount = async (campaignId: string) =>
  Number((await rows<{ n: number }>(ctx.db, sql`select count(*)::int as "n" from "campaign_member" where "campaign_id" = ${campaignId}`))[0]!.n);

const FIELDS: FormField[] = [
  { id: 'email', type: 'email', label: 'Work email', maps: 'Email', required: true },
  { id: 'last', type: 'text', label: 'Last name', maps: 'LastName' },
];
async function liveForm(extra: Row = {}): Promise<Row> {
  n += 1;
  const f = await createForm(ctx, { name: `Hub form ${n}`, fields: FIELDS });
  await updateForm(ctx, f.Id as string, { AllowedOrigins: ['www.example.com'], UseTurnstile: false, ...extra });
  return publishForm(ctx, f.Id as string);
}
const fill = (form: Row, email: string) => ({
  key: form.Key as string, values: { [HONEYPOT_FIELD]: '', email, last: `Hubfill ${email.slice(0, 12)}` }, renderedAt: renderToken(new Date(ctx.now.getTime() - 15_000)),
  clientKey: randomBytes(12).toString('base64url'), ip: `203.0.113.${(n % 250) + 1}`, origin: LINKS, pageUrl: `${LINKS}/p/f/${String(form.Key)}`,
  referrer: '', now: ctx.now,
});
const addr = () => `hub${++n}.${randomBytes(4).toString('hex')}@prospect.example`;
const contactByEmail = async (email: string) => (await rows<{ id: string }>(ctx.db, sql`select "id" from "contact" where lower("email") = ${email} and not "is_deleted"`))[0]!.id;

/** Many contacts at once, copied from one real contact (the record service would take minutes for 2,000). */
async function bulkContacts(count: number): Promise<string[]> {
  const proto = (await makeContact(w, acct)).Id as string;
  const tag = randomBytes(4).toString('hex');
  const cols = (await rows<{ c: string }>(ctx.db, sql`select column_name as "c" from information_schema.columns where table_name = 'contact' and table_schema = current_schema()`)).map((r) => r.c);
  const expr = (c: string) => (c === 'id' ? `'con_b${tag}_' || g` : c === 'name' ? `'Bulk ${tag} ' || g` : c === 'last_name' ? `'Bulk ' || g`
    : c === 'email' ? `'bulk' || g || '.${tag}@example.test'` : c === 'import_key' ? 'null' : `"${c}"`);
  await ctx.db.execute(sql.raw(`insert into "contact" (${cols.map((c) => `"${c}"`).join(', ')})
    select ${cols.map(expr).join(', ')} from "contact", generate_series(1, ${count}) as g where "id" = '${proto}'`));
  return Array.from({ length: count }, (_, i) => `con_b${tag}_${i + 1}`);
}
async function segmentOf(ids: string[]): Promise<string> {
  const seg = (await create(ctx, 'Segment', { Name: uniq('Hub seg'), Rules: { field: 'Email', op: 'notNull' } }, SYS)).Id as string;
  if (ids.length) await ledger.append(ctx, 'SegmentMember', ids.map((id) => ({ SegmentId: seg, ContactId: id, EnteredAt: ctx.now.toISOString() })));
  return seg;
}
async function listOf(ids: string[]): Promise<string> {
  const list = (await create(ctx, 'List', { Name: uniq('Hub list'), Kind: 'Static' })).Id as string;
  if (ids.length) await ledger.append(ctx, 'ListMember', ids.map((id) => ({ ListId: list, ContactId: id, AddedAt: ctx.now.toISOString(), Source: 'Manual' })));
  return list;
}

describe('B.1 a form fill on a campaign\'s form', () => {
  it('makes the contact a Responded member with Source Form, and a replay changes nothing', async () => {
    const cid = await campaign();
    const form = await liveForm({ CampaignId: cid });
    const email = addr();
    const input = fill(form, email);
    expect((await submitForm(ctx.db, input)).status).toBe('Accepted');
    const contactId = await contactByEmail(email);
    expect(await member(cid, contactId)).toMatchObject([{ status: 'Responded', source: 'Form' }]);
    const again = await submitForm(ctx.db, { ...input });
    expect(again.status).toBe('Accepted');
    expect(await memberCount(cid)).toBe(1);
    expect(await member(cid, contactId)).toMatchObject([{ status: 'Responded', source: 'Form' }]);
    expect((await campaignMembers(ctx, { campaignId: cid })).counts).toEqual({ Responded: 1 });
  });

  it('a form with no campaign makes no member anywhere', async () => {
    const form = await liveForm();
    const email = addr();
    expect(await submitForm(ctx.db, fill(form, email))).toMatchObject({ status: 'Accepted' });
    const contactId = await contactByEmail(email);
    expect(await rows(ctx.db, sql`select 1 from "campaign_member" where "contact_id" = ${contactId}`)).toHaveLength(0);
  });

  it('is written in the fill\'s own transaction: a rollback leaves no member and no signal', async () => {
    const cid = await campaign();
    const form = await liveForm({ CampaignId: cid });
    const contactId = (await makeContact(w, acct)).Id as string;
    const err = await withTx(ctx, async (tx) => {
      await formSubmittedSignal(tx, form, `fsb_rollback${n}`, contactId);
      expect(await rows(tx.db, sql`select 1 from "campaign_member" where "campaign_id" = ${cid} and "contact_id" = ${contactId}`)).toHaveLength(1);
      throw new Error('roll back');
    }).then(() => null, (e: Error) => e.message);
    expect(err).toBe('roll back');
    expect(await member(cid, contactId)).toHaveLength(0);
    expect(await rows(ctx.db, sql`select 1 from "automation_signal" where "kind" = 'form.submitted' and "contact_id" = ${contactId}`)).toHaveLength(0);
  });

  it('never moves a member back, and keeps how they first joined', async () => {
    const cid = await campaign();
    const form = await liveForm({ CampaignId: cid });
    const email = addr();
    const contactId = (await create(ctx, 'Contact', { LastName: 'Converted', Email: email, AccountId: acct })).Id as string;
    await addToCampaign(ctx, { campaignId: cid, contactIds: [contactId] });
    await noteCampaignActivity(ctx, { campaignId: cid, contactIds: [contactId], status: 'Converted', source: 'Send' });
    await submitForm(ctx.db, fill(form, email));
    expect(await member(cid, contactId)).toMatchObject([{ status: 'Converted', source: 'Manual' }]);
    expect(await noteCampaignActivity(ctx, { campaignId: cid, contactIds: [contactId], status: 'Targeted', source: 'Journey' })).toBe(0);
    expect(await member(cid, contactId)).toMatchObject([{ status: 'Converted', source: 'Manual' }]);
  });
});

describe('B.1 add from a list or a segment', () => {
  it('adds a segment of 2,000 contacts as Targeted, Source Manual; a second add counts them as already in', async () => {
    const ids = await bulkContacts(2000);
    const seg = await segmentOf(ids);
    const cid = await campaign();
    expect(await addToCampaign(ctx, { campaignId: cid, segmentId: seg })).toEqual({ added: 2000, already: 0 });
    expect((await campaignMembers(ctx, { campaignId: cid })).counts).toEqual({ Targeted: 2000 });
    const [one] = await member(cid, ids[1234]!);
    expect(one).toMatchObject({ status: 'Targeted', source: 'Manual' });
    expect(await addToCampaign(ctx, { campaignId: cid, segmentId: seg })).toEqual({ added: 0, already: 2000 });
  });

  it('refuses more than 2,000 with a plain message and adds nobody (never cut short)', async () => {
    const ids = await bulkContacts(2001);
    const cid = await campaign();
    const seg = await segmentOf(ids);
    const err = await addToCampaign(ctx, { campaignId: cid, segmentId: seg }).then(() => null, (e) => e);
    expect(err.code).toBe('VALIDATION');
    expect(err.message).toMatch(/2,001/);
    expect(err.message).toMatch(/2,000/);
    const list = await listOf(ids);
    expect(await code(addToCampaign(ctx, { campaignId: cid, listId: list }))).toBe('VALIDATION');
    // Together over the cap is refused too, even when each part is under it.
    const half = await listOf(ids.slice(0, 1500));
    expect(await code(addToCampaign(ctx, { campaignId: cid, listId: half, contactIds: ids.slice(1500, 2001) }))).toBe('VALIDATION');
    expect(await memberCount(cid)).toBe(0);
  });

  it('takes current list and segment members only, counts overlap once, and leaves existing members alone', async () => {
    const [a, b, c, d] = await Promise.all(Array.from({ length: 4 }, async () => (await makeContact(w, acct)).Id as string));
    const list = await listOf([a!, b!, d!]);
    await rows(ctx.db, sql`update "list_member" set "removed_at" = ${ctx.now.toISOString()} where "list_id" = ${list} and "contact_id" = ${d!} returning "id"`);
    const seg = await segmentOf([b!, c!]);
    const cid = await campaign();
    await noteCampaignActivity(ctx, { campaignId: cid, contactIds: [c!], status: 'Engaged', source: 'Send' });
    expect(await addToCampaign(ctx, { campaignId: cid, listId: list, segmentId: seg, contactIds: [a!] })).toEqual({ added: 2, already: 1 });
    expect(await member(cid, c!)).toMatchObject([{ status: 'Engaged', source: 'Send' }]);
    expect(await member(cid, d!)).toHaveLength(0);
  });

  it('needs marketing.edit, a visible list or segment, and an open campaign; adding sends nothing', async () => {
    const cid = await campaign();
    const list = await listOf([(await makeContact(w, acct)).Id as string]);
    const { ctx: contributor } = await addUser(w, 'Hubcontrib', 'Contributor');
    expect(await code(addToCampaign(contributor, { campaignId: cid, listId: list }))).toBe('PERMISSION_DENIED');
    expect(await code(addToCampaign(ctx, { campaignId: cid, listId: 'lst_missing' }))).toBe('NOT_FOUND');
    expect(await code(addToCampaign(ctx, { campaignId: cid, segmentId: 'seg_missing' }))).toBe('NOT_FOUND');
    const closed = await campaign();
    await rows(ctx.db, sql`update "campaign" set "status" = 'Completed' where "id" = ${closed} returning "id"`);
    expect(await code(addToCampaign(ctx, { campaignId: closed, listId: list }))).toBe('VALIDATION');
    const tally = async () => (await rows<{ s: number; c: number; j: number }>(ctx.db, sql`select (select count(*)::int from "send") as "s",
      (select count(*)::int from "consent_event") as "c", (select count(*)::int from "job") as "j"`))[0];
    const before = await tally();
    expect(await addToCampaign(ctx, { campaignId: cid, listId: list })).toEqual({ added: 1, already: 0 });
    expect(await tally()).toEqual(before);
  });
});

describe('B.1 attach and detach each asset type', () => {
  async function assets() {
    const email = (await create(ctx, 'Email', { Name: uniq('Hub email'), Kind: 'Plain', Class: 'Marketing', Subject: 'Hello' })).Id as string;
    const tpl = (await markTextReadyFor(ctx, (await createTextTemplateFor(ctx, { name: uniq('Hub tpl'), body: 'Hello {{contact.FirstName}}.' })).Id as string)).Id as string;
    const list = (await create(ctx, 'List', { Name: uniq('Hub bl'), Kind: 'Static' })).Id as string;
    const broadcast = (await createDraftFor(ctx, { name: uniq('Hub bc'), medium: 'Text', textTemplateId: tpl, audience: { kind: 'list', id: list }, campaignId: '' })).Id as string;
    const journey = (await createAutomation(ctx, { name: uniq('Hub journey'), kind: 'Journey', subjectType: 'Contact', triggers: [{ id: 't', kind: 'manual' }] as never })).Id as string;
    const form = (await createForm(ctx, { name: uniq('Hub af'), fields: FIELDS })).Id as string;
    const link = (await createTrackedLink(ctx, { name: uniq('Hub link'), kind: 'Link', targetUrl: 'https://www.example.com/guide' })).Id as string;
    const sequence = (await create(ctx, 'Sequence', { Name: uniq('Hub seq'), Kind: 'Sales', Status: 'Draft' }, SYS)).Id as string;
    return { Email: email, Broadcast: broadcast, Automation: journey, Form: form, TrackedLink: link, Sequence: sequence };
  }
  const KEY = { Email: 'emails', Broadcast: 'broadcasts', Automation: 'journeys', Form: 'forms', TrackedLink: 'links', Sequence: 'sequences' } as const;

  it('sets and clears CampaignId on every type, and the campaign page lists exactly what is attached', async () => {
    const cid = await campaign();
    const other = await campaign();
    const a = await assets();
    const empty = await campaignAssets(ctx, cid);
    expect(Object.values(empty).every((xs) => xs.length === 0)).toBe(true);
    for (const [type, id] of Object.entries(a) as [keyof typeof KEY, string][]) {
      const row = await attachAsset(ctx, { campaignId: cid, type, id });
      expect(row.CampaignId).toBe(cid);
      expect((await get(ctx, type, id)).CampaignId).toBe(cid);
    }
    const full = await campaignAssets(ctx, cid);
    for (const [type, id] of Object.entries(a) as [keyof typeof KEY, string][]) expect(full[KEY[type]].map((r) => r.Id)).toEqual([id]);
    // Moving to another campaign and detaching.
    await attachAsset(ctx, { campaignId: other, type: 'Form', id: a.Form });
    expect((await campaignAssets(ctx, cid)).forms).toHaveLength(0);
    expect((await campaignAssets(ctx, other)).forms.map((r) => r.Id)).toEqual([a.Form]);
    for (const [type, id] of Object.entries(a) as [keyof typeof KEY, string][]) {
      const row = await attachAsset(ctx, { campaignId: null, type, id });
      expect(row.CampaignId ?? null).toBeNull();
    }
    expect(Object.values(await campaignAssets(ctx, cid)).every((xs) => xs.length === 0)).toBe(true);
    expect(Object.values(await campaignAssets(ctx, other)).every((xs) => xs.length === 0)).toBe(true);
  });

  it('checks the asset type\'s own permission, the campaign and the asset', async () => {
    const cid = await campaign();
    const a = await assets();
    const { ctx: contributor } = await addUser(w, 'Hubattach', 'Contributor');
    for (const [type, id] of Object.entries(a) as [keyof typeof KEY, string][]) {
      expect(await code(attachAsset(contributor, { campaignId: cid, type, id }))).toMatch(/PERMISSION_DENIED|NOT_FOUND/);
    }
    expect(await code(attachAsset(ctx, { campaignId: 'cmp_missing', type: 'Email', id: a.Email }))).toBe('NOT_FOUND');
    expect(await code(attachAsset(ctx, { campaignId: cid, type: 'Email', id: 'eml_missing' }))).toBe('NOT_FOUND');
    expect(await code(attachAsset(ctx, { campaignId: cid, type: 'Deal' as never, id: a.Email }))).toBe('VALIDATION');
    const marketingSeq = (await create(ctx, 'Sequence', { Name: uniq('Hub mseq'), Kind: 'Marketing', Status: 'Draft' }, SYS)).Id as string;
    expect(await code(attachAsset(ctx, { campaignId: cid, type: 'Sequence', id: marketingSeq }))).toBe('VALIDATION');
    expect(await code(campaignAssets(contributor, cid))).toMatch(/PERMISSION_DENIED|NOT_FOUND/);
    expect(await code(campaignAssets(ctx, 'cmp_missing'))).toBe('NOT_FOUND');
    for (const [type, id] of Object.entries(a) as [keyof typeof KEY, string][]) expect((await get(ctx, type, id)).CampaignId ?? null).toBeNull();
  });

  it('refuses to move a broadcast that is sending or sent', async () => {
    const cid = await campaign();
    const { Broadcast: id } = await assets();
    await rows(ctx.db, sql`update "broadcast" set "status" = 'Sent' where "id" = ${id} returning "id"`);
    expect(await code(attachAsset(ctx, { campaignId: cid, type: 'Broadcast', id }))).toBe('CONFLICT');
  });
});

describe('B.1 calendar', () => {
  it('adds journeys on their activation date and forms on the day they went live', async () => {
    const cid = await campaign();
    const journey = (await createAutomation(ctx, { name: uniq('Cal journey'), kind: 'Journey', subjectType: 'Contact', triggers: [{ id: 't', kind: 'manual' }] as never })).Id as string;
    await rows(ctx.db, sql`update "automation" set "status" = 'Active', "activated_at" = ${'2026-11-20T09:00:00.000Z'}, "campaign_id" = ${cid} where "id" = ${journey} returning "id"`);
    const form = await liveForm({ CampaignId: cid });
    const draft = (await createForm(ctx, { name: uniq('Cal draft'), fields: FIELDS })).Id as string;
    await attachAsset(ctx, { campaignId: cid, type: 'Form', id: draft });
    const items = (await campaignCalendar(ctx, { from: '2026-11-01', to: '2026-11-30' })).filter((i) => i.CampaignId === cid);
    expect(items).toEqual(expect.arrayContaining([
      expect.objectContaining({ Type: 'Journey', Id: journey, At: '2026-11-20T09:00:00.000Z' }),
      expect.objectContaining({ Type: 'Form', Id: form.Id, At: ctx.now.toISOString() }),
    ]));
    expect(items.some((i) => i.Id === draft)).toBe(false);
    expect((await campaignCalendar(ctx, { from: '2026-12-01', to: '2026-12-31' })).filter((i) => i.CampaignId === cid)).toHaveLength(0);
  });
});

describe('B.1 agent tools', () => {
  const tool = (name: string) => MU_TOOLS.find((t) => t.name === name)!;

  it('registers update_campaign, attach_to_campaign, add_to_campaign and remove_from_campaign as write tools', () => {
    for (const name of ['update_campaign', 'attach_to_campaign', 'add_to_campaign', 'remove_from_campaign']) {
      expect(tool(name), name).toBeDefined();
      expect(tool(name).kind).toBe('write');
    }
  });

  it('each tool calls its service with the caller\'s permissions', async () => {
    const cid = await campaign();
    await tool('update_campaign').run(ctx, { campaignId: cid, status: 'Active', goalMetric: 'Meetings', goalTarget: 5 } as never);
    expect(await get(ctx, 'Campaign', cid)).toMatchObject({ Status: 'Active', GoalMetric: 'Meetings', GoalTarget: 5 });
    const link = (await createTrackedLink(ctx, { name: uniq('Tool link'), kind: 'Link', targetUrl: 'https://www.example.com/x' })).Id as string;
    await tool('attach_to_campaign').run(ctx, { campaignId: cid, type: 'TrackedLink', id: link } as never);
    expect((await get(ctx, 'TrackedLink', link)).CampaignId).toBe(cid);
    await tool('attach_to_campaign').run(ctx, { campaignId: null, type: 'TrackedLink', id: link } as never);
    expect((await get(ctx, 'TrackedLink', link)).CampaignId ?? null).toBeNull();
    const [p, q] = await Promise.all([makeContact(w, acct), makeContact(w, acct)]);
    const list = await listOf([q!.Id as string]);
    expect(await tool('add_to_campaign').run(ctx, { campaignId: cid, contactIds: [p!.Id], listId: list } as never)).toEqual({ added: 2, already: 0 });
    await tool('remove_from_campaign').run(ctx, { campaignId: cid, contactId: p!.Id } as never);
    expect(await member(cid, p!.Id as string)).toHaveLength(0);
    const { ctx: contributor } = await addUser(w, 'Hubtool', 'Contributor');
    expect(await code(tool('add_to_campaign').run(contributor, { campaignId: cid, contactIds: [p!.Id] } as never))).toBe('PERMISSION_DENIED');
    expect(await code(tool('update_campaign').run(contributor, { campaignId: cid, name: 'x' } as never))).toBe('PERMISSION_DENIED');
  });
});

describe('B.1 campaign page actions', () => {
  it('New creates each kind already tied to the campaign, and Add offers only what is not in it', async () => {
    const cid = await campaign();
    for (const type of ['Email', 'Form', 'Sequence', 'Automation', 'TrackedLink'] as const) {
      const r = await newAssetFor(ctx, { campaignId: cid, type, name: uniq(`New ${type}`), url: 'https://www.example.com/new', emailKind: 'Plain' });
      expect((await get(ctx, type, r.id)).CampaignId).toBe(cid);
      expect(r.href).toMatch(/^\/marketing\//);
      expect((await pickableFor(ctx, cid, type)).some((o) => o.id === r.id)).toBe(false);
    }
    const a = await assetsFor(ctx, cid);
    expect([a.emails, a.forms, a.sequences, a.journeys, a.links].map((x) => x.length)).toEqual([1, 1, 1, 1, 1]);
    const other = await campaign();
    const loose = (await createForm(ctx, { name: uniq('Loose') })).Id as string;
    const offered = await pickableFor(ctx, other, 'Form');
    expect(offered.find((o) => o.id === loose)?.note).toBe('');
    expect(offered.find((o) => o.id === a.forms[0]!.Id)?.note).toMatch(/^now in /);
    expect(await code(newAssetFor(ctx, { campaignId: cid, type: 'Form', name: '  ' }))).toBe('VALIDATION');
    expect(await code(newAssetFor(ctx, { campaignId: 'cmp_missing', type: 'Form', name: 'x' }))).toBe('NOT_FOUND');
  });

  it('adds from exactly one list or segment', async () => {
    const cid = await campaign();
    const list = await listOf([(await makeContact(w, acct)).Id as string]);
    expect(await code(addAudienceFor(ctx, cid, {}))).toBe('VALIDATION');
    expect(await addAudienceFor(ctx, cid, { listId: list })).toEqual({ added: 1, already: 0 });
  });
});

describe('B.1b a form fill is never lost to campaign bookkeeping', () => {
  /** Makes every campaign_member write for one campaign fail, as a broken bookkeeping write would. */
  const breakMembers = async (campaignId: string) => {
    await ctx.db.execute(sql.raw(`create or replace function b1b_fail() returns trigger language plpgsql as $$
      begin if new.campaign_id = '${campaignId}' then raise exception 'b1b forced failure'; end if; return new; end $$`));
    await ctx.db.execute(sql.raw('drop trigger if exists b1b_fail on "campaign_member"'));
    await ctx.db.execute(sql.raw('create trigger b1b_fail before insert or update on "campaign_member" for each row execute function b1b_fail()'));
  };
  const mendMembers = () => ctx.db.execute(sql.raw('drop trigger if exists b1b_fail on "campaign_member"'));
  const jobsFor = (campaignId: string, contactId: string) => rows<Row>(ctx.db, sql`select "id", "status", "payload" from "job"
    where "kind" = ${FORM_MEMBER_JOB} and "dedupe_key" = ${`campaign-member:${campaignId}:${contactId}`}`);

  it('stores the Accepted fill when the membership write throws; the retry job makes one Responded Form member; a second retry is a no-op', async () => {
    const cid = await campaign();
    const form = await liveForm({ CampaignId: cid });
    const email = addr();
    await breakMembers(cid);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    let out;
    try { out = await submitForm(ctx.db, fill(form, email)); } finally { await mendMembers(); }
    expect(out.status).toBe('Accepted');
    const contactId = await contactByEmail(email);
    expect(await rows(ctx.db, sql`select 1 from "form_submission" where "form_id" = ${form.Id} and "status" = 'Accepted'`)).toHaveLength(1);
    expect(await rows(ctx.db, sql`select 1 from "automation_signal" where "kind" = 'form.submitted' and "contact_id" = ${contactId}`)).toHaveLength(1);
    expect(await member(cid, contactId)).toHaveLength(0);
    const lines = logged.mock.calls.map((c) => c.map(String).join(' ')).filter((l) => l.includes(cid));
    logged.mockRestore();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(contactId);
    expect(lines[0]).not.toContain(email);
    expect(lines[0]).not.toMatch(/Hubfill/);
    const [job] = await jobsFor(cid, contactId);
    expect(job).toMatchObject({ status: 'Queued' });

    await tick(ctx.db, { now: ctx.now });
    expect((await jobsFor(cid, contactId))[0]).toMatchObject({ status: 'Done' });
    expect(await member(cid, contactId)).toMatchObject([{ status: 'Responded', source: 'Form' }]);

    expect(await retryFormMembership(ctx, { campaignId: cid, contactId })).toBe(0);
    await tick(ctx.db, { now: ctx.now });
    expect(await memberCount(cid)).toBe(1);
    expect(await member(cid, contactId)).toMatchObject([{ status: 'Responded', source: 'Form' }]);
    expect(await jobsFor(cid, contactId)).toHaveLength(1);
  });

  it('a retry never moves a member back', async () => {
    const cid = await campaign();
    const contactId = (await makeContact(w, acct)).Id as string;
    await noteCampaignActivity(ctx, { campaignId: cid, contactIds: [contactId], status: 'Converted', source: 'Manual' });
    expect(await retryFormMembership(ctx, { campaignId: cid, contactId })).toBe(0);
    expect(await member(cid, contactId)).toMatchObject([{ status: 'Converted', source: 'Manual' }]);
  });

  it('a healthy fill queues no retry', async () => {
    const cid = await campaign();
    const form = await liveForm({ CampaignId: cid });
    const email = addr();
    await submitForm(ctx.db, fill(form, email));
    const contactId = await contactByEmail(email);
    expect(await member(cid, contactId)).toMatchObject([{ status: 'Responded', source: 'Form' }]);
    expect(await jobsFor(cid, contactId)).toHaveLength(0);
  });
});
