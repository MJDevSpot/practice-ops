/**
 * Phase 6 acceptance check 3 (package 6.X): a seeded person present in every Phase 0 to 5 table that can hold them (every
 * PersonHandler that is not `none` finds at least one row) is erased through the real flow: opened, confirmed on a
 * screen, run as the batched job. A scan of every text and json column of every table, the audit log included, then
 * finds their name, email, phone, click id and hashed email only in the kept legal record (consent and suppression
 * identifiers). The kept suppressions still block: an email and a text to that address and number, even for a new
 * contact made with them, are blocked by the send gate. A second erase finds nothing.
 */
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rows, type Row } from '../../src/db/client';
import { createContract } from '../../src/domain/contracts';
import { grantPortalAccess } from '../../src/domain/portal-access';
import { applyTouch } from '../../src/marketing/clicks';
import { evaluate } from '../../src/marketing/gate';
import type { GateDecision } from '../../src/marketing/types';
import { PERSON_HANDLERS } from '../../src/ops/person-data';
import { confirmErase, openRequest, runExport } from '../../src/ops/privacy';
import { addAttachment } from '../../src/platform/collab/attachments';
import { setBlobStore, type BlobStore } from '../../src/platform/collab/blob';
import type { Ctx } from '../../src/platform/context';
import { tick } from '../../src/platform/jobs';
import * as ledger from '../../src/platform/ledger';
import { create } from '../../src/platform/records';
import { readyEmail, SYS } from './kit';
import { readyText, setupTexts, teardownTexts, type P4Kit } from './p4-helpers';

let k: P4Kit;
let o: Ctx;
let n = 0;
const uniq = (p: string) => `${p}-${++n}`;
const iso = () => o.now.toISOString();
const blobs = new Map<string, Uint8Array>();
const store: BlobStore = {
  async put(key, b) { blobs.set(key, b); },
  async get(key) { return blobs.get(key) ?? null; },
  async delete(key) { blobs.delete(key); },
};

const P = { first: 'Ermengarde', last: 'Quiltbrook', email: 'ermengarde.quiltbrook@example.test', phone: '(415) 555-0311', mobile: '+14155550312' };
const GCLID = 'Cj0KCQiAquiltbrook' + 'Zx9Yw8Vu7T'.repeat(8) + 'BwE';
const EMAIL_SHA = createHash('sha256').update(P.email).digest('hex');
const NEEDLES = [P.first, P.last, P.email, '4155550311', '555-0311', '4155550312', GCLID, EMAIL_SHA.slice(0, 12)];
/** The kept legal record: the identifiers stay so the address and number stay suppressed (R3, R11). */
const KEPT = ['consent_event.email_address', 'number_suppression.phone', 'suppression.email_address', 'text_consent_event.phone'];

/** Every (table.column) of type text or json holding any needle, case-insensitively. */
async function traces(needles: string[]): Promise<string[]> {
  const cols = await rows<{ t: string; c: string }>(k.db, sql`select table_name as t, column_name as c from information_schema.columns
    where table_schema = 'public' and data_type in ('text', 'jsonb', 'json', 'character varying') order by table_name, column_name`);
  const pats = needles.map((x) => `%${x.toLowerCase()}%`);
  const hits: string[] = [];
  for (const { t, c } of cols) {
    const [hit] = await rows(k.db, sql`select 1 from ${sql.raw(`"${t}"`)} where lower(${sql.raw(`"${c}"`)}::text) like any(${sql`array[${sql.join(pats.map((x) => sql`${x}`), sql`, `)}]`}) limit 1`);
    if (hit) hits.push(`${t}.${c}`);
  }
  return hits;
}
const requestRow = async (id: string) => (await rows<Row>(k.db, sql`select * from "deletion_request" where "id" = ${id}`))[0]!;
async function drain(id: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    await tick(k.db, { now: o.now, limit: 50, budgetMs: 600_000 });
    const r = await requestRow(id);
    if (r.status === 'Done' || r.status === 'Failed') return;
  }
}

const ids: Record<string, string> = {};

/** One person in every table of Phases 0 to 5 that can hold them. Returns the contact id. */
async function seed(): Promise<string> {
  const acc = await create(o, 'Account', { Name: uniq('Brookfield Instruments'), Phone: P.phone }, SYS);
  const c = await create(o, 'Contact', {
    AccountId: acc.Id, FirstName: P.first, LastName: P.last, Email: P.email, Phone: P.phone, MobilePhone: P.mobile, Title: `Head of ${P.last} Labs`,
    Description: `Met ${P.first} at the expo`,
  }, SYS);
  const cid = c.Id as string;
  await k.db.execute(sql`update "contact" set "text_number" = ${P.mobile} where "id" = ${cid}`);
  await k.db.execute(sql`update "account" set "referred_by_contact_id" = ${cid}, "description" = ${`Introduced by ${P.first} ${P.last}`} where "id" = ${acc.Id}`);
  // Phase 5: both contact touches carry the click id and a UTM value naming the person.
  await applyTouch(o, cid, { at: iso(), utm: { utm_source: 'google', utm_content: P.email }, clickIds: { gclid: GCLID, capturedAt: iso() } });

  // Phase 1: a deal and its contact role, a contract they signed, portal access, a synced email, a meeting, a booking.
  const [stage] = await rows<{ id: string; pipeline_id: string }>(k.db, sql`select "id", "pipeline_id" from "pipeline_stage" where not "is_deleted" order by "sort_order" limit 1`);
  const deal = await create(o, 'Deal', { Name: `${P.last} rollout`, PrimaryContactId: cid, AccountId: acc.Id, Amount: 500000, PipelineId: stage!.pipeline_id, StageId: stage!.id,
    Description: `${P.first} wants it by March` }, SYS);
  ids.deal = deal.Id as string;
  await create(o, 'DealContact', { Name: uniq('dc'), DealId: deal.Id, ContactId: cid, Role: 'Champion' }, SYS);
  // Phase 7 wave 0: a relationship to another company whose notes name the person (CRM relations branch).
  const other = await create(o, 'Account', { Name: uniq('Harbour Optics') }, SYS);
  await create(o, 'AccountContactRelation', { Name: uniq('acr'), AccountId: other.Id, ContactId: cid, Role: 'Advisor', IsActive: true, Notes: `${P.first} ${P.last} advises on optics` }, SYS);
  const made = await createContract(o, { account: acc.Name as string, name: `${P.last} engagement`, projectName: uniq('Rollout project'), startDate: '2026-11-01', endDate: '2026-12-31',
    lines: [{ name: 'Workshops', unit: 'Session', quantity: 3, unitPrice: 1000, revenueSchedule: 'As delivered' }] });
  await k.db.execute(sql`update "contract" set "customer_signed_by_id" = ${cid} where "id" = ${made.contract.Id}`);
  await grantPortalAccess(o, { contact: cid, project: made.project.Id as string });
  const mail = await create(o, 'Activity', {
    Name: `Re: proposal for ${P.first}`, Type: 'Email', Source: 'Mailbox', Direction: 'Inbound', FromAddress: P.email,
    Participants: [{ email: P.email, name: `${P.first} ${P.last}` }], Body: `Hi, ${P.first} here. Call me on ${P.phone}.`, ExternalId: uniq('gm'),
  }, SYS);
  const cal = await create(o, 'Activity', { Name: `Call with ${P.first} ${P.last}`, Type: 'Meeting', Source: 'Mailbox', StartAt: iso(), EndAt: iso(), Participants: [{ email: P.email }], ExternalId: uniq('cal') }, SYS);
  for (const a of [mail, cal]) await create(o, 'ActivityLink', { Name: uniq('al'), ActivityId: a.Id, TargetType: 'Contact', TargetId: cid }, SYS);
  const bookingActivity = await create(o, 'Activity', { Name: `Booking: ${P.first} ${P.last}`, Type: 'Meeting', Source: 'Manual' }, SYS);
  await ledger.append(o, 'Booking', [{ BookingPageId: 'bkp_x', OwnerId: o.actor.userId, ContactId: cid, Source: 'Page', Status: 'Confirmed', StartAt: iso(), EndAt: iso(),
    TimeZone: 'America/Chicago', Answers: { name: `${P.first} ${P.last}`, phone: P.phone }, ActivityId: bookingActivity.Id, DedupeKey: uniq('bk') }]);

  // Phase 0: a comment, a notification and an attachment on the contact.
  await create(o, 'Comment', { Name: uniq('cm'), TargetType: 'Contact', TargetId: cid, Body: `${P.first} prefers mornings` }, SYS);
  await create(o, 'Notification', { Name: uniq('nt'), UserId: o.actor.userId, Kind: 'System', Title: `New text from ${P.first} ${P.last}`, TargetType: 'Contact', TargetId: cid }, SYS);
  await addAttachment(o, { targetType: 'Contact', targetId: cid, fileName: 'notes.txt', contentType: 'text/plain', bytes: new TextEncoder().encode(`${P.first} notes`) });

  // Phase 2 and 4: an email Send and a text Send naming them, an event, consent and suppression (the kept record).
  const [sendId] = await ledger.append(o, 'Send', [
    { ContactId: cid, ToAddress: P.email, Origin: 'Operational', Class: 'Operational', Channel: 'Ses', Status: 'Blocked', BlockReason: 'suppressed_manual', BlockDetail: `${P.email} is suppressed`, DedupeKey: uniq('ops') },
    { ContactId: cid, Medium: 'Text', ToPhone: P.mobile, FromPhone: '+14155550100', Origin: 'Confirmation', Class: 'Operational', Channel: 'Twilio', Status: 'Sent', TextBody: `Hi ${P.first}, reply YES to confirm.`, DedupeKey: uniq('confirm') },
  ]);
  await ledger.append(o, 'MessageEvent', [{ SendId: sendId, ContactId: cid, Type: 'Bounced', Source: 'Ses', ProviderEventId: uniq('pe'), OccurredAt: iso(), Detail: { diagnostic: `550 ${P.email} unknown` } }]);
  await ledger.append(o, 'ConsentEvent', [{ ContactId: cid, EmailAddress: P.email, Action: 'OptOut', Source: 'Manual', Wording: 'Asked us to stop by phone', ActorId: o.actor.userId, OccurredAt: iso() }]);
  await ledger.append(o, 'Suppression', [{ EmailAddress: P.email, Reason: 'Manual', Note: `Requested by ${P.first} ${P.last}` }]);
  await ledger.append(o, 'TextConsentEvent', [{ Phone: P.mobile, ContactId: cid, Action: 'OptOut', Source: 'Keyword', Wording: 'STOP', Evidence: `STOP from ${P.first}`, ActorId: o.actor.userId, OccurredAt: iso() }]);
  await ledger.append(o, 'NumberSuppression', [{ Phone: P.mobile, Reason: 'Stop', Note: `${P.first} said stop` }]);
  await ledger.append(o, 'ListMember', [{ ListId: 'lst_x', ContactId: cid, AddedAt: iso() }]);
  await ledger.append(o, 'SegmentMember', [{ SegmentId: 'seg_x', ContactId: cid, EnteredAt: iso() }]);
  await ledger.append(o, 'Enrollment', [{ SequenceId: 'seq_x', ContactId: cid, Kind: 'Marketing', Status: 'Active', StepNumber: 1, EnrolledAt: iso() }]);
  await ledger.append(o, 'CampaignMember', [{ CampaignId: 'cmp_x', ContactId: cid, Status: 'Sent' }]);
  await ledger.append(o, 'InboundText', [{ FromPhone: P.mobile, ToPhone: '+14155550100', ContactId: cid, Body: `Hi this is ${P.first} ${P.last} 👋`, Keyword: 'None', Status: 'New',
    ProviderMessageId: `SM${(++n).toString(16).padStart(32, '0')}`, ReceivedAt: iso() }]);

  // Phase 3: website data stitched to them, a form submission, scores, an automation run and its log.
  const vid = uniq('vis');
  const sessionId = uniq('ses');
  await ledger.append(o, 'Visitor', [{ VisitorId: vid, ContactId: cid, FirstSeenAt: iso(), FirstTouch: { referrer: `https://ref.example.test/?u=${P.email}` } }]);
  await ledger.append(o, 'WebSession', [{ SessionId: sessionId, VisitorId: vid, StartedAt: iso(), LastAt: iso(), LandingPath: `/?email=${P.email}`, ClickIds: { gclid: GCLID } }]);
  await ledger.append(o, 'WebEvent', [
    { VisitorId: vid, ContactId: cid, Type: 'PageView', Name: 'page', Url: `https://company.example.test/?email=${P.email}`, Source: 'Script', EventKey: uniq('ev'), OccurredAt: iso(), ReceivedAt: iso() },
    { VisitorId: vid, Type: 'Custom', Name: 'chat', Properties: { name: P.first }, Source: 'Api', EventKey: uniq('ev'), OccurredAt: iso(), ReceivedAt: iso() },
  ]);
  await ledger.append(o, 'FormSubmission', [{ FormId: 'frm_x', ContactId: cid, VisitorId: vid, Values: { email: P.email, name: `${P.first} ${P.last}` }, Channel: 'Hosted', Status: 'Accepted',
    SubmittedAt: iso(), DedupeKey: uniq('fs') }]);
  await ledger.append(o, 'ScoreEvent', [{ ContactId: cid, ModelId: 'scm_x', Dimension: 'Engagement', Kind: 'Rule', Points: 5, Reason: `Opened ${P.first}'s email`, OccurredAt: iso() }]);
  await ledger.append(o, 'ContactScore', [{ ContactId: cid, ModelId: 'scm_x', Fit: 1, Engagement: 5, UpdatedAt: iso() }]);
  await ledger.append(o, 'AutomationSignal', [{ Kind: 'record.changed', SubjectType: 'Contact', SubjectId: cid, ContactId: cid, Payload: { email: P.email }, Status: 'Matched', OccurredAt: iso(), DedupeKey: uniq('sig') }]);
  const [runId] = await ledger.append(o, 'AutomationRun', [{ AutomationId: 'aut_x', SubjectType: 'Contact', SubjectId: cid, ContactId: cid, Status: 'Active', EntryNumber: 1, EnteredAt: iso() }]);
  await ledger.append(o, 'AutomationStepLog', [{ RunId: runId, AutomationId: 'aut_x', StepId: 's1', VersionNumber: 1, Outcome: 'Done', Detail: `Sent to ${P.email}`, OccurredAt: iso(), StepKey: uniq('sk') }]);

  // Phase 5: an ad touchpoint, attribution on the deal, a sent and a pending conversion upload, a lead-gen lead.
  const [tAd] = await ledger.append(o, 'Touchpoint', [{ ContactId: cid, Kind: 'AdClick', Channel: 'PaidSearch', Platform: 'Google', ClickIdType: 'gclid',
    Utm: { utm_source: 'google', utm_content: P.email }, SourceType: 'WebSession', SourceId: sessionId, OccurredAt: iso(), TouchKey: `WebSession:${sessionId}` }]);
  await ledger.append(o, 'AttributionResult', [{ DealId: ids.deal, Moment: 'Created', Model: 'Linear', TouchpointId: tAd, Channel: 'PaidSearch', Weight: 10_000, DealAmount: 500000, ComputedAt: iso() }]);
  const preview = { body: { conversions: [{ gclid: GCLID, userIdentifiers: [{ hashedEmail: EMAIL_SHA.slice(0, 12) }] }] } };
  const base = { AdAccountId: 'ada_x', Platform: 'Google', DealId: ids.deal, ContactId: cid, ConversionAction: 'customers/1234567890/conversionActions/42', OccurredAt: iso() };
  await ledger.append(o, 'ConversionUpload', [
    { ...base, Event: 'Won', Status: 'Sent', ClickIdType: 'gclid', Value: 500000, Currency: 'USD', PayloadPreview: preview, ResponseCode: 200, Attempts: 1, SentAt: iso(), UploadKey: `ada_x:${ids.deal}:Won` },
    { ...base, AdAccountId: 'ada_y', Event: 'Won', Status: 'Pending', UploadKey: `ada_y:${ids.deal}:Won` },
  ]);
  await ledger.append(o, 'FormSubmission', [{ FormId: 'frm_lg', ContactId: cid, ExternalId: `li:${uniq('urn:li:leadGenFormResponse')}`,
    Values: { email: P.email, firstName: P.first, lastName: P.last, phone: P.phone }, Channel: 'LeadGen', Status: 'Accepted', SubmittedAt: iso(), DedupeKey: uniq('lg') }]);

  // Phase 6 itself: an earlier export request, whose file must go with the erase.
  const ex = await openRequest(o, { kind: 'Export', contactId: cid });
  await runExport(o, ex.id);
  return cid;
}

/** The gate's decision for an email to the address and a text to the number, for a contact holding them. */
async function gateFor(contactId: string): Promise<GateDecision[]> {
  return evaluate(o, [
    { source: { operational: true, emailId: ids.opsEmail!, recordType: 'Invoice', recordId: 'inv_1' }, contactId, address: P.email, channel: 'Ses', now: o.now },
    { source: { broadcastId: ids.textBroadcast! }, contactId, address: P.mobile, channel: 'Twilio', now: o.now, medium: 'Text' },
  ]);
}
const reasonOf = (d: GateDecision) => (d.outcome === 'block' ? d.reason : d.outcome);

beforeAll(async () => {
  k = await setupTexts();
  o = k.ctx;
  setBlobStore(store);
  ids.opsEmail = (await readyEmail(o, k.ids.news, 'Operational')).emailId;
  const tpl = await readyText(o, 'Erase check text', 'A quick note from the team.');
  ids.textBroadcast = (await create(o, 'Broadcast', { Name: 'Erase check broadcast', Medium: 'Text', TextTemplateId: tpl, Status: 'Sending' }, SYS)).Id as string;
  ids.c = await seed();
}, 180_000);
afterAll(() => { setBlobStore(null); teardownTexts(); });

describe('check 3: a person in every table is erased; only the kept rows remain, and they still suppress', () => {
  let rid = '';

  it('the person is present in every table a handler covers, Phases 0 to 5', async () => {
    const opened = await openRequest(o, { kind: 'Erase', contactId: ids.c! });
    rid = opened.id;
    const covered = PERSON_HANDLERS.filter((h) => h.mode !== 'none').map((h) => h.object);
    expect(covered.length).toBeGreaterThanOrEqual(30);
    const missing = covered.filter((x) => !(opened.preview[x]! > 0));
    expect(missing).toEqual([]);
    expect(JSON.stringify(opened.preview)).not.toMatch(/ermengarde|quiltbrook|example\.test/i);
    // Before: the person is all over the database, the audit log included.
    expect(await traces(NEEDLES)).toEqual(expect.arrayContaining([...KEPT, 'contact.email', 'contact.latest_touch', 'activity.body', 'send.text_body', 'booking.answers',
      'web_event.url', 'web_session.click_ids', 'touchpoint.utm', 'conversion_upload.payload_preview', 'form_submission.values', 'inbound_text.body',
      'audit_event.after', 'audit_event.record_name']));
  });

  it('confirmed on a screen, the job erases them: the column scan finds only the kept identifiers', async () => {
    expect((await confirmErase({ ...o, channel: 'Screen' }, rid)).status).toBe('Confirmed');
    await drain(rid);
    const req = await requestRow(rid);
    expect(req.status).toBe('Done');
    expect(req.contact_id).toBeNull();
    expect((await traces(NEEDLES)).sort()).toEqual([...KEPT].sort());
    // The kept rows are the legal record, unlinked from the person; the stored files are gone.
    const [ce] = await rows<Row>(k.db, sql`select * from "consent_event" where "email_address" = ${P.email}`);
    expect(ce).toMatchObject({ contact_id: null, actor_id: null, action: 'OptOut' });
    const [tc] = await rows<Row>(k.db, sql`select * from "text_consent_event" where "phone" = ${P.mobile}`);
    expect(tc).toMatchObject({ contact_id: null, evidence: null, actor_id: null, action: 'OptOut' });
    expect([...blobs.values()].some((b) => new TextDecoder().decode(b).toLowerCase().includes(P.last.toLowerCase()))).toBe(false);
    // Commercial rows keep their numbers.
    const [d] = await rows<Row>(k.db, sql`select "amount", "primary_contact_id" from "deal" where "id" = ${ids.deal!}`);
    expect(Number(d!.amount)).toBe(500000);
  });

  it('the kept suppressions still block an email and a text, for the erased contact and for a new contact with the same address and number', async () => {
    const erased = await gateFor(ids.c!);
    expect(erased.map((x) => x.outcome)).toEqual(['block', 'block']);
    const again = await create(o, 'Contact', { FirstName: 'New', LastName: 'Person', Email: P.email, MobilePhone: P.mobile }, SYS);
    await k.db.execute(sql`update "contact" set "text_number" = ${P.mobile} where "id" = ${again.Id}`);
    const fresh = await gateFor(again.Id as string);
    expect(fresh.map(reasonOf)).toEqual([expect.stringMatching(/^suppressed_/), expect.stringMatching(/^suppressed_/)]);
    expect(k.fake.accepted().filter((a) => JSON.stringify(a).includes(P.mobile))).toHaveLength(0);
  });

  it('a second erase finds nothing left to erase', async () => {
    const keys = { contactId: ids.c!, emails: [P.email], phones: [P.phone, P.mobile], names: [P.first, P.last, `${P.first} ${P.last}`] };
    for (const h of PERSON_HANDLERS.filter((x) => x.mode === 'delete')) expect(await h.find(o, keys), h.object).toEqual([]);
    const second = await openRequest(o, { kind: 'Erase', contactId: ids.c! });
    const left = Object.entries(second.preview).filter(([obj, cnt]) => cnt > 0 && !['Contact', 'Deal', 'Send', 'MessageEvent', 'ConsentEvent', 'Suppression', 'TextConsentEvent',
      'NumberSuppression', 'Touchpoint', 'ConversionUpload', 'Account'].includes(obj));
    expect(left).toEqual([]);
  });
});
