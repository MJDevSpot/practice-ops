/** Package 6.F: parked follow-ups. Sequence ExitRules shape { onReply: 'email' | 'text' | 'any' } (default 'any'). */
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { createSequence, onCrmSignal, replyExitChannel } from '../src/marketing/sequences';
import type { Ctx } from '../src/platform/context';
import { systemCtx } from '../src/platform/jobs';
import * as ledger from '../src/platform/ledger';
import { create } from '../src/platform/records';
import { world, type World } from './helpers';

const NOW = new Date('2026-11-12T16:00:00Z');
let w: World;
let sys: Ctx;
let n = 0;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

async function contact(): Promise<string> {
  return (await create(w.owner, 'Contact', { LastName: `Replier ${++n}`, Email: `replier${n}@example.test` })).Id as string;
}
/** An Active sequence with the given ExitRules and one live enrolment (one per contact and kind) for a new contact. */
async function enrolled(exitRules: unknown): Promise<{ id: string; contactId: string }> {
  const contactId = await contact();
  const sq = await create(sys, 'Sequence', { Name: `Reply rules ${++n}`, Kind: 'Marketing', Status: 'Active', ExitRules: exitRules }, { system: true });
  const [id] = await ledger.append(sys, 'Enrollment', [{
    SequenceId: sq.Id, ContactId: contactId, Kind: 'Marketing', Status: 'Active', StepNumber: 1, EnrolledAt: '2026-11-10T10:00:00Z', NextStepAt: '2026-11-14T10:00:00Z',
  }]);
  return { id: id!, contactId };
}
const statusOf = async (id: string) => (await rows<Row>(w.handle.db, sql`select "status", "exit_reason" from "enrollment" where "id" = ${id}`))[0];

beforeAll(async () => {
  w = await world(NOW.toISOString());
  sys = await systemCtx(w.handle.db, NOW);
});

describe('ExitRules.onReply', () => {
  it('reads the shape: email, text or any; anything else (missing, old { onReply: true }, junk) is any', () => {
    expect(replyExitChannel({ onReply: 'email' })).toBe('email');
    expect(replyExitChannel({ onReply: 'text' })).toBe('text');
    expect(replyExitChannel({ onReply: 'any' })).toBe('any');
    for (const r of [null, undefined, {}, { onReply: true }, { onReply: 'sms' }, 'email', []]) expect(replyExitChannel(r)).toBe('any');
  });

  it('a text reply exits text and any sequences, not an email-only one', async () => {
    const emailOnly = await enrolled({ onReply: 'email' });
    const rest = [await enrolled({ onReply: 'text' }), await enrolled({ onReply: 'any' }), await enrolled(null), await enrolled({ onReply: true })];
    const r = await onCrmSignal(sys, { kind: 'reply', channel: 'text', contactIds: [emailOnly, ...rest].map((e) => e.contactId), at: NOW });
    expect(r.exited).toBe(4);
    expect(await statusOf(emailOnly.id)).toEqual({ status: 'Active', exit_reason: null });
    for (const e of rest) expect(await statusOf(e.id)).toEqual({ status: 'Exited', exit_reason: 'Replied' });
  });

  it('an email reply exits email and any sequences, not a text-only one', async () => {
    const textOnly = await enrolled({ onReply: 'text' });
    const rest = [await enrolled({ onReply: 'email' }), await enrolled({})];
    await onCrmSignal(sys, { kind: 'reply', channel: 'email', contactIds: [textOnly, ...rest].map((e) => e.contactId), at: NOW });
    expect(await statusOf(textOnly.id)).toEqual({ status: 'Active', exit_reason: null });
    for (const e of rest) expect(await statusOf(e.id)).toEqual({ status: 'Exited', exit_reason: 'Replied' });
  });

  it('a reply with no channel keeps the current behaviour: every live enrolment exits', async () => {
    const es = [await enrolled({ onReply: 'email' }), await enrolled({ onReply: 'text' })];
    await onCrmSignal(sys, { kind: 'reply', contactIds: es.map((e) => e.contactId), at: NOW });
    for (const e of es) expect((await statusOf(e.id))!.status).toBe('Exited');
  });

  it('createSequence stores onReply, defaults to any, and refuses an unknown channel', async () => {
    // #42: on sales sequences, the kind that can still be created; a Marketing one is refused whatever its rules.
    const s = await createSequence(w.owner, { name: `Email only ${++n}`, kind: 'Sales', exitRules: { onReply: 'email' } });
    expect(s.ExitRules).toEqual({ onReply: 'email' });
    const d = await createSequence(w.owner, { name: `Default ${++n}`, kind: 'Sales' });
    expect(replyExitChannel(d.ExitRules)).toBe('any');
    expect(await code(createSequence(w.owner, { name: `Bad ${++n}`, kind: 'Sales', exitRules: { onReply: 'fax' as 'any' } }))).toBe('VALIDATION');
    const retired = await createSequence(w.owner, { name: `Nurture ${++n}`, kind: 'Marketing', exitRules: { onReply: 'email' } })
      .then(() => 'OK', (e: { details?: { code?: string } }) => e.details?.code);
    expect(retired).toBe('MARKETING_SEQUENCES_RETIRED');
  });
});
