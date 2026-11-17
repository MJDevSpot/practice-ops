/**
 * Phase 8 acceptance check 1 (package X): a Microsoft 365 mailbox sends sales sequence mail (the first email and the
 * one-to-one follow-up on its thread) through the send gate and the single deliver path, against a fake Graph that
 * follows the documented shapes (v2.0 token endpoint, GET /me, POST /me/sendMail answering 202 with no body, the Sent
 * Items lookup, inbox delta). And the ambiguous case (advisor, P8.1): when Graph cannot be reached mid-send or answers
 * 5xx, the Send ends Unknown and is never sent again on later ticks.
 */
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rows, type Row } from '../../src/db/client';
import { createMicrosoftProvider, finishConnect, setMailboxProvider, startConnect, type GraphFetch } from '../../src/integrations/mailbox';
import { suppress } from '../../src/marketing/consent';
import { activateSequence, createSequence, enroll, saveStep, tickSequences } from '../../src/marketing/sequences';
import type { Ctx } from '../../src/platform/context';
import { at, contact, D, MIN, NOW, restoreEnv, setEnv, setup, type Kit } from './kit';

const GRAPH = 'https://graph.microsoft.com/v1.0';
const MS_ENV: Record<string, string> = {
  MICROSOFT_OAUTH_CLIENT_ID: '4a1aa1d5-c567-49d0-ad0b-cd957a47f842', MICROSOFT_OAUTH_CLIENT_SECRET: 'Qx8Q~fixture.secret.value_with-40-chars0',
};
const saved: Record<string, string | undefined> = {};

// ── Fake Graph: realistic sizes (2,000+ character access tokens, long base64url ids) ───────────────────────────
const b64u = (n: number) => randomBytes(n).toString('base64url');
const jwt = () => {
  const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${part({ typ: 'JWT', alg: 'RS256', nonce: b64u(32), kid: b64u(20) })}.${part({
    aud: '00000003-0000-0000-c000-000000000000', scp: 'Mail.Read Mail.Send User.Read profile openid email', upn: 'seller@contoso-sales.test', pad: b64u(900),
  })}.${b64u(256)}`;
};
const tokens = () => ({
  token_type: 'Bearer', scope: 'Mail.Read Mail.Send User.Read profile openid email', expires_in: 3599, ext_expires_in: 3599,
  access_token: jwt(), refresh_token: `1.AXEAv4j5cvGGr0GRqy180BHbR${b64u(980)}`,
});
const conversationId = () => `AAQkAGI2TG93AAA${b64u(48)}=`;
const internetMessageId = () => `<SN6PR11MB${randomBytes(6).toString('hex').toUpperCase()}${b64u(12)}@SN6PR11MB3456.namprd11.prod.outlook.com>`;
interface Sent { to: string; subject: string; marker: string; conversationId: string; internetMessageId: string }
/** sendMode: 'ok' answers 202; 'down' throws as if the connection dropped after the request left; a number answers that status. */
const g = { sent: [] as Sent[], posts: 0, sendMode: 'ok' as 'ok' | 'down' | number, email: 'seller@contoso-sales.test' };
const res = (status: number, body?: unknown) => ({
  status, headers: { get: () => null },
  json: async () => { if (body === undefined) throw new SyntaxError('Unexpected end of JSON input'); return body; },
});
const graph: GraphFetch = async (input, init) => {
  const url = new URL(input);
  const path = decodeURIComponent(url.pathname);
  if (url.host === 'login.microsoftonline.com' && path.endsWith('/oauth2/v2.0/token')) return res(200, tokens());
  if (url.host !== 'graph.microsoft.com' || !/^Bearer ey\S{2000,}$/.test(init.headers?.Authorization ?? '')) {
    throw new Error(`unexpected request ${init.method} ${input}`);
  }
  if (init.method === 'GET' && path === '/v1.0/me') return res(200, { id: '87d349ed-44d7-43e1-9a83-5f2406dee5bd', mail: g.email, userPrincipalName: g.email });
  if (init.method === 'POST' && path === '/v1.0/me/sendMail') {
    g.posts += 1;
    const { message } = JSON.parse(init.body ?? '{}') as { message: { subject: string; toRecipients: { emailAddress: { address: string } }[]; internetMessageHeaders: { name: string; value: string }[] } };
    const marker = message.internetMessageHeaders.find((h) => h.name === 'x-ops-send-id')!.value;
    const sent = { to: message.toRecipients[0]!.emailAddress.address, subject: message.subject, marker, conversationId: conversationId(), internetMessageId: internetMessageId() };
    if (g.sendMode === 'down') { g.sent.push(sent); throw new TypeError('fetch failed: socket hang up'); } // left, then the line dropped
    if (typeof g.sendMode === 'number') { g.sent.push(sent); return res(g.sendMode, { error: { code: 'ServiceUnavailable', message: 'Service unavailable.' } }); }
    g.sent.push(sent);
    return res(202);
  }
  if (init.method === 'GET' && path === '/v1.0/me/mailFolders/sentitems/messages') {
    return res(200, { value: g.sent.slice(-10).reverse().map((s) => ({
      id: `AAMkAGI2TG93AAA${b64u(105)}AAA=`, conversationId: s.conversationId, internetMessageId: s.internetMessageId,
      internetMessageHeaders: [{ name: 'Message-ID', value: s.internetMessageId }, { name: 'x-ops-send-id', value: s.marker }],
    })) });
  }
  if (init.method === 'GET' && /^\/v1\.0\/me\/mailFolders\/inbox\/messages\/delta$/i.test(path)) {
    return res(200, { '@odata.context': `${GRAPH}/$metadata#Collection(message)`, value: [], '@odata.deltaLink': `${GRAPH}/me/mailFolders/inbox/messages/delta?$deltatoken=${b64u(120)}` });
  }
  throw new Error(`unexpected request ${init.method} ${input}`);
};

let k: Kit;
let o: Ctx;
let mailbox: string;
let seqs = 0;
const tick = (when: Date) => tickSequences({ ...o, now: when }, { now: when });
const sendsOf = (contactId: string) => rows<Row>(o.db, sql`select * from "send" where "contact_id" = ${contactId} order by "created_date", "id"`);
/** An active sales sequence on the Microsoft mailbox with the given steps, the contact enrolled at NOW. */
async function sequence(contactId: string, steps: { subject?: string; body: string; delayMinutes: number }[]): Promise<string> {
  const s = await createSequence(o, { name: `Microsoft acceptance ${(seqs += 1)}`, kind: 'Sales' });
  for (const [i, st] of steps.entries()) {
    await saveStep(o, s.Id as string, { stepNumber: i + 1, type: 'AutoEmail', delayMinutes: st.delayMinutes, ...(st.subject ? { subject: st.subject } : {}), body: st.body });
  }
  await activateSequence(o, s.Id as string);
  await enroll(o, { sequenceId: s.Id as string, contactIds: [contactId], mailboxConnectionId: mailbox, now: NOW });
  return s.Id as string;
}

beforeAll(async () => {
  k = await setup();
  o = k.ctx;
  setEnv();
  for (const [key, v] of Object.entries(MS_ENV)) { saved[key] = process.env[key]; process.env[key] = v; }
  setMailboxProvider(createMicrosoftProvider({ fetch: graph, now: () => NOW }));
  const state = new URL(await startConnect(o, 'Microsoft')).searchParams.get('state')!;
  mailbox = (await finishConnect(o, { code: `M.C5${b64u(600)}`, state })).Id as string;
}, 120_000);
beforeEach(() => { g.sendMode = 'ok'; });
afterAll(() => {
  setMailboxProvider(null);
  for (const key of Object.keys(MS_ENV)) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
  restoreEnv();
});

describe('done when: sales mail from a Microsoft mailbox goes through the gate (fake Graph)', () => {
  it('the first step and the one-to-one follow-up on its thread are sent by Graph and recorded Sent; the follow-up keeps the conversation', async () => {
    const [row] = await rows<Row>(o.db, sql`select "provider", "status", "email_address" from "mailbox_connection" where "id" = ${mailbox}`);
    expect(row).toMatchObject({ provider: 'Microsoft', status: 'Connected', email_address: 'seller@contoso-sales.test' });
    const p = await contact(o);
    await sequence(p.id, [
      { subject: 'Quick question about Q1', body: 'Hi {{ contact.FirstName }}, do you have 15 minutes next week?', delayMinutes: 0 },
      { body: 'Hi {{ contact.FirstName }}, following up on my note below.', delayMinutes: 2 * 24 * 60 },
    ]);
    const posts = g.posts;
    await tick(NOW);
    const [first] = await sendsOf(p.id);
    expect(first).toMatchObject({ status: 'Sent', channel: 'Gmail', mailbox_connection_id: mailbox, block_reason: null });
    const firstMail = g.sent.find((s) => s.marker === first!.id)!;
    expect(first!.thread_id).toBe(firstMail.conversationId);
    expect(first!.provider_message_id).toBe(firstMail.internetMessageId);
    // Outside production the sandbox redirect applies on the single deliver path, as for Gmail.
    expect(firstMail.to).toBe('sandbox-inbox@example.test');
    expect(firstMail.subject).toContain(p.email);

    await tick(at(2 * D + MIN));
    const follow = (await sendsOf(p.id))[1]!;
    const followMail = g.sent.find((s) => s.marker === follow.id)!;
    expect(follow).toMatchObject({ status: 'Sent', mailbox_connection_id: mailbox, thread_id: followMail.conversationId });
    expect(followMail.subject).toMatch(/Re: Quick question about Q1$/);
    // The enrolment keeps the thread its first email started; replies on it end the sequence.
    const [enr] = await rows<{ thread_id: string }>(o.db, sql`select "thread_id" from "enrollment" where "contact_id" = ${p.id}`);
    expect(enr!.thread_id).toBe(firstMail.conversationId);
    expect(g.posts - posts).toBe(2);
  });

  it('the gate decides first: a suppressed contact gets a Blocked Send and Graph is never asked to send', async () => {
    const p = await contact(o);
    await suppress(o, { address: p.email, reason: 'Manual', note: 'asked not to be emailed' });
    await sequence(p.id, [{ subject: 'Quick question', body: 'Hi {{ contact.FirstName }}.', delayMinutes: 0 }]);
    const posts = g.posts;
    await tick(NOW);
    const [s] = await sendsOf(p.id);
    expect(s).toMatchObject({ status: 'Blocked', block_reason: 'suppressed_manual' });
    expect(g.posts).toBe(posts);
  });
});

describe('an ambiguous Microsoft send ends Unknown and is never sent again', () => {
  for (const mode of ['down', 503] as const) {
    it(`Graph ${mode === 'down' ? 'unreachable after the request left' : 'answering 503'}: the Send ends Unknown, later ticks never post it again`, async () => {
      const p = await contact(o);
      await sequence(p.id, [
        { subject: `Ambiguous ${mode}`, body: 'Hi {{ contact.FirstName }}, one question.', delayMinutes: 0 },
        { body: 'Hi {{ contact.FirstName }}, following up.', delayMinutes: 3 * 24 * 60 },
      ]);
      g.sendMode = mode;
      await tick(NOW);
      const [s] = await sendsOf(p.id);
      const posted = () => g.sent.filter((x) => x.marker === s!.id).length;
      expect(posted()).toBe(1);
      expect(s!.status).toBe('Sending'); // in flight: it may have been accepted
      g.sendMode = 'ok';
      // Ticks after the lease and after the in-flight window: it turns Unknown and is never posted again.
      for (const when of [at(11 * MIN), at(16 * MIN), at(1 * D), at(2 * D)]) await tick(when);
      const [after] = await sendsOf(p.id);
      expect(after!.id).toBe(s!.id);
      expect(after!.status).toBe('Unknown');
      expect(posted()).toBe(1);
      expect((await sendsOf(p.id)).filter((x) => x.sequence_step_id === s!.sequence_step_id)).toHaveLength(1);
      // The enrolment moved on: the next step still goes out, once.
      await tick(at(3 * D + MIN));
      await tick(at(3 * D + 30 * MIN));
      const all = await sendsOf(p.id);
      expect(all.map((x) => x.status)).toEqual(['Unknown', 'Sent']);
      expect(g.sent.filter((x) => x.marker === all[1]!.id)).toHaveLength(1);
    });
  }
});
