/** Package 3.S1: the forms screen operations (the code behind the server actions). */
import { beforeAll, describe, expect, it } from 'vitest';
import {
  addAssetActionFor, archiveFormFor, assetActionsFor, builderOptions, createFormFor, embedFor, listFormsFor, publishFormFor,
  saveFormFields, saveFormSettings, submissionsFor,
} from '../src/app/(app)/marketing/forms/ops';
import type { FormField } from '../src/marketing/p3-types';
import type { Ctx } from '../src/platform/context';
import * as ledger from '../src/platform/ledger';
import { create } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

let w: World;
let sales: Ctx;
let n = 0;
const tag = () => `T${++n}${Math.random().toString(36).slice(2, 7)}`;
const email: FormField = { id: 'email', type: 'email', label: 'Work email', maps: 'Email', required: true };
const consent: FormField = { id: 'agree', type: 'consent', label: 'Keep me posted' };

beforeAll(async () => {
  w = await world();
  sales = (await addUser(w, 'Sam', 'Sales')).ctx;
});

describe('create and save fields', () => {
  it('creates a Draft form with a key and the default email field', async () => {
    const f = await createFormFor(w.owner, { name: `Newsletter ${tag()}` });
    expect(f.Status).toBe('Draft');
    expect(String(f.Key)).toHaveLength(22);
    expect((f.Fields as FormField[])[0]!.type).toBe('email');
  });

  it('saves a valid field list in order and refuses an invalid one naming the path', async () => {
    const f = await createFormFor(w.owner, { name: `Fields ${tag()}` });
    const ok = await saveFormFields(w.owner, f.Id as string, [email, { id: 'topic', type: 'select', label: 'Topic', options: ['A', 'B'] }, { id: 'utm', type: 'hidden', label: 'Source', hiddenSource: 'utm_source' }]);
    expect((ok.Fields as FormField[]).map((x) => x.id)).toEqual(['email', 'topic', 'utm']);
    const err = await saveFormFields(w.owner, f.Id as string, [email, { id: 'bad', type: 'select', label: 'Pick' }]).catch((e) => e);
    expect(err.code).toBe('VALIDATION');
    expect(err.message).toContain('fields[1]');
    expect(((await listFormsFor(w.owner)).find((r) => r.Id === f.Id)!.Fields as FormField[]).length).toBe(3);
  });

  it('saves settings from an allow-list only', async () => {
    const f = await createFormFor(w.owner, { name: `Settings ${tag()}` });
    const s = await saveFormSettings(w.owner, f.Id as string, { SubmitLabel: 'Send it', SuccessMessage: 'Thanks', AllowedOrigins: ['example.com'], UseTurnstile: false, Key: 'hijacked', Status: 'Live' } as never);
    expect(s).toMatchObject({ SubmitLabel: 'Send it', UseTurnstile: false, Status: 'Draft' });
    expect(s.Key).toBe(f.Key);
  });
});

describe('publish and archive', () => {
  it('refuses to publish a consent field without wording, then publishes with it and stores it as written', async () => {
    const f = await createFormFor(w.owner, { name: `Consent ${tag()}`, fields: [email, consent] });
    expect(await code(publishFormFor(w.owner, f.Id as string))).toBe('VALIDATION');
    const wording = 'I agree to hear from Example Co about news &  offers.';
    await saveFormSettings(w.owner, f.Id as string, { ConsentWording: wording });
    const live = await publishFormFor(w.owner, f.Id as string);
    expect(live.Status).toBe('Live');
    expect(live.ConsentWording).toBe(wording);
    expect((await archiveFormFor(w.owner, f.Id as string)).Status).toBe('Archived');
  });

  it('gives the embed snippets and hosted link for a form', async () => {
    const f = await createFormFor(w.owner, { name: `Embed ${tag()}` });
    const e = await embedFor(w.owner, f.Id as string);
    expect(e.script).toContain(String(f.Key));
    expect(e.iframe).toContain(String(f.Key));
    expect(e.hostedUrl).toContain(`/p/f/${String(f.Key)}`);
  });

  it('offers the pickers the builder needs', async () => {
    const o = await builderOptions(w.owner);
    expect(o.contactFields.map((x) => x.name)).toContain('Email');
    expect(o.accountFields.map((x) => x.name)).toContain('Domain');
    expect(Array.isArray(o.lists)).toBe(true);
    expect(Array.isArray(o.operationalEmails)).toBe(true);
  });
});

describe('submissions', () => {
  it('lists a form\'s submissions with UTM and consent, hides spam unless asked, and counts on the list', async () => {
    const f = await createFormFor(w.owner, { name: `Subs ${tag()}` });
    const c = await create(w.owner, 'Contact', { LastName: tag(), Email: `${tag()}@subs.test` }, { system: true });
    const at = (m: number) => new Date(Date.UTC(2026, 10, 1, 12, m)).toISOString();
    await ledger.append(w.owner, 'FormSubmission', [
      { FormId: f.Id, ContactId: c.Id, Values: {}, Utm: { utm_source: 'li', utm_medium: 'social', utm_campaign: 'fall' }, Channel: 'Hosted', Status: 'Accepted', ConsentGiven: true, SubmittedAt: at(1), DedupeKey: `d:${tag()}` },
      { FormId: f.Id, Values: {}, Channel: 'Embed', Status: 'Spam', SpamReason: 'Honeypot', SubmittedAt: at(2), DedupeKey: `d:${tag()}` },
    ]);
    const clean = await submissionsFor(w.owner, f.Id as string, {});
    expect(clean.rows).toHaveLength(1);
    expect(clean.rows[0]).toMatchObject({ ContactId: c.Id, UtmSource: 'li', UtmMedium: 'social', UtmCampaign: 'fall', ConsentGiven: true });
    const all = await submissionsFor(w.owner, f.Id as string, { includeSpam: true });
    expect(all.rows).toHaveLength(2);
    expect(all.rows.some((r) => r.Status === 'Spam')).toBe(true);
  });
});

describe('asset action panel', () => {
  it('adds an action for the form and lists it; a sending action stays Draft with the reason', async () => {
    const f = await createFormFor(w.owner, { name: `Asset ${tag()}` });
    const list = await create(w.owner, 'List', { Name: `L ${tag()}`, Kind: 'Static' });
    const quiet = await addAssetActionFor(w.owner, f.Id as string, { type: 'list_add', config: { listId: list.Id } });
    expect(quiet.Status).toBe('Active');
    const mail = await addAssetActionFor(w.owner, f.Id as string, { type: 'sequence_enroll', config: { sequenceId: 'sqn_none' } }).catch((e) => e);
    // A send action either stays Draft with a notice or is refused for its own config; it is never silently live.
    if (mail.Status) {
      expect(mail.Status).toBe('Draft');
      expect(String(mail.Notice)).toContain('draft');
    } else expect(mail.code).toBeTruthy();
    const listed = await assetActionsFor(w.owner, f.Id as string);
    expect(listed.length).toBeGreaterThanOrEqual(1);
  });
});

describe('permissions', () => {
  it('every write is denied without marketing.edit, and a viewer still lists', async () => {
    const f = await createFormFor(w.owner, { name: `Denied ${tag()}` });
    const id = f.Id as string;
    expect(await code(createFormFor(sales, { name: `No ${tag()}` }))).toBe('PERMISSION_DENIED');
    expect(await code(saveFormFields(sales, id, [email]))).toBe('PERMISSION_DENIED');
    expect(await code(saveFormSettings(sales, id, { SubmitLabel: 'x' }))).toBe('PERMISSION_DENIED');
    expect(await code(publishFormFor(sales, id))).toBe('PERMISSION_DENIED');
    expect(await code(archiveFormFor(sales, id))).toBe('PERMISSION_DENIED');
    expect(await code(addAssetActionFor(sales, id, { type: 'list_add', config: {} }))).toBe('PERMISSION_DENIED');
    expect((await listFormsFor(sales)).some((r) => r.Id === id)).toBe(true);
  });
});
