/**
 * Phase 3 acceptance check 2 (package 3.X): website intake. The website worker posts a signed ~2 KB body to the intake
 * endpoint; that starts the same form journey and sends once. A bad signature, a stale one and a replay are refused or
 * no-ops (every table unchanged). Spam on the browser path (honeypot, too fast, failed Turnstile) creates nothing and
 * starts nothing beyond its own Spam submission row.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tickAutomations } from '../../src/automation/engine';
import { matchSignals } from '../../src/automation/signals';
import { activateAutomation, createAutomation } from '../../src/automation/versions';
import { rows, type Row } from '../../src/db/client';
import { fakeProvider, setEmailChannel } from '../../src/integrations/ses';
import { HONEYPOT_FIELD, renderToken, setBotVerifier } from '../../src/integrations/turnstile';
import { dispatchDue } from '../../src/marketing/dispatch';
import { submitForm, submitIntake } from '../../src/marketing/submit';
import { at, code, MIN, NOW, readyEmail, restoreEnv, sesTo, setEnv, setup, tableHashes, type Kit } from './kit';
import {
  chain, contactsByEmail, count, enableTracking, FORM_SECRET, hostedSubmit, id22, intakeBody, liveForm, REPLAY_TABLES, restoreP3Env, runsOf, setP3Env, sign,
  TURNSTILE_TOKEN,
} from './p3-helpers';

let k: Kit;
const fake = fakeProvider();
let form: Row;
let journey = '';
const state = () => tableHashes(k.w.handle.db, REPLAY_TABLES);
/** The jobs that would run after a request: signal matching, the engine tick and dispatch. */
async function jobs(now: Date): Promise<void> {
  await matchSignals(k.ctx, { now });
  await tickAutomations(k.ctx, { now });
  await dispatchDue(k.ctx, { now });
}

beforeAll(async () => {
  setEnv();
  setP3Env();
  k = await setup();
  setEmailChannel(fake);
  await enableTracking(k.ctx);
  form = await liveForm(k.ctx, k.ids.news);
  const welcome = await readyEmail(k.ctx, k.ids.news);
  const a = await createAutomation(k.ctx, {
    name: 'Intake welcome', kind: 'Journey', subjectType: 'Contact', triggers: [{ id: 'form', kind: 'form.submitted', formId: form.Id as string }],
    graph: chain({ id: 'welcome', type: 'send_email', config: { emailId: welcome.emailId } }, { id: 'end', type: 'exit', config: {} }),
  });
  journey = (await activateAutomation(k.ctx, a.Id as string)).Id as string;
});
afterAll(() => { setEmailChannel(null); setBotVerifier(null); restoreP3Env(); restoreEnv(); });

describe('website intake', () => {
  it('a signed intake creates the submission and contact, starts the journey and sends once; bad, stale and replayed requests change nothing', async () => {
    const db = k.w.handle.db;
    const email = 'riley.intake@northwind-aero.example';
    const vid = id22();
    const body = intakeBody(form.Key as string, email, { visitorId: vid });
    expect(body.length).toBeGreaterThan(1800);

    // Refused before anything is written: wrong secret, tampered body, missing header, stale and future timestamps.
    const clean = await state();
    expect(await code(submitIntake(db, body, sign(body, NOW, 'not-the-secret-not-the-secret-0123456789'), { now: NOW }))).toBe('UNAUTHENTICATED');
    expect(await code(submitIntake(db, body.replace('Riley', 'Mallory'), sign(body, NOW, FORM_SECRET), { now: NOW }))).toBe('UNAUTHENTICATED');
    expect(await code(submitIntake(db, body, null, { now: NOW }))).toBe('UNAUTHENTICATED');
    expect(await code(submitIntake(db, body, sign(body, at(-6 * MIN), FORM_SECRET), { now: NOW }))).toBe('UNAUTHENTICATED');
    expect(await code(submitIntake(db, body, sign(body, at(6 * MIN), FORM_SECRET), { now: NOW }))).toBe('UNAUTHENTICATED');
    await jobs(at(MIN));
    expect(await state()).toEqual(clean);

    // The real request.
    const sig = sign(body, NOW, FORM_SECRET);
    const first = await submitIntake(db, body, sig, { now: NOW });
    expect(first.status).toBe('Accepted');
    const [s, ...more] = await rows<Row>(db, sql`select * from "form_submission" where "form_id" = ${form.Id}`);
    expect(more).toHaveLength(0);
    expect(s).toMatchObject({ id: first.submissionId, channel: 'Intake', status: 'Accepted', visitor_id: vid, page_url: 'https://www.example.com/contact?utm_source=google&utm_medium=cpc' });
    const [c] = await contactsByEmail(db, email);
    expect(c).toMatchObject({ first_name: 'Riley', last_name: 'Intake', source: 'Form', id: s!.contact_id });
    await jobs(at(MIN));
    const [run] = await runsOf(db, journey);
    expect(run).toMatchObject({ subject_id: c!.id, status: 'Completed' });
    expect(sesTo(fake.accepted(), email)).toHaveLength(1);

    // Replayed twice (inside the window, and after it): a no-op, even after the jobs run again.
    const after = await state();
    expect(await submitIntake(db, body, sig, { now: at(MIN) })).toEqual(first);
    expect(await code(submitIntake(db, body, sig, { now: at(10 * MIN) }))).toMatch(/^(OK|UNAUTHENTICATED)$/);
    await jobs(at(11 * MIN));
    expect(await state()).toEqual(after);
    expect(sesTo(fake.accepted(), email)).toHaveLength(1);
    expect(await runsOf(db, journey)).toHaveLength(1);
  });

  it('spam (honeypot, too fast, failed Turnstile) creates nothing and starts nothing', async () => {
    const db = k.w.handle.db;
    const tform = await liveForm(k.ctx, k.ids.news, { UseTurnstile: true });
    const a = await createAutomation(k.ctx, {
      name: 'Spam guard', kind: 'Journey', subjectType: 'Contact', triggers: [{ id: 'form', kind: 'form.submitted', formId: form.Id as string }, { id: 'tform', kind: 'form.submitted', formId: tform.Id as string }],
      graph: chain({ id: 'end', type: 'exit', config: {} }),
    });
    const guard = (await activateAutomation(k.ctx, a.Id as string)).Id as string;
    setBotVerifier({ verify: async (token) => ({ ok: token !== TURNSTILE_TOKEN, reason: 'invalid-input-response' }) });
    const counts = async () => ({
      contact: await count(db, 'contact'), signal: await count(db, 'automation_signal'), run: await count(db, 'automation_run'), send: await count(db, 'send'),
      event: await count(db, 'web_event'), consent: await count(db, 'consent_event'), list: await count(db, 'list_member'), enrol: await count(db, 'enrollment'),
    });
    const before = await counts();
    const spam = ['bot1@spam.example', 'bot2@spam.example', 'bot3@spam.example'];
    const outs = [
      await submitForm(db, hostedSubmit(form, { email: spam[0], last: 'Bot', consent: true, [HONEYPOT_FIELD]: 'https://cheap-pills.example' })),
      await submitForm(db, hostedSubmit(form, { email: spam[1], last: 'Bot', consent: true }, { renderedAt: renderToken(new Date(NOW.getTime() - 400)) })),
      await submitForm(db, hostedSubmit(tform, { email: spam[2], last: 'Bot', consent: true }, { botToken: TURNSTILE_TOKEN })),
    ];
    for (const o of outs) expect(o.status).not.toBe('Accepted');
    await jobs(at(20 * MIN));
    expect(await counts()).toEqual(before);
    for (const e of spam) expect(await contactsByEmail(db, e)).toHaveLength(0);
    const subs = await rows<Row>(db, sql`select "status", "spam_reason", "contact_id" from "form_submission" where "form_id" in (${form.Id}, ${tform.Id}) and "status" = 'Spam' order by "submitted_at", "id"`);
    expect(subs.map((r) => r.spam_reason).sort()).toEqual(['Honeypot', 'TooFast', 'Turnstile']);
    expect(subs.every((r) => r.contact_id === null)).toBe(true);
    expect(await runsOf(db, guard)).toHaveLength(0);
    expect(fake.accepted().filter((m) => spam.some((e) => m.msg.subject.toLowerCase().includes(e)))).toHaveLength(0);
  });
});
