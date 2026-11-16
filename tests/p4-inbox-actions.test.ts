/** Package 4.S1: the text inbox, thread and consent screen operations (the code behind the server actions). */
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  consentLookupFor, contactTextFor, inboxFor, linkContactFor, liftSuppressionFor, recordStopFor, replyFor, setStatusFor, threadFor,
} from '../src/app/(app)/marketing/texts/ops';
import { FAKE_TEXT_NUMBER, twilioSid } from '../src/integrations/twilio';
import type { Ctx } from '../src/platform/context';
import { systemCtx } from '../src/platform/jobs';
import * as ledger from '../src/platform/ledger';
import { create, update } from '../src/platform/records';
import { textSettingsRow } from '../src/marketing/sms-setup';
import { recordTextConsent, suppressNumber } from '../src/marketing/sms-consent';
import { addUser, world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

let w: World;
let sys: Ctx;
let nobody: Ctx;
let viewer: Ctx; // texts.view and texts.reply, no lift
let replyless: Ctx; // texts.view only
let marketer: Ctx; // marketing.view, no texts.*
const without = (c: Ctx, ...keys: string[]): Ctx => ({ ...c, actor: { ...c.actor, grants: new Map([...c.actor.grants].filter(([k]) => !keys.includes(k))) } });
let seq = 0;
const phone = () => `+1415555${String(3000 + ++seq).padStart(4, '0')}`;

beforeAll(async () => {
  w = await world();
  sys = await systemCtx(w.handle.db, w.owner.now);
  const ts = await textSettingsRow(sys);
  await update(sys, 'TextSettings', ts.Id as string, { Enabled: true, SenderNumber: FAKE_TEXT_NUMBER, BrandStatus: 'Verified', CampaignStatus: 'Verified' }, { system: true });
  nobody = (await addUser(w, 'Bea', 'Bookkeeper')).ctx;
  viewer = (await addUser(w, 'Sue', 'Sales')).ctx;
  replyless = without(viewer, 'texts.reply');
  marketer = without(viewer, 'texts.view', 'texts.reply');
});

async function inbound(from: string, body = 'Is the workshop still on?', contactId?: string, agoMs = 10 * 60_000): Promise<string> {
  const [id] = await ledger.append(sys, 'InboundText', [{
    FromPhone: from, ToPhone: FAKE_TEXT_NUMBER, ContactId: contactId ?? null, Body: body, NumMedia: 0, Keyword: 'None', Status: 'New',
    ProviderMessageId: twilioSid(), ReceivedAt: new Date(w.owner.now.getTime() - agoMs).toISOString(),
  }]);
  return id!;
}

describe('inbox and thread', () => {
  it('lists New texts, filters by status, and reads a thread', async () => {
    const p = phone();
    const id = await inbound(p, '<b>hello</b>');
    const list = await inboxFor(w.owner, { status: 'New' });
    expect(list.items.some((r) => r.Id === id)).toBe(true);
    const t = await threadFor(w.owner, p);
    expect(t.items[0]).toMatchObject({ direction: 'in', body: '<b>hello</b>' });
    await setStatusFor(w.owner, [id], { status: 'Archived' });
    expect((await inboxFor(w.owner, { status: 'Archived' })).items.some((r) => r.Id === id)).toBe(true);
    expect((await inboxFor(w.owner, { status: 'New' })).items.some((r) => r.Id === id)).toBe(false);
  });

  it('assigns to a user and filters assigned to me', async () => {
    const id = await inbound(phone());
    await setStatusFor(w.owner, [id], { assignedToId: w.owner.actor.userId });
    expect((await inboxFor(w.owner, { assignedToMe: true })).items.some((r) => r.Id === id)).toBe(true);
  });

  it('links to a contact and a reply inside the 24-hour window is Queued', async () => {
    const p = phone();
    const c = await create(w.owner, 'Contact', { LastName: `Texter${++seq}`, Email: `t${seq}@example.com` });
    await w.handle.db.execute(sql`update "contact" set "text_number" = ${p} where "id" = ${c.Id}`);
    const id = await inbound(p);
    const linked = await linkContactFor(w.owner, id, c.Id as string);
    expect(linked.ContactId).toBe(c.Id);
    const sent = await replyFor(w.owner, id, 'Yes, we are on.');
    expect(sent).toMatchObject({ Medium: 'Text', Origin: 'Reply', Status: 'Queued' });
  });

  it('a reply with no conversation in 24 hours and no consent is Blocked no_conversation', async () => {
    const p = phone();
    const c = await create(w.owner, 'Contact', { LastName: `Cold${++seq}`, Email: `c${seq}@example.com` });
    await w.handle.db.execute(sql`update "contact" set "text_number" = ${p} where "id" = ${c.Id}`);
    const id = await inbound(p, 'old message', c.Id as string, 30 * 3_600_000);
    const sent = await replyFor(w.owner, id, 'Following up.');
    expect(sent).toMatchObject({ Status: 'Blocked', BlockReason: 'no_conversation' });
  });
});

describe('consent and suppression', () => {
  it('records a manual STOP, shows it live with consent history, and lifts a Manual row but never a Stop', async () => {
    const p = phone();
    await recordTextConsent(sys, { phone: p, action: 'OptIn', source: 'Form', wording: 'Yes, text me.', evidence: 'fsb_1' });
    const id = await inbound(p, 'please stop texting me');
    await recordStopFor(w.owner, { phone: p, note: `from inbox ${id}` });
    let r = await consentLookupFor(w.owner, { phone: p });
    expect(r.suppressions.map((s) => s.Reason)).toContain('Manual');
    expect(r.events[0]).toMatchObject({ Action: 'OptIn', Source: 'Form' });
    await liftSuppressionFor(w.owner, { phone: p, reason: 'Manual', note: 'asked to resume' });
    r = await consentLookupFor(w.owner, { phone: p });
    expect(r.suppressions).toHaveLength(0);
    await suppressNumber(sys, { phone: p, reason: 'Stop' });
    expect(await code(liftSuppressionFor(w.owner, { phone: p, reason: 'Stop', note: 'nope' }))).toBe('CONFLICT');
  });

  it('looks up by contact and builds the contact panel', async () => {
    const p = phone();
    const c = await create(w.owner, 'Contact', { LastName: `Panel${++seq}`, Email: `p${seq}@example.com` });
    await w.handle.db.execute(sql`update "contact" set "text_number" = ${p} where "id" = ${c.Id}`);
    await inbound(p, 'hi', c.Id as string);
    const r = await consentLookupFor(w.owner, { contactId: c.Id as string });
    expect(r.phone).toBe(p);
    const panel = await contactTextFor(w.owner, c.Id as string);
    expect(panel).toMatchObject({ phone: p, state: 'none' });
    expect(panel!.recent.length).toBe(1);
  });
});

describe('every operation refuses without permission', () => {
  const p = '+14155559999';
  it('inbox, thread, status, link, reply, stop, lookup, lift, panel', async () => {
    expect(await code(inboxFor(nobody, {}))).toBe('PERMISSION_DENIED');
    expect(await code(threadFor(nobody, p))).toBe('PERMISSION_DENIED');
    expect(await code(setStatusFor(nobody, ['x'], { status: 'Read' }))).toBe('PERMISSION_DENIED');
    expect(await code(linkContactFor(nobody, 'x', 'y'))).toBe('PERMISSION_DENIED');
    expect(await code(replyFor(nobody, 'x', 'hi'))).toBe('PERMISSION_DENIED');
    expect(await code(recordStopFor(nobody, { phone: p, note: 'n' }))).toBe('PERMISSION_DENIED');
    expect(await code(consentLookupFor(nobody, { phone: p }))).toBe('PERMISSION_DENIED');
    expect(await code(liftSuppressionFor(nobody, { phone: p, reason: 'Manual', note: 'n' }))).toBe('PERMISSION_DENIED');
    expect(await code(contactTextFor(nobody, 'x'))).toBe('PERMISSION_DENIED');
  });
});

describe('each permission is checked on its own', () => {
  const p = '+14155559998';
  it('texts.view without texts.reply cannot reply, but can read', async () => {
    expect(replyless.actor.grants.has('texts.view')).toBe(true);
    expect(replyless.actor.grants.has('texts.reply')).toBe(false);
    expect(await code(replyFor(replyless, 'x', 'hi'))).toBe('PERMISSION_DENIED');
    expect(await code(inboxFor(replyless, {}))).toBe('OK');
  });
  it('texts.view without texts.liftSuppression cannot lift a Manual hold', async () => {
    expect(viewer.actor.grants.has('texts.liftSuppression')).toBe(false);
    await suppressNumber(sys, { phone: p, reason: 'Manual', note: 'fixture' });
    expect(await code(liftSuppressionFor(viewer, { phone: p, reason: 'Manual', note: 'why not' }))).toBe('PERMISSION_DENIED');
    expect((await consentLookupFor(w.owner, { phone: p })).suppressions.map((s) => s.Reason)).toContain('Manual');
  });
  it('marketing.view without texts.view cannot read the inbox or look up consent', async () => {
    expect(marketer.actor.grants.has('marketing.view')).toBe(true);
    expect(await code(inboxFor(marketer, {}))).toBe('PERMISSION_DENIED');
    expect(await code(consentLookupFor(marketer, { phone: p }))).toBe('PERMISSION_DENIED');
  });
});
