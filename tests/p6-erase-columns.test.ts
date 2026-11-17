/**
 * Package 6.D3: column-level drift and touch data under erase.
 * - Drift: for every table with a person handler, every column in the test database (information_schema, not a hand
 *   list) is classified in one place in person-data.ts: erased (nulled or replaced), deleted with the row, kept with a
 *   reason, or not person data. An unclassified column fails naming table.column; a classified column that no longer
 *   exists fails too. Every erased column is a registry field, so the export carries it.
 * - Erase: click ids (gclid, gbraid, wbraid, fbclid, li_fat_id) and UTM values seeded in Contact.FirstTouch and
 *   LatestTouch and every other touch jsonb (visitor, session, event, submission, touchpoint) are gone after the erase,
 *   and a re-run finds nothing left. The export made before it carries LatestTouch.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { applyTouch } from '../src/marketing/clicks';
import { columnClass, PERSON_COLUMNS, PERSON_HANDLERS } from '../src/ops/person-data';
import { confirmErase, openRequest, readExport, runExport } from '../src/ops/privacy';
import { setBlobStore, type BlobStore } from '../src/platform/collab/blob';
import type { Ctx } from '../src/platform/context';
import { col } from '../src/platform/fields';
import { tick } from '../src/platform/jobs';
import * as ledger from '../src/platform/ledger';
import { OBJECTS } from '../src/platform/objects';
import { create } from '../src/platform/records';
import { world, type World } from './helpers';

const SYS = { system: true } as const;
let w: World;
let o: Ctx;
let n = 0;
const uniq = (p: string) => `${p}-${++n}`;
const iso = () => o.now.toISOString();
const blobs = new Map<string, Uint8Array>();
const fakeStore: BlobStore = {
  async put(k, b) { blobs.set(k, b); },
  async get(k) { return blobs.get(k) ?? null; },
  async delete(k) { blobs.delete(k); },
};

beforeAll(async () => {
  w = await world();
  o = w.owner;
  setBlobStore(fakeStore);
}, 120_000);
afterAll(() => { setBlobStore(null); });

const tableOf = (object: string) => OBJECTS[object]!.table;
async function columnsOf(table: string): Promise<string[]> {
  return (await rows<{ c: string }>(w.handle.db, sql`select column_name as c from information_schema.columns
    where table_schema = 'public' and table_name = ${table} order by ordinal_position`)).map((x) => x.c);
}
/** Every table.column of a handled table that person-data.ts does not classify. */
async function unclassified(): Promise<string[]> {
  const out: string[] = [];
  for (const h of PERSON_HANDLERS) {
    for (const c of await columnsOf(tableOf(h.object))) if (!columnClass(h.object, c)) out.push(`${tableOf(h.object)}.${c}`);
  }
  return out;
}

describe('drift: every column of every handled table is classified', () => {
  it('classifies every column read from the database', async () => {
    expect(await unclassified()).toEqual([]);
  });

  it('lists no column that does not exist, and classifies only handled objects', async () => {
    const handled = new Set(PERSON_HANDLERS.map((h) => h.object));
    const stale: string[] = [];
    for (const [object, c] of Object.entries(PERSON_COLUMNS)) {
      expect(handled.has(object), object).toBe(true);
      const cols = new Set(await columnsOf(tableOf(object)));
      for (const x of [...c.erased, ...Object.keys(c.kept), ...c.notPerson]) if (!cols.has(x)) stale.push(`${tableOf(object)}.${x}`);
    }
    expect(stale).toEqual([]);
  });

  it('gives each column one class, a reason for every kept column, and erases only exported registry fields', () => {
    for (const [object, c] of Object.entries(PERSON_COLUMNS)) {
      const all = [...c.erased, ...Object.keys(c.kept), ...c.notPerson];
      expect(all.length, object).toBe(new Set(all).size);
      for (const [x, why] of Object.entries(c.kept)) expect(why.length, `${object}.${x}`).toBeGreaterThan(10);
      const exported = new Set(Object.entries(OBJECTS[object]!.fields).filter(([, d]) => !d.secret).map(([k]) => col(k)));
      for (const x of c.erased) expect(exported.has(x), `${object}.${x} is exported`).toBe(true);
    }
  });

  it('the Contact erases both touches, and every delete-mode table goes with the row', () => {
    expect(columnClass('Contact', 'first_touch')).toBe('erased');
    expect(columnClass('Contact', 'latest_touch')).toBe('erased');
    for (const h of PERSON_HANDLERS) if (h.mode === 'delete') expect(columnClass(h.object, 'anything_new'), h.object).toBe('deleted');
    // Anonymised and kept tables have no catch-all: a new column there must be classified.
    for (const h of PERSON_HANDLERS) if (h.mode === 'anonymise' || h.mode === 'keep') expect(columnClass(h.object, 'anything_new'), h.object).toBeNull();
  });

  it('classifies the CRM relations columns (0111): own referrer erased, referrals by others kept as links, relations deleted', () => {
    expect(columnClass('Contact', 'referred_by_contact_id')).toBe('erased');
    expect(columnClass('Account', 'referred_by_contact_id')).toBe('kept');
    expect(PERSON_COLUMNS.Account!.kept.referred_by_contact_id).toMatch(/anonymised/);
    expect(columnClass('AccountContactRelation', 'notes')).toBe('deleted');
    expect(PERSON_HANDLERS.find((h) => h.object === 'AccountContactRelation')?.mode).toBe('delete');
  });

  it('a column added to a handled table is reported by name', async () => {
    await w.handle.db.execute(sql`alter table "contact" add column "zz_probe" text`);
    await w.handle.db.execute(sql`alter table "touchpoint" add column "zz_probe" jsonb`);
    try {
      expect((await unclassified()).sort()).toEqual(['contact.zz_probe', 'touchpoint.zz_probe']);
    } finally {
      await w.handle.db.execute(sql`alter table "contact" drop column "zz_probe"`);
      await w.handle.db.execute(sql`alter table "touchpoint" drop column "zz_probe"`);
    }
  });
});

// ── Erase of touch data ────────────────────────────────────────────────────────────────────────────────────────────
const P = { first: 'Leopoldine', last: 'Grisewood', email: 'leopoldine.grisewood@example.test', phone: '+14155550244' };
// Realistic click id shapes and lengths; each is unique so the column scan can find it.
const CLICK = {
  gclid: 'Cj0KCQiAgrisewoodQ' + 'a1B2c3D4e5'.repeat(8) + 'BwE',
  gbraid: '0AAAAAgrisewoodGB' + 'xY9'.repeat(14),
  wbraid: 'CjkKAgrisewoodWB' + 'Qr7'.repeat(16),
  fbclid: 'IwAR3grisewoodFB' + 'k_Lm-9'.repeat(10),
  li_fat_id: 'e1f2a3b4-grisewood-4c5d-8e9f-0a1b2c3d4e5f',
};
const LATE = { gclid: 'Cj0KCQiAlatestgrisewoodQ' + 'z9Y8x7W6v5'.repeat(8) + 'BwE', fbclid: 'IwAR3latestgrisewoodFB' + 'p_Qr-2'.repeat(10) };
const UTM = { utm_source: 'linkedin', utm_medium: 'paid_social', utm_campaign: 'grisewood-spring-abm', utm_term: 'utmtermgrisewood', utm_content: P.email };
const LATE_UTM = { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'latestgrisewoodcampaign', utm_content: `hi ${P.first}` };
const NEEDLES = [P.first, P.last, P.email, '4155550244', ...Object.values(CLICK), ...Object.values(LATE), 'utmtermgrisewood', 'grisewood-spring-abm', 'latestgrisewoodcampaign'];
const KEPT = ['number_suppression.phone', 'suppression.email_address'];

async function traces(needles: string[]): Promise<string[]> {
  const cols = await rows<{ t: string; c: string }>(w.handle.db, sql`select table_name as t, column_name as c from information_schema.columns
    where table_schema = 'public' and data_type in ('text', 'jsonb', 'json', 'character varying') order by table_name, column_name`);
  const pats = needles.map((x) => `%${x.toLowerCase()}%`);
  const hits: string[] = [];
  for (const { t, c } of cols) {
    const [hit] = await rows(w.handle.db, sql`select 1 from ${sql.raw(`"${t}"`)} where lower(${sql.raw(`"${c}"`)}::text) like any(${sql`array[${sql.join(pats.map((x) => sql`${x}`), sql`, `)}]`}) limit 1`);
    if (hit) hits.push(`${t}.${c}`);
  }
  return hits;
}
const requestRow = async (id: string) => (await rows<Row>(w.handle.db, sql`select * from "deletion_request" where "id" = ${id}`))[0]!;
async function drain(id: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    await tick(w.handle.db, { now: o.now, limit: 50, budgetMs: 600_000 });
    const r = await requestRow(id);
    if (r.status === 'Done' || r.status === 'Failed') return;
  }
}

describe('erase clears every touch and click id', () => {
  let cid = '';
  it('seeds click ids and UTM values in both contact touches and every touch jsonb', async () => {
    cid = (await create(o, 'Contact', { FirstName: P.first, LastName: P.last, Email: P.email, MobilePhone: P.phone, TimeZone: 'Europe/London' }, SYS)).Id as string;
    const early = new Date(o.now.getTime() - 86_400_000).toISOString();
    await applyTouch(o, cid, { at: early, utm: UTM, referrer: `https://www.linkedin.com/feed/?u=${P.email}`, landingPath: `/demo?name=${P.first}`, clickIds: { ...CLICK, capturedAt: early } });
    await applyTouch(o, cid, { at: iso(), utm: LATE_UTM, landingPath: '/pricing', clickIds: { ...LATE, capturedAt: iso() } });
    const [c] = await rows<Row>(w.handle.db, sql`select "first_touch", "latest_touch" from "contact" where "id" = ${cid}`);
    expect(JSON.stringify(c!.first_touch)).toContain(CLICK.li_fat_id);
    expect(JSON.stringify(c!.latest_touch)).toContain(LATE.gclid);

    // A deal and an account linked to the person, with custom fields naming them.
    const [stage] = await rows<{ id: string; pipeline_id: string }>(w.handle.db, sql`select "id", "pipeline_id" from "pipeline_stage" where not "is_deleted" order by "sort_order" limit 1`);
    // Custom values written directly (no CustomField definitions in this world).
    const acc = await create(o, 'Account', { Name: uniq('Northwind Partners Ltd'), ReferredByContactId: cid }, SYS);
    const deal = await create(o, 'Deal', { Name: 'Expansion', PrimaryContactId: cid, AccountId: acc.Id, Amount: 120000, PipelineId: stage!.pipeline_id, StageId: stage!.id }, SYS);
    await w.handle.db.execute(sql`update "account" set "custom" = ${JSON.stringify({ referrer_note: `Introduced by ${P.first} ${P.last}` })}::jsonb where "id" = ${acc.Id as string}`);
    await w.handle.db.execute(sql`update "deal" set "custom" = ${JSON.stringify({ champion: `${P.first} ${P.last}`, champion_email: P.email })}::jsonb where "id" = ${deal.Id as string}`);

    const vid = uniq('vis-d3');
    const sessionId = uniq('ses');
    await ledger.append(o, 'Visitor', [{ VisitorId: vid, ContactId: cid, FirstSeenAt: early, FirstTouch: { utm: UTM, clickIds: CLICK, at: early } }]);
    await ledger.append(o, 'WebSession', [{ SessionId: sessionId, VisitorId: vid, StartedAt: early, LastAt: early, LandingPath: '/demo', Utm: UTM, ClickIds: { ...CLICK, capturedAt: early } }]);
    await ledger.append(o, 'WebEvent', [{ VisitorId: vid, SessionId: sessionId, Type: 'PageView', Name: 'page', Url: `https://company.example.test/demo?gclid=${CLICK.gclid}`, Utm: UTM,
      Source: 'Script', EventKey: uniq('ev'), OccurredAt: early, ReceivedAt: early }]);
    await ledger.append(o, 'FormSubmission', [{ FormId: 'frm_d3', ContactId: cid, VisitorId: vid, Values: { email: P.email }, Utm: LATE_UTM, Channel: 'Hosted', Status: 'Accepted',
      SubmittedAt: iso(), DedupeKey: uniq('fs') }]);
    await ledger.append(o, 'Touchpoint', [{ ContactId: cid, Kind: 'AdClick', Channel: 'PaidSocial', Platform: 'LinkedIn', ClickIdType: 'li_fat_id', Utm: UTM,
      SourceType: 'WebSession', SourceId: sessionId, OccurredAt: early, TouchKey: `WebSession:${sessionId}` }]);
    const before = await traces(NEEDLES);
    expect(before).toEqual(expect.arrayContaining(['contact.first_touch', 'contact.latest_touch', 'visitor.first_touch', 'web_session.utm', 'web_session.click_ids',
      'web_event.utm', 'form_submission.utm', 'touchpoint.utm', 'deal.custom', 'account.custom']));
  });

  it('the export carries both touches', async () => {
    const r = await openRequest(o, { kind: 'Export', contactId: cid });
    await runExport(o, r.id);
    const doc = JSON.parse(new TextDecoder().decode((await readExport(o, r.id)).bytes)) as { objects: Record<string, Row[]> };
    const [c] = doc.objects.Contact!;
    expect(JSON.stringify(c!.LatestTouch)).toContain(LATE.fbclid);
    expect(JSON.stringify(c!.FirstTouch)).toContain(CLICK.wbraid);
  });

  it('leaves no click id, UTM value, email, phone or name anywhere after the erase, and a re-run finds nothing', async () => {
    const r = await openRequest(o, { kind: 'Erase', contactId: cid });
    await confirmErase(o, r.id);
    await drain(r.id);
    expect((await requestRow(r.id)).status).toBe('Done');
    expect((await traces(NEEDLES)).sort()).toEqual(KEPT);
    const [c] = await rows<Row>(w.handle.db, sql`select * from "contact" where "id" = ${cid}`);
    expect(c).toMatchObject({ first_touch: null, latest_touch: null, time_zone: null, custom: null, name: 'Deleted person' });
    const again = await openRequest(o, { kind: 'Erase', contactId: cid });
    expect(Object.values(again.preview).reduce((s, v) => s + v, 0)).toBe(0);
  });

  it('a contact whose only remaining data is a latest touch is still found', async () => {
    const id = (await create(o, 'Contact', { LastName: 'Solo' }, SYS)).Id as string;
    await applyTouch(o, id, { at: iso(), clickIds: { fbclid: 'IwAR3solo' + 'q'.repeat(50), capturedAt: iso() } });
    await w.handle.db.execute(sql`update "contact" set "name" = 'Deleted person', "last_name" = 'Deleted person', "first_touch" = null where "id" = ${id}`);
    const r = await openRequest(o, { kind: 'Erase', contactId: id });
    expect(r.preview.Contact).toBe(1);
  });
});
