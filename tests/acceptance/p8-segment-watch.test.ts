/**
 * Phase 8 acceptance check 4 (package X): a watched segment (named by an Active journey's trigger) refreshes after a
 * record change within its five-minute bucket, through the record listener and the job runner, and its journey trigger
 * fires once per entry. A bulk edit through the list screen's bulk update stays bounded: one refresh job per watched
 * segment per bucket, and none for an unwatched segment.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { refreshFor, saveSegment } from '../../src/app/(app)/marketing/audiences/ops';
import { matchSignals } from '../../src/automation/signals';
import { activateAutomation, createAutomation } from '../../src/automation/versions';
import { bulkUpdate } from '../../src/crm/views';
import { rows, type Row } from '../../src/db/client';
import { resetSegmentWatchCache, SEGMENT_REFRESH_JOB } from '../../src/marketing/segment-watch';
import type { Ctx } from '../../src/platform/context';
import { tick as runJobs } from '../../src/platform/jobs';
import { create, update } from '../../src/platform/records';
import { at, MIN, NOW, restoreEnv, setEnv, setup, SYS, type Kit } from './kit';

let k: Kit;
let o: Ctx;
const when = (ms: number): Ctx => ({ ...o, now: at(ms) });
const bucket = (ms: number) => Math.floor(at(ms).getTime() / (5 * MIN));
const refreshJobs = (segmentId: string) => rows<{ dedupe_key: string; status: string }>(o.db, sql`
  select "dedupe_key", "status" from "job" where "kind" = ${SEGMENT_REFRESH_JOB} and "dedupe_key" like ${`segrefresh:${segmentId}:%`} order by "dedupe_key"`);
const members = async (segmentId: string) => (await rows<{ c: string }>(o.db, sql`
  select "contact_id" as "c" from "segment_member" where "segment_id" = ${segmentId} and "exited_at" is null`)).map((r) => r.c).sort();
const runsOf = async (automationId: string) => (await rows<{ s: string }>(o.db, sql`
  select "subject_id" as "s" from "automation_run" where "automation_id" = ${automationId}`)).map((r) => r.s).sort();
async function journeyOn(segmentId: string, name: string): Promise<Row> {
  const a = await createAutomation(o, {
    name, kind: 'Journey', subjectType: 'Contact', triggers: [{ id: 'in', kind: 'segment.entered', segmentId }],
    graph: { start: 'end', steps: { end: { id: 'end', type: 'exit', config: {} } } },
  });
  return activateAutomation(o, a.Id as string);
}

beforeAll(async () => {
  k = await setup();
  o = k.ctx;
  setEnv();
}, 120_000);
afterAll(() => { restoreEnv(); });

describe('done when: a watched segment refreshes after a record change within the bucket; a bulk edit stays bounded', () => {
  it('one edit: the refresh runs in the same bucket and the journey trigger fires once', async () => {
    const seg = await saveSegment(o, { name: 'Watched buyers', rules: { field: 'Title', op: 'eq', value: 'Head of Ops' } });
    const twin = await saveSegment(o, { name: 'Unwatched twin', rules: { field: 'Title', op: 'eq', value: 'Head of Ops' } });
    const ada = await create(o, 'Contact', { FirstName: 'Ada', LastName: 'Watch', Email: 'ada.watch@buyer.example' }, SYS);
    const j = await journeyOn(seg.Id as string, 'Welcome heads of ops');
    await refreshFor(o, seg.Id as string);
    await refreshFor(o, twin.Id as string);
    resetSegmentWatchCache();
    expect(await members(seg.Id as string)).toEqual([]);

    // A person edits the contact's title on the record screen (records.update): one job for the watched segment only.
    await update(when(MIN), 'Contact', ada.Id as string, { Title: 'Head of Ops' });
    expect(await refreshJobs(seg.Id as string)).toEqual([{ dedupe_key: `segrefresh:${seg.Id as string}:${bucket(MIN)}`, status: 'Queued' }]);
    expect(await refreshJobs(twin.Id as string)).toEqual([]);

    // The job runner picks it up within the bucket; no 15-minute wait.
    await runJobs(o.db, { now: at(2 * MIN), limit: 100 });
    expect(await members(seg.Id as string)).toEqual([ada.Id]);
    expect(await members(twin.Id as string)).toEqual([]); // unwatched: waits for its timer
    await matchSignals(o, { now: at(2 * MIN) });
    expect(await runsOf(j.Id as string)).toEqual([ada.Id]);

    // Another edit in a later bucket refreshes again; she is still in, so no second entry and no second run.
    await update(when(6 * MIN), 'Contact', ada.Id as string, { FirstName: 'Ada L.' });
    await runJobs(o.db, { now: at(7 * MIN), limit: 100 });
    await matchSignals(o, { now: at(7 * MIN) });
    expect((await refreshJobs(seg.Id as string)).length).toBe(2);
    expect(await runsOf(j.Id as string)).toEqual([ada.Id]);
  });

  it('a bulk edit of 300 contacts, twice in one bucket, queues one refresh per watched segment; everyone enters once', async () => {
    const seg = await saveSegment(o, { name: 'Bulk watched', rules: { field: 'Title', op: 'eq', value: 'Plant manager' } });
    const other = await saveSegment(o, { name: 'Bulk also watched', rules: { field: 'Title', op: 'eq', value: 'Nobody has this title' } });
    const unwatched = await saveSegment(o, { name: 'Bulk unwatched', rules: { field: 'Title', op: 'eq', value: 'Plant manager' } });
    const j = await journeyOn(seg.Id as string, 'Plant managers');
    await journeyOn(other.Id as string, 'Nobody');
    resetSegmentWatchCache();
    const ids: string[] = [];
    for (let i = 0; i < 300; i++) {
      ids.push((await create(o, 'Contact', { FirstName: `Bulk${i}`, LastName: 'Edit', Email: `bulk${i}@plant.example` }, SYS)).Id as string);
    }
    const t = 20 * MIN; // a fresh bucket
    // Creating the contacts was itself a change in an earlier bucket; clear those jobs so this bucket stands alone.
    await runJobs(o.db, { now: at(t - MIN), limit: 100 });
    const before = { seg: (await refreshJobs(seg.Id as string)).length, other: (await refreshJobs(other.Id as string)).length };

    expect(await bulkUpdate(when(t), { object: 'Contact', ids, values: { Title: 'Plant manager' }, dryRun: false })).toEqual({ changed: 300, errors: [] });
    expect(await bulkUpdate(when(t + 3 * MIN), { object: 'Contact', ids, values: { Department: 'Operations' }, dryRun: false })).toEqual({ changed: 300, errors: [] });
    const segJobs = (await refreshJobs(seg.Id as string)).slice(before.seg);
    expect(segJobs).toEqual([{ dedupe_key: `segrefresh:${seg.Id as string}:${bucket(t)}`, status: 'Queued' }]);
    expect((await refreshJobs(other.Id as string)).slice(before.other)).toHaveLength(1);
    expect(await refreshJobs(unwatched.Id as string)).toEqual([]);

    await runJobs(o.db, { now: at(t + 4 * MIN), limit: 100 });
    expect(await members(seg.Id as string)).toEqual([...ids].sort());
    expect(await members(unwatched.Id as string)).toEqual([]);
    await matchSignals(o, { now: at(t + 4 * MIN) });
    expect(await runsOf(j.Id as string)).toEqual([...ids].sort());
  }, 120_000);
});
