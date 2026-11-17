/** Package 4.S2: text template, composer and text settings screen operations (the code behind the server actions). */
import { beforeAll, describe, expect, it } from 'vitest';
import {
  archiveTextTemplateFor, contactOptionsFor, createTextTemplateFor, listTextTemplatesFor, markTextReadyFor, previewTextFor, saveTextTemplateFor,
  textTemplateFor,
} from '../src/app/(app)/marketing/texts/templates/ops';
import { saveTextSettingsFor, setRegistrationFor, textSettingsView } from '../src/app/(app)/settings/texts/ops';
import { createDraftFor } from '../src/app/(app)/marketing/broadcasts/ops';
import { createSequenceFor, saveStepFor } from '../src/app/(app)/marketing/sequences/ops';
import { createAutomationFor, saveGraphFor } from '../src/components/automation/ops';
import { loadOptions } from '../src/components/automation/options';
import type { AutomationGraph } from '../src/automation/types';
import type { Ctx } from '../src/platform/context';
import { create } from '../src/platform/records';
import { addUser, seedLegacyMarketingSequence, world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

let w: World;
let sales: Ctx;
let n = 0;
const tag = () => `T${++n}${Math.random().toString(36).slice(2, 7)}`;

beforeAll(async () => {
  w = await world();
  sales = (await addUser(w, 'Sam', 'Sales')).ctx;
});

describe('text templates', () => {
  it('creates a Draft at version 1, edits it (version bumps on a body change), lists and reads it', async () => {
    const t = await createTextTemplateFor(w.owner, { name: `Reminder ${tag()}`, body: 'Hi {{contact.FirstName}}, see you Friday.' });
    expect(t).toMatchObject({ Status: 'Draft', Version: 1 });
    const same = await saveTextTemplateFor(w.owner, t.Id as string, { name: String(t.Name), allowRepeat: true });
    expect(same.Version).toBe(1);
    const next = await saveTextTemplateFor(w.owner, t.Id as string, { body: 'Hi {{contact.FirstName}}, see you Saturday.' });
    expect(next.Version).toBe(2);
    expect((await textTemplateFor(w.owner, t.Id as string)).Body).toContain('Saturday');
    expect((await listTextTemplatesFor(w.owner)).some((r) => r.Id === t.Id)).toBe(true);
  });

  it('refuses a body with a disallowed tag', async () => {
    expect(await code(createTextTemplateFor(w.owner, { name: `Bad ${tag()}`, body: '{% include "x" %}' }))).toBe('VALIDATION');
  });

  it('marks Ready with check results, freezes the body, then archives', async () => {
    const t = await createTextTemplateFor(w.owner, { name: `Ready ${tag()}`, body: 'Hi {{contact.FirstName}}, your seat is saved.' });
    const ready = await markTextReadyFor(w.owner, t.Id as string);
    expect(ready.Status).toBe('Ready');
    expect(ready.CheckResults).toMatchObject({ encoding: 'Gsm7' });
    expect(await code(saveTextTemplateFor(w.owner, t.Id as string, { body: 'changed' }))).toBe('VALIDATION');
    expect((await archiveTextTemplateFor(w.owner, t.Id as string)).Status).toBe('Archived');
    expect(await code(archiveTextTemplateFor(w.owner, t.Id as string))).toBe('VALIDATION');
  });

  it('refuses Ready when the worst case is over MaxSegments', async () => {
    const t = await createTextTemplateFor(w.owner, { name: `Long ${tag()}`, body: `${'word '.repeat(150)}{{contact.Name}}` });
    expect(await code(markTextReadyFor(w.owner, t.Id as string))).toBe('VALIDATION');
  });

  it('previews for sample values and for a contact, with count and warnings', async () => {
    const c = await create(w.owner, 'Contact', { FirstName: 'Dana', LastName: tag(), Email: `${tag()}@p.test` }, { system: true });
    const sample = await previewTextFor(w.owner, { body: 'Hello {{contact.FirstName}} {{contact.Nope}}' });
    expect(sample.body).toContain('Alex');
    expect(sample.warnings.join(' ')).toContain('contact.Nope');
    const real = await previewTextFor(w.owner, { body: 'Hello {{contact.FirstName}} — hi', contactId: c.Id as string });
    expect(real.body).toContain('Dana');
    expect(real.count.encoding).toBe('Ucs2');
    expect((await contactOptionsFor(w.owner)).some((o) => o.id === c.Id)).toBe(true);
  });
});

describe('text settings', () => {
  it('shows the settings, the two webhook URLs and a readiness list with what is missing', async () => {
    const v = await textSettingsView(w.owner);
    expect(v.settings.Enabled).toBe(false);
    expect(v.webhooks.inbound).toMatch(/\/p\/sms\/in$/);
    expect(v.webhooks.status).toMatch(/\/p\/sms\/status$/);
    expect(v.readiness.ready).toBe(false);
    expect(v.readiness.items.some((i) => !i.ok)).toBe(true);
  });

  it('saves quiet hours as minutes, the sender as E.164, and refuses bad values', async () => {
    const s = await saveTextSettingsFor(w.owner, {
      senderNumber: '(212) 555-0242', quietStart: '20:30', quietEnd: '07:15', capCount: 3, capDays: 7, maxSegments: 3, perMinute: 30,
      allowedCountries: 'us, ca', webhookBaseUrl: 'https://ops.example.com/', keywordReplies: 'Ops',
    });
    expect(s).toMatchObject({ QuietStartMinute: 1230, QuietEndMinute: 435, CapCount: 3, MaxSegments: 3, PerMinute: 30, KeywordReplies: 'Ops' });
    expect(s.AllowedCountries).toEqual(['US', 'CA']);
    expect(String(s.SenderNumber)).toMatch(/^\+1212555/);
    expect((await textSettingsView(w.owner)).webhooks.inbound).toBe('https://ops.example.com/p/sms/in');
    expect(await code(saveTextSettingsFor(w.owner, { senderNumber: 'abc' }))).toBe('VALIDATION');
    expect(await code(saveTextSettingsFor(w.owner, { quietStart: '25:00' }))).toBe('VALIDATION');
    expect(await code(saveTextSettingsFor(w.owner, { maxSegments: 0 }))).toBe('VALIDATION');
    expect(await code(saveTextSettingsFor(w.owner, { webhookBaseUrl: 'http://insecure.example.com' }))).toBe('VALIDATION');
  });

  it('sets registration status through the one service and records who confirmed it', async () => {
    const s = await setRegistrationFor(w.owner, { brand: 'Verified', brandId: `BN${'a'.repeat(32)}` });
    expect(s).toMatchObject({ BrandStatus: 'Verified', StatusConfirmedById: w.owner.actor.userId });
    expect(await code(setRegistrationFor(w.owner, { campaign: 'Maybe' }))).toBe('VALIDATION');
  });
});

describe('permissions', () => {
  it('writes are denied without marketing.edit or marketing.configure; a viewer still lists and previews', async () => {
    const t = await createTextTemplateFor(w.owner, { name: `Denied ${tag()}`, body: 'Hello there.' });
    const id = t.Id as string;
    expect(await code(createTextTemplateFor(sales, { name: `No ${tag()}`, body: 'x' }))).toBe('PERMISSION_DENIED');
    expect(await code(saveTextTemplateFor(sales, id, { body: 'y' }))).toBe('PERMISSION_DENIED');
    expect(await code(markTextReadyFor(sales, id))).toBe('PERMISSION_DENIED');
    expect(await code(archiveTextTemplateFor(sales, id))).toBe('PERMISSION_DENIED');
    expect(await code(saveTextSettingsFor(sales, { maxSegments: 2 }))).toBe('PERMISSION_DENIED');
    expect(await code(setRegistrationFor(sales, { brand: 'Verified' }))).toBe('PERMISSION_DENIED');
    expect((await listTextTemplatesFor(sales)).some((r) => r.Id === id)).toBe(true);
    expect((await previewTextFor(sales, { body: 'Hi' })).count.segments).toBe(1);
    expect((await textSettingsView(sales)).settings).toBeTruthy();
  });
});

describe('Phase B: text steps and text broadcasts', () => {
  let ready: string;
  let draft: string;
  let list: string;
  beforeAll(async () => {
    ready = (await markTextReadyFor(w.owner, (await createTextTemplateFor(w.owner, { name: `Rdy ${tag()}`, body: 'Hello {{contact.FirstName}}.' })).Id as string)).Id as string;
    draft = (await createTextTemplateFor(w.owner, { name: `Drf ${tag()}`, body: 'Not approved yet.' })).Id as string;
    list = (await create(w.owner, 'List', { Name: `L ${tag()}`, Kind: 'Static' })).Id as string;
  });

  it('offers only Ready text templates to the journey pickers', async () => {
    const o = await loadOptions(w.owner);
    expect(o.textTemplates.some((t) => t.id === ready && t.body.includes('Hello'))).toBe(true);
    expect(o.textTemplates.some((t) => t.id === draft)).toBe(false);
  });

  it('saves an AutoText sequence step only with texting on and a Ready template', async () => {
    // #42: new marketing sequences are retired, so the step checks run on a sales sequence.
    const retired = await createSequenceFor(w.owner, { name: `Seq ${tag()}`, kind: 'Marketing' }).then(() => 'OK', (e) => e.details?.code);
    expect(retired).toBe('MARKETING_SEQUENCES_RETIRED');
    const seq = await createSequenceFor(w.owner, { name: `Seq ${tag()}`, kind: 'Sales' });
    const legacy = (await seedLegacyMarketingSequence(w.owner, { name: `Legacy ${tag()}`, status: 'Draft', steps: [] })).sequenceId;
    const step = { stepNumber: 1, type: 'AutoText' as const, delayMinutes: 0, textTemplateId: ready };
    await saveTextSettingsFor(w.owner, { enabled: false });
    expect(await code(saveStepFor(w.owner, seq.Id as string, step))).toBe('VALIDATION');
    await saveTextSettingsFor(w.owner, { enabled: true });
    expect(await code(saveStepFor(w.owner, seq.Id as string, { ...step, textTemplateId: draft }))).toBe('VALIDATION');
    expect((await saveStepFor(w.owner, seq.Id as string, step)).TextTemplateId).toBe(ready);
    // Without marketing.edit, a (legacy) marketing sequence's steps cannot be changed; without marketing.salesSequences, a sales one's.
    expect(await code(saveStepFor(sales, legacy, step))).toBe('PERMISSION_DENIED');
    const contributor = (await addUser(w, `Cy${tag()}`, 'Contributor')).ctx;
    expect(await code(saveStepFor(contributor, seq.Id as string, step))).toBe('PERMISSION_DENIED');
  });

  it('saves a journey with a send_text step and a TextReply wait, and refuses a long contains or an unready template', async () => {
    const graph = (templateId: string, contains?: string): AutomationGraph => ({
      start: 'send', steps: {
        send: { id: 'send', type: 'send_text', config: { templateId }, next: 'wait' },
        wait: { id: 'wait', type: 'wait_for_event', config: { match: { type: 'TextReply', ...(contains ? { contains } : {}) }, timeoutMinutes: 60 }, yes: 'end', no: 'end' },
        end: { id: 'end', type: 'exit', config: {} },
      },
    });
    const a = await createAutomationFor(w.owner, { name: `Jrn ${tag()}`, kind: 'Journey', subjectType: 'Contact', triggers: [{ id: 't1', kind: 'manual' }] });
    expect((await saveGraphFor(w.owner, a.Id as string, graph(ready, 'yes'))).automationId).toBe(a.Id);
    expect(await code(saveGraphFor(w.owner, a.Id as string, graph(ready, 'x'.repeat(161))))).toBe('VALIDATION');
    expect(await code(saveGraphFor(w.owner, a.Id as string, graph(draft)))).toBe('VALIDATION');
    const click = graph(ready);
    click.steps.wait!.config = { match: { type: 'TextClick' }, timeoutMinutes: 60 };
    expect((await saveGraphFor(w.owner, a.Id as string, click)).automationId).toBe(a.Id);
  });

  it('creates a Text broadcast draft from a Ready template and refuses a Draft template or a missing permission', async () => {
    const b = await createDraftFor(w.owner, { name: `Txt ${tag()}`, medium: 'Text', textTemplateId: ready, audience: { kind: 'list', id: list } });
    expect(b).toMatchObject({ Medium: 'Text', TextTemplateId: ready, Status: 'Draft' });
    expect(b.EmailId ?? null).toBeNull();
    expect(await code(createDraftFor(w.owner, { name: `Txt ${tag()}`, medium: 'Text', textTemplateId: draft, audience: { kind: 'list', id: list } }))).toBe('VALIDATION');
    expect(await code(createDraftFor(sales, { name: `Txt ${tag()}`, medium: 'Text', textTemplateId: ready, audience: { kind: 'list', id: list } }))).toBe('PERMISSION_DENIED');
  });
});
