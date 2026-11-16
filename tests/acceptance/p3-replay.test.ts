/**
 * Phase 3 acceptance check 8 (package 3.X): replay. Every public and API input of this phase is sent once and the jobs
 * settle (signals matched, journeys ticked, sends dispatched); then each input is replayed twice and the jobs run again.
 * Every Phase 2 and Phase 3 marketing table, the CRM tables they touch and audit_event hash the same before and after.
 * Inputs: tracking collect (with an identify token), hosted form submit, signed form intake, double opt-in confirm,
 * the events API, signed booking intake, a hosted booking and a booking cancel.
 */
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tickAutomations } from '../../src/automation/engine';
import { matchSignals } from '../../src/automation/signals';
import { activateAutomation, createAutomation } from '../../src/automation/versions';
import { rows, type Row } from '../../src/db/client';
import { createGoogleProvider, setMailboxProvider } from '../../src/integrations/mailbox';
import { fakeProvider, setEmailChannel } from '../../src/integrations/ses';
import { book, cancelBooking, saveBookingPage } from '../../src/marketing/booking';
import { ingestBooking } from '../../src/marketing/booking-intake';
import { dispatchDue } from '../../src/marketing/dispatch';
import { confirmDoubleOptIn, doiToken } from '../../src/marketing/doi';
import { contactLinkToken } from '../../src/marketing/identity';
import { saveScoreRule } from '../../src/marketing/scoring';
import { submitForm, submitIntake } from '../../src/marketing/submit';
import { collect } from '../../src/marketing/tracking';
import { handleEvents } from '../../src/marketing/web-events';
import { createApiKey } from '../../src/platform/api-keys';
import * as ledger from '../../src/platform/ledger';
import { create } from '../../src/platform/records';
import { at, D, MIN, NOW, readyEmail, restoreEnv, setEnv, setup, SYS, tableHashes, type Kit } from './kit';
import {
  BOOKING_SECRET, chain, CHROME, clientKey, connectGoogle, contactsByEmail, enableTracking, FORM_SECRET, FULL_SCOPE, googleFetch, hostedSubmit, id22, intakeBody,
  liveForm, REPLAY_TABLES, restoreP3Env, setP3Env, sign, SITE,
} from './p3-helpers';

let k: Kit;
const fake = fakeProvider();
const WINDOWS = [1, 2, 3, 4, 5].map((day) => ({ day, startMinute: 540, endMinute: 1020 }));

beforeAll(async () => {
  setEnv();
  setP3Env();
  k = await setup();
  setEmailChannel(fake);
  setMailboxProvider(createGoogleProvider({ fetch: googleFetch, now: () => NOW }));
  await enableTracking(k.ctx);
});
afterAll(() => { setEmailChannel(null); setMailboxProvider(null); restoreP3Env(); restoreEnv(); });

describe('replay', () => {
  it('every public and API input of Phase 3, replayed twice, leaves every table unchanged', async () => {
    const { ctx, ids } = k;
    const db = k.w.handle.db;
    const settle = async (now: Date) => {
      await matchSignals(ctx, { now });
      await tickAutomations(ctx, { now });
      await dispatchDue(ctx, { now });
    };

    // ── What the inputs reach: forms with a journey, a DOI form, a scoring rule, a booking page, an API key ──
    const form = await liveForm(ctx, ids.news);
    const confirmEmail = await readyEmail(ctx, '', 'Operational');
    const doiForm = await liveForm(ctx, ids.news, { DoubleOptIn: true, ConfirmEmailId: confirmEmail.emailId });
    const welcome = await readyEmail(ctx, ids.news);
    for (const f of [form, doiForm]) {
      const a = await createAutomation(ctx, {
        name: `Replay welcome ${String(f.Name)}`, kind: 'Journey', subjectType: 'Contact', triggers: [{ id: 'form', kind: 'form.submitted', formId: f.Id as string }],
        graph: chain({ id: 'welcome', type: 'send_email', config: { emailId: welcome.emailId } }, { id: 'end', type: 'exit', config: {} }),
      });
      await activateAutomation(ctx, a.Id as string);
    }
    const [model] = await rows<{ id: string }>(db, sql`select "id" from "scoring_model" where "is_default" and not "is_deleted"`);
    await saveScoreRule(ctx, { modelId: model!.id, name: 'Pricing views', dimension: 'Engagement', rule: { type: 'PageView', pathPrefix: '/pricing' }, points: 10 });
    await saveScoreRule(ctx, { modelId: model!.id, name: 'Webinars', dimension: 'Engagement', rule: { type: 'Custom', name: 'webinar_attended' }, points: 20 });
    const conn = await connectGoogle(ctx, FULL_SCOPE, 'morgan@example.test');
    const page = await saveBookingPage(ctx, {
      name: 'Intro call', slug: 'replay-intro', mailboxConnectionId: conn, DurationMinutes: 30, MinNoticeMinutes: 240, MaxDaysAhead: 30,
      Availability: { timeZone: 'America/Chicago', windows: WINDOWS }, Location: 'Meet', Status: 'Live',
    });
    const apiKey = (await createApiKey(ctx, { name: 'Website events' })).secret;
    // Dana is already a contact with an earlier email, so collect can carry a fo_ct identify token from it.
    const dana0 = await create(ctx, 'Contact', { FirstName: 'Dana', LastName: 'Reyes', Email: 'dana.reyes@northwind-aero.example' }, SYS);
    const known = await ledger.append(ctx, 'Send', [{
      ContactId: dana0.Id, ToAddress: 'dana.reyes@northwind-aero.example', Origin: 'Broadcast', EmailId: welcome.emailId, Class: 'Marketing', Channel: 'Ses', Status: 'Sent',
      SentAt: at(-D).toISOString(), DedupeKey: `seed:${id22()}`,
    }]);

    // ── The inputs, each a function that sends exactly the same request every time ──
    const vid = id22();
    const sid = id22();
    const collectPayload = {
      v: 1, vid, sid, consent: 'granted', ct: contactLinkToken(known[0]!),
      events: [
        { type: 'PageView', url: `${SITE}/services?utm_source=linkedin&utm_medium=social`, referrer: 'https://www.linkedin.com/feed/', at: at(-2 * MIN).getTime(), key: `k${id22()}` },
        { type: 'PageView', url: `${SITE}/pricing`, at: at(-MIN).getTime(), key: `k${id22()}` },
        { type: 'Custom', name: 'webinar_attended', url: `${SITE}/webinars/q4`, props: { webinar: 'q4-planning', minutes: 42 }, at: at(-MIN).getTime(), key: `k${id22()}` },
      ],
    };
    const hosted = hostedSubmit(form, { email: 'dana.reyes@northwind-aero.example', first: 'Dana', last: 'Reyes', consent: true }, { visitorId: vid });
    const intake = intakeBody(form.Key as string, 'riley.intake@northwind-aero.example');
    const intakeSig = sign(intake, NOW, FORM_SECRET);
    const doi = hostedSubmit(doiForm, { email: 'pending.person@tailspin.example', first: 'Pen', last: 'Ding', consent: true });
    const eventsBody = JSON.stringify({ events: [
      { eventKey: 'webinar-q4-dana', name: 'webinar_attended', email: 'dana.reyes@northwind-aero.example', url: `${SITE}/webinars/q4`, properties: { minutes: 42 } },
      { eventKey: 'download-guide-anon', name: 'guide_download', visitorId: id22(), url: `${SITE}/guides/pipeline` },
      { eventKey: 'stranger', name: 'webinar_attended', email: 'nobody.known@example.test' },
    ] });
    const apiCall = async () => {
      const res = await handleEvents(new Request('https://ops.example.test/api/v1/events', {
        method: 'POST', body: eventsBody, headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}`, 'x-forwarded-for': '203.0.113.200' },
      }), { db, now: NOW });
      return (await res.json()) as Row;
    };
    const bookingBody = JSON.stringify({
      externalId: `cal_${randomBytes(12).toString('hex')}`, email: 'pat.lee@northwind-aero.example', name: 'Pat Lee', startAt: at(5 * D).toISOString(), endAt: at(5 * D + 30 * MIN).toISOString(),
      timeZone: 'America/Chicago', title: 'Example Co intro call with Pat Lee', answers: { company: 'Northwind Aero', notes: 'Fleet of 14 aircraft. '.repeat(20) },
    });
    const bookingSig = sign(bookingBody, NOW, BOOKING_SECRET);
    const bookInput = (startAt: string, email: string) => ({
      startAt, timeZone: 'America/Chicago', name: 'Sam Ortiz', email, answers: { topic: 'Rollout' }, clientKey: clientKey(), ip: '198.51.100.50', now: NOW,
    });
    const hostedBook = bookInput('2026-11-17T16:00:00Z', 'sam.ortiz@contoso-air.example');
    const toCancel = await book(db, page.Slug as string, bookInput('2026-11-18T16:00:00Z', 'cancel.me@contoso-air.example'));

    const inputs: [string, () => Promise<unknown>][] = [
      ['collect', () => collect(db, collectPayload, { userAgent: CHROME, ip: '198.51.100.23', origin: SITE, now: NOW })],
      ['form submit', () => submitForm(db, hosted)],
      ['form intake', () => submitIntake(db, intake, intakeSig, { now: at(MIN) })],
      ['double opt-in submit', () => submitForm(db, doi)],
      ['events API', apiCall],
      ['booking intake', () => ingestBooking(db, bookingBody, bookingSig, { now: at(MIN) })],
      ['hosted booking', () => book(db, page.Slug as string, hostedBook)],
      ['booking cancel', () => cancelBooking(db, toCancel.manageToken, at(MIN))],
    ];
    const first: Record<string, unknown> = {};
    for (const [name, fn] of inputs) first[name] = await fn();
    const [pending] = await rows<Row>(db, sql`select "id" from "form_submission" where "form_id" = ${doiForm.Id}`);
    const confirmToken = doiToken(pending!.id as string, 'pending.person@tailspin.example');
    inputs.push(['double opt-in confirm', () => confirmDoubleOptIn(db, confirmToken, at(MIN))]);
    first['double opt-in confirm'] = await inputs.at(-1)![1]();
    await settle(at(2 * MIN));

    // The first pass did real work.
    expect(first.collect).toMatchObject({ accepted: 3 });
    expect((first['events API'] as Row).data).toMatchObject({ accepted: 2, unmatched: 1 });
    expect(first['double opt-in confirm']).toMatchObject({ confirmed: true });
    expect(first['booking cancel']).toEqual({ cancelled: true });
    expect(fake.accepted().length).toBeGreaterThanOrEqual(4); // two welcomes, the DOI confirmation and the DOI welcome
    const dana = await contactsByEmail(db, 'dana.reyes@northwind-aero.example');
    expect(dana).toHaveLength(1);
    expect(dana[0]!.engagement_score).toBe(10 + 20 + 20); // pricing view, webinar from the site, webinar from the API

    // ── Replay every input twice; run the jobs again ──
    const before = await tableHashes(db, REPLAY_TABLES);
    const accepted = fake.accepted().length;
    for (let round = 0; round < 2; round++) {
      for (const [name, fn] of inputs) {
        const again = await fn().catch((e: { code?: string }) => ({ refused: e.code ?? String(e) }));
        if (name === 'collect') expect(again, name).toMatchObject({ accepted: 0 });
        else if (name === 'events API') expect((again as Row).data, name).toMatchObject({ accepted: 0 });
        else if (name === 'booking cancel') expect(again, name).toEqual({ cancelled: false });
        else if (name === 'double opt-in submit') expect(again, name).toEqual({ ...(first[name] as Row), status: 'Confirmed' }); // reports where it stands now
        else expect(again, name).toEqual(first[name]);
      }
      await settle(at(2 * MIN));
    }
    const after = await tableHashes(db, REPLAY_TABLES);
    const changed = Object.keys(before).filter((t) => before[t] !== after[t]);
    expect(changed).toEqual([]);
    expect(fake.accepted()).toHaveLength(accepted);
  });
});
