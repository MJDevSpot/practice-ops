/**
 * Package 6.D: data deletion and export. A person seeded in every Phase 0 to 4 table is erased; a scan of every text
 * and json column of every table, the audit log included, finds no trace of their email, phone or name except the kept
 * legal record (consent and suppression identifiers). Audit rows of the person's records keep every field name, action,
 * actor and time; only the values holding the person become the marker (ruling R10). Kept rows still suppress. The erase
 * is a resumable job in batches of 500 with one audit event carrying counts only; a second run is a no-op. Confirming
 * needs `privacy.confirm` on a screen; MCP can open and read, never confirm. Exports hold only this contact's rows.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { grantPermission } from '../src/domain/access';
import { createContract } from '../src/domain/contracts';
import { grantPortalAccess } from '../src/domain/portal-access';
import { evaluate } from '../src/marketing/gate';
import { liveNumberSuppressions } from '../src/marketing/sms-consent';
import { runTool, TOOLS } from '../src/mcp/tools';
import { P6_TOOLS } from '../src/mcp/p6-tools';
import { portalIdentity } from '../src/portal/service';
import { PERSON_HANDLERS, personFieldObjects } from '../src/ops/person-data';
import { cancelRequest, confirmErase, getRequest, openRequest, readExport, runExport } from '../src/ops/privacy';
import { addAttachment, readAttachment } from '../src/platform/collab/attachments';
import { setBlobStore, type BlobStore } from '../src/platform/collab/blob';
import type { Ctx } from '../src/platform/context';
import { defineObject, f } from '../src/platform/fields';
import { enqueue, tick } from '../src/platform/jobs';
import * as ledger from '../src/platform/ledger';
import { OBJECT_LIST } from '../src/platform/objects';
import { create, get, update } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const SYS = { system: true } as const;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: unknown) => (e as { code?: string }).code ?? String(e));

let w: World;
let o: Ctx;
const blobs = new Map<string, Uint8Array>();
const fakeStore: BlobStore = {
  async put(k, b) { blobs.set(k, b); },
  async get(k) { return blobs.get(k) ?? null; },
  async delete(k) { blobs.delete(k); },
};
const ids: Record<string, string> = {};
let n = 0;
const iso = () => o.now.toISOString();
const uniq = (p: string) => `${p}-${++n}`;

interface Person { tag: string; first: string; last: string; email: string; phone: string; mobile: string; e164: string; needles: string[] }
const person = (tag: string, first: string, last: string, line: string): Person => {
  const email = `${first}.${last}@example.test`.toLowerCase();
  const phone = `(415) 555-${line}`;
  const mobileLine = String(Number(line) + 1).padStart(4, '0');
  const mobile = `+1415555${mobileLine}`;
  return { tag, first, last, email, phone, mobile, e164: mobile, needles: [first, last, email, `415555${line}`, `555-${line}`, `415555${mobileLine}`] };
};
const A = person('a', 'Quillon', 'Zebedee', '0142');
const B = person('b', 'Ottoline', 'Vantablack', '0172');
const C = person('c', 'Peregrine', 'Halloran', '0182');

/** The 34-character Twilio message SID shape. */
const sid = () => `SM${(++n).toString(16).padStart(32, '0')}`;

/** Seeds one person across every Phase 0 to 4 table that can hold them; returns the contact id. */
async function seed(p: Person): Promise<string> {
  // CRM relations (0111): someone referred the person, and the person referred someone (below).
  const referrer = await create(o, 'Contact', { FirstName: 'Referrer', LastName: uniq('Kestrel') }, SYS);
  ids[`${p.tag}.referrer`] = referrer.Id as string;
  const c = await create(o, 'Contact', {
    ReferredByContactId: referrer.Id,
    FirstName: p.first, LastName: p.last, Email: p.email, Phone: p.phone, MobilePhone: p.mobile, Title: `Head of ${p.last} Labs`,
    Description: `Met ${p.first} at the expo`, LinkedInUrl: `https://www.linkedin.com/in/${p.first.toLowerCase()}`, FirstTouch: { landing: `/?who=${p.email}` },
  }, SYS);
  const cid = c.Id as string;
  // Phase 5 bookkeeping: the latest touch carrying click ids and UTM values (written directly, as src/marketing/clicks.ts does).
  await w.handle.db.execute(sql`update "contact" set "latest_touch" = ${JSON.stringify({ at: iso(), utm: { utm_content: p.email }, clickIds: { gclid: `Cj0KCQiA${p.last}x`, capturedAt: iso() } })}::jsonb where "id" = ${cid}`);
  const acc = await create(o, 'Account', { Name: uniq('Acme Robotics'), ReferredByContactId: cid, Phone: p.phone }, SYS);
  const [stage] = await rows<{ id: string; pipeline_id: string }>(w.handle.db, sql`select "id", "pipeline_id" from "pipeline_stage" where not "is_deleted" order by "sort_order" limit 1`);
  const deal = await create(o, 'Deal', {
    Name: `${p.last} rollout`, PrimaryContactId: cid, AccountId: acc.Id, Amount: 500000, Description: `${p.first} wants it by March`,
    PipelineId: stage!.pipeline_id, StageId: stage!.id,
  }, SYS);
  await create(o, 'DealContact', { Name: uniq('dc'), DealId: deal.Id, ContactId: cid, Role: 'Champion' }, SYS);
  ids[`${p.tag}.deal`] = deal.Id as string;
  // A company relationship whose name and notes hold the person, and a contact the person referred.
  const advised = await create(o, 'Account', { Name: uniq('Brightwater Advisory') }, SYS);
  const rel = await create(o, 'AccountContactRelation', {
    Name: `${p.first} ${p.last} · Brightwater`, AccountId: advised.Id, ContactId: cid, Role: 'Advisor', IsActive: true,
    Notes: `${p.first} ${p.last} advises the board; reach them on ${p.phone} or ${p.email}`,
  }, SYS);
  ids[`${p.tag}.relation`] = rel.Id as string;
  ids[`${p.tag}.referred`] = (await create(o, 'Contact', { FirstName: 'Referred', LastName: uniq('Osprey'), ReferredByContactId: cid }, SYS)).Id as string;

  // A synced mailbox email, a synced calendar event, and the booking's own activity (linked only through the Booking).
  const mail = await create(o, 'Activity', {
    Name: `Re: proposal for ${p.first}`, Type: 'Email', Source: 'Mailbox', Direction: 'Inbound', FromAddress: p.email,
    Participants: [{ email: p.email, name: `${p.first} ${p.last}` }], Body: `Hi, ${p.first} here. Call me on ${p.phone}.`, Snippet: `Hi, ${p.first} here`,
    ExternalId: uniq('gm'), ExternalThreadId: uniq('th'), ExternalMessageId: `<${uniq('m')}@mail.example.test>`,
  }, SYS);
  const cal = await create(o, 'Activity', {
    Name: `Call with ${p.first} ${p.last}`, Type: 'Meeting', Source: 'Mailbox', StartAt: iso(), EndAt: iso(),
    Participants: [{ email: p.email }], ExternalId: uniq('cal'),
  }, SYS);
  for (const a of [mail, cal]) await create(o, 'ActivityLink', { Name: uniq('al'), ActivityId: a.Id, TargetType: 'Contact', TargetId: cid }, SYS);
  const bookingActivity = await create(o, 'Activity', { Name: `Booking: ${p.first} ${p.last}`, Type: 'Meeting', Source: 'Manual' }, SYS);
  await ledger.append(o, 'Booking', [{
    BookingPageId: `bkp_${p.tag}`, OwnerId: o.actor.userId, ContactId: cid, Source: 'Page', Status: 'Confirmed', StartAt: iso(), EndAt: iso(), TimeZone: 'America/Chicago',
    Answers: { name: `${p.first} ${p.last}`, phone: p.phone }, ActivityId: bookingActivity.Id, DedupeKey: uniq('bk'),
  }]);

  // Sends: an email blocked with the address in its detail; a text whose rendered body holds the name. No Send column
  // stores a subject snapshot in Phases 0 to 4; the synced email's subject (the Activity Name above) holds the name.
  const [sendId] = await ledger.append(o, 'Send', [
    { ContactId: cid, ToAddress: p.email, Origin: 'Operational', Class: 'Operational', Channel: 'Ses', Status: 'Blocked', BlockReason: 'suppressed_manual', BlockDetail: `${p.email} is suppressed`, DedupeKey: uniq('ops') },
    { ContactId: cid, Medium: 'Text', ToPhone: p.e164, FromPhone: '+14155550100', Origin: 'Confirmation', Class: 'Operational', Channel: 'Twilio', Status: 'Sent', TextBody: `Hi ${p.first}, reply YES to confirm.`, DedupeKey: `confirm:${p.e164}:${iso()}` },
  ]);
  await ledger.append(o, 'MessageEvent', [{ SendId: sendId, ContactId: cid, Type: 'Bounced', Source: 'Ses', ProviderEventId: uniq('pe'), OccurredAt: iso(), Detail: { diagnostic: `550 ${p.email} unknown` } }]);

  // The legal record, kept: consent and suppression rows.
  await ledger.append(o, 'ConsentEvent', [{ ContactId: cid, EmailAddress: p.email, Action: 'OptIn', Source: 'Form', Wording: 'Send me the newsletter', ActorId: o.actor.userId, OccurredAt: iso() }]);
  await ledger.append(o, 'Suppression', [{ EmailAddress: p.email, Reason: 'Manual', Note: `Requested by ${p.first} ${p.last} on the phone` }]);
  await ledger.append(o, 'TextConsentEvent', [{ Phone: p.e164, ContactId: cid, Action: 'OptIn', Source: 'Form', Wording: 'Yes to texts', Evidence: `Paper form signed by ${p.first}`, ActorId: o.actor.userId, OccurredAt: iso() }]);
  await ledger.append(o, 'NumberSuppression', [{ Phone: p.e164, Reason: 'Stop', Note: `${p.first} said stop` }]);

  // Memberships, web data stitched to the contact, scores, journeys, texts.
  await ledger.append(o, 'ListMember', [{ ListId: 'lst_x', ContactId: cid, AddedAt: iso() }]);
  await ledger.append(o, 'SegmentMember', [{ SegmentId: 'seg_x', ContactId: cid, EnteredAt: iso() }]);
  await ledger.append(o, 'Enrollment', [{ SequenceId: 'seq_x', ContactId: cid, Kind: 'Marketing', Status: 'Active', StepNumber: 1, EnrolledAt: iso() }]);
  await ledger.append(o, 'CampaignMember', [{ CampaignId: 'cmp_x', ContactId: cid, Status: 'Sent' }]);
  const vid = `vis-${p.tag}-${n}`;
  await ledger.append(o, 'Visitor', [{ VisitorId: vid, ContactId: cid, FirstSeenAt: iso(), FirstTouch: { referrer: `https://ref.example.test/?u=${p.email}` } }]);
  await ledger.append(o, 'WebSession', [{ SessionId: uniq('ses'), VisitorId: vid, StartedAt: iso(), LastAt: iso(), UserAgent: 'Mozilla/5.0', LandingPath: `/?email=${p.email}` }]);
  await ledger.append(o, 'WebEvent', [
    { VisitorId: vid, ContactId: cid, Type: 'PageView', Name: 'page', Url: `https://company.example.test/?email=${p.email}`, Source: 'Script', EventKey: uniq('ev'), OccurredAt: iso(), ReceivedAt: iso() },
    { VisitorId: vid, Type: 'Custom', Name: 'chat', Properties: { name: p.first }, Source: 'Api', EventKey: uniq('ev'), OccurredAt: iso(), ReceivedAt: iso() },
  ]);
  await ledger.append(o, 'FormSubmission', [{ FormId: 'frm_x', ContactId: cid, VisitorId: vid, Values: { email: p.email, name: `${p.first} ${p.last}`, phone: p.phone }, Channel: 'Hosted', Status: 'Accepted', SubmittedAt: iso(), DedupeKey: uniq('fs') }]);
  await ledger.append(o, 'ScoreEvent', [{ ContactId: cid, ModelId: 'scm_x', Dimension: 'Engagement', Kind: 'Rule', Points: 5, Reason: `Opened ${p.first}'s email`, OccurredAt: iso() }]);
  await ledger.append(o, 'ContactScore', [{ ContactId: cid, ModelId: 'scm_x', Fit: 1, Engagement: 5, UpdatedAt: iso() }]);
  await ledger.append(o, 'AutomationSignal', [{ Kind: 'record.changed', SubjectType: 'Contact', SubjectId: cid, ContactId: cid, Payload: { email: p.email }, Status: 'Matched', OccurredAt: iso(), DedupeKey: uniq('sig') }]);
  const [runId] = await ledger.append(o, 'AutomationRun', [{ AutomationId: 'aut_x', SubjectType: 'Contact', SubjectId: cid, ContactId: cid, Status: 'Active', EntryNumber: 1, EnteredAt: iso() }]);
  await ledger.append(o, 'AutomationStepLog', [{ RunId: runId, AutomationId: 'aut_x', StepId: 's1', VersionNumber: 1, Outcome: 'Done', Detail: `Sent to ${p.email}`, OccurredAt: iso(), StepKey: uniq('sk') }]);
  await ledger.append(o, 'InboundText', [{ FromPhone: p.e164, ToPhone: '+14155550100', ContactId: cid, Body: `Hi this is ${p.first} ${p.last} 👋`, Keyword: 'None', Status: 'New', ProviderMessageId: sid(), ReceivedAt: iso() }]);

  // Collaboration on the contact.
  await create(o, 'Comment', { Name: uniq('cm'), TargetType: 'Contact', TargetId: cid, Body: `${p.first} prefers mornings` }, SYS);
  await create(o, 'Notification', { Name: uniq('nt'), UserId: o.actor.userId, Kind: 'System', Title: `New text from ${p.first} ${p.last}`, TargetType: 'Contact', TargetId: cid }, SYS);
  await addAttachment(o, { targetType: 'Contact', targetId: cid, fileName: 'notes.txt', contentType: 'text/plain', bytes: new TextEncoder().encode(`${p.first} notes`) });
  return cid;
}

/** Every (table.column) of type text or json holding any needle, case-insensitively. */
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
const auditCount = async () => Number((await rows<{ n: string }>(w.handle.db, sql`select count(*) as n from "audit_event"`))[0]!.n);
/** Runs the job queue until the request is Done (or a safety cap); returns how many erase job runs happened. */
async function drain(id: string): Promise<number> {
  for (let i = 0; i < 400; i++) {
    await tick(w.handle.db, { now: o.now, limit: 50, budgetMs: 600_000 });
    const r = await requestRow(id);
    if (r.status === 'Done' || r.status === 'Failed') break;
  }
  const [j] = await rows<{ n: string }>(w.handle.db, sql`select count(*) as n from "job" where "kind" = 'p6.erase' and "payload"->>'requestId' = ${id}`);
  return Number(j!.n);
}

/** The kept legal record may still hold the identifiers; nothing else may, the audit log included (R10). */
const KEPT = ['consent_event.email_address', 'suppression.email_address', 'text_consent_event.phone', 'number_suppression.phone'];
const MARK = '[redacted]';
interface AuditRow { id: string; action: string; object_type: string; record_id: string; record_name: string | null; before: Record<string, unknown> | null; after: Record<string, unknown> | null; actor_user_id: string | null; event_date: unknown }
const auditOf = (recordIds: string[]) => rows<AuditRow>(w.handle.db, sql`select "id", "action", "object_type", "record_id", "record_name", "before", "after", "actor_user_id", "event_date"
  from "audit_event" where "record_id" in (select jsonb_array_elements_text(${JSON.stringify(recordIds)}::jsonb)) order by "id"`);
const allAudit = () => rows<AuditRow>(w.handle.db, sql`select "id", "action", "object_type", "record_id", "record_name", "before", "after", "actor_user_id", "event_date" from "audit_event" order by "id"`);

beforeAll(async () => {
  w = await world();
  o = w.owner;
  setBlobStore(fakeStore);
  ids.domain = (await create(o, 'SendingDomain', { Name: 'mail.company.example.test', Purpose: 'Sending', Status: 'Verified', IsDefault: true }, SYS)).Id as string;
  ids.opsEmail = (await create(o, 'Email', { Name: 'Invoice ready', Kind: 'Plain', Class: 'Operational' }, SYS)).Id as string;
  ids.a = await seed(A);
  ids.b = await seed(B);
}, 120_000);
afterAll(() => { setBlobStore(null); });

describe('drift: every object that can hold a person has a handler', () => {
  it('lists the person-field objects of Phases 0 to 4 and handles each one', () => {
    const names = personFieldObjects();
    for (const x of ['Contact', 'Activity', 'Send', 'MessageEvent', 'ConsentEvent', 'Suppression', 'TextConsentEvent', 'NumberSuppression', 'InboundText',
      'FormSubmission', 'Visitor', 'WebEvent', 'Booking', 'ScoreEvent', 'Enrollment', 'ListMember', 'SegmentMember', 'AutomationRun', 'User', 'Deal', 'DealContact', 'PortalAccess', 'AccountContactRelation']) {
      expect(names, x).toContain(x);
    }
    expect(names).not.toContain('Project');
    const handled = new Set(PERSON_HANDLERS.map((h) => h.object));
    expect(names.filter((x) => !handled.has(x))).toEqual([]);
    expect(PERSON_HANDLERS.length).toBe(handled.size);
    for (const h of PERSON_HANDLERS) if (h.mode === 'keep' || h.mode === 'none') expect(h.reason, h.object).toBeTruthy();
    const mode = (x: string) => PERSON_HANDLERS.find((h) => h.object === x)?.mode;
    for (const x of ['ConsentEvent', 'TextConsentEvent', 'Suppression', 'NumberSuppression']) expect(mode(x), x).toBe('keep');
    expect(mode('Contact')).toBe('anonymise');
    expect(mode('Send')).toBe('anonymise');
    expect(PERSON_HANDLERS.at(-1)!.object).toBe('Contact');
    expect(mode('AccountContactRelation')).toBe('delete');
    // R13: without its handler, PortalAccess would be reported.
    const withoutPortal = new Set([...handled].filter((x) => x !== 'PortalAccess'));
    expect(names.filter((x) => !withoutPortal.has(x))).toEqual(['PortalAccess']);
    expect(mode('PortalAccess')).toBe('delete');
  });

  it('a new object with a ContactId, an email, a phone or a person name is caught', () => {
    const fakes = [
      defineObject({ ledger: true, read: null, write: null, group: 'Marketing', name: 'AdTouch', prefix: 'tpx', label: 'T', plural: 'Ts', fields: { ContactId: f.id() } }),
      defineObject({ read: null, write: null, group: 'Marketing', name: 'LeadGenLead', prefix: 'lgx', label: 'L', plural: 'Ls', fields: { WorkEmail: f.email() } }),
      defineObject({ read: null, write: null, group: 'Marketing', name: 'AdAudience', prefix: 'aax', label: 'A', plural: 'As', fields: { FullName: f.text() } }),
    ];
    OBJECT_LIST.push(...fakes);
    try {
      const names = personFieldObjects();
      for (const x of fakes) expect(names).toContain(x.name);
      const handled = new Set(PERSON_HANDLERS.map((h) => h.object));
      expect(names.filter((x) => !handled.has(x))).toEqual(['AdTouch', 'LeadGenLead', 'AdAudience']);
    } finally {
      OBJECT_LIST.splice(OBJECT_LIST.length - fakes.length, fakes.length);
    }
  });
});

describe('requests, permissions and the MCP door', () => {
  it('opening needs privacy.manage; confirming needs privacy.confirm', async () => {
    const { user, ctx: lead } = await addUser(w, 'Lena', 'Delivery lead');
    expect(await code(openRequest(lead, { kind: 'Erase', contactId: ids.b! }))).toBe('PERMISSION_DENIED');
    await grantPermission(o, { user: user.Id as string, permission: 'privacy.manage' });
    const manager = await w.as('lena@example.test');
    const r = await openRequest(manager, { kind: 'Erase', contactId: ids.b! });
    expect(r.preview.Contact).toBe(1);
    expect(await code(confirmErase(manager, r.id))).toBe('PERMISSION_DENIED');
    expect((await requestRow(r.id)).status).toBe('Pending');
    await cancelRequest(manager, r.id);
    expect((await requestRow(r.id)).status).toBe('Cancelled');
    expect(await code(confirmErase(o, r.id))).not.toBe('OK');
    expect(await code(openRequest(o, { kind: 'Erase', contactId: 'con_missing' }))).toBe('NOT_FOUND');
  });

  it('MCP can open and read a request, never confirm one', async () => {
    const mcp = await w.as('owner@example.test', 'MCP');
    expect(P6_TOOLS.map((t) => t.name).sort()).toEqual(['get_data_request', 'open_data_request']);
    expect(P6_TOOLS.find((t) => t.name === 'open_data_request')!.kind).toBe('write');
    expect(P6_TOOLS.find((t) => t.name === 'get_data_request')!.kind).toBe('read');
    expect(TOOLS.some((t) => /confirm.*(erase|data)|erase/.test(t.name))).toBe(false);
    const opened = (await runTool(mcp, P6_TOOLS.find((t) => t.name === 'open_data_request')!, { kind: 'Erase', contactId: ids.b }) as { result: { id: string; preview: Record<string, number> } }).result;
    expect(opened.preview.Contact).toBe(1);
    const read = await runTool(mcp, P6_TOOLS.find((t) => t.name === 'get_data_request')!, { id: opened.id }) as Record<string, unknown>;
    expect(read).toMatchObject({ id: opened.id, kind: 'Erase', status: 'Pending' });
    expect(JSON.stringify(read)).not.toMatch(/ottoline|vantablack|example\.test|0172/i);
    expect(await code(confirmErase(mcp, opened.id))).toBe('PERMISSION_DENIED');
    expect((await requestRow(opened.id)).status).toBe('Pending');
    await cancelRequest(o, opened.id);
  });
});

describe('export', () => {
  let exportId = '';
  it('holds every handler\'s rows for this contact and nothing of another contact', async () => {
    const r = await openRequest(o, { kind: 'Export', contactId: ids.a! });
    exportId = r.id;
    const { attachmentId } = await runExport(o, r.id);
    const req = await requestRow(r.id);
    expect(req.status).toBe('Done');
    expect(req.export_attachment_id).toBe(attachmentId);
    expect(new Date(req.expires_at as string).getTime()).toBe(o.now.getTime() + 7 * 864e5);
    const file = await readExport(o, r.id);
    const doc = JSON.parse(new TextDecoder().decode(file.bytes)) as { objects: Record<string, Row[]> };
    const text = JSON.stringify(doc);
    expect(text).toContain(A.email);
    expect(text).not.toMatch(/ottoline|vantablack/i);
    expect(text).not.toContain(ids.b!);
    for (const x of ['Contact', 'Activity', 'Send', 'MessageEvent', 'ConsentEvent', 'Suppression', 'TextConsentEvent', 'NumberSuppression', 'ListMember', 'SegmentMember',
      'Enrollment', 'CampaignMember', 'Visitor', 'WebSession', 'WebEvent', 'FormSubmission', 'ScoreEvent', 'ContactScore', 'Booking', 'AutomationSignal', 'AutomationRun',
      'AutomationStepLog', 'InboundText', 'Comment', 'Notification', 'Attachment', 'DealContact', 'AccountContactRelation']) {
      expect(doc.objects[x]?.length ?? 0, x).toBeGreaterThan(0);
    }
    expect(JSON.stringify(doc.objects.Contact![0]!.LatestTouch)).toContain(A.email);
    expect(doc.objects.Activity).toHaveLength(3);
    expect(doc.objects.WebEvent).toHaveLength(2);
    expect(doc.objects.AccountContactRelation).toHaveLength(1);
    expect(doc.objects.AccountContactRelation![0]).toMatchObject({ Id: ids['a.relation'], ContactId: ids.a, Role: 'Advisor' });
    expect(String(doc.objects.AccountContactRelation![0]!.Notes)).toContain(A.first);
    expect(doc.objects.Contact![0]).toMatchObject({ ReferredByContactId: ids['a.referrer'] });
  });

  it('is readable only through privacy.manage, and expires after 7 days', async () => {
    const { ctx: crm } = await addUser(w, 'Cass', 'Owner');
    const req = await requestRow(exportId);
    expect(await code(readAttachment(crm, req.export_attachment_id as string))).toBe('NOT_FOUND');
    const { ctx: lead } = await addUser(w, 'Dana', 'Delivery lead');
    expect(await code(readExport(lead, exportId))).toBe('PERMISSION_DENIED');
    expect(await code(readExport({ ...o, now: new Date(o.now.getTime() + 8 * 864e5) }, exportId))).not.toBe('OK');
    expect(await code(get(o, 'Attachment', req.export_attachment_id as string))).toBe('NOT_FOUND');
  });
});

describe('erase', () => {
  let rid = '';
  let auditBefore = 0;
  let runs = 0;
  let auditSnapshot: AuditRow[] = [];
  let countsEvent: Row | undefined;
  let blobKeys: string[] = [];

  it('previews counts, then confirms on a screen and runs as a job', async () => {
    expect(await traces(A.needles)).toEqual(expect.arrayContaining(['activity.body', 'send.text_body', 'web_event.url', 'booking.answers', 'contact.email', 'inbound_text.body',
      'audit_event.after', 'audit_event.record_name']));
    auditSnapshot = await auditOf([ids.a!, ids['a.deal']!]);
    blobKeys = (await rows<{ k: string }>(w.handle.db, sql`select "storage_key" as k from "attachment" where "target_type" = 'Contact' and "target_id" = ${ids.a!}`)).map((x) => x.k);
    expect(blobKeys.length).toBe(1);
    expect(blobs.has(blobKeys[0]!)).toBe(true);
    expect(auditSnapshot.length).toBeGreaterThan(1);
    const opened = await openRequest(o, { kind: 'Erase', contactId: ids.a! });
    rid = opened.id;
    expect(opened.preview).toMatchObject({ AccountContactRelation: 1, ListMember: 1, CampaignMember: 1, Contact: 1, Activity: 3, Booking: 1, WebEvent: 2, WebSession: 1, Visitor: 1, InboundText: 1, Send: 2, ConsentEvent: 1, Suppression: 1 });
    expect(JSON.stringify(opened.preview)).not.toMatch(/quillon|zebedee|example\.test/i);
    expect((await confirmErase(o, rid)).status).toBe('Confirmed');
    expect(await code(confirmErase(o, rid))).not.toBe('OK');
    auditBefore = await auditCount();
    runs = await drain(rid);
    const req = await requestRow(rid);
    expect(req.status).toBe('Done');
    expect(req.contact_id).toBeNull();
    expect(req.subject_hash).toMatch(/^[0-9a-f]{32}$/);
    expect(req.counts).toMatchObject({ Contact: 1, Activity: 3, WebEvent: 2, Send: 2, ConsentEvent: 1, TextConsentEvent: 1 });
    expect(runs).toBeGreaterThan(1);
  });

  it('leaves no email, phone or name anywhere except the kept rows (column scan)', async () => {
    const hits = await traces(A.needles);
    expect(hits.sort()).toEqual([...KEPT].sort());
    // The kept rows are the legal record: identifier, action, source, wording, time; the links to the person are gone.
    const [ce] = await rows<Row>(w.handle.db, sql`select * from "consent_event" where "email_address" = ${A.email}`);
    expect(ce).toMatchObject({ contact_id: null, actor_id: null, action: 'OptIn', wording: 'Send me the newsletter' });
    const [tc] = await rows<Row>(w.handle.db, sql`select * from "text_consent_event" where "phone" = ${A.e164}`);
    expect(tc).toMatchObject({ contact_id: null, evidence: null, actor_id: null, wording: 'Yes to texts' });
    const [sup] = await rows<Row>(w.handle.db, sql`select * from "suppression" where "email_address" = ${A.email}`);
    expect(sup).toMatchObject({ reason: 'Manual', note: null, lifted_at: null });
    // The person's attachment is gone from the store as well as the table (R12).
    for (const k of blobKeys) expect(blobs.has(k), k).toBe(false);
    // The export made before the erase is gone with it.
    expect([...blobs.values()].some((b) => new TextDecoder().decode(b).includes(A.email))).toBe(false);
  });

  it('anonymises the contact in place so deals keep their numbers', async () => {
    const [c] = await rows<Row>(w.handle.db, sql`select * from "contact" where "id" = ${ids.a!}`);
    expect(c).toMatchObject({ name: 'Deleted person', last_name: 'Deleted person', email: null, phone: null, mobile_phone: null, text_number: null, description: null,
      first_touch: null, latest_touch: null });
    const [d] = await rows<Row>(w.handle.db, sql`select * from "deal" where "id" = ${ids['a.deal']!}`);
    expect(d).toMatchObject({ primary_contact_id: ids.a, amount: expect.anything() });
    expect(Number(d!.amount)).toBe(500000);
    const [sends] = await rows<{ n: string }>(w.handle.db, sql`select count(*) as n from "send" where "contact_id" = ${ids.a!}`);
    expect(Number(sends!.n)).toBe(2);
  });

  it('deletes the company relationships and memberships, clears who referred them, and keeps referrals to the anonymised row', async () => {
    expect(await rows(w.handle.db, sql`select 1 from "account_contact_relation" where "contact_id" = ${ids.a!} or "id" = ${ids['a.relation']!}`)).toHaveLength(0);
    expect(await rows(w.handle.db, sql`select 1 from "list_member" where "contact_id" = ${ids.a!}`)).toHaveLength(0);
    expect(await rows(w.handle.db, sql`select 1 from "campaign_member" where "contact_id" = ${ids.a!}`)).toHaveLength(0);
    const [c] = await rows<Row>(w.handle.db, sql`select * from "contact" where "id" = ${ids.a!}`);
    expect(c).toMatchObject({ name: 'Deleted person', referred_by_contact_id: null });
    // The contact the person referred still points at the (anonymised) row; so does the account they referred.
    const [r] = await rows<Row>(w.handle.db, sql`select * from "contact" where "id" = ${ids['a.referred']!}`);
    expect(r).toMatchObject({ referred_by_contact_id: ids.a });
    expect(await rows(w.handle.db, sql`select 1 from "account" where "referred_by_contact_id" = ${ids.a!}`)).toHaveLength(1);
    // The person who referred them is untouched.
    expect(await rows(w.handle.db, sql`select 1 from "contact" where "id" = ${ids['a.referrer']!} and "first_name" = 'Referrer'`)).toHaveLength(1);
    // B's rows are untouched.
    expect(await rows(w.handle.db, sql`select 1 from "account_contact_relation" where "contact_id" = ${ids.b!}`)).toHaveLength(1);
    const [b] = await rows<Row>(w.handle.db, sql`select "referred_by_contact_id" from "contact" where "id" = ${ids.b!}`);
    expect(b!.referred_by_contact_id).toBe(ids['b.referrer']);
  });

  it('kept rows still suppress: a send to that address and that number is blocked', async () => {
    const [d] = await evaluate(o, [{ source: { operational: true, emailId: ids.opsEmail!, recordType: 'Invoice', recordId: 'inv_1' }, contactId: ids.a!, address: A.email, channel: 'Ses', now: o.now }]);
    expect(d!.outcome).toBe('block');
    expect(d!.outcome === 'block' && d!.reason).toBe('suppressed_manual');
    expect(Object.keys(await liveNumberSuppressions(o, [A.e164]))).toEqual([A.e164]);
    // A live suppression already existed for each, so the erase added none (R11).
    const [ns] = await rows<{ n: string }>(w.handle.db, sql`select count(*) as n from "suppression" where lower("email_address") = ${A.email} and "lifted_at" is null`);
    expect(Number(ns!.n)).toBe(1);
    expect((await liveNumberSuppressions(o, [A.e164]))[A.e164]).toEqual(['Stop']);
  });

  it('writes one audit event, carrying counts only', async () => {
    expect(await auditCount()).toBe(auditBefore + 1);
    const [ev] = await rows<Row>(w.handle.db, sql`select * from "audit_event" where "record_id" = ${rid} and "after"->>'Status' = 'Done'`);
    expect(await rows(w.handle.db, sql`select 1 from "audit_event" where "record_id" = ${rid} and "after"->>'Status' = 'Done'`)).toHaveLength(1);
    expect(ev).toMatchObject({ object_type: 'DeletionRequest', record_id: rid });
    const text = JSON.stringify(ev);
    for (const x of A.needles) expect(text.toLowerCase()).not.toContain(x.toLowerCase());
    expect(text).not.toContain(ids.a!);
    const after = ev!.after as Record<string, unknown>;
    expect(after.Counts).toMatchObject({ Contact: 1 });
    const all = await rows<Row>(w.handle.db, sql`select * from "audit_event" where "object_type" = 'DeletionRequest'`);
    for (const e of all) for (const x of A.needles) expect(JSON.stringify(e).toLowerCase()).not.toContain(x.toLowerCase());
    // Written after the redaction and never redacted itself.
    expect(ev!.record_name).toBe('Erase request');
    expect(text).not.toContain(MARK);
    countsEvent = ev;
  });

  it('redacts the person\'s audit rows in place, keeping every field name, action, actor and time (R10)', async () => {
    const now = await auditOf([ids.a!, ids['a.deal']!]);
    expect(now.map((r) => r.id)).toEqual(auditSnapshot.map((r) => r.id));
    for (const [i, r] of now.entries()) {
      const was = auditSnapshot[i]!;
      for (const k of ['action', 'object_type', 'record_id', 'actor_user_id', 'event_date'] as const) expect(r[k], k).toEqual(was[k]);
      expect(Object.keys(r.before ?? {}).sort()).toEqual(Object.keys(was.before ?? {}).sort());
      expect(Object.keys(r.after ?? {}).sort()).toEqual(Object.keys(was.after ?? {}).sort());
      for (const x of A.needles) expect(JSON.stringify(r).toLowerCase()).not.toContain(x.toLowerCase());
    }
    const created = now.find((r) => r.object_type === 'Contact' && r.action === 'Create')!;
    expect(created.record_name).toBe(MARK);
    expect(created.after).toMatchObject({ FirstName: MARK, LastName: MARK, Email: MARK, Phone: MARK, MobilePhone: MARK, Title: MARK, Description: MARK, LinkedInUrl: MARK, LifecycleStage: 'Lead' });
    const deal = now.find((r) => r.object_type === 'Deal' && r.action === 'Create')!;
    expect(deal.record_name).toBe(MARK);
    expect(deal.after).toMatchObject({ Description: MARK, PrimaryContactId: ids.a });
    expect(Number(deal.after!.Amount)).toBe(500000);
  });

  it('leaves another person untouched', async () => {
    const [c] = await rows<Row>(w.handle.db, sql`select * from "contact" where "id" = ${ids.b!}`);
    expect(c).toMatchObject({ email: B.email, first_name: B.first });
    for (const t of ['web_event', 'send', 'booking', 'inbound_text', 'form_submission', 'score_event']) {
      const [r] = await rows<{ n: string }>(w.handle.db, sql`select count(*) as n from ${sql.raw(`"${t}"`)} where ${sql.raw('"contact_id"')} = ${ids.b!}`);
      expect(Number(r!.n), t).toBeGreaterThan(0);
    }
    expect((await traces(B.needles)).length).toBeGreaterThan(10);
  });

  it('a second run is a no-op', async () => {
    const before = await requestRow(rid);
    const audits = await auditCount();
    const auditRows = await allAudit();
    await enqueue(o, 'p6.erase', { requestId: rid });
    await tick(w.handle.db, { now: o.now, limit: 50 });
    const after = await requestRow(rid);
    expect(after.counts).toEqual(before.counts);
    expect(after.status).toBe('Done');
    expect(await auditCount()).toBe(audits);
    const again = await openRequest(o, { kind: 'Erase', contactId: ids.a! });
    expect(Object.values(again.preview).reduce((s, v) => s + v, 0)).toBe(0);
    await confirmErase(o, again.id);
    await drain(again.id);
    expect(Object.values((await requestRow(again.id)).counts as Record<string, number>).reduce((s, v) => s + v, 0)).toBe(0);
    expect((await traces(A.needles)).sort()).toEqual([...KEPT].sort());
    // No audit row that existed before the second erase changed; the counts-only event of the first is as it was.
    const ids0 = new Set(auditRows.map((r) => r.id));
    expect((await allAudit()).filter((r) => ids0.has(r.id))).toEqual(auditRows);
    const [ev] = await rows<Row>(w.handle.db, sql`select * from "audit_event" where "id" = ${countsEvent!.id as string}`);
    expect(ev).toEqual(countsEvent);
  });
});

describe('audit redaction scope', () => {
  it('leaves the audit rows of an unrelated contact with a similar name and number untouched', async () => {
    const D = person('d', 'Marigold', 'Fennimore', '0192');
    const dId = (await create(o, 'Contact', { FirstName: D.first, LastName: D.last, Email: D.email, Phone: D.phone }, SYS)).Id as string;
    const dAct = await create(o, 'Activity', { Name: `Call with ${D.first} ${D.last}`, Type: 'Call', Source: 'Manual', Body: `Rang ${D.phone}` }, SYS);
    await create(o, 'ActivityLink', { Name: uniq('al'), ActivityId: dAct.Id, TargetType: 'Contact', TargetId: dId }, SYS);
    // Same first name, a near-identical surname, address and number: a different person.
    const eId = (await create(o, 'Contact', { FirstName: D.first, LastName: 'Fennimore-Price', Email: 'marigold.f@example.org', Phone: '(415) 555-0193' }, SYS)).Id as string;
    const eAct = await create(o, 'Activity', { Name: `Call with ${D.first} Fennimore-Price`, Type: 'Call', Source: 'Manual', Body: `Mentioned ${D.first} ${D.last} once` }, SYS);
    await create(o, 'ActivityLink', { Name: uniq('al'), ActivityId: eAct.Id, TargetType: 'Contact', TargetId: eId }, SYS);
    await update(o, 'Contact', eId, { Title: `Friend of ${D.first}` }, SYS);
    const eBefore = await auditOf([eId, eAct.Id as string]);
    const dBefore = await auditOf([dId, dAct.Id as string]);
    expect(eBefore.length).toBeGreaterThanOrEqual(3);

    const r = await openRequest(o, { kind: 'Erase', contactId: dId });
    await confirmErase(o, r.id);
    await drain(r.id);
    expect((await requestRow(r.id)).status).toBe('Done');

    expect(await auditOf([eId, eAct.Id as string])).toEqual(eBefore);
    const dAfter = await auditOf([dId, dAct.Id as string]);
    expect(dAfter.map((x) => x.id)).toEqual(dBefore.map((x) => x.id));
    for (const [i, x] of dAfter.entries()) {
      expect(Object.keys(x.after ?? {}).sort()).toEqual(Object.keys(dBefore[i]!.after ?? {}).sort());
      expect(JSON.stringify(x)).not.toMatch(/marigold|fennimore|0192/i);
    }
    const act = dAfter.find((x) => x.record_id === dAct.Id)!;
    expect(act.record_name).toBe(MARK);
    expect(act.after).toMatchObject({ Body: MARK, Type: 'Call', Source: 'Manual' });
  });
});

describe('rulings R11 to R14', () => {
  it('R11: the erased email and number stay suppressed (reason Erased, no note), so a new contact with them is blocked', async () => {
    const G = person('g', 'Wenceslas', 'Ostrowski', '0212');
    const gId = (await create(o, 'Contact', { FirstName: G.first, LastName: G.last, Email: G.email, MobilePhone: G.mobile }, SYS)).Id as string;
    const r = await openRequest(o, { kind: 'Erase', contactId: gId });
    await confirmErase(o, r.id);
    await drain(r.id);
    expect((await requestRow(r.id)).status).toBe('Done');
    const sup = await rows<Row>(w.handle.db, sql`select * from "suppression" where lower("email_address") = ${G.email} and "lifted_at" is null`);
    expect(sup).toHaveLength(1);
    expect(sup[0]).toMatchObject({ reason: 'Erased', note: null });
    const num = await rows<Row>(w.handle.db, sql`select * from "number_suppression" where "phone" = ${G.e164} and "lifted_at" is null`);
    expect(num).toHaveLength(1);
    expect(num[0]).toMatchObject({ reason: 'Erased', note: null });

    const again = (await create(o, 'Contact', { FirstName: 'New', LastName: 'Person', Email: G.email, MobilePhone: G.mobile }, SYS)).Id as string;
    const [d] = await evaluate(o, [{ source: { operational: true, emailId: ids.opsEmail!, recordType: 'Invoice', recordId: 'inv_2' }, contactId: again, address: G.email, channel: 'Ses', now: o.now }]);
    expect(d!.outcome).toBe('block');
    expect((await liveNumberSuppressions(o, [G.e164]))[G.e164]).toEqual(['Erased']);
  });

  it('R13: an erased contact loses portal access, and the portal no longer recognises their email', async () => {
    const H = person('h', 'Isadora', 'Quennell', '0222');
    const acc = await create(o, 'Account', { Name: uniq('Quennell Holdings') }, SYS);
    const hId = (await create(o, 'Contact', { AccountId: acc.Id, FirstName: H.first, LastName: H.last, Email: H.email }, SYS)).Id as string;
    const made = await createContract(o, { account: acc.Name as string, name: uniq('Quennell engagement'), projectName: uniq('Quennell rollout'), startDate: '2026-11-01', endDate: '2026-12-31',
      lines: [{ name: 'Workshops', unit: 'Session', quantity: 3, unitPrice: 1000, revenueSchedule: 'As delivered' }] });
    await grantPortalAccess(o, { contact: hId, project: made.project.Id as string });
    expect(await portalIdentity(w.handle.db, { verifiedEmails: [H.email] }, o.now)).toBeTruthy();
    const r = await openRequest(o, { kind: 'Erase', contactId: hId });
    expect(r.preview.PortalAccess).toBe(1);
    await confirmErase(o, r.id);
    await drain(r.id);
    expect(await rows(w.handle.db, sql`select 1 from "portal_access" where "contact_id" = ${hId}`)).toHaveLength(0);
    expect(await portalIdentity(w.handle.db, { verifiedEmails: [H.email] }, o.now)).toBeFalsy();
  });

  it('R14: a failed erase can be confirmed again (privacy.confirm, on a screen) and resumes to Done', async () => {
    const J = person('j', 'Thaddeus', 'Ravensworth', '0232');
    const jId = (await create(o, 'Contact', { FirstName: J.first, LastName: J.last, Email: J.email }, SYS)).Id as string;
    await create(o, 'Comment', { Name: uniq('cm'), TargetType: 'Contact', TargetId: jId, Body: `${J.first} called` }, SYS);
    await addAttachment(o, { targetType: 'Contact', targetId: jId, fileName: 'j.txt', contentType: 'text/plain', bytes: new TextEncoder().encode(`${J.first}`) });
    const [key] = (await rows<{ k: string }>(w.handle.db, sql`select "storage_key" as k from "attachment" where "target_id" = ${jId}`)).map((x) => x.k);
    const r = await openRequest(o, { kind: 'Erase', contactId: jId });
    await confirmErase(o, r.id);
    // The blob store is down: the attachment batch fails on its last attempt.
    setBlobStore({ ...fakeStore, async delete() { throw new Error('store unavailable'); } });
    try {
      for (let i = 0; i < 50; i++) {
        await w.handle.db.execute(sql`update "job" set "max_attempts" = coalesce("attempts", 0) + 1, "run_at" = ${iso()}::timestamptz where "kind" = 'p6.erase' and "payload"->>'requestId' = ${r.id} and "status" in ('Queued', 'Failed')`);
        await tick(w.handle.db, { now: o.now, limit: 50 });
        if ((await requestRow(r.id)).status === 'Failed') break;
      }
    } finally {
      setBlobStore(fakeStore);
    }
    const failed = await requestRow(r.id);
    expect(failed.status).toBe('Failed');
    expect(String(failed.error)).not.toMatch(/thaddeus|ravensworth|example\.test/i);
    // Same door as the first confirmation: MCP and a person without privacy.confirm cannot.
    expect(await code(confirmErase(await w.as('owner@example.test', 'MCP'), r.id))).toBe('PERMISSION_DENIED');
    expect((await requestRow(r.id)).status).toBe('Failed');
    await confirmErase(o, r.id);
    expect((await requestRow(r.id)).error).toBeNull();
    await drain(r.id);
    const done = await requestRow(r.id);
    expect(done.status).toBe('Done');
    expect(done.counts).toMatchObject({ Comment: 1, Attachment: 1, Contact: 1 });
    expect(blobs.has(key!)).toBe(false);
    expect((await traces(J.needles.slice(0, 3))).sort()).toEqual(['suppression.email_address']);
  });
});

describe('scale', () => {
  it('a person with 50,000 web events completes in batches of 500', async () => {
    const cid = (await create(o, 'Contact', { FirstName: C.first, LastName: C.last, Email: C.email }, SYS)).Id as string;
    await w.handle.db.execute(sql`insert into "web_event" ("id", "created_date", "visitor_id", "contact_id", "session_id", "type", "name", "url", "source", "event_key", "occurred_at", "received_at", "is_bot")
      select 'wev_load' || g, ${iso()}::timestamptz, 'vis-load', ${cid}, 'ses-load', 'PageView', 'page', 'https://company.example.test/p/' || g, 'Script', 'load-' || g, ${iso()}::timestamptz, ${iso()}::timestamptz, false
      from generate_series(1, 50000) g`);
    const r = await openRequest(o, { kind: 'Erase', contactId: cid });
    expect(r.preview.WebEvent).toBe(50000);
    await confirmErase(o, r.id);
    const runs = await drain(r.id);
    const req = await requestRow(r.id);
    expect(req.status).toBe('Done');
    expect((req.counts as Record<string, number>).WebEvent).toBe(50000);
    expect(runs).toBeGreaterThanOrEqual(100);
    const [left] = await rows<{ n: string }>(w.handle.db, sql`select count(*) as n from "web_event" where "contact_id" = ${cid}`);
    expect(Number(left!.n)).toBe(0);
  }, 300_000);
});

describe('export files expire (R12)', () => {
  it('the file and its stored bytes are removed once the export expires', async () => {
    const r = await openRequest(o, { kind: 'Export', contactId: ids.b! });
    const { attachmentId } = await runExport(o, r.id);
    const [a] = await rows<{ k: string }>(w.handle.db, sql`select "storage_key" as k from "attachment" where "id" = ${attachmentId}`);
    expect(blobs.has(a!.k)).toBe(true);
    await tick(w.handle.db, { now: new Date(o.now.getTime() + 6 * 864e5), limit: 50 });
    expect(blobs.has(a!.k)).toBe(true);
    await tick(w.handle.db, { now: new Date(o.now.getTime() + 7 * 864e5 + 60_000), limit: 50 });
    expect(blobs.has(a!.k)).toBe(false);
    expect(await rows(w.handle.db, sql`select 1 from "attachment" where "id" = ${attachmentId}`)).toHaveLength(0);
    expect(await code(readExport(o, r.id))).toBe('NOT_FOUND');
  });
});
