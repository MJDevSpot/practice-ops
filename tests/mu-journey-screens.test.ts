/** Package B.3 (#42, screens): simple cadence, journey settings, adding people, Sales-only sequences screen, form "start a journey", Journey campaign source. */
import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { enrolManually, tickAutomations } from '../src/automation/engine';
import { matchSignals } from '../src/automation/signals';
import type { AutomationGraph, TriggerSpec } from '../src/automation/types';
import { activateAutomation, createAutomation, validateGraph } from '../src/automation/versions';
import {
  createCadenceFor, enrolPeopleFor, saveSettingsFor, searchPeopleFor, setCampaignFor,
} from '../src/components/automation/ops';
import { hasBranching, simpleCadenceGraph, stepTypesFor } from '../src/components/automation/graph';
import { isSegmentTriggered, journeySettingsPatch, type JourneySettingsState } from '../src/components/automation/settings-model';
import { grantPermission } from '../src/domain/access';
import { fakeProvider, setEmailChannel } from '../src/integrations/ses';
import { HONEYPOT_FIELD, renderToken } from '../src/integrations/turnstile';
import { dispatchDue } from '../src/marketing/dispatch';
import { createForm, publishForm, updateForm } from '../src/marketing/forms';
import type { FormField } from '../src/marketing/p3-types';
import { submitForm } from '../src/marketing/submit';
import { settingsRow } from '../src/marketing/setup';
import type { Ctx } from '../src/platform/context';
import * as ledger from '../src/platform/ledger';
import { create, get, update } from '../src/platform/records';
import { journeysForFormFor, startJourneyForFormFor } from '../src/app/(app)/marketing/forms/ops';
import { salesSequenceOptions } from '../src/app/(app)/crm/contacts/[id]/sequence-options';
import { world, type World } from './helpers';

const NOW = new Date('2026-11-12T15:00:00Z');
const SYS = { system: true } as const;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: { code?: string }) => e.code ?? String(e));
const MANUAL: TriggerSpec[] = [{ id: 't1', kind: 'manual' }];
const WAIT_ONLY: AutomationGraph = { start: 'w', steps: { w: { id: 'w', type: 'wait', config: { minutes: 600 }, next: 'end' }, end: { id: 'end', type: 'exit', config: {} } } };

let w: World;
let o: Ctx;
let editor: Ctx; // automation.view + automation.edit + marketing.view + marketing.edit, not automation.activate
let viewer: Ctx; // automation.view + marketing.view only
let n = 0;
const tag = () => `b3x${++n}${Math.random().toString(36).slice(2, 6)}`;
const saved: Record<string, string | undefined> = {};

async function userWith(name: string, perms: string[]): Promise<Ctx> {
  const email = `${name.toLowerCase()}@example.test`;
  const u = await create(w.owner, 'User', { FirstName: name, Email: email, UserType: 'Employee' });
  for (const permission of perms) await grantPermission(w.owner, { user: u.Id as string, permission });
  return w.as(email);
}
async function contact(): Promise<string> {
  return (await create(o, 'Contact', { FirstName: 'Bea', LastName: `Screens ${tag()}`, Email: `${tag()}@example.test` }, SYS)).Id as string;
}
async function liveJourney(graph: AutomationGraph = WAIT_ONLY): Promise<string> {
  const a = await createAutomation(o, { name: `Screens journey ${tag()}`, kind: 'Journey', subjectType: 'Contact', triggers: MANUAL, graph });
  return (await activateAutomation(o, a.Id as string)).Id as string;
}
const runsOf = (id: string) => rows<Row>(o.db, sql`select * from "automation_run" where "automation_id" = ${id}`);

beforeAll(async () => {
  w = await world(NOW.toISOString());
  o = w.owner;
  editor = await userWith('Edie', ['automation.view', 'automation.edit', 'marketing.view', 'marketing.edit', 'crm.view']);
  viewer = await userWith('Vera', ['automation.view', 'marketing.view', 'crm.view']);
  const s = await settingsRow(o);
  await update(o, 'MarketingSettings', s.Id as string, { QuietStartMinute: 1200, QuietEndMinute: 480, FrequencyCapCount: 4, FrequencyCapDays: 7, UnengagedSends: 11 }, SYS);
  await create(o, 'SendingDomain', { Name: 'mail.example.com', Purpose: 'Sending', Status: 'Verified', IsDefault: true }, SYS);
}, 60_000);

describe('simple cadence graph', () => {
  it('is a straight line of send_email and wait steps that passes validateGraph', () => {
    const g = simpleCadenceGraph({ emails: 3, gapDays: 2 });
    const clean = validateGraph(g, 'Contact');
    const order: string[] = [];
    for (let id: string | undefined = clean.start; id; id = clean.steps[id]!.next) order.push(clean.steps[id]!.type);
    expect(order).toEqual(['send_email', 'wait', 'send_email', 'wait', 'send_email', 'exit']);
    expect(Object.values(clean.steps).filter((s) => s.type === 'wait').every((s) => s.config.minutes === 2 * 1440)).toBe(true);
    expect(hasBranching(g)).toBe(false);
  });

  it('puts chosen emails in order, leaves the rest to be picked, and keeps the size between 1 and 10 emails', () => {
    const g = simpleCadenceGraph({ emails: 2, gapDays: 1, emailIds: ['em_a'] });
    const sends = Object.values(g.steps).filter((s) => s.type === 'send_email');
    expect(sends.map((s) => s.config.emailId)).toEqual(['em_a', undefined]);
    expect(Object.values(simpleCadenceGraph({ emails: 0, gapDays: 1 }).steps).filter((s) => s.type === 'send_email')).toHaveLength(1);
    expect(Object.values(simpleCadenceGraph({ emails: 99, gapDays: 1 }).steps).filter((s) => s.type === 'send_email')).toHaveLength(10);
    const wait = Object.values(simpleCadenceGraph({ emails: 2, gapDays: 0 }).steps).find((s) => s.type === 'wait')!;
    expect(Number(wait.config.minutes)).toBeGreaterThanOrEqual(1440);
    validateGraph(simpleCadenceGraph({ emails: 10, gapDays: 90 }), 'Contact');
  });

  it('hides branches until asked for: only emails and waits are offered, and a graph with a branch counts as branching', () => {
    expect(stepTypesFor('Contact', { branches: false })).toEqual(['wait', 'send_email']);
    expect(stepTypesFor('Contact', { branches: true })).toContain('branch');
    expect(stepTypesFor('Contact')).toContain('wait_for_event');
    const branchy: AutomationGraph = { start: 'b', steps: {
      b: { id: 'b', type: 'branch', config: { rule: { field: 'Email', op: 'notNull' } }, yes: 'end', no: 'end' }, end: { id: 'end', type: 'exit', config: {} },
    } };
    expect(hasBranching(branchy)).toBe(true);
  });

  it('createCadenceFor makes a Draft Contact journey with a manual trigger and the cadence; needs automation.edit', async () => {
    const j = await createCadenceFor(editor, { name: `Cadence ${tag()}`, emails: 3, gapDays: 3 });
    expect(j).toMatchObject({ Kind: 'Journey', SubjectType: 'Contact', Status: 'Draft' });
    expect(j.Triggers).toEqual([{ id: 't1', kind: 'manual' }]);
    const [v] = await rows<Row>(o.db, sql`select "graph" from "automation_version" where "automation_id" = ${j.Id as string}`);
    expect(Object.keys((v!.graph as AutomationGraph).steps)).toHaveLength(6);
    expect(await code(createCadenceFor(viewer, { name: 'Nope', emails: 2, gapDays: 1 }))).toBe('PERMISSION_DENIED');
    expect(await code(createCadenceFor(editor, { name: '  ', emails: 2, gapDays: 1 }))).toBe('VALIDATION');
  });
});

describe('journey settings', () => {
  const state = (over: Partial<JourneySettingsState> = {}): JourneySettingsState => ({
    exits: { reply: true, meeting: false, dealCreated: true, companyWide: true }, onReply: 'text',
    window: { days: [1, 2, 3, 4, 5], startMinute: 540, endMinute: 1020 }, pauses: [{ from: '2026-12-24', to: '2026-12-26' }],
    leaveWhenNoLongerMatching: true, suppressionListIds: [], suppressionSegmentIds: [], ...over,
  });

  it('the patch the screen builds is saved by the service as typed (exits, reply channel, window, pauses, leave, lists and segments)', async () => {
    const [l1, l2] = [await create(o, 'List', { Name: `L ${tag()}`, Kind: 'Static' }, SYS), await create(o, 'List', { Name: `L ${tag()}`, Kind: 'Static' }, SYS)];
    const seg = await create(o, 'Segment', { Name: `S ${tag()}`, Rules: { field: 'Title', op: 'eq', value: tag() } }, SYS);
    const a = await createAutomation(o, { name: `Settings ${tag()}`, kind: 'Journey', subjectType: 'Contact', triggers: [{ id: 's', kind: 'segment.entered', segmentId: seg.Id as string }], graph: WAIT_ONLY });
    await saveSettingsFor(editor, a.Id as string, journeySettingsPatch(state({ suppressionListIds: [l1.Id as string, l2.Id as string], suppressionSegmentIds: [seg.Id as string] })));
    const row = await get(o, 'Automation', a.Id as string);
    expect(row.Exits).toEqual({ reply: true, meeting: false, dealCreated: true, companyWide: true });
    expect(row.ExitRules).toEqual({ onReply: 'text' });
    expect(row.Window).toEqual({ days: [1, 2, 3, 4, 5], startMinute: 540, endMinute: 1020 });
    expect(row.PauseDates).toEqual([{ from: '2026-12-24', to: '2026-12-26' }]);
    expect(row.LeaveWhenNoLongerMatching).toBe(true);
    expect(row.SuppressionListIds).toEqual([l1.Id, l2.Id]);
    expect(row.SuppressionSegmentIds).toEqual([seg.Id]);
    expect(row.SuppressionListId).toBeNull();
    // Clearing: no window, no pauses.
    await saveSettingsFor(editor, a.Id as string, journeySettingsPatch(state({ window: null, pauses: [], leaveWhenNoLongerMatching: false })));
    const after = await get(o, 'Automation', a.Id as string);
    expect(after.Window).toBeNull();
    expect(after.PauseDates ?? null).toBeNull();
    expect(await code(saveSettingsFor(viewer, a.Id as string, journeySettingsPatch(state())))).toBe('PERMISSION_DENIED');
  });

  it('a window with no day, or a pause that ends before it starts, comes back as a plain validation error', async () => {
    const a = await createAutomation(o, { name: `Settings ${tag()}`, kind: 'Journey', subjectType: 'Contact', triggers: MANUAL, graph: WAIT_ONLY });
    expect(await code(saveSettingsFor(editor, a.Id as string, journeySettingsPatch(state({ window: { days: [], startMinute: 0, endMinute: 60 } }))))).toBe('VALIDATION');
    expect(await code(saveSettingsFor(editor, a.Id as string, journeySettingsPatch(state({ pauses: [{ from: '2026-12-26', to: '2026-12-24' }] }))))).toBe('VALIDATION');
  });

  it('leave-when-no-longer-matching is only sent for a segment-triggered journey', () => {
    const seg: TriggerSpec[] = [{ id: 's', kind: 'segment.entered', segmentId: 'seg_1' }];
    expect(isSegmentTriggered(seg)).toBe(true);
    expect(isSegmentTriggered(MANUAL)).toBe(false);
    expect(journeySettingsPatch(state(), MANUAL).leaveWhenNoLongerMatching).toBe(false);
    expect(journeySettingsPatch(state(), seg).leaveWhenNoLongerMatching).toBe(true);
  });

  it('the campaign picker ties and unties the journey through the campaign service; needs automation.edit', async () => {
    const camp = await create(o, 'Campaign', { Name: `Camp ${tag()}`, UtmCampaign: `camp-${tag()}` }, SYS);
    const a = await createAutomation(o, { name: `Camp journey ${tag()}`, kind: 'Journey', subjectType: 'Contact', triggers: MANUAL, graph: WAIT_ONLY });
    await setCampaignFor(editor, a.Id as string, camp.Id as string);
    expect((await get(o, 'Automation', a.Id as string)).CampaignId).toBe(camp.Id);
    expect(await code(setCampaignFor(viewer, a.Id as string, null))).toBe('PERMISSION_DENIED');
    await setCampaignFor(editor, a.Id as string, null);
    expect((await get(o, 'Automation', a.Id as string)).CampaignId ?? null).toBeNull();
  });
});

describe('adding people', () => {
  it('adds chosen people through enrolManually; needs automation.activate', async () => {
    const aut = await liveJourney();
    const [a, b] = [await contact(), await contact()];
    expect(await code(enrolPeopleFor(editor, aut, { subjectIds: [a] }))).toBe('PERMISSION_DENIED');
    expect(await runsOf(aut)).toHaveLength(0);
    const r = await enrolPeopleFor(o, aut, { subjectIds: [a, b] });
    expect(r.entered).toBe(2);
    expect((await runsOf(aut)).map((x) => x.contact_id).sort()).toEqual([a, b].sort());
  });

  it('adds the members of a list or of a segment, and tells who was skipped and why when someone is already in', async () => {
    const aut = await liveJourney();
    const [a, b, c] = [await contact(), await contact(), await contact()];
    const list = await create(o, 'List', { Name: `L ${tag()}`, Kind: 'Static' }, SYS);
    await ledger.append(o, 'ListMember', [a, b].map((id) => ({ ListId: list.Id, ContactId: id, AddedAt: NOW.toISOString(), Source: 'Manual' })));
    const seg = await create(o, 'Segment', { Name: `S ${tag()}`, Rules: { field: 'Title', op: 'eq', value: tag() } }, SYS);
    await ledger.append(o, 'SegmentMember', [b, c].map((id) => ({ SegmentId: seg.Id, ContactId: id, EnteredAt: NOW.toISOString() })));
    expect((await enrolPeopleFor(o, aut, { listId: list.Id as string })).entered).toBe(2);
    const r = await enrolPeopleFor(o, aut, { segmentId: seg.Id as string });
    expect(r.entered).toBe(1);
    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0]!.id).toBe(b);
    expect(r.skipped[0]!.reason.length).toBeGreaterThan(5);
  });

  it('a draft journey takes nobody, and asking for nothing is a plain validation error', async () => {
    const draft = await createAutomation(o, { name: `Draft ${tag()}`, kind: 'Journey', subjectType: 'Contact', triggers: MANUAL, graph: WAIT_ONLY });
    expect(await code(enrolPeopleFor(o, draft.Id as string, { subjectIds: [await contact()] }))).toBe('VALIDATION');
    const aut = await liveJourney();
    expect(await code(enrolPeopleFor(o, aut, {}))).toBe('VALIDATION');
    expect(await code(enrolPeopleFor(o, aut, { subjectIds: [] }))).toBe('VALIDATION');
  });

  it('more than 2,000 people from a list is refused with the service message and nobody is added', async () => {
    const aut = await liveJourney();
    const t = tag().replace(/\W/g, '');
    const seed = await contact();
    const cols = (await rows<{ column_name: string }>(o.db, sql`select column_name from information_schema.columns where table_name = 'contact' order by ordinal_position`)).map((x) => x.column_name);
    const pick = cols.map((x) => (x === 'id' ? `'con_${t}_' || lpad(g::text, 6, '0')` : x === 'email' ? `'big${t}-' || g::text || '@example.test'` : `"${x}"`)).join(', ');
    await w.handle.db.execute(sql.raw(`insert into "contact" (${cols.map((x) => `"${x}"`).join(', ')}) select ${pick} from "contact", generate_series(1, 2001) g where "id" = '${seed}'`));
    const list = await create(o, 'List', { Name: `Big ${tag()}`, Kind: 'Static' }, SYS);
    await ledger.append(o, 'ListMember', Array.from({ length: 2001 }, (_, i) => ({ ListId: list.Id, ContactId: `con_${t}_${String(i + 1).padStart(6, '0')}`, AddedAt: NOW.toISOString(), Source: 'Manual' })));
    const err = await enrolPeopleFor(o, aut, { listId: list.Id as string }).then(() => null, (e: { code?: string; message?: string }) => e);
    expect(err?.code).toBe('VALIDATION');
    expect(err?.message).toMatch(/2,000/);
    expect(await runsOf(aut)).toHaveLength(0);
  }, 60_000);

  it('searchPeopleFor finds contacts by name and ignores one-letter searches', async () => {
    const id = await contact();
    const c = await get(o, 'Contact', id);
    expect(await searchPeopleFor(o, 'x')).toEqual([]);
    const hits = await searchPeopleFor(o, String(c.LastName));
    expect(hits.map((h) => h.id)).toContain(id);
  });
});

describe('Sales sequences screen', () => {
  const read = (p: string) => readFileSync(p, 'utf8');
  it('the new-sequence form offers Sales only and the screen is titled Sales sequences with a pointer to Journeys', () => {
    const form = read('src/app/(app)/marketing/sequences/new-sequence.tsx');
    expect(form).not.toMatch(/value="Marketing"|'Marketing'/);
    expect(form).toMatch(/kind: 'Sales'/);
    const page = read('src/app/(app)/marketing/sequences/page.tsx');
    expect(page).toMatch(/title="Sales sequences"/);
    expect(page).toMatch(/\/marketing\/journeys/);
  });
});

describe('form: start a journey', () => {
  const FIELDS: FormField[] = [{ id: 'email', type: 'email', label: 'Work email', maps: 'Email', required: true }, { id: 'first', type: 'text', label: 'First name', maps: 'FirstName' }];
  async function form(extra: Row = {}): Promise<Row> {
    const f = await createForm(o, { name: `Screens form ${tag()}`, fields: FIELDS });
    await updateForm(o, f.Id as string, { UseTurnstile: false, AllowedOrigins: ['www.example.com'], ...extra });
    return publishForm(o, f.Id as string);
  }
  const legacySeq = async () => (await create(o, 'Sequence', { Name: `Old nurture ${tag()}`, Kind: 'Marketing', Status: 'Draft', OwnerId: o.actor.userId }, SYS)).Id as string;

  it('lists only journeys whose form.submitted trigger names this form', async () => {
    const f = await form();
    const other = await form();
    const mine = await createAutomation(o, { name: `Mine ${tag()}`, kind: 'Journey', subjectType: 'Contact', triggers: [{ id: 'f', kind: 'form.submitted', formId: f.Id as string }], graph: WAIT_ONLY });
    await createAutomation(o, { name: `Theirs ${tag()}`, kind: 'Journey', subjectType: 'Contact', triggers: [{ id: 'f', kind: 'form.submitted', formId: other.Id as string }], graph: WAIT_ONLY });
    await createAutomation(o, { name: `Manual ${tag()}`, kind: 'Journey', subjectType: 'Contact', triggers: MANUAL, graph: WAIT_ONLY });
    expect((await journeysForFormFor(o, f.Id as string)).map((j) => j.Id)).toEqual([mine.Id]);
  });

  it('"start a journey" creates a journey triggered by this form and clears the old sequence setting', async () => {
    const seq = await legacySeq();
    const f = await form({ SequenceId: seq });
    const r = await startJourneyForFormFor(editor, f.Id as string, {});
    expect(r.created).toBe(true);
    const j = await get(o, 'Automation', r.journeyId);
    expect(j).toMatchObject({ Kind: 'Journey', SubjectType: 'Contact', Status: 'Draft' });
    expect(j.Triggers).toEqual([expect.objectContaining({ kind: 'form.submitted', formId: f.Id })]);
    expect((await get(o, 'Form', f.Id as string)).SequenceId ?? null).toBeNull();
  });

  it('picks the form\'s existing journey instead of creating a second one, and refuses a journey that is not triggered by this form', async () => {
    const f = await form({ SequenceId: await legacySeq() });
    const mine = await createAutomation(o, { name: `Mine ${tag()}`, kind: 'Journey', subjectType: 'Contact', triggers: [{ id: 'f', kind: 'form.submitted', formId: f.Id as string }], graph: WAIT_ONLY });
    const manual = await createAutomation(o, { name: `Manual ${tag()}`, kind: 'Journey', subjectType: 'Contact', triggers: MANUAL, graph: WAIT_ONLY });
    expect(await code(startJourneyForFormFor(editor, f.Id as string, { journeyId: manual.Id as string }))).toBe('VALIDATION');
    expect((await get(o, 'Form', f.Id as string)).SequenceId).toBeTruthy();
    const r = await startJourneyForFormFor(editor, f.Id as string, {});
    expect(r).toEqual({ journeyId: mine.Id, created: false });
    expect((await get(o, 'Form', f.Id as string)).SequenceId ?? null).toBeNull();
    expect(await journeysForFormFor(o, f.Id as string)).toHaveLength(1);
  });

  it('needs automation.edit and marketing.edit, and changes nothing when refused', async () => {
    const f = await form({ SequenceId: await legacySeq() });
    expect(await code(startJourneyForFormFor(viewer, f.Id as string, {}))).toBe('PERMISSION_DENIED');
    expect((await get(o, 'Form', f.Id as string)).SequenceId).toBeTruthy();
    expect(await journeysForFormFor(o, f.Id as string)).toHaveLength(0);
  });

  describe('a fill on a form that still has the old setting', () => {
    beforeEach(() => { saved.base = process.env.OPS_BASE_URL; process.env.OPS_BASE_URL = 'https://ops.example.test'; });
    afterEach(() => { if (saved.base === undefined) delete process.env.OPS_BASE_URL; else process.env.OPS_BASE_URL = saved.base; });

    it('still stores the submission and emits form.submitted; nobody is enrolled in the old sequence', async () => {
      const seq = await legacySeq();
      const f = await form({ SequenceId: seq });
      const journey = await createAutomation(o, { name: `Fill ${tag()}`, kind: 'Journey', subjectType: 'Contact', triggers: [{ id: 'f', kind: 'form.submitted', formId: f.Id as string }], graph: WAIT_ONLY });
      await activateAutomation(o, journey.Id as string);
      const email = `${tag()}@prospect.example`;
      const r = await submitForm(o.db, {
        key: f.Key as string, values: { [HONEYPOT_FIELD]: '', email, first: 'Old' }, renderedAt: renderToken(new Date(NOW.getTime() - 15_000)), clientKey: tag().padEnd(16, 'k'),
        ip: '203.0.113.9', origin: 'https://ops.example.test', pageUrl: `https://ops.example.test/p/f/${String(f.Key)}`, referrer: '', now: NOW,
      } as never);
      expect(r).toBeDefined();
      const [s] = await rows<Row>(o.db, sql`select * from "form_submission" where "form_id" = ${f.Id as string}`);
      expect(s).toBeDefined();
      const cid = s!.contact_id as string;
      expect(await rows(o.db, sql`select 1 from "automation_signal" where "kind" = 'form.submitted' and "contact_id" = ${cid} and "dedupe_key" = ${`form:${String(s!.id)}`}`)).toHaveLength(1);
      expect(await rows(o.db, sql`select 1 from "enrollment" where "sequence_id" = ${seq} and "contact_id" = ${cid}`)).toHaveLength(0);
      await matchSignals(o, { now: NOW });
      expect(await runsOf(journey.Id as string)).toHaveLength(1);
    });
  });
});

describe('journey sends note the campaign member with source Journey', () => {
  beforeEach(() => { saved.inbox = process.env.MKT_SANDBOX_INBOX; process.env.MKT_SANDBOX_INBOX = 'sandbox-inbox@example.test'; process.env.OPS_BASE_URL = 'https://ops.example.test'; setEmailChannel(fakeProvider()); });
  afterEach(() => { if (saved.inbox === undefined) delete process.env.MKT_SANDBOX_INBOX; else process.env.MKT_SANDBOX_INBOX = saved.inbox; setEmailChannel(null); });

  it('a queued journey send makes the contact a Targeted member of the journey\'s campaign with Source Journey', async () => {
    const type = await create(o, 'SubscriptionType', { Name: `News ${tag()}`, PublicLabel: 'News', DefaultState: 'Subscribed' }, SYS);
    const e = await create(o, 'Email', { Name: `E ${tag()}`, Kind: 'Plain', Class: 'Marketing', SubscriptionTypeId: type.Id, Subject: 'Hi' }, SYS);
    const v = await create(o, 'EmailVersion', { Name: 'v1', EmailId: e.Id, VersionNumber: 1, Document: { version: 1, root: [], blocks: {} }, Subject: 'Hello', Html: '<html><body><p>Hi</p></body></html>', Text: 'Hi', Links: [], CheckResults: [] }, SYS);
    await update(o, 'Email', e.Id as string, { CurrentVersionId: v.Id, Status: 'Ready' }, SYS);
    const camp = await create(o, 'Campaign', { Name: `Src ${tag()}`, UtmCampaign: `src-${tag()}` }, SYS);
    const aut = await liveJourney(simpleCadenceGraph({ emails: 1, gapDays: 1, emailIds: [e.Id as string] }));
    await setCampaignFor(o, aut, camp.Id as string);
    const c = await contact();
    await enrolManually(o, { automationId: aut, subjectIds: [c], now: NOW });
    await tickAutomations(o, { now: NOW });
    const m = await rows<Row>(o.db, sql`select "status", "source" from "campaign_member" where "campaign_id" = ${camp.Id as string} and "contact_id" = ${c}`);
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ status: 'Targeted', source: 'Journey' });
    await dispatchDue(o, { now: new Date(NOW.getTime() + 60_000) });
  });
});

describe('form fill pointing at a Marketing or a Sales sequence', () => {
  const FIELDS2: FormField[] = [{ id: 'email', type: 'email', label: 'Work email', maps: 'Email', required: true }];
  const fill = async (f: Row, email: string) => submitForm(o.db, {
    key: f.Key as string, values: { [HONEYPOT_FIELD]: '', email }, renderedAt: renderToken(new Date(NOW.getTime() - 15_000)), clientKey: tag().padEnd(16, 'k'),
    ip: '203.0.113.10', origin: 'https://ops.example.test', pageUrl: `https://ops.example.test/p/f/${String(f.Key)}`, referrer: '', now: NOW,
  } as never);
  beforeEach(() => { process.env.OPS_BASE_URL = 'https://ops.example.test'; });

  it('a Marketing sequence is skipped without calling enroll and without an error log; the fill and form.submitted are unaffected', async () => {
    const seq = (await create(o, 'Sequence', { Name: `Old ${tag()}`, Kind: 'Marketing', Status: 'Draft', OwnerId: o.actor.userId }, SYS)).Id as string;
    const f0 = await createForm(o, { name: `Mk form ${tag()}`, fields: FIELDS2 });
    await updateForm(o, f0.Id as string, { UseTurnstile: false, AllowedOrigins: ['www.example.com'], SequenceId: seq });
    const f = await publishForm(o, f0.Id as string);
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await fill(f, `${tag()}@prospect.example`);
      expect(spy.mock.calls.filter((c) => String(c[0]).includes('[submit]'))).toEqual([]);
    } finally { spy.mockRestore(); }
    const [s] = await rows<Row>(o.db, sql`select * from "form_submission" where "form_id" = ${f.Id as string}`);
    expect(s).toBeDefined();
    expect(await rows(o.db, sql`select 1 from "automation_signal" where "kind" = 'form.submitted' and "dedupe_key" = ${`form:${String(s!.id)}`}`)).toHaveLength(1);
    expect(await rows(o.db, sql`select 1 from "enrollment" where "sequence_id" = ${seq}`)).toHaveLength(0);
  });
});

describe('contact page "Enrol in a sequence" options', () => {
  it('lists Sales sequences only', async () => {
    const mk = await create(o, 'Sequence', { Name: `Mk ${tag()}`, Kind: 'Marketing', Status: 'Draft', OwnerId: o.actor.userId }, SYS);
    const sales = await create(o, 'Sequence', { Name: `Sales ${tag()}`, Kind: 'Sales', Status: 'Draft', OwnerId: o.actor.userId }, SYS);
    const ids = (await salesSequenceOptions(o)).map((s) => String(s.Id));
    expect(ids).toContain(sales.Id);
    expect(ids).not.toContain(mk.Id);
  });
});
