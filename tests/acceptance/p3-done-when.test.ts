/**
 * Phase 3 acceptance check 1 (package 3.X): the done-when. An anonymous visitor who has given tracking consent views two
 * pages with UTM, then submits a hosted form. A contact is created with FirstTouch from the first visit; the earlier page
 * views are on its timeline; the form is on its timeline with its source; a journey triggered by the form starts, sends
 * the welcome email through the gate (the fake provider accepts it once), waits for a pricing-page view with a timeout,
 * and creates a task for the owner. A second visitor who never views pricing times out and gets no task.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { enrolManually, tickAutomations } from '../../src/automation/engine';
import { matchSignals } from '../../src/automation/signals';
import { activateAutomation, createAutomation } from '../../src/automation/versions';
import { timeline } from '../../src/crm/timeline';
import { rows, type Row } from '../../src/db/client';
import { fakeProvider, setEmailChannel } from '../../src/integrations/ses';
import { setBotVerifier } from '../../src/integrations/turnstile';
import { dispatchDue } from '../../src/marketing/dispatch';
import { submitForm } from '../../src/marketing/submit';
import { at, D, H, MIN, NOW, readyEmail, restoreEnv, sesTo, setEnv, setup, type Kit } from './kit';
import { browser, chain, contactsByEmail, enableTracking, hostedSubmit, LINKS, liveForm, logsOf, restoreP3Env, runsOf, setP3Env, SITE } from './p3-helpers';

let k: Kit;
const fake = fakeProvider();

beforeAll(async () => {
  setEnv();
  setP3Env();
  k = await setup();
  setEmailChannel(fake);
  setBotVerifier(null);
  await enableTracking(k.ctx);
});
afterAll(() => { setEmailChannel(null); restoreP3Env(); restoreEnv(); });

const tasksFor = (contactId: string) => rows<Row>(k.w.handle.db, sql`select x.* from "activity" x join "activity_link" l on l."activity_id" = x."id"
  where l."target_type" = 'Contact' and l."target_id" = ${contactId} and x."type" = 'Task' and not x."is_deleted"`);

describe('done when: a website visit and form fill start a journey and show on the timeline', () => {
  it('visitor → form → contact with FirstTouch and timeline → journey sends once, waits for pricing, creates the owner task', async () => {
    const { ctx, ids } = k;
    const db = k.w.handle.db;
    const form = await liveForm(ctx, ids.news);
    const welcome = await readyEmail(ctx, ids.news);
    const graph = chain(
      { id: 'welcome', type: 'send_email', config: { emailId: welcome.emailId } },
      { id: 'pricing', type: 'wait_for_event', config: { match: { type: 'PageView', pathPrefix: '/pricing' }, timeoutMinutes: 3 * 24 * 60 }, yes: 'task', no: 'end' },
      { id: 'task', type: 'create_task', config: { title: 'Call {{ contact.FirstName }} about pricing', ownerRole: 'automation_owner', dueInMinutes: 24 * 60 } },
      { id: 'end', type: 'exit', config: {} },
    );
    const draft = await createAutomation(ctx, { name: 'Website welcome', kind: 'Journey', subjectType: 'Contact', triggers: [{ id: 'form', kind: 'form.submitted', formId: form.Id as string }], graph });
    const journey = (await activateAutomation(ctx, draft.Id as string)).Id as string;

    // ── An anonymous visitor with consent views two pages with UTM ──
    const v = browser(db);
    expect(await v.view(`${SITE}/services?utm_source=linkedin&utm_medium=social&utm_campaign=q4-ops&gclid=abc`, at(-2 * H), 'https://www.linkedin.com/feed/')).toMatchObject({ accepted: 1 });
    expect(await v.view(`${SITE}/case-studies?utm_source=newsletter&utm_medium=email&utm_campaign=nov`, at(-2 * H + 3 * MIN))).toMatchObject({ accepted: 1 });

    // ── then submits the hosted form (its link carries the website CTA's own UTM) ──
    const email = 'dana.reyes@northwind-aero.example';
    const out = await submitForm(db, hostedSubmit(form, { email, first: 'Dana', last: 'Reyes', company: 'Northwind Aero', message: 'Pricing for 40 seats?', consent: true }, {
      visitorId: v.vid, pageUrl: `${LINKS}/p/f/${String(form.Key)}?utm_source=website&utm_medium=cta&utm_campaign=pricing-cta`,
    }));
    expect(out.status).toBe('Accepted');

    // A contact with FirstTouch from the first visit.
    const [c, ...others] = await contactsByEmail(db, email);
    expect(others).toHaveLength(0);
    expect(c).toMatchObject({ first_name: 'Dana', last_name: 'Reyes', source: 'Form' });
    expect(c!.first_touch).toMatchObject({ utm: { utm_source: 'linkedin', utm_medium: 'social', utm_campaign: 'q4-ops' }, landingPath: '/services' });
    expect(c!.first_seen_at).not.toBeNull();
    expect(new Date(c!.first_seen_at as string).getTime()).toBeLessThan(NOW.getTime());
    const contactId = c!.id as string;

    // The earlier page views and the form are on the timeline, the form with its source.
    const t = await timeline(ctx, { type: 'Contact', id: contactId });
    const web = t.items.filter((i) => i.kind === 'web-session');
    expect(web).toHaveLength(1);
    expect(web[0]!.record).toMatchObject({ SessionId: v.sid, PageViews: 2 });
    expect(web[0]!.record.Paths).toEqual(['/services', '/case-studies']);
    const fs = t.items.filter((i) => i.kind === 'form-submission');
    expect(fs).toHaveLength(1);
    expect(fs[0]!.record).toMatchObject({ FormName: form.Name, UtmSource: 'website', UtmMedium: 'cta', UtmCampaign: 'pricing-cta', ConsentGiven: true });

    // ── The journey starts and sends the welcome email through the gate, once ──
    expect((await matchSignals(ctx, { now: at(MIN) })).started).toBe(1);
    await tickAutomations(ctx, { now: at(MIN) });
    const [run, ...moreRuns] = await runsOf(db, journey);
    expect(moreRuns).toHaveLength(0);
    expect(run).toMatchObject({ subject_id: contactId, status: 'Waiting', current_step_id: 'pricing' });
    const sends = await rows<Row>(db, sql`select * from "send" where "automation_run_id" = ${run!.id}`);
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ origin: 'Journey', automation_step_id: 'welcome', email_id: welcome.emailId, status: 'Queued', to_address: email });
    expect((await dispatchDue(ctx, { now: at(2 * MIN) })).sent).toBe(1);
    await dispatchDue(ctx, { now: at(3 * MIN) });
    expect(sesTo(fake.accepted(), email)).toHaveLength(1);
    expect(fake.accepted()).toHaveLength(1);

    // Waiting for pricing: a tick before the visit changes nothing.
    await matchSignals(ctx, { now: at(30 * MIN) });
    await tickAutomations(ctx, { now: at(30 * MIN) });
    expect((await runsOf(db, journey))[0]).toMatchObject({ status: 'Waiting', current_step_id: 'pricing' });
    expect(await tasksFor(contactId)).toHaveLength(0);

    // ── The same browser views pricing: the wait wakes to yes and the owner gets a task ──
    expect(await v.view(`${SITE}/pricing`, at(H))).toMatchObject({ accepted: 1 });
    expect((await matchSignals(ctx, { now: at(H + MIN) })).woken).toBe(1);
    await tickAutomations(ctx, { now: at(H + MIN) });
    const [done] = await runsOf(db, journey);
    expect(done!.status).toBe('Completed');
    expect((await logsOf(db, done!.id as string)).map((l) => `${l.step_id}:${l.outcome}`)).toEqual(['welcome:Done', 'pricing:Waiting', 'pricing:Yes', 'task:Done', 'end:Done']);
    const tasks = await tasksFor(contactId);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ status: 'Open', owner_id: ctx.actor.userId, name: 'Call Dana about pricing' });
    expect(fake.accepted()).toHaveLength(1);
  });

  it('a second visitor who never views pricing times out with no task; the welcome still goes once', async () => {
    const { ctx, ids } = k;
    const db = k.w.handle.db;
    const form = await liveForm(ctx, ids.news);
    const welcome = await readyEmail(ctx, ids.news);
    const draft = await createAutomation(ctx, {
      name: 'Website welcome (timeout)', kind: 'Journey', subjectType: 'Contact', triggers: [{ id: 'form', kind: 'form.submitted', formId: form.Id as string }],
      graph: chain(
        { id: 'welcome', type: 'send_email', config: { emailId: welcome.emailId } },
        { id: 'pricing', type: 'wait_for_event', config: { match: { type: 'PageView', pathPrefix: '/pricing' }, timeoutMinutes: 3 * 24 * 60 }, yes: 'task', no: 'end' },
        { id: 'task', type: 'create_task', config: { title: 'Call about pricing', ownerRole: 'automation_owner', dueInMinutes: 60 } },
        { id: 'end', type: 'exit', config: {} },
      ),
    });
    const journey = (await activateAutomation(ctx, draft.Id as string)).Id as string;
    const before = fake.accepted().length;
    const v = browser(db);
    await v.view(`${SITE}/blog/forecasting?utm_source=google&utm_medium=organic`, at(-H));
    const email = 'sam.ortiz@contoso-air.example';
    await submitForm(db, hostedSubmit(form, { email, first: 'Sam', last: 'Ortiz', consent: true }, { visitorId: v.vid }));
    await matchSignals(ctx, { now: at(MIN) });
    await tickAutomations(ctx, { now: at(MIN) });
    await dispatchDue(ctx, { now: at(2 * MIN) });
    await v.view(`${SITE}/about`, at(2 * H)); // not pricing
    await matchSignals(ctx, { now: at(2 * H) });
    await tickAutomations(ctx, { now: at(2 * H) });
    expect((await runsOf(db, journey))[0]).toMatchObject({ status: 'Waiting', current_step_id: 'pricing' });
    await tickAutomations(ctx, { now: at(3 * D + MIN) });
    const [run] = await runsOf(db, journey);
    expect(run!.status).toBe('Completed');
    expect((await logsOf(db, run!.id as string)).map((l) => `${l.step_id}:${l.outcome}`)).toEqual(['welcome:Done', 'pricing:Waiting', 'pricing:TimedOut', 'end:Done']);
    expect(await tasksFor(run!.subject_id as string)).toHaveLength(0);
    expect(sesTo(fake.accepted(), email)).toHaveLength(1);
    expect(fake.accepted().length - before).toBe(1);
    // A manual enrolment of the same contact is refused by the once-only entry rule: no second welcome.
    const again = await enrolManually(ctx, { automationId: journey, subjectIds: [run!.subject_id as string], now: at(3 * D + 2 * MIN) });
    expect(again.entered).toBe(0);
  });
});
