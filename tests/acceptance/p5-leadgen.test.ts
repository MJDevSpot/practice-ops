/**
 * Phase 5 acceptance check 4 (package 5.X): LinkedIn Lead Gen. A connected LinkedIn account returns 25 leads for one lead
 * form, paged 10 at a time. Syncing makes 25 contacts (Source LinkedIn Lead Gen, LinkedIn touch with the mapped campaign),
 * 25 LeadGen submissions keyed `li:<lead id>`, a consent event with LinkedIn's own wording only for the 10 people who
 * ticked the consent box (none for the 8 who left it unticked or the 7 whose form had no consent question), and after
 * the touchpoint job one FormSubmit touchpoint each. A replay (the platform re-sending every page, then the jobs again)
 * changes nothing.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rows, type Row } from '../../src/db/client';
import { registerLeadGenJob, saveLeadGenForm, syncLeadGen } from '../../src/marketing/ads-leadgen';
import type { LeadRow } from '../../src/marketing/ads-types';
import { collectTouchpoints } from '../../src/marketing/attribution-touch';
import { createForm, publishForm, updateForm } from '../../src/marketing/forms';
import type { FormField } from '../../src/marketing/p3-types';
import { tick } from '../../src/platform/jobs';
import { NOW, restoreEnv, setEnv, setup, type Kit } from './kit';
import { restoreP3Env, setP3Env } from './p3-helpers';
import { allTables, campaigns, CAMPAIGNS, changed, connect, hashTables, install, uninstall } from './p5-helpers';

let k: Kit;
let lgfId = '';
let formId = '';
let campaignId = '';
const FORM_URN = 'urn:li:leadGenForm:7012345678901234567';
const WORDING = 'I agree to receive marketing communications from Example Co by email. I can unsubscribe at any time. See the Example Co privacy policy.';
const FIELDS: FormField[] = [
  { id: 'email', type: 'email', label: 'Work email', maps: 'Email', required: true },
  { id: 'first', type: 'text', label: 'First name', maps: 'FirstName' },
  { id: 'last', type: 'text', label: 'Last name', maps: 'LastName' },
  { id: 'title', type: 'text', label: 'Job title', maps: 'Title' },
  { id: 'company', type: 'text', label: 'Company', maps: 'Department' },
  { id: 'challenge', type: 'textarea', label: 'Biggest reporting challenge', maxLength: 2000 },
];
const MAP = [
  { question: 'Email address', maps: 'email' }, { question: 'First name', maps: 'first' }, { question: 'Last name', maps: 'last' },
  { question: 'Job title', maps: 'title' }, { question: 'Company name', maps: 'company' }, { question: 'What is your biggest reporting challenge?', maps: 'challenge' },
];
const FIRST = ['Ada', 'Bram', 'Cleo', 'Dev', 'Eun', 'Farah', 'Gus', 'Hiro', 'Isla', 'Joao', 'Kofi', 'Lena', 'Milo', 'Nia', 'Oren', 'Pia', 'Quinn', 'Rosa', 'Saul', 'Tess', 'Uma', 'Vik', 'Wren', 'Xia', 'Yusuf'];
const ORGS = ['Northwind', 'Contoso', 'Fabrikam', 'Tailspin', 'Wingtip', 'Litware', 'Proseware', 'Adatum', 'Lucerne', 'Coho', 'Alpine', 'Relecloud', 'Woodgrove'];

/** Lead i: 0-9 ticked the consent box, 10-17 left it unticked, 18-24 came from a form version without the question. */
function lead(i: number): LeadRow {
  const org = ORGS[i % ORGS.length]!;
  return {
    externalId: `urn:li:leadFormResponse:(urn:li:sponsoredCreative:${180_000_000 + i},${5_000_000_000 + i * 7919})`,
    formExternalId: FORM_URN, submittedAt: new Date(Date.parse('2026-11-11T09:00:00Z') + i * 1_740_000).toISOString(),
    answers: [
      { question: 'Email address', value: `${FIRST[i]!.toLowerCase()}.lead${i}@${org.toLowerCase()}-${i}.example` },
      { question: 'First name', value: FIRST[i]! }, { question: 'Last name', value: `Lead${i}` },
      { question: 'Job title', value: i % 2 ? 'VP Revenue Operations' : 'Director of Sales Operations' },
      { question: 'Company name', value: `${org} ${i}` },
      { question: 'What is your biggest reporting challenge?', value: `Our pipeline numbers live in three tools. ${'We reconcile them by hand every Monday. '.repeat(8)}` },
      { question: 'Company size', value: '201-500' }, // unmapped: kept on the submission only
    ],
    consents: i < 10 ? [{ text: WORDING, granted: true }] : i < 18 ? [{ text: WORDING, granted: false }] : [],
    campaignExternalId: CAMPAIGNS.LinkedIn.ext,
  };
}
const LEADS = Array.from({ length: 25 }, (_, i) => lead(i));
const emailOf = (l: LeadRow) => l.answers[0]!.value;

beforeAll(async () => {
  setEnv();
  setP3Env();
  k = await setup();
  install('LinkedIn', { leads: LEADS, pageSize: 10 });
  expect(registerLeadGenJob()).toBe(true);
  campaignId = (await campaigns(k.ctx)).LinkedIn;
  const account = await connect(k.ctx, 'LinkedIn');
  const f = await createForm(k.ctx, { name: 'LinkedIn: Revenue reporting guide', fields: FIELDS });
  await updateForm(k.ctx, f.Id as string, { ConsentWording: 'Example Co monthly insights', SubscriptionTypeId: k.ids.news, UseTurnstile: false });
  formId = (await publishForm(k.ctx, f.Id as string)).Id as string;
  lgfId = (await saveLeadGenForm(k.ctx, { accountId: account, externalFormId: FORM_URN, formId, fieldMap: MAP, campaignId })).Id as string;
}, 120_000);
afterAll(() => { uninstall(); restoreP3Env(); restoreEnv(); });

const db = () => k.w.handle.db;
const subs = () => rows<Row>(db(), sql`select * from "form_submission" where "form_id" = ${formId} order by "external_id"`);

describe('LinkedIn lead gen', () => {
  it('a paged lead response becomes contacts, LeadGen submissions, consent with the platform wording, and touchpoints', async () => {
    expect(await syncLeadGen(k.ctx, lgfId, { now: NOW })).toEqual({ created: 25, duplicate: 0 });
    const s = await subs();
    expect(s).toHaveLength(25);
    expect(s.every((x) => x.channel === 'LeadGen' && x.status === 'Accepted')).toBe(true);
    expect(s.map((x) => x.external_id).sort()).toEqual(LEADS.map((l) => `li:${l.externalId}`).sort());

    for (const [i, l] of LEADS.entries()) {
      const [c] = await rows<Row>(db(), sql`select * from "contact" where lower("email") = ${emailOf(l)} and not "is_deleted"`);
      expect(c, emailOf(l)).toMatchObject({ source: 'LinkedIn Lead Gen', first_name: FIRST[i], title: l.answers[3]!.value });
      expect(c!.first_touch).toMatchObject({ utm: { utm_source: 'linkedin', utm_medium: 'paid_social', utm_campaign: CAMPAIGNS.LinkedIn.utm } });
      const sub = s.find((x) => x.external_id === `li:${l.externalId}`)!;
      expect(sub.contact_id).toBe(c!.id);
      expect(sub.consent_given).toBe(i < 10);
      const consent = await rows<Row>(db(), sql`select * from "consent_event" where lower("email_address") = ${emailOf(l)}`);
      if (i < 10) {
        expect(consent).toHaveLength(1);
        expect(consent[0]).toMatchObject({ source: 'LeadGen', action: 'OptIn' });
        expect(JSON.stringify(consent[0])).toContain(WORDING);
      } else {
        expect(consent).toHaveLength(0);
      }
    }
    expect(JSON.stringify(s)).toContain('201-500'); // unmapped answers kept on the submission

    // The touchpoint job (and its schedule through the queue) makes one FormSubmit each, on the mapped campaign.
    await collectTouchpoints(k.ctx, { now: NOW });
    await tick(db(), { now: NOW, limit: 200 });
    const t = await rows<Row>(db(), sql`select t."kind", t."channel", t."campaign_id", t."source_id" from "touchpoint" t
      join "form_submission" s on s."id" = t."source_id" where s."form_id" = ${formId}`);
    expect(t).toHaveLength(25);
    expect(t.every((x) => x.kind === 'FormSubmit' && x.channel === 'PaidSocial' && x.campaign_id === campaignId)).toBe(true);
  }, 180_000);

  it('a replay changes nothing: the platform re-sends every page, then the sync job and the touchpoint job run again', async () => {
    // The lead-gen form's cursor is reset below, so its row and the audit of the cursor moving back to the end are excluded.
    const tables = (await allTables(db())).filter((t) => t !== 'lead_gen_form' && t !== 'audit_event');
    const audits = () => rows<Row>(db(), sql`select * from "audit_event" where "object_type" <> 'LeadGenForm' order by "id"`);
    const auditBefore = await audits();
    const before = await hashTables(db(), tables);
    // LinkedIn re-delivers from the start (a lost cursor): every lead is a duplicate.
    await db().execute(sql`update "lead_gen_form" set "cursor" = null where "id" = ${lgfId}`);
    expect(await syncLeadGen(k.ctx, lgfId, { now: NOW })).toEqual({ created: 0, duplicate: 25 });
    expect(await syncLeadGen(k.ctx, lgfId, { now: NOW })).toEqual({ created: 0, duplicate: 0 });
    expect((await collectTouchpoints(k.ctx, { now: NOW })).inserted).toBe(0);
    await tick(db(), { now: NOW, limit: 200 });
    expect(changed(before, await hashTables(db(), tables))).toEqual([]);
    expect(await audits()).toEqual(auditBefore);
  }, 180_000);
});
