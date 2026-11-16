/** Package 4.F: the text_consent form field and the submit path that records TextConsentEvent Source Form. */
import { createHmac, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { formHtml } from '../src/app/p/f/html';
import { HONEYPOT_FIELD, renderToken, setBotVerifier } from '../src/integrations/turnstile';
import { consentState } from '../src/marketing/consent';
import { createForm, formForRender, publishForm, updateForm, validateFields } from '../src/marketing/forms';
import type { FormField } from '../src/marketing/p3-types';
import { recordTextConsent, textConsentState } from '../src/marketing/sms-consent';
import { textSettingsRow } from '../src/marketing/sms-setup';
import { submitForm, submitIntake } from '../src/marketing/submit';
import type { Ctx } from '../src/platform/context';
import { systemCtx } from '../src/platform/jobs';
import { create, update } from '../src/platform/records';
import { world, type World } from './helpers';

const SYS = { system: true } as const;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => (e as { code?: string }).code ?? String(e));
const LINKS = 'https://ops.example.test';
const WORDING = 'Yes, text me Example Co news and event updates. Up to 2 msgs every 7 days. Msg & data rates may apply. Reply STOP to opt out.';
const OVERRIDE = 'I agree to receive Example Co texts about the Q4 summit. Msg & data rates may apply. Reply STOP to opt out.';

let w: World;
let ctx: Ctx;
let n = 0;
let settingsId = '';
const env = { ...process.env };
const now = () => new Date('2026-11-12T15:00:00Z');

const FIELDS: FormField[] = [
  { id: 'email', type: 'email', label: 'Email', maps: 'Email', required: true },
  { id: 'first', type: 'text', label: 'First name', maps: 'FirstName' },
  { id: 'phone', type: 'phone', label: 'Mobile', maps: 'Phone' },
  { id: 'sms', type: 'text_consent', label: '' },
];

const addr = () => `texter${++n}.${Date.now().toString(36)}@prospect.example`;
const num = () => { const k = ++n; return { e164: `+1202555${String(1000 + k).padStart(4, '0')}`, typed: `(202) 555-${String(1000 + k).padStart(4, '0')}` }; };
const ck = () => randomBytes(12).toString('base64url');
const setWording = (v: string) => update(ctx, 'TextSettings', settingsId, { ConsentWording: v }, SYS);

async function liveForm(fields: FormField[] = FIELDS, extra: Row = {}): Promise<Row> {
  n += 1;
  const f = await createForm(ctx, { name: `Texts ${n}`, fields });
  await updateForm(ctx, f.Id as string, { AllowedOrigins: ['www.example.com'], UseTurnstile: false, ...extra });
  return publishForm(ctx, f.Id as string);
}
const browser = (form: Row, values: Record<string, unknown>) => ({
  key: form.Key as string, values: { [HONEYPOT_FIELD]: '', ...values }, renderedAt: renderToken(new Date(now().getTime() - 15_000)), clientKey: ck(),
  ip: `203.0.113.${(n % 250) + 1}`, origin: LINKS, pageUrl: `${LINKS}/p/f/${String(form.Key)}?utm_source=x`, now: now(),
});
const events = (phone: string) => rows<Row>(ctx.db, sql`select * from "text_consent_event" where "phone" = ${phone} order by "occurred_at", "created_date"`);
const subs = (formId: string) => rows<Row>(ctx.db, sql`select * from "form_submission" where "form_id" = ${formId} order by "submitted_at", "id"`);
const confirmations = (phone: string) => rows<Row>(ctx.db, sql`select * from "send" where "to_phone" = ${phone} and "origin" = 'Confirmation'`);

beforeAll(async () => {
  w = await world();
  ctx = w.owner;
  settingsId = (await textSettingsRow(ctx)).Id as string;
  await setWording(WORDING);
});
beforeEach(() => {
  process.env.OPS_BASE_URL = LINKS;
  process.env.OPS_FORM_INTAKE_SECRET = 'intake-secret-for-tests-0123456789abcdef';
  setBotVerifier(null);
});
afterEach(async () => {
  process.env = { ...env };
  setBotVerifier(null);
  await setWording(WORDING);
});

describe('publishing a text_consent field', () => {
  it('refuses a text_consent field without a phone field', async () => {
    const noPhone = FIELDS.filter((f) => f.type !== 'phone');
    expect(await code(Promise.resolve().then(() => validateFields(noPhone)))).toBe('VALIDATION');
    expect(await code(createForm(ctx, { name: 'No phone', fields: noPhone }))).toBe('VALIDATION');
    // A row that bypassed the builder still cannot go live.
    const row = await create(ctx, 'Form', { Name: 'Seeded', Key: ck(), Status: 'Draft', Fields: noPhone }, SYS);
    expect(await code(publishForm(ctx, row.Id as string))).toBe('VALIDATION');
  });

  it('accepts a text_consent field with a phone field and no label, using the settings wording', async () => {
    expect(validateFields(FIELDS).find((f) => f.type === 'text_consent')).toMatchObject({ id: 'sms', label: '' });
    const f = await liveForm();
    expect(f.Status).toBe('Live');
  });

  it('refuses when the settings wording and the field label are both empty, and accepts a label override', async () => {
    await setWording('   ');
    const f = await createForm(ctx, { name: 'Empty wording', fields: FIELDS });
    expect(await code(publishForm(ctx, f.Id as string))).toBe('VALIDATION');
    await updateForm(ctx, f.Id as string, { Fields: FIELDS.map((x) => (x.type === 'text_consent' ? { ...x, label: OVERRIDE } : x)) });
    expect((await publishForm(ctx, f.Id as string)).Status).toBe('Live');
  });

  it('refuses a live form whose fields change to a wordless text_consent', async () => {
    const f = await liveForm();
    await setWording('');
    expect(await code(updateForm(ctx, f.Id as string, { Name: 'Renamed', Fields: FIELDS }))).toBe('VALIDATION');
  });
});

describe('render model', () => {
  it('returns the exact wording: the label when set, else the settings wording; never pre-ticked', async () => {
    const f = await liveForm();
    const shown = (await formForRender(ctx.db, f.Key as string)).fields.find((x) => x.type === 'text_consent')!;
    expect(shown.label).toBe(WORDING);
    const html = formHtml(f, [shown], { now: now(), pageUrl: '', referrer: '', siteKey: null });
    expect(html).toContain('type="checkbox"');
    expect(html).toContain('Msg &amp; data rates may apply.');
    expect(html).not.toContain('checked');
    const g = await liveForm(FIELDS.map((x) => (x.type === 'text_consent' ? { ...x, label: OVERRIDE } : x)));
    expect((await formForRender(ctx.db, g.Key as string)).fields.find((x) => x.type === 'text_consent')!.label).toBe(OVERRIDE);
  });
});

describe('submit', () => {
  it('unticked records nothing', async () => {
    const f = await liveForm();
    const p = num();
    expect((await submitForm(ctx.db, browser(f, { email: addr(), phone: p.typed }))).status).toBe('Accepted');
    expect(await events(p.e164)).toHaveLength(0);
    expect(await confirmations(p.e164)).toHaveLength(0);
  });

  it('ticked on the hosted path records OptIn Source Form with the exact wording, the submission as evidence and the contact', async () => {
    const f = await liveForm();
    const p = num();
    const email = addr();
    await submitForm(ctx.db, browser(f, { email, first: 'Tess', phone: p.typed, sms: 'on' }));
    const [s] = await subs(f.Id as string);
    const [e] = await events(p.e164);
    expect(e).toMatchObject({ action: 'OptIn', source: 'Form', wording: WORDING, phone: p.e164 });
    expect(String(e!.evidence)).toContain(String(s!.id));
    expect(String(e!.evidence)).toContain(`${LINKS}/p/f/${String(f.Key)}`);
    const [c] = await rows<Row>(ctx.db, sql`select "id" from "contact" where lower("email") = ${email.toLowerCase()}`);
    expect(e!.contact_id).toBe(c!.id);
    expect((await textConsentState(ctx, [p.e164]))[p.e164]).toBe('in');
    // Email consent is a separate channel and untouched.
    expect((await consentState(ctx, [email]))[email]?.all ?? 'none').not.toBe('out');
  });

  it('queues exactly one confirmation Send for a first opt-in, and none for a second tick', async () => {
    const f = await liveForm();
    const p = num();
    await submitForm(ctx.db, browser(f, { email: addr(), phone: p.typed, sms: true }));
    const sends = await confirmations(p.e164);
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ status: 'Queued', medium: 'Text' });
    const [e] = await events(p.e164);
    expect(e!.confirmation_send_id).toBe(sends[0]!.id);
    await submitForm(ctx.db, browser(f, { email: addr(), phone: p.typed, sms: true }));
    expect(await events(p.e164)).toHaveLength(2);
    expect(await confirmations(p.e164)).toHaveLength(1);
  });

  it('records the label override as the wording', async () => {
    const f = await liveForm(FIELDS.map((x) => (x.type === 'text_consent' ? { ...x, label: OVERRIDE } : x)));
    const p = num();
    await submitForm(ctx.db, browser(f, { email: addr(), phone: p.typed, sms: 'on' }));
    expect((await events(p.e164))[0]!.wording).toBe(OVERRIDE);
  });

  it('ticked on the signed intake path records too', async () => {
    const f = await liveForm();
    const p = num();
    const body = JSON.stringify({ formKey: f.Key, values: { email: addr(), phone: p.typed, sms: true }, pageUrl: 'https://www.example.com/contact?email=leak@x.test', submittedAt: '2026-11-12T14:59:50Z' });
    const t = Math.floor(now().getTime() / 1000);
    const sig = `t=${t},v1=${createHmac('sha256', process.env.OPS_FORM_INTAKE_SECRET!).update(`${t}.${body}`).digest('hex')}`;
    const r = await submitIntake(ctx.db, body, sig, { now: now() });
    const [e] = await events(p.e164);
    expect(e).toMatchObject({ action: 'OptIn', source: 'Form', wording: WORDING });
    expect(String(e!.evidence)).toContain(r.submissionId);
    expect(await confirmations(p.e164)).toHaveLength(1);
  });

  it('an invalid phone records nothing and the submission notes why', async () => {
    const f = await liveForm();
    const out = await submitForm(ctx.db, browser(f, { email: addr(), phone: '12345', sms: 'on' }));
    expect(out.status).toBe('Accepted');
    const [s] = await subs(f.Id as string);
    expect(String((s!.values as Row)._textConsent)).toMatch(/phone/i);
    expect(await rows(ctx.db, sql`select 1 from "text_consent_event" where "evidence" like ${`%${String(s!.id)}%`}`)).toHaveLength(0);
  });

  it('a ticked box with no phone given records nothing and notes it', async () => {
    const f = await liveForm();
    await submitForm(ctx.db, browser(f, { email: addr(), sms: 'on' }));
    const [s] = await subs(f.Id as string);
    expect(String((s!.values as Row)._textConsent)).toMatch(/phone/i);
  });

  it('spam records nothing', async () => {
    const f = await liveForm();
    const p = num();
    const out = await submitForm(ctx.db, { ...browser(f, { email: addr(), phone: p.typed, sms: 'on' }), values: { email: addr(), phone: p.typed, sms: 'on', [HONEYPOT_FIELD]: 'bot' } });
    expect(out.status).toBe('Spam');
    expect(await events(p.e164)).toHaveLength(0);
    expect(await confirmations(p.e164)).toHaveLength(0);
  });

  it('a double opt-in form records text consent at submit, not at email confirmation', async () => {
    const f = await liveForm(FIELDS, { DoubleOptIn: true });
    const p = num();
    const out = await submitForm(ctx.db, browser(f, { email: addr(), phone: p.typed, sms: 'on' }));
    expect(out.status).toBe('PendingConfirm');
    expect(await events(p.e164)).toHaveLength(1);
  });

  it('after a STOP a later tick is recorded but the number stays out', async () => {
    const f = await liveForm();
    const p = num();
    const sys = await systemCtx(ctx.db, now());
    await recordTextConsent(sys, { phone: p.e164, action: 'OptIn', source: 'Form', wording: WORDING, evidence: 'earlier' });
    await recordTextConsent(sys, { phone: p.e164, action: 'OptOut', source: 'Keyword', wording: 'STOP' });
    await submitForm(ctx.db, browser(f, { email: addr(), phone: p.typed, sms: 'on' }));
    expect(await events(p.e164)).toHaveLength(3);
    expect((await textConsentState(ctx, [p.e164]))[p.e164]).toBe('out');
  });
});
