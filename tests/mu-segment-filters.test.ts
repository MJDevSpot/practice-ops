/** Package B.6 (#38): more segment filters, each against a seeded set. Fixed clock: world() now is 2026-11-12T15:00:00Z. */
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { fromRule, isReadOnly, toRule, type RuleField } from '../src/app/(app)/marketing/audiences/segments/rule-logic';
import { addDealContact } from '../src/crm/quotes';
import { rows, type Row } from '../src/db/client';
import { compileSegment, validateRules } from '../src/marketing/segments';
import type { SegmentRule } from '../src/marketing/types';
import type { Ctx } from '../src/platform/context';
import * as ledger from '../src/platform/ledger';
import { create, update } from '../src/platform/records';
import { world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const sync = (fn: () => unknown) => { try { fn(); return 'OK'; } catch (e) { return (e as { code?: string }).code ?? String(e); } };
const syncErr = (fn: () => unknown) => { try { fn(); } catch (e) { return e as { code?: string; details?: Record<string, unknown> }; } throw new Error('expected a throw'); };

let w: World;
let o: Ctx;
let n = 0;
const tag = () => `F${++n}x${Math.random().toString(36).slice(2, 8)}`;

beforeAll(async () => { w = await world(); o = w.owner; });

const contact = (input: Row = {}) => create(o, 'Contact', { LastName: 'Person', Email: `${tag().toLowerCase()}@filters.test`, ...input });
async function ids(rules: SegmentRule): Promise<string[]> {
  return (await rows<{ id: string }>(o.db, compileSegment(o, rules))).map((r) => r.id).sort();
}
const same = async (rules: SegmentRule, want: Row[]) => expect(await ids(rules)).toEqual(want.map((c) => c.Id as string).sort());
async function deal(input: Row): Promise<Row> {
  const [r] = await rows<{ pid: string; sid: string }>(o.db, sql`select p."id" as pid, s."id" as sid from "pipeline" p join "pipeline_stage" s on s."pipeline_id" = p."id" where p."is_default" and s."name" = 'Qualification'`);
  return create(o, 'Deal', { Name: `Deal ${tag()}`, PipelineId: r!.pid, StageId: r!.sid, ...input });
}
const day = (offset: number) => new Date(Date.parse('2026-11-12T15:00:00Z') + offset * 86_400_000).toISOString();

describe('deal fields', () => {
  it('match a contact through the deal primary contact', async () => {
    const big = await contact(); const small = await contact(); const none = await contact();
    await deal({ PrimaryContactId: big.Id, Amount: 50_000 });
    await deal({ PrimaryContactId: small.Id, Amount: 100 });
    const hi = await ids({ field: 'Deal.Amount', op: 'gte', value: 50_000 });
    expect(hi).toContain(big.Id); expect(hi).not.toContain(small.Id); expect(hi).not.toContain(none.Id);
    const lo = await ids({ field: 'Deal.Amount', op: 'lt', value: 1000 });
    expect(lo).toContain(small.Id); expect(lo).not.toContain(big.Id);
  });
  it('match a contact through a deal contact row', async () => {
    const lead = await contact(); const linked = await contact();
    const d = await deal({ PrimaryContactId: lead.Id, Amount: 777_001 });
    await addDealContact(o, { deal: d.Id as string, contact: linked.Id as string });
    await same({ field: 'Deal.Amount', op: 'eq', value: 777_001 }, [lead, linked]);
  });
  it('is validated like any field and refuses unknown deal fields', () => {
    expect(sync(() => validateRules({ field: 'Deal.Amount', op: 'gt', value: 1 }))).toBe('OK');
    expect(sync(() => validateRules({ field: 'Deal.Custom.Tier', op: 'eq', value: 'x' }))).toBe('OK');
    expect(sync(() => compileSegment(o, { field: 'Deal.NoSuchField', op: 'eq', value: 1 }))).toBe('VALIDATION');
  });
});

describe('relative dates', () => {
  it('withinLast and olderThan at a fixed now', async () => {
    const recent = await contact(); const old = await contact(); const never = await contact();
    await rows(o.db, sql`update "contact" set "last_engaged_at" = ${day(-5)}::timestamptz where "id" = ${recent.Id}`);
    await rows(o.db, sql`update "contact" set "last_engaged_at" = ${day(-45)}::timestamptz where "id" = ${old.Id}`);
    const within = await ids({ field: 'LastEngagedAt', op: 'withinLast', value: { days: 30 } });
    expect(within).toContain(recent.Id); expect(within).not.toContain(old.Id); expect(within).not.toContain(never.Id);
    const older = await ids({ field: 'LastEngagedAt', op: 'olderThan', value: { days: 30 } });
    expect(older).toContain(old.Id); expect(older).not.toContain(recent.Id); expect(older).not.toContain(never.Id);
  });
  it('works on a deal date', async () => {
    const c = await contact();
    await deal({ PrimaryContactId: c.Id, CloseDate: '2026-11-02' });
    expect(await ids({ field: 'Deal.CloseDate', op: 'withinLast', value: { days: 14 } })).toContain(c.Id);
    expect(await ids({ field: 'Deal.CloseDate', op: 'olderThan', value: { days: 14 } })).not.toContain(c.Id);
  });
  it('is validated', () => {
    expect(sync(() => validateRules({ field: 'LastEngagedAt', op: 'withinLast', value: { days: 30 } }))).toBe('OK');
    for (const value of [{ days: 0 }, { days: 1.5 }, { days: 4000 }, { days: '5' }, 30, 'x', null, {}, { days: 5, extra: 1 }]) {
      expect(sync(() => validateRules({ field: 'LastEngagedAt', op: 'olderThan', value }))).toBe('VALIDATION');
    }
    expect(sync(() => validateRules({ field: 'LastEngagedAt', op: 'withinLast' }))).toBe('VALIDATION');
  });
  it('refuses a field that is not a date', () => {
    expect(sync(() => compileSegment(o, { field: 'Title', op: 'withinLast', value: { days: 3 } }))).toBe('VALIDATION');
  });
});

describe('member of another segment', () => {
  it('matches live members and ignores people who left', async () => {
    const a = await contact(); const b = await contact();
    const inner = await create(o, 'Segment', { Name: `Inner ${tag()}`, Rules: { field: 'Email', op: 'notNull' } });
    const t = day(-1);
    await ledger.append(o, 'SegmentMember', [{ SegmentId: inner.Id, ContactId: a.Id, EnteredAt: t }, { SegmentId: inner.Id, ContactId: b.Id, EnteredAt: t, ExitedAt: t }]);
    await same({ inSegment: inner.Id as string }, [a]);
  });
  it('is validated', () => {
    expect(sync(() => validateRules({ inSegment: 'seg_abc123' }))).toBe('OK');
    expect(sync(() => validateRules({ inSegment: 5 }))).toBe('VALIDATION');
    expect(sync(() => validateRules({ inSegment: 'not an id' }))).toBe('VALIDATION');
  });
  it('refuses a segment that names itself, directly or through others, and a missing segment', async () => {
    const a = await create(o, 'Segment', { Name: `A ${tag()}`, Rules: { field: 'Email', op: 'notNull' } });
    const b = await create(o, 'Segment', { Name: `B ${tag()}`, Rules: { inSegment: a.Id } });
    const c = await create(o, 'Segment', { Name: `C ${tag()}`, Rules: { all: [{ field: 'Email', op: 'notNull' }, { inSegment: b.Id }] } });
    expect(await code(update(o, 'Segment', a.Id as string, { Rules: { inSegment: a.Id } }))).toBe('VALIDATION');
    expect(await code(update(o, 'Segment', a.Id as string, { Rules: { inSegment: b.Id } }))).toBe('VALIDATION');
    expect(await code(update(o, 'Segment', a.Id as string, { Rules: { not: { any: [{ inSegment: c.Id }] } } }))).toBe('VALIDATION');
    expect(await code(update(o, 'Segment', a.Id as string, { Rules: { field: 'Email', op: 'isNull' } }))).toBe('OK');
    expect(await code(create(o, 'Segment', { Name: `D ${tag()}`, Rules: { inSegment: 'seg_missing' } }))).toBe('VALIDATION');
  });
});

describe('subscription state', () => {
  const consent = (c: Row, action: string, source: string, at: number, typeId?: string) => ledger.append(o, 'ConsentEvent', [{
    ContactId: c.Id, EmailAddress: c.Email, Action: action, Source: source, Wording: 'test', OccurredAt: day(at), SubscriptionTypeId: typeId,
  }]);
  it('finds people opted out of everything, and clears on resubscribe', async () => {
    const out = await contact(); const back = await contact(); const fine = await contact();
    await consent(out, 'OptOut', 'OneClick', -3);
    await consent(back, 'OptOut', 'OneClick', -3);
    await consent(back, 'Resubscribe', 'PreferenceCentre', -2);
    const got = await ids({ subscription: { state: 'optedOut' } });
    expect(got).toContain(out.Id); expect(got).not.toContain(back.Id); expect(got).not.toContain(fine.Id);
    expect(await ids({ not: { subscription: { state: 'optedOut' } } })).toContain(fine.Id);
  });
  it('an import opt-in does not clear an opt-out', async () => {
    const c = await contact();
    await consent(c, 'OptOut', 'OneClick', -3);
    await consent(c, 'OptIn', 'Import', -2);
    expect(await ids({ subscription: { state: 'optedOut' } })).toContain(c.Id);
  });
  it('finds people opted out of one subscription type, or of all', async () => {
    const typeId = 'sub_news' + tag().replace(/[^A-Za-z0-9]/g, '');
    const one = await contact(); const all = await contact(); const none = await contact();
    await consent(one, 'OptOut', 'PreferenceCentre', -3, typeId);
    await consent(all, 'OptOut', 'OneClick', -3);
    const got = await ids({ subscription: { state: 'optedOut', typeId } });
    expect(got).toContain(one.Id); expect(got).toContain(all.Id); expect(got).not.toContain(none.Id);
    expect(await ids({ subscription: { state: 'optedOut' } })).not.toContain(one.Id);
  });
  it('is validated', () => {
    expect(sync(() => validateRules({ subscription: { state: 'optedOut', typeId: 'sub_abc' } }))).toBe('OK');
    for (const s of [{ state: 'in' }, {}, 'x', { state: 'optedOut', typeId: 'bad id' }, { state: 'optedOut', extra: 1 }]) {
      expect(sync(() => validateRules({ subscription: s }))).toBe('VALIDATION');
    }
  });
});

describe('in a journey or a sales sequence', () => {
  it('in a journey means a live run (Active or Waiting)', async () => {
    const live = await contact(); const waiting = await contact(); const done = await contact(); const other = await contact();
    const j = 'aut_j' + tag().replace(/[^A-Za-z0-9]/g, '');
    const run = (c: Row, status: string, extra: Row = {}) => ledger.append(o, 'AutomationRun', [{
      AutomationId: j, SubjectType: 'Contact', SubjectId: c.Id, ContactId: c.Id, Status: status, EntryNumber: 1, EnteredAt: day(-1), ...extra,
    }]);
    await run(live, 'Active'); await run(waiting, 'Waiting'); await run(done, 'Completed', { ExitedAt: day(-1), ExitReason: 'Completed' });
    await same({ inJourney: j }, [live, waiting]);
    expect(await ids({ not: { inJourney: j } })).toContain(other.Id);
  });
  it('in a sequence means a live enrolment (Active or Paused)', async () => {
    const seq = await create(o, 'Sequence', { Name: tag(), Kind: 'Sales' }, { system: true });
    const active = await contact(); const paused = await contact(); const exited = await contact();
    const enrol = (c: Row, Status: string, extra: Row = {}) => ledger.append(o, 'Enrollment', [{
      SequenceId: seq.Id, ContactId: c.Id, Kind: 'Sales', Status, StepNumber: 1, EnrolledAt: day(-2), ...extra,
    }]);
    await enrol(active, 'Active'); await enrol(paused, 'Paused'); await enrol(exited, 'Exited', { ExitedAt: day(-1), ExitReason: 'Manual' });
    await same({ inSequence: seq.Id as string }, [active, paused]);
  });
  it('is validated', () => {
    expect(sync(() => validateRules({ inJourney: 'aut_abc' }))).toBe('OK');
    expect(sync(() => validateRules({ inSequence: 'sqn_abc' }))).toBe('OK');
    expect(sync(() => validateRules({ inJourney: '' }))).toBe('VALIDATION');
    expect(sync(() => validateRules({ inSequence: { id: 1 } }))).toBe('VALIDATION');
    expect(syncErr(() => validateRules({ all: [{ inSequence: 'sqn_a' }, { inJourney: 7 }] })).details?.path).toBe('all[1].inJourney');
  });
});

describe('malformed rules stay refused', () => {
  it('mixing the new keys with others', () => {
    expect(sync(() => validateRules({ inSegment: 'seg_a', inList: 'lst_a' }))).toBe('VALIDATION');
    expect(sync(() => validateRules({ inJourney: 'aut_a', field: 'Email', op: 'notNull' }))).toBe('VALIDATION');
    expect(sync(() => validateRules({ field: 'Deal.Amount', op: 'withinLast', value: 3 }))).toBe('VALIDATION');
    expect(sync(() => validateRules({ field: 'Deal.', op: 'eq', value: 1 }))).toBe('VALIDATION');
  });
});

describe('the builder edits web, score and the new filters, and keeps unknown nodes as they are', () => {
  const fields: RuleField[] = [{ name: 'LifecycleStage', label: 'Stage', kind: 'Picklist', options: ['Lead', 'Customer'] }, { name: 'Deal.CloseDate', label: 'Deal: Close date', kind: 'Date' }];
  const trip = (r: SegmentRule) => toRule(fromRule(r), fields);
  const shapes: SegmentRule[] = [
    { web: { match: { type: 'PageView', pathPrefix: '/pricing' } as never, minCount: 3, days: 14 } },
    { web: { match: { type: 'FormSubmit', formId: 'frm_1' } as never, minCount: 1, days: 30 } },
    { score: { modelId: 'scm_1', dimension: 'fit', op: 'gte', value: 60 } },
    { score: { dimension: 'engagement', op: 'lt', value: 10 } },
    { score: { label: 'Hot' } },
    { engagement: { kind: 'opened', days: 30, emailId: 'eml_1' } },
    { inSegment: 'seg_1' },
    { subscription: { state: 'optedOut' } },
    { subscription: { state: 'optedOut', typeId: 'sub_1' } },
    { inJourney: 'aut_1' },
    { inSequence: 'sqn_1' },
    { field: 'Deal.CloseDate', op: 'withinLast', value: { days: 30 } },
    { field: 'Deal.CloseDate', op: 'olderThan', value: { days: 7 } },
  ];
  it('round-trips each shape and shows it as editable', () => {
    for (const r of shapes) { expect(trip(r)).toEqual(r); expect(isReadOnly(fromRule(r))).toBe(false); }
    const tree: SegmentRule = { all: [{ not: shapes[0]! }, { any: shapes.slice(1) }] };
    expect(trip(tree)).toEqual(tree);
  });
  it('an unknown node and a half-valid node are still held as is', () => {
    const odd: Record<string, unknown>[] = [
      { future: { x: 1 } }, { web: { match: { type: 'PageView' }, minCount: 1, days: 3, extra: 1 } }, { score: { label: 'Hot', dimension: 'fit' } },
      { inSegment: 'seg_1', foo: 1 }, { subscription: { state: 'optedOut', other: true } }, { field: 'Deal.CloseDate', op: 'withinLast', value: { days: 3, x: 1 } },
    ];
    for (const r of odd) { expect(isReadOnly(fromRule(r))).toBe(true); expect(trip(r as SegmentRule)).toEqual(r); }
  });
});
