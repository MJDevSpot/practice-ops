/**
 * P8.6 (handoff item 4): the marketing branch of the sequence engine is removed. Precondition (C3): the PM's read-only
 * production count at 2026-11-16T09:18Z found 0 marketing sequences (deleted included) and 0 live marketing enrolments.
 * What stays: creation, step saving, activation and enrolment refuse Marketing with MARKETING_SEQUENCES_RETIRED; historic
 * Marketing rows still load, report and display, read-only, as "Retired"; the tick never sends for a Marketing enrolment.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sequenceScreenMode } from '../src/app/(app)/marketing/sequences/ops';
import { rows, type Row } from '../src/db/client';
import { fakeProvider, setEmailChannel } from '../src/integrations/ses';
import { sequenceReport } from '../src/marketing/reports';
import {
  activateSequence, createSequence, enroll, exitEnrollment, pauseSequence, restartFromStep, saveStep, setExitRules, tickSequences,
} from '../src/marketing/sequences';
import type { Ctx } from '../src/platform/context';
import * as ledger from '../src/platform/ledger';
import { create, get } from '../src/platform/records';
import { addUser, seedLegacyMarketingSequence, world, type World } from './helpers';

const NOW = new Date('2026-11-16T15:00:00Z');
const H = 3_600_000;
const SYS = { system: true } as const;
const outcome = (p: Promise<unknown>) => p.then(() => 'OK', (e: { code?: string; details?: Record<string, unknown> }) => (e.details?.code as string | undefined) ?? e.code ?? String(e));

let w: World;
let o: Ctx;
let n = 0;
const ses = fakeProvider();

async function contact(): Promise<string> {
  n += 1;
  return (await create(o, 'Contact', { FirstName: 'Hist', LastName: `Retired${n}`, Email: `retired${n}@example.test` }, SYS)).Id as string;
}
/** A historic Marketing sequence, as the database could hold one from before Phase 7, with these live enrolments. */
const historic = (status: 'Draft' | 'Active' | 'Paused', enrolments: { contactId: string; stepNumber?: number }[] = []) => seedLegacyMarketingSequence(o, {
  name: `Historic nurture ${++n}`, status,
  steps: [{ stepNumber: 1, type: 'AutoEmail', delayMinutes: 0 }, { stepNumber: 2, type: 'Task', delayMinutes: 0, taskTitle: 'Call them' }],
  enrolments: enrolments.map((e) => ({ ...e, nextStepAt: NOW, enrolledAt: new Date(NOW.getTime() - 2 * H) })),
});

beforeAll(async () => {
  w = await world(NOW.toISOString());
  o = w.owner;
  setEmailChannel(ses);
}, 60_000);
afterAll(() => setEmailChannel(null));

describe('refusals that remain (MARKETING_SEQUENCES_RETIRED)', () => {
  it('createSequence refuses Marketing and writes nothing; Sales is still created', async () => {
    expect(await outcome(createSequence(o, { name: 'P8 nurture', kind: 'Marketing' }))).toBe('MARKETING_SEQUENCES_RETIRED');
    expect(await rows(o.db, sql`select 1 from "sequence" where "name" = 'P8 nurture'`)).toHaveLength(0);
    expect((await createSequence(o, { name: 'P8 outreach', kind: 'Sales' })).Kind).toBe('Sales');
  });

  it('saving a step on a Marketing sequence is refused and no step is written', async () => {
    const { sequenceId } = await historic('Draft');
    expect(await outcome(saveStep(o, sequenceId, { stepNumber: 3, type: 'Task', delayMinutes: 0, taskTitle: 'New' } as never))).toBe('MARKETING_SEQUENCES_RETIRED');
    expect(await rows(o.db, sql`select 1 from "sequence_step" where "sequence_id" = ${sequenceId} and "step_number" = 3`)).toHaveLength(0);
  });

  it('activation is refused for a Marketing sequence, even one with a live enrolment', async () => {
    const { sequenceId } = await historic('Draft');
    expect(await outcome(activateSequence(o, sequenceId))).toBe('MARKETING_SEQUENCES_RETIRED');
    const live = await historic('Paused', [{ contactId: await contact() }]);
    expect(await outcome(activateSequence(o, live.sequenceId))).toBe('MARKETING_SEQUENCES_RETIRED');
    expect((await get(o, 'Sequence', live.sequenceId)).Status).toBe('Paused');
  });

  it('enrolment is refused and nobody is enrolled', async () => {
    const { sequenceId } = await historic('Active');
    expect(await outcome(enroll(o, { sequenceId, contactIds: [await contact()], now: NOW }))).toBe('MARKETING_SEQUENCES_RETIRED');
    expect(await rows(o.db, sql`select 1 from "enrollment" where "sequence_id" = ${sequenceId}`)).toHaveLength(0);
  });

  it('pause, exit rules and restart are refused on a Marketing sequence (it is read-only)', async () => {
    const live = await historic('Active', [{ contactId: await contact() }]);
    expect(await outcome(pauseSequence(o, live.sequenceId))).toBe('MARKETING_SEQUENCES_RETIRED');
    expect(await outcome(setExitRules(o, { sequenceId: live.sequenceId, endForCompanyOnReply: true }))).toBe('MARKETING_SEQUENCES_RETIRED');
    expect(await outcome(restartFromStep(o, live.enrollmentIds, 1))).toBe('MARKETING_SEQUENCES_RETIRED');
    expect(await outcome(exitEnrollment(o, live.enrollmentIds[0]!, 'tidy up'))).toBe('MARKETING_SEQUENCES_RETIRED');
  });

  it('a person without marketing access still gets PERMISSION_DENIED first', async () => {
    const { ctx: contributor } = await addUser(w, 'Cass', 'Contributor');
    expect(await outcome(createSequence(contributor, { name: 'Nope', kind: 'Marketing' }))).toBe('PERMISSION_DENIED');
  });
});

describe('the tick has no marketing branch', () => {
  it('a stray live Marketing enrolment sends nothing, makes no task, and is ended Manual at the next tick', async () => {
    ses.reset();
    const [a, b] = [await contact(), await contact()];
    const { enrollmentIds } = await historic('Active', [{ contactId: a, stepNumber: 1 }, { contactId: b, stepNumber: 2 }]);
    await tickSequences(o, { now: NOW });
    expect(ses.accepted()).toHaveLength(0);
    expect(await rows(o.db, sql`select 1 from "send" where "enrollment_id" in (${enrollmentIds[0]!}, ${enrollmentIds[1]!})`)).toHaveLength(0);
    expect(await rows(o.db, sql`select 1 from "activity" where "import_key" like ${`seq:${enrollmentIds[1]!}:%`}`)).toHaveLength(0);
    const es = await rows<Row>(o.db, sql`select "status", "exit_reason" from "enrollment" where "id" in (${enrollmentIds[0]!}, ${enrollmentIds[1]!})`);
    expect(es.map((e) => [e.status, e.exit_reason])).toEqual([['Exited', 'Manual'], ['Exited', 'Manual']]);
  });
});

describe('historic rows stay readable', () => {
  it('a Marketing sequence, its enrolments with every exit reason, and its sends load and report', async () => {
    const { sequenceId } = await historic('Active');
    const reasons = ['Replied', 'CompanyReplied', 'Booked', 'DealCreated', 'Unsubscribed', 'Bounced', 'Goal', 'Manual', 'Completed'];
    for (const reason of reasons) {
      const c = await contact();
      const [eid] = await ledger.append(o, 'Enrollment', [{ SequenceId: sequenceId, ContactId: c, Kind: 'Marketing', Status: reason === 'Completed' ? 'Completed' : 'Exited',
        ExitReason: reason, ExitedAt: NOW.toISOString(), StepNumber: 1, EnrolledAt: new Date(NOW.getTime() - 48 * H).toISOString() }]);
      if (reason === 'Replied') {
        await ledger.append(o, 'Send', [{ ContactId: c, ToAddress: `retired${n}@example.test`, Origin: 'Sequence', EnrollmentId: eid, StepNumber: 1, Class: 'Marketing',
          Channel: 'Ses', Status: 'Sent', SentAt: new Date(NOW.getTime() - 40 * H).toISOString(), RepliedAt: NOW.toISOString(), DedupeKey: `e:${String(eid)}:1` }]);
      }
    }
    const seq = await get(o, 'Sequence', sequenceId);
    expect([seq.Kind, seq.Status]).toEqual(['Marketing', 'Active']);
    const es = await rows<Row>(o.db, sql`select "kind", "exit_reason" from "enrollment" where "sequence_id" = ${sequenceId}`);
    expect(es.map((e) => e.exit_reason).sort()).toEqual([...reasons].sort());
    expect(es.every((e) => e.kind === 'Marketing')).toBe(true);
    expect((await sequenceReport(o, sequenceId)).steps).toEqual([{ stepNumber: 1, sent: 1, replied: 1, bounced: 0, unsubscribed: 0, clicked: 0 }]);
  });
});

describe('the sequence screen shows a Marketing sequence read-only as Retired', () => {
  it('Marketing: Retired, no editing and no sending, whatever the grants; Sales: its own status and the sales grant', async () => {
    const { ctx: seller } = await addUser(w, 'Sela', 'Marketing');
    for (const status of ['Draft', 'Active', 'Paused', 'Archived']) {
      const m = sequenceScreenMode(o, { Kind: 'Marketing', Status: status });
      expect(m).toMatchObject({ retired: true, statusLabel: 'Retired', canEdit: false, canSend: false });
      expect(m.note).toMatch(/retired/i);
      expect(m.note).toMatch(/journey/i);
    }
    expect(sequenceScreenMode(o, { Kind: 'Sales', Status: 'Active' })).toEqual({ retired: false, statusLabel: 'Active', canEdit: true, canSend: true, note: null });
    expect(sequenceScreenMode(seller, { Kind: 'Sales', Status: 'Draft' })).toMatchObject({ retired: false, statusLabel: 'Draft',
      canEdit: seller.actor.grants.has('marketing.salesSequences'), canSend: seller.actor.grants.has('marketing.salesSequences') });
  });
});

describe('no reference to the removed paths', () => {
  const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(f) ? [p] : [];
  });
  it('the engine no longer sends through SES or keeps the live-enrolment exception', () => {
    const engine = readFileSync(join(__dirname, '..', 'src', 'marketing', 'sequences.ts'), 'utf8');
    expect(engine).not.toMatch(/from '\.\.\/integrations\/ses'/);
    expect(engine).not.toMatch(/'Ses'/);
    expect(engine).not.toMatch(/emailChannel\(/);
    for (const name of ['hasLiveEnrolments', 'defaultDomainId']) {
      const hits = files(join(__dirname, '..', 'src')).filter((f) => readFileSync(f, 'utf8').includes(name));
      expect(hits, name).toEqual([]);
    }
  });
});
