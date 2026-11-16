/**
 * Phase 3 acceptance check 3 (package 3.X): consent holds. Without the site's consent signal the collect endpoint records
 * nothing. An unsubscribed contact entering a journey gets no email: the step is Blocked with the reason in the step log
 * and the run carries on. A double-opt-in form holds marketing sends (doi_pending) and the form journey until the person
 * confirms; only then does the welcome go out.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { enrolManually, tickAutomations } from '../../src/automation/engine';
import { matchSignals } from '../../src/automation/signals';
import { activateAutomation, createAutomation } from '../../src/automation/versions';
import { rows, type Row } from '../../src/db/client';
import { fakeProvider, setEmailChannel } from '../../src/integrations/ses';
import { confirmDoubleOptIn, doiToken } from '../../src/marketing/doi';
import { dispatchDue } from '../../src/marketing/dispatch';
import { submitForm } from '../../src/marketing/submit';
import * as ledger from '../../src/platform/ledger';
import { create } from '../../src/platform/records';
import { at, code, D, H, MIN, readyEmail, restoreEnv, sesTo, setEnv, setup, SYS, tableHashes, type Kit } from './kit';
import { browser, chain, contactsByEmail, enableTracking, hostedSubmit, liveForm, logsOf, restoreP3Env, runsOf, setP3Env, SITE } from './p3-helpers';

let k: Kit;
const fake = fakeProvider();
const sendsOf = (runId: string) => rows<Row>(k.w.handle.db, sql`select * from "send" where "automation_run_id" = ${runId} order by "created_date", "id"`);
async function jobs(now: Date): Promise<void> {
  await matchSignals(k.ctx, { now });
  await tickAutomations(k.ctx, { now });
  await dispatchDue(k.ctx, { now });
}
async function journey(name: string, triggers: Parameters<typeof createAutomation>[1]['triggers'], emailId: string): Promise<string> {
  const a = await createAutomation(k.ctx, {
    name, kind: 'Journey', subjectType: 'Contact', triggers,
    graph: chain({ id: 'welcome', type: 'send_email', config: { emailId } }, { id: 'after', type: 'wait', config: { minutes: 60 } }, { id: 'end', type: 'exit', config: {} }),
  });
  return (await activateAutomation(k.ctx, a.Id as string)).Id as string;
}

beforeAll(async () => {
  setEnv();
  setP3Env();
  k = await setup();
  setEmailChannel(fake);
  await enableTracking(k.ctx);
});
afterAll(() => { setEmailChannel(null); restoreP3Env(); restoreEnv(); });

describe('consent holds', () => {
  it('without consent granted, collect records nothing', async () => {
    const db = k.w.handle.db;
    const tables = ['web_event', 'visitor', 'web_session', 'automation_signal', 'contact_score', 'score_event'];
    const before = await tableHashes(db, tables);
    const v = browser(db);
    v.consent = 'denied';
    expect(await code(v.view(`${SITE}/pricing?utm_source=linkedin`, at(-H)))).toBe('PERMISSION_DENIED');
    v.consent = '';
    expect(await code(v.view(`${SITE}/pricing`, at(-H)))).toBe('PERMISSION_DENIED');
    v.consent = 'GRANTED ';
    expect(await code(v.view(`${SITE}/pricing`, at(-H)))).toBe('PERMISSION_DENIED');
    expect(await tableHashes(db, tables)).toEqual(before);
    // The same browser after consent is granted is recorded: the refusal above was the consent, not the payload.
    v.consent = 'granted';
    expect(await v.view(`${SITE}/pricing`, at(-H))).toMatchObject({ accepted: 1 });
    expect(await tableHashes(db, ['web_event'])).not.toEqual({ web_event: before.web_event });
  });

  it('an unsubscribed contact entering the journey gets no email: Blocked with the reason, and the run continues', async () => {
    const db = k.w.handle.db;
    const form = await liveForm(k.ctx, k.ids.news);
    const welcome = await readyEmail(k.ctx, k.ids.news);
    const aut = await journey('Unsubscribed welcome', [{ id: 'form', kind: 'form.submitted', formId: form.Id as string }], welcome.emailId);
    const email = 'gone.away@fabrikam.example';
    const c = await create(k.ctx, 'Contact', { FirstName: 'Gone', LastName: 'Away', Email: email }, SYS);
    await ledger.append(k.ctx, 'ConsentEvent', [{ ContactId: c.Id, EmailAddress: email, Action: 'OptOut', Source: 'OneClick', Wording: 'Unsubscribed from all', OccurredAt: at(-30 * D).toISOString() }]);
    // They fill the form again and tick the box: Ruling 1, a form opt-in never overrides the earlier opt-out.
    expect((await submitForm(db, hostedSubmit(form, { email, last: 'Away', consent: true }))).status).toBe('Accepted');
    expect((await rows(db, sql`select 1 from "consent_event" where lower("email_address") = ${email} and "action" = 'OptIn'`))).toHaveLength(0);
    await jobs(at(MIN));
    const [run] = await runsOf(db, aut);
    expect(run).toMatchObject({ subject_id: c.Id, status: 'Waiting', current_step_id: 'after' });
    const logs = await logsOf(db, run!.id as string);
    expect(logs[0]).toMatchObject({ step_id: 'welcome', outcome: 'Blocked' });
    expect(String(logs[0]!.detail)).toContain('unsubscribed_all');
    expect((await sendsOf(run!.id as string)).map((s) => [s.status, s.block_reason])).toEqual([['Blocked', 'unsubscribed_all']]);
    await jobs(at(2 * H));
    expect((await runsOf(db, aut))[0]!.status).toBe('Completed');
    expect(sesTo(fake.accepted(), email)).toHaveLength(0);
  });

  it('a double-opt-in form holds marketing sends until the person confirms', async () => {
    const db = k.w.handle.db;
    const confirmEmail = await readyEmail(k.ctx, '', 'Operational');
    const form = await liveForm(k.ctx, k.ids.news, { DoubleOptIn: true, ConfirmEmailId: confirmEmail.emailId });
    const welcome = await readyEmail(k.ctx, k.ids.news);
    const nurture = await readyEmail(k.ctx, k.ids.news);
    const onForm = await journey('DOI welcome', [{ id: 'form', kind: 'form.submitted', formId: form.Id as string }], welcome.emailId);
    const manual = await journey('Manual nurture', [{ id: 'm', kind: 'manual' }], nurture.emailId);
    const email = 'pending.person@tailspin.example';

    const out = await submitForm(db, hostedSubmit(form, { email, first: 'Pen', last: 'Ding', consent: true }));
    expect(out.status).toBe('PendingConfirm');
    const [c] = await contactsByEmail(db, email);
    // The Operational confirmation goes out through the gate; nothing marketing does.
    expect(sesTo(fake.accepted(), email)).toHaveLength(1);
    expect(await rows(db, sql`select 1 from "send" where "contact_id" = ${c!.id} and "class" = 'Operational' and "status" = 'Sent'`)).toHaveLength(1);
    await jobs(at(MIN));
    expect(await runsOf(db, onForm)).toHaveLength(0); // the form journey waits for the confirm

    // A marketing journey reaching them before the confirm is held with doi_pending.
    await enrolManually(k.ctx, { automationId: manual, subjectIds: [c!.id as string], now: at(2 * MIN) });
    await jobs(at(2 * MIN));
    const [held] = await runsOf(db, manual);
    const heldLog = (await logsOf(db, held!.id as string))[0]!;
    expect(heldLog).toMatchObject({ step_id: 'welcome', outcome: 'Blocked' });
    expect(String(heldLog.detail)).toContain('doi_pending');
    expect((await sendsOf(held!.id as string)).map((s) => [s.status, s.block_reason])).toEqual([['Blocked', 'doi_pending']]);
    expect(sesTo(fake.accepted(), email)).toHaveLength(1);

    // They confirm: the form journey starts and its welcome goes out once.
    const [sub] = await rows<Row>(db, sql`select "id" from "form_submission" where "form_id" = ${form.Id}`);
    expect(await confirmDoubleOptIn(db, doiToken(sub!.id as string, email), at(10 * MIN))).toMatchObject({ confirmed: true, globalOptOut: false });
    await jobs(at(11 * MIN));
    const [run] = await runsOf(db, onForm);
    expect(run).toMatchObject({ subject_id: c!.id });
    expect((await sendsOf(run!.id as string)).map((s) => s.status)).toEqual(['Sent']);
    expect(sesTo(fake.accepted(), email)).toHaveLength(2);
    await jobs(at(12 * MIN));
    expect(sesTo(fake.accepted(), email)).toHaveLength(2);
  });
});
