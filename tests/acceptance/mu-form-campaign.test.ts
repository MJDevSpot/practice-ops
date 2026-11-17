/**
 * Phase 7 acceptance check 2 (package X): a fill on the campaign's form starts the campaign's journey (the form's "start a
 * journey" setting, the existing form.submitted trigger) and makes the person a Responded campaign member with Source
 * Form, in the fill itself. The journey then sends to them through the gate, and their status never moves back.
 */
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { attachFor, createCampaignDollars } from '../../src/app/(app)/marketing/campaigns/ops';
import { createEmailFor, saveDraft, saveVersionFor } from '../../src/app/(app)/marketing/emails/handlers';
import { createFormFor, journeysForFormFor, publishFormFor, saveFormSettings, startJourneyForFormFor } from '../../src/app/(app)/marketing/forms/ops';
import { tickAutomations } from '../../src/automation/engine';
import { matchSignals } from '../../src/automation/signals';
import { simpleCadenceGraph } from '../../src/components/automation/graph';
import { activateFor, listRunsFor, prepareActivationFor, saveGraphFor, setCampaignFor } from '../../src/components/automation/ops';
import { rows, type Row } from '../../src/db/client';
import { fakeProvider, setEmailChannel } from '../../src/integrations/ses';
import { HONEYPOT_FIELD, renderToken } from '../../src/integrations/turnstile';
import { versionChecker } from '../../src/marketing/checks';
import { setVersionChecker } from '../../src/marketing/content';
import { dispatchDue } from '../../src/marketing/dispatch';
import type { FormField } from '../../src/marketing/p3-types';
import { submitForm } from '../../src/marketing/submit';
import type { BlockDocument } from '../../src/marketing/types';
import type { Ctx } from '../../src/platform/context';
import { get } from '../../src/platform/records';
import { at, MIN, NOW, restoreEnv, sesTo, setEnv, setup, type Kit } from './kit';

const OK_FETCH = (async () => new Response('', { status: 200 })) as unknown as typeof fetch;
const SITE = 'www.example.test';
const FIELDS: FormField[] = [
  { id: 'email', type: 'email', label: 'Work email', maps: 'Email', required: true },
  { id: 'first', type: 'text', label: 'First name', maps: 'FirstName' },
];

let k: Kit;
let o: Ctx;
const fake = fakeProvider();
let n = 0;

const doc = (headline: string): BlockDocument => ({
  version: 1, root: ['h', 'p', 'f'],
  blocks: {
    h: { type: 'heading', props: { text: headline, level: 1 } },
    p: { type: 'text', props: { html: '<p>Thanks {{ contact.FirstName | default: "for signing up" }}.</p>' } },
    f: { type: 'footer', props: {} },
  },
});
async function readyEmail(headline: string): Promise<string> {
  const e = await createEmailFor(o, { name: headline, kind: 'Designed', class: 'Marketing' });
  await saveDraft(o, e.Id as string, { document: doc(headline), subject: headline });
  expect((await saveVersionFor(o, e.Id as string)).status).toBe('Ready');
  return e.Id as string;
}
/** A visitor fills the form on the allowed site, as the embed posts it. */
const fill = (key: string, email: string, first: string, when = NOW) => submitForm(o.db, {
  key, values: { [HONEYPOT_FIELD]: '', email, first }, renderedAt: renderToken(new Date(when.getTime() - 15_000)),
  clientKey: `fill-${++n}`.padEnd(16, 'k'), ip: '203.0.113.40', origin: `https://${SITE}`, pageUrl: `https://${SITE}/spring?utm_source=newsletter`, referrer: '', now: when,
});
const memberOf = (campaignId: string, contactId: string) =>
  rows<Row>(o.db, sql`select "status", "source" from "campaign_member" where "campaign_id" = ${campaignId} and "contact_id" = ${contactId}`);

beforeAll(async () => {
  k = await setup();
  o = k.ctx;
  setEnv();
  setEmailChannel(fake);
}, 120_000);
beforeEach(() => { setVersionChecker((c, id) => versionChecker(c, id, { fetch: OK_FETCH })); });
afterEach(() => { setVersionChecker(null); });
afterAll(() => { setEmailChannel(null); restoreEnv(); });

describe('a fill on the campaign\'s form', () => {
  it('starts the journey and makes the person a Responded member with Source Form', async () => {
    const campaignId = (await createCampaignDollars(o, { name: 'Spring sign-ups' })).Id as string;
    const f0 = await createFormFor(o, { name: 'Spring sign-up', fields: FIELDS });
    const formId = f0.Id as string;
    await saveFormSettings(o, formId, { UseTurnstile: false, AllowedOrigins: [SITE] });
    await attachFor(o, { campaignId, type: 'Form', id: formId });

    // The form's "start a journey" setting makes a Draft journey triggered by this form; the person picks its emails.
    const started = await startJourneyForFormFor(o, formId, {});
    expect(started.created).toBe(true);
    const jid = started.journeyId;
    expect((await journeysForFormFor(o, formId)).map((j) => j.Id)).toEqual([jid]);
    const emails = [await readyEmail('Welcome to spring'), await readyEmail('Spring follow-up')];
    await saveGraphFor(o, jid, simpleCadenceGraph({ emails: 2, gapDays: 3, emailIds: emails }));
    await setCampaignFor(o, jid, campaignId);
    expect((await prepareActivationFor(o, jid)).sends).toBe(true);
    await activateFor(o, jid, true);
    const form = await publishFormFor(o, formId);

    // Nobody is a member and nothing has run before the fill.
    expect(await rows(o.db, sql`select 1 from "campaign_member" where "campaign_id" = ${campaignId}`)).toHaveLength(0);
    expect(await listRunsFor(o, jid)).toHaveLength(0);

    const r = await fill(form.Key as string, 'june.fields@prospect.example', 'June');
    expect(r.status).not.toBe('error');
    const [sub] = await rows<Row>(o.db, sql`select * from "form_submission" where "form_id" = ${formId}`);
    const cid = sub!.contact_id as string;
    expect(cid).toBeTruthy();
    // Membership is written by the fill itself, before any job or tick runs.
    expect(await memberOf(campaignId, cid)).toEqual([{ status: 'Responded', source: 'Form' }]);

    // The form.submitted signal starts the journey for that person.
    await matchSignals(o, { now: NOW });
    const runs = await listRunsFor(o, jid);
    expect(runs.map((x) => x.SubjectId)).toEqual([cid]);

    // The journey sends step one through the gate; the member stays Responded with Source Form.
    await tickAutomations(o, { now: NOW });
    await dispatchDue(o, { now: at(MIN) });
    const got = sesTo(fake.accepted(), 'june.fields@prospect.example');
    expect(got.map((a) => a.msg.subject.replace(/^\[sandbox: [^\]]+\]\s*/, ''))).toEqual(['Welcome to spring']);
    expect(got[0]!.msg.html).toContain('Thanks June.');
    expect(await memberOf(campaignId, cid)).toEqual([{ status: 'Responded', source: 'Form' }]);

    // A second fill by the same person neither adds a second member nor starts a second run.
    await fill(form.Key as string, 'june.fields@prospect.example', 'June', at(2 * MIN));
    await matchSignals(o, { now: at(3 * MIN) });
    expect(await memberOf(campaignId, cid)).toHaveLength(1);
    expect((await listRunsFor(o, jid)).filter((x) => x.Status !== 'Exited' && x.Status !== 'Completed')).toHaveLength(1);
    expect((await get(o, 'Automation', jid)).Status).toBe('Active');
  });
});
