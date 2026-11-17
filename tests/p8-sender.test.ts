/** P8.2 (#39, risk: the from address): sender identity, default domain, disable and remove, DMARC steps, warm-up edit, send as owner. */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { checkVersion, senderCheck } from '../src/marketing/checks';
import {
  dailyDomainCheck, disableDomain, dmarcSteps, removeDomain, senderOptions, setDefaultDomain, setEmailSender, updateSendingDomain,
} from '../src/marketing/domains';
import { tickAutomations, enrolManually } from '../src/automation/engine';
import { activateAutomation, createAutomation } from '../src/automation/versions';
import { createBroadcast, scheduleBroadcast, snapshotBroadcast, updateBroadcast } from '../src/marketing/broadcast';
import { evaluate } from '../src/marketing/gate';
import { addToList } from '../src/marketing/lists';
import type { GateDecision } from '../src/marketing/types';
import { mergeForRecipient } from '../src/marketing/merge';
import { P8_TOOLS } from '../src/mcp/p8-tools';
import { runTool, TOOLS } from '../src/mcp/tools';
import type { Ctx } from '../src/platform/context';
import * as ledger from '../src/platform/ledger';
import { systemCtx } from '../src/platform/jobs';
import { create, get, query, update } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const NOW = new Date('2026-11-12T15:00:00Z');
const DAY = 86_400_000;
const SYS = { system: true } as const;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

let w: World;
let ctx: Ctx;
let marketer: Ctx;
let sam: Row;
let pat: Row;
let subType: string;
const d = {} as Record<string, string>;
let n = 0;
const env = { ...process.env };

async function domain(name: string, values: Record<string, unknown> = {}): Promise<string> {
  return (await create(ctx, 'SendingDomain', { Name: name, Purpose: 'Sending', Status: 'Verified', ...values }, SYS)).Id as string;
}
async function email(values: Record<string, unknown> = {}): Promise<Row> {
  n += 1;
  return create(ctx, 'Email', { Name: `Sender test ${n}`, Kind: 'Plain', Class: 'Marketing', SubscriptionTypeId: subType, ...values }, SYS);
}
/** A Ready email with a stored, check-clean version. */
async function readyEmail(values: Record<string, unknown> = {}): Promise<{ email: Row; version: Row }> {
  const e = await email(values);
  const v = await create(ctx, 'EmailVersion', {
    Name: `v${n}`, EmailId: e.Id, VersionNumber: 1, Document: {}, Subject: 'Hello', Html: '<p>Hello</p>', Text: 'Hello', CheckResults: [],
  }, SYS);
  await update(ctx, 'Email', e.Id as string, { CurrentVersionId: v.Id, Status: 'Ready' }, SYS);
  return { email: await get(ctx, 'Email', e.Id as string), version: v };
}
const version = (e: Row): Row => ({
  Id: `emv_01JD5W3Q8Y2M4V6X9Z0A1B2C${String(n).padStart(2, '0')}`, EmailId: e.Id, VersionNumber: 1, Document: {},
  Subject: 'Hi', Text: 'Hi {{ contact.FirstName }}', Links: [],
});
const send = (extra: Record<string, unknown> = {}): Row => ({
  Id: 'snd_01JD5W3Q8Y2M4V6X9Z0A1B2C3D', ToAddress: 'pat@example.com', Class: 'Marketing', Channel: 'Ses', SendingDomainId: d.primary, ...extra,
});
async function fromOf(e: Row, contact: Row = pat, extra: Record<string, unknown> = {}): Promise<{ from: string; replyTo?: string }> {
  const m = await mergeForRecipient(ctx, { version: version(e), send: send(extra), contact, sender: sam });
  return { from: m.from, ...(m.replyTo ? { replyTo: m.replyTo } : {}) };
}
const domainOf = (from: string) => /@([^>]+)>$/.exec(from)![1]!;
const defaults = async () => (await query(ctx, 'SendingDomain', { where: [{ field: 'IsDefault', value: true }], fields: ['Name'], limit: 10 })).records.map((r) => r.Name);

beforeAll(async () => {
  w = await world(NOW.toISOString());
  ctx = w.owner;
  process.env.OPS_BASE_URL = 'https://ops.example.test';
  marketer = (await addUser(w, 'Marta', 'Marketing')).ctx;
  sam = (await addUser(w, 'Sam', 'Marketing')).user;
  subType = (await query(ctx, 'SubscriptionType', { limit: 1 })).records[0]!.Id as string;
  d.primary = await domain('mail.example.test', {
    IsDefault: true, FromLocalPart: 'hello', FromName: 'Team', AllowedSenders: [{ localPart: 'news', name: 'News desk' }, { localPart: 'sam' }],
  });
  d.second = await domain('send.example.test', { FromLocalPart: 'hi', FromName: 'Second' });
  d.pending = await domain('pending.example.test', { Status: 'Pending', FromLocalPart: 'hello' });
  d.links = await domain('go.example.test', { Purpose: 'Links' });
  pat = { ...(await create(ctx, 'Contact', { FirstName: 'Pat', LastName: 'Lee', Email: 'pat@example.com' }, SYS)), OwnerId: sam.Id };
});
afterAll(() => { process.env = { ...env }; });

describe('updateSendingDomain', () => {
  it('edits the from local part, from name, reply-to, allowed senders, warm-up plan and DMARC stage', async () => {
    const id = await domain('edit.example.test');
    const r = await updateSendingDomain(ctx, {
      domainId: id, fromLocalPart: 'Team', fromName: 'The team', replyTo: 'replies@example.test',
      allowedSenders: [{ localPart: 'news', name: 'News' }, { localPart: 'support' }], warmupPlan: [50, 100, 200], dmarcStage: 'Quarantine',
    });
    expect(r.FromLocalPart).toBe('team');
    expect(r.FromName).toBe('The team');
    expect(r.ReplyTo).toBe('replies@example.test');
    expect(r.AllowedSenders).toEqual([{ localPart: 'news', name: 'News' }, { localPart: 'support' }]);
    expect(r.WarmupPlan).toEqual([50, 100, 200]);
    expect(r.DmarcStage).toBe('Quarantine');
    const cleared = await updateSendingDomain(ctx, { domainId: id, replyTo: null, warmupPlan: null });
    expect(cleared.ReplyTo ?? null).toBeNull();
    expect(cleared.WarmupPlan ?? null).toBeNull();
  });

  it('refuses bad local parts, names with line breaks, bad reply-to, duplicate senders and a warm-up plan that is not positive whole numbers', async () => {
    const id = await domain('bad.example.test');
    expect(await code(updateSendingDomain(ctx, { domainId: id, fromLocalPart: 'a b' }))).toBe('VALIDATION');
    expect(await code(updateSendingDomain(ctx, { domainId: id, fromLocalPart: 'x@evil.test' }))).toBe('VALIDATION');
    expect(await code(updateSendingDomain(ctx, { domainId: id, fromName: 'Team\r\nBcc: x@evil.test' }))).toBe('VALIDATION');
    expect(await code(updateSendingDomain(ctx, { domainId: id, replyTo: 'not an address' }))).toBe('VALIDATION');
    expect(await code(updateSendingDomain(ctx, { domainId: id, allowedSenders: [{ localPart: 'a' }, { localPart: 'A' }] }))).toBe('VALIDATION');
    expect(await code(updateSendingDomain(ctx, { domainId: id, allowedSenders: [{ localPart: 'bad..dots' }] }))).toBe('VALIDATION');
    for (const plan of [[], [10, 0], [10, -5], [1.5], [Number.NaN]]) {
      expect(await code(updateSendingDomain(ctx, { domainId: id, warmupPlan: plan })), JSON.stringify(plan)).toBe('VALIDATION');
    }
    const row = await get(ctx, 'SendingDomain', id);
    expect(row.FromLocalPart).toBe('hello');
  });

  it('needs marketing.configure, and a links domain has no sender identity', async () => {
    expect(await code(updateSendingDomain(marketer, { domainId: d.second!, fromName: 'Nope' }))).toBe('PERMISSION_DENIED');
    expect(await code(updateSendingDomain(ctx, { domainId: d.links!, fromLocalPart: 'hello' }))).toBe('VALIDATION');
  });
});

describe('setDefaultDomain', () => {
  it('takes Verified Sending domains only and keeps exactly one default', async () => {
    expect(await code(setDefaultDomain(ctx, d.pending!))).toBe('VALIDATION');
    expect(await code(setDefaultDomain(ctx, d.links!))).toBe('VALIDATION');
    expect(await code(setDefaultDomain(marketer, d.second!))).toBe('PERMISSION_DENIED');
    await setDefaultDomain(ctx, d.second!);
    expect(await defaults()).toEqual(['send.example.test']);
    await setDefaultDomain(ctx, d.primary!);
    expect(await defaults()).toEqual(['mail.example.test']);
  });
});

describe('fromAddress', () => {
  it('sends from the email\'s verified domain and an allowed sender', async () => {
    const e = await email({ SendingDomainId: d.primary, FromLocalPart: 'news' });
    expect((await fromOf(e)).from).toBe('News desk <news@mail.example.test>');
    const own = await email({ SendingDomainId: d.second, FromLocalPart: 'hi', FromName: 'Hand set' });
    expect((await fromOf(own)).from).toBe('Hand set <hi@send.example.test>');
  });

  it('a blank sender uses the default domain and its FromLocalPart', async () => {
    expect((await fromOf(await email())).from).toBe('Team <hello@mail.example.test>');
  });

  it('refuses a local part that is not an allowed sender (no silent fallback to the default)', async () => {
    const e = await email({ SendingDomainId: d.second, FromLocalPart: 'ceo' });
    expect(await code(fromOf(e))).toBe('UNAVAILABLE');
  });

  it('refuses an email naming an unverified, disabled, removed or links domain; never falls back to the default', async () => {
    expect(await code(fromOf(await email({ SendingDomainId: d.pending, FromLocalPart: 'hello' })))).toBe('UNAVAILABLE');
    const off = await domain('off.example.test', { Status: 'Disabled' });
    expect(await code(fromOf(await email({ SendingDomainId: off })))).toBe('UNAVAILABLE');
    const gone = await domain('gone.example.test');
    const onGone = await email({ SendingDomainId: gone });
    await rows(ctx.db, sql`update "sending_domain" set "is_deleted" = true where "id" = ${gone}`);
    expect(await code(fromOf(onGone))).toBe('UNAVAILABLE');
    expect(await code(fromOf(await email({ SendingDomainId: d.links })))).toBe('UNAVAILABLE');
    // A blank SendingDomainId uses the default, whatever the send row names.
    expect(domainOf((await fromOf(await email(), pat, { SendingDomainId: d.pending })).from)).toBe('mail.example.test');
  });

  it('refuses to merge when there is no verified default domain', async () => {
    await update(ctx, 'SendingDomain', d.primary!, { Status: 'Pending' }, SYS);
    try {
      expect(await code(fromOf(await email()))).toBe('UNAVAILABLE');
      expect(await code(fromOf(await email({ SendingDomainId: d.pending })))).toBe('UNAVAILABLE');
    } finally {
      await update(ctx, 'SendingDomain', d.primary!, { Status: 'Verified' }, SYS);
    }
  });
});

describe('send as the contact\'s owner (Q1)', () => {
  it('uses the owner\'s allowed sender address on the email\'s verified domain', async () => {
    const e = await email({ SendingDomainId: d.primary, SendAsOwner: true });
    const r = await fromOf(e);
    expect(r.from).toBe('Sam <sam@mail.example.test>');
    expect(r.replyTo).toBe('sam@example.test');
  });

  it('falls back to the email\'s own sender when the owner is not an allowed sender', async () => {
    const e = await email({ SendingDomainId: d.second, FromLocalPart: 'hi', SendAsOwner: true });
    expect((await fromOf(e)).from).toBe('Second <hi@send.example.test>');
  });

  it('falls back when the owner\'s address is on an unrelated domain, or the contact has no owner', async () => {
    const other = await create(ctx, 'User', { FirstName: 'Sam', LastName: 'Elsewhere', Email: 'sam@elsewhere.test', UserType: 'Contractor' });
    const e = await email({ SendingDomainId: d.primary, FromLocalPart: 'news', SendAsOwner: true });
    expect((await fromOf(e, { ...pat, OwnerId: other.Id })).from).toBe('News desk <news@mail.example.test>');
    expect((await fromOf(e, { ...pat, OwnerId: null })).from).toBe('News desk <news@mail.example.test>');
  });

  it('never sends as the owner on an unverified domain', async () => {
    await update(ctx, 'SendingDomain', d.pending!, { AllowedSenders: [{ localPart: 'sam' }] }, SYS);
    const e = await email({ SendingDomainId: d.pending, SendAsOwner: true });
    expect(await code(fromOf(e))).toBe('UNAVAILABLE');
  });
});

describe('editor sender picker', () => {
  it('lists verified sending domains with their allowed senders', async () => {
    const opts = await senderOptions(marketer);
    const primary = opts.find((o) => o.id === d.primary)!;
    expect(primary.isDefault).toBe(true);
    expect(primary.senders.map((s) => s.localPart)).toEqual(['hello', 'news', 'sam']);
    expect(opts.some((o) => o.id === d.pending || o.id === d.links)).toBe(false);
  });

  it('saves a domain and an allowed sender, refuses others, and saves the send-as-owner switch', async () => {
    const e = await email();
    const r = await setEmailSender(marketer, { emailId: e.Id as string, sendingDomainId: d.primary!, fromLocalPart: 'news', sendAsOwner: true });
    expect([r.SendingDomainId, r.FromLocalPart, r.SendAsOwner]).toEqual([d.primary, 'news', true]);
    expect(await code(setEmailSender(marketer, { emailId: e.Id as string, sendingDomainId: d.primary!, fromLocalPart: 'ceo' }))).toBe('VALIDATION');
    expect(await code(setEmailSender(marketer, { emailId: e.Id as string, sendingDomainId: d.pending! }))).toBe('VALIDATION');
    expect(await code(setEmailSender(marketer, { emailId: e.Id as string, sendingDomainId: d.links! }))).toBe('VALIDATION');
    const cleared = await setEmailSender(marketer, { emailId: e.Id as string, sendingDomainId: null, sendAsOwner: false });
    expect([cleared.SendingDomainId ?? null, cleared.FromLocalPart ?? null, cleared.SendAsOwner]).toEqual([null, null, false]);
  });
});

describe('pre-send sender check', () => {
  it('passes a verified domain and allowed sender, fails an unusable domain or a sender that is not allowed', async () => {
    expect(await senderCheck(ctx, await email({ SendingDomainId: d.primary, FromLocalPart: 'news' }))).toEqual([]);
    expect((await senderCheck(ctx, await email({ SendingDomainId: d.pending }))).map((r) => [r.code, r.level])).toEqual([['sending_domain_unusable', 'error']]);
    expect((await senderCheck(ctx, await email({ SendingDomainId: d.primary, FromLocalPart: 'ceo' }))).map((r) => r.code)).toEqual(['from_address_not_allowed']);
  });
});

describe('disableDomain', () => {
  it('is refused for the default while no other domain is Verified', async () => {
    const others = await rows<{ id: string }>(ctx.db, sql`select "id" from "sending_domain" where "status" = 'Verified' and not "is_deleted" and "id" <> ${d.primary!}`);
    for (const o of others) await update(ctx, 'SendingDomain', o.id, { Status: 'Failed' }, SYS);
    try {
      expect(await code(disableDomain(ctx, d.primary!))).toBe('CONFLICT');
      expect((await get(ctx, 'SendingDomain', d.primary!)).Status).toBe('Verified');
    } finally {
      for (const o of others) await update(ctx, 'SendingDomain', o.id, { Status: 'Verified' }, SYS);
    }
  });

  it('needs marketing.configure', async () => {
    expect(await code(disableDomain(marketer, d.second!))).toBe('PERMISSION_DENIED');
  });

  it('disables a domain; a Ready email on it fails its pre-send check; sends never use it', async () => {
    const id = await domain('soon-off.example.test', { AllowedSenders: [{ localPart: 'promo' }] });
    const { email: e, version: v } = await readyEmail({ SendingDomainId: id, FromLocalPart: 'promo' });
    expect((await fromOf(e)).from).toContain('@soon-off.example.test');
    const r = await disableDomain(ctx, id);
    expect(r.Status).toBe('Disabled');
    const after = await get(ctx, 'Email', e.Id as string);
    expect(after.Status).toBe('Draft');
    const stored = await get(ctx, 'EmailVersion', v.Id as string);
    expect((stored.CheckResults as { code: string; level: string }[]).filter((c) => c.level === 'error').map((c) => c.code)).toContain('sending_domain_unusable');
    expect((await checkVersion(ctx, v.Id as string)).map((c) => c.code)).toContain('sending_domain_unusable');
    expect(await code(fromOf(after))).toBe('UNAVAILABLE');
    expect(await code(setDefaultDomain(ctx, id))).toBe('VALIDATION');
  });

  it('disabling the default moves the default to another Verified domain', async () => {
    const a = await domain('a-default.example.test');
    await setDefaultDomain(ctx, a);
    await disableDomain(ctx, a);
    const now = await defaults();
    expect(now).toHaveLength(1);
    expect(now[0]).not.toBe('a-default.example.test');
    await setDefaultDomain(ctx, d.primary!);
  });
});

describe('removeDomain', () => {
  it('is refused while a Scheduled or Sending broadcast or a Ready email names it, then soft-deletes it', async () => {
    const id = await domain('remove-me.example.test');
    const draft = await email({ SendingDomainId: id });
    const { email: ready } = await readyEmail({ SendingDomainId: id });
    expect(await code(removeDomain(ctx, id))).toBe('CONFLICT');
    await update(ctx, 'Email', ready.Id as string, { Status: 'Draft' }, SYS);
    const b = await create(ctx, 'Broadcast', { Name: 'Uses remove-me', EmailId: draft.Id, Status: 'Scheduled', ScheduledAt: new Date(NOW.getTime() + DAY).toISOString() }, SYS);
    expect(await code(removeDomain(ctx, id))).toBe('CONFLICT');
    await update(ctx, 'Broadcast', b.Id as string, { Status: 'Sending' }, SYS);
    expect(await code(removeDomain(ctx, id))).toBe('CONFLICT');
    await update(ctx, 'Broadcast', b.Id as string, { Status: 'Sent' }, SYS);
    expect(await code(removeDomain(marketer, id))).toBe('PERMISSION_DENIED');
    await removeDomain(ctx, id);
    const [row] = await rows<{ is_deleted: boolean }>(ctx.db, sql`select "is_deleted" from "sending_domain" where "id" = ${id}`);
    expect(row!.is_deleted).toBe(true);
    expect((await get(ctx, 'Email', draft.Id as string)).SendingDomainId ?? null).toBeNull();
    expect(await code(get(ctx, 'SendingDomain', id))).toBe('NOT_FOUND');
  });
});

describe('DMARC steps', () => {
  const monitor = 'v=DMARC1; p=none; rua=mailto:dmarc@example.test';
  const quarantine = 'v=DMARC1; p=quarantine; rua=mailto:dmarc@example.test';
  const reject = 'v=DMARC1; p=reject; rua=mailto:dmarc@example.test';
  const base: Row = { Id: 'sdm_x', Name: 'mail.example.test', Purpose: 'Sending', Status: 'Verified', DmarcStage: 'None' };

  it('lists Monitor, Quarantine and Reject with the exact TXT value for the _dmarc host', () => {
    const s = dmarcSteps(base, NOW);
    expect(s.map((x) => x.step)).toEqual(['Monitor', 'Quarantine', 'Reject']);
    expect(s.map((x) => x.record)).toEqual([monitor, quarantine, reject]);
    expect(s.every((x) => x.reason.includes('_dmarc.mail.example.test'))).toBe(true);
    expect(dmarcSteps({ ...base, Name: 'example.test' }, NOW)[1]!.record).toBe(quarantine);
  });

  it('the next step is ready only once CleanSince is at least a month old', () => {
    const ready = (row: Row, at = NOW) => dmarcSteps(row, at).map((x) => x.ready);
    expect(ready(base)).toEqual([true, false, false]);
    expect(ready({ ...base, CleanSince: '2026-10-20' })).toEqual([true, false, false]);
    expect(ready({ ...base, CleanSince: '2026-10-12' })).toEqual([true, true, false]);
    expect(ready({ ...base, CleanSince: '2026-10-12', Status: 'Failed' })).toEqual([true, false, false]);
    expect(ready({ ...base, DmarcStage: 'Quarantine', CleanSince: '2026-11-01' })).toEqual([true, true, false]);
    expect(ready({ ...base, DmarcStage: 'Quarantine', CleanSince: '2026-10-01' })).toEqual([true, true, true]);
    expect(ready({ ...base, DmarcStage: 'Reject' })).toEqual([true, true, true]);
  });

  it('the daily check sets CleanSince, clears it on failure, and reminds once when the next step is ready', async () => {
    const id = await domain('dmarc.example.test');
    const failing = await domain('failing.example.test', { Status: 'Failed', CleanSince: '2026-09-01' });
    const sys = (at: Date) => systemCtx(ctx.db, at);
    await dailyDomainCheck(await sys(NOW));
    expect(String((await get(ctx, 'SendingDomain', id)).CleanSince).slice(0, 10)).toBe('2026-11-12');
    expect((await get(ctx, 'SendingDomain', failing)).CleanSince ?? null).toBeNull();
    const reminders = () => rows<{ n: number }>(ctx.db, sql`select count(*)::int as "n" from "notification" where "target_id" = ${id}`).then((r) => r[0]!.n);
    await dailyDomainCheck(await sys(new Date(NOW.getTime() + 20 * DAY)));
    expect(await reminders()).toBe(0);
    const first = await dailyDomainCheck(await sys(new Date(NOW.getTime() + 31 * DAY)));
    expect(first.reminded).toBeGreaterThan(0);
    const after = await reminders();
    expect(after).toBeGreaterThan(0);
    await dailyDomainCheck(await sys(new Date(NOW.getTime() + 32 * DAY)));
    await dailyDomainCheck(await sys(new Date(NOW.getTime() + 33 * DAY)));
    expect(await reminders()).toBe(after);
    const [note] = await rows<{ title: string; user_id: string }>(ctx.db, sql`select "title", "user_id" from "notification" where "target_id" = ${id} limit 1`);
    expect(note!.title).toContain('Quarantine');
    expect(note!.user_id).toBe(ctx.actor.userId);
  });

  it('moving to the next stage restarts the clean month', async () => {
    const id = await domain('stage.example.test', { CleanSince: '2026-09-01' });
    const r = await updateSendingDomain(ctx, { domainId: id, dmarcStage: 'Quarantine' });
    expect(r.CleanSince ?? null).toBeNull();
    expect(dmarcSteps(r, NOW).map((x) => x.ready)).toEqual([true, true, false]);
  });
});

describe('warm-up edit', () => {
  it('the edited plan is obeyed by the gate\'s warm-up limit', async () => {
    const e = await email();
    const b = (await create(ctx, 'Broadcast', { Name: 'Warm-up broadcast', EmailId: e.Id, Status: 'Sending' }, SYS)).Id as string;
    await update(ctx, 'SendingDomain', d.primary!, { WarmupStartedOn: '2026-11-12' }, SYS);
    try {
      await updateSendingDomain(ctx, { domainId: d.primary!, warmupPlan: [2, 500] });
      await ledger.append(ctx, 'Send', [1, 2].map((i) => ({
        Origin: 'Broadcast', Class: 'Marketing', Channel: 'Ses', Status: 'Sent', SentAt: new Date(NOW.getTime() - 3_600_000).toISOString(),
        ContactId: pat.Id, ToAddress: `w${i}@example.test`, EmailId: e.Id, SendingDomainId: d.primary, DedupeKey: `warm:${i}`,
      })));
      const c = await create(ctx, 'Contact', { FirstName: 'W', LastName: 'Up', Email: 'warm@example.test' }, SYS);
      const [x] = await evaluate(ctx, [{ source: { broadcastId: b }, contactId: c.Id as string, address: 'warm@example.test', channel: 'Ses', now: NOW }]);
      expect(x!.outcome === 'defer' && x!.reason).toBe('domain_daily_limit');
      await updateSendingDomain(ctx, { domainId: d.primary!, warmupPlan: [5, 500] });
      const [y] = await evaluate(ctx, [{ source: { broadcastId: b }, contactId: c.Id as string, address: 'warm@example.test', channel: 'Ses', now: NOW }]);
      expect(y!.outcome).toBe('send');
    } finally {
      await update(ctx, 'SendingDomain', d.primary!, { WarmupStartedOn: null, WarmupPlan: null }, SYS);
    }
  });
});

describe('update_sending_domain tool', () => {
  it('is a write tool in P8_TOOLS and TOOLS that edits identity only (no disable or remove)', async () => {
    const t = P8_TOOLS.find((x) => x.name === 'update_sending_domain')!;
    expect(t.kind).toBe('write');
    expect(TOOLS.some((x) => x.name === 'update_sending_domain')).toBe(true);
    expect(Object.keys(t.input).sort()).toEqual(['allowedSenders', 'dmarcStage', 'domainId', 'fromLocalPart', 'fromName', 'replyTo', 'warmupPlan']);
    const id = await domain('tool.example.test');
    const out = (await runTool(ctx, t, { domainId: id, fromName: 'Tool set', allowedSenders: [{ localPart: 'events' }] }) as { result: Row }).result;
    expect(out.FromName).toBe('Tool set');
    expect((await get(ctx, 'SendingDomain', id)).AllowedSenders).toEqual([{ localPart: 'events' }]);
    expect(await code(runTool(marketer, t, { domainId: id, fromName: 'Nope' }))).toBe('PERMISSION_DENIED');
  });
});

// ── The send's domain: verified, warm-up limited and health-counted against the email's own domain ──────────
describe('the send uses the email\'s domain', () => {
  const outcome = (x: GateDecision) => (x.outcome === 'send' ? 'send' : x.reason);
  const detail = (x: GateDecision) => (x.outcome === 'block' ? x.detail : '');
  async function sendingBroadcast(e: Row): Promise<string> {
    return (await create(ctx, 'Broadcast', { Name: `Domain broadcast ${(n += 1)}`, EmailId: e.Id, Status: 'Sending' }, SYS)).Id as string;
  }
  async function person(): Promise<{ id: string; email: string }> {
    n += 1;
    const c = await create(ctx, 'Contact', { FirstName: 'D', LastName: `Domain${n}`, Email: `domain${n}@example.test` }, SYS);
    return { id: c.Id as string, email: `domain${n}@example.test` };
  }
  const bc = (b: string, c: { id: string; email: string }) => ({ source: { broadcastId: b }, contactId: c.id, address: c.email, channel: 'Ses' as const, now: NOW });

  it('an email on a second verified domain is warm-up limited by that domain\'s plan; the default domain is not', async () => {
    const own = await domain('warm2.example.test', { WarmupStartedOn: '2026-11-12', WarmupPlan: [2] });
    const onOwn = await sendingBroadcast(await email({ SendingDomainId: own }));
    const onDefault = await sendingBroadcast(await email());
    await ledger.append(ctx, 'Send', [{
      Origin: 'Broadcast', Class: 'Marketing', Channel: 'Ses', Status: 'Sent', SentAt: new Date(NOW.getTime() - 3_600_000).toISOString(),
      ContactId: pat.Id, ToAddress: 'warm2@example.test', SendingDomainId: own, DedupeKey: `warm2:${n}`,
    }]);
    const [a, b, c, x, y] = await evaluate(ctx, [bc(onOwn, await person()), bc(onOwn, await person()), bc(onOwn, await person()),
      bc(onDefault, await person()), bc(onDefault, await person())]);
    expect([a, b, c, x, y].map((r) => outcome(r!))).toEqual(['send', 'domain_daily_limit', 'domain_daily_limit', 'send', 'send']);
  });

  it('blocks a send whose email\'s domain is unverified, disabled, removed or a links domain, or whose from address is not allowed', async () => {
    const off = await domain('gate-off.example.test', { Status: 'Disabled' });
    const gone = await domain('gate-gone.example.test');
    const goneEmail = await email({ SendingDomainId: gone });
    await rows(ctx.db, sql`update "sending_domain" set "is_deleted" = true where "id" = ${gone}`);
    const cases: [Row, string][] = [
      [await email({ SendingDomainId: d.pending }), 'pending.example.test'], [await email({ SendingDomainId: off }), 'gate-off.example.test'],
      [goneEmail, 'removed'], [await email({ SendingDomainId: d.links }), 'go.example.test'],
      [await email({ SendingDomainId: d.second, FromLocalPart: 'ceo' }), 'ceo@send.example.test'],
    ];
    for (const [e, says] of cases) {
      const [r] = await evaluate(ctx, [bc(await sendingBroadcast(e), await person())]);
      expect(outcome(r!), says).toBe('domain_unverified');
      expect(detail(r!)).toContain(says);
    }
    const [ok] = await evaluate(ctx, [bc(await sendingBroadcast(await email({ SendingDomainId: d.second, FromLocalPart: 'hi' })), await person())]);
    expect(outcome(ok!)).toBe('send');
  });

  it('a broadcast\'s Sends carry the email\'s domain; a blank domain still gets the default', async () => {
    const make = async (values: Record<string, unknown>) => {
      const { email: e } = await readyEmail({ Subject: 'Hello', ...values });
      const c = await person();
      const l = await create(ctx, 'List', { Name: `Domain list ${(n += 1)}`, Kind: 'Static' }, SYS);
      await addToList(ctx, l.Id as string, [c.id]);
      const b = await createBroadcast(ctx, { name: `Domain bc ${n}`, emailId: e.Id as string, listId: l.Id as string });
      await updateBroadcast(ctx, b.Id as string, { scheduledAt: NOW.toISOString() });
      await scheduleBroadcast(ctx, b.Id as string);
      await snapshotBroadcast(ctx, b.Id as string, NOW);
      return rows<{ sending_domain_id: string | null; status: string }>(ctx.db, sql`select "sending_domain_id", "status" from "send" where "broadcast_id" = ${b.Id as string}`);
    };
    const own = await make({ SendingDomainId: d.second });
    expect(own.map((r) => r.sending_domain_id)).toEqual([d.second]);
    const dflt = await make({});
    expect(dflt.map((r) => r.sending_domain_id)).toEqual([d.primary]);
  });

  it('a journey email Send carries the email\'s domain', async () => {
    const { email: e } = await readyEmail({ Subject: 'Journey', SendingDomainId: d.second });
    const a = await createAutomation(ctx, {
      name: `Domain journey ${(n += 1)}`, kind: 'Journey', subjectType: 'Contact', triggers: [{ id: 'manual', kind: 'manual' }],
      graph: { start: 'm', steps: { m: { id: 'm', type: 'send_email', config: { emailId: e.Id }, next: 'end' }, end: { id: 'end', type: 'exit', config: {} } } },
    });
    await activateAutomation(ctx, a.Id as string);
    const c = await person();
    await enrolManually(ctx, { automationId: a.Id as string, subjectIds: [c.id], now: NOW });
    await tickAutomations(ctx, { now: NOW });
    const s = await rows<{ sending_domain_id: string | null }>(ctx.db, sql`select s."sending_domain_id" from "send" s
      join "automation_run" r on r."id" = s."automation_run_id" where r."automation_id" = ${a.Id as string}`);
    expect(s.map((r) => r.sending_domain_id)).toEqual([d.second]);
  });

  it('send as owner matches only the sending domain or its exact parent, never a look-alike suffix', async () => {
    const lookalike = await create(ctx, 'User', { FirstName: 'Sam', LastName: 'Lookalike', Email: 'sam@evilexample.test', UserType: 'Contractor' });
    const e = await email({ SendingDomainId: d.primary, SendAsOwner: true });
    expect((await fromOf(e, { ...pat, OwnerId: lookalike.Id })).from).toBe('Team <hello@mail.example.test>');
    const exact = await create(ctx, 'User', { FirstName: 'Sam', LastName: 'Exact', Email: 'sam@mail.example.test', UserType: 'Contractor' });
    expect((await fromOf(e, { ...pat, OwnerId: exact.Id })).from).toBe('Sam Exact <sam@mail.example.test>');
    const deep = await domain('deep.mail.example.test', { AllowedSenders: [{ localPart: 'sam' }] });
    const onDeep = await email({ SendingDomainId: deep, SendAsOwner: true });
    expect((await fromOf(onDeep)).from).toBe('Example Co <hello@deep.mail.example.test>');
  });
});
