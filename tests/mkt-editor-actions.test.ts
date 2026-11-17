/** Package 2.9: the editor's server-side handlers (the server actions are thin wrappers over these). */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createEmailFor, listVersionsFor, previewDraftFor, previewFor, restoreFor, saveDraft, saveVersionFor,
} from '../src/app/(app)/marketing/emails/handlers';
import { create, get, query } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

const env = { ...process.env };
let w: World;
let contactId: string;
const good = {
  version: 1, root: ['h', 't'],
  blocks: {
    h: { type: 'heading', props: { text: 'Hello', level: 1 } },
    t: { type: 'text', props: { html: '<p>Body copy</p>' } },
  },
};

beforeAll(async () => {
  w = await world();
  process.env.OPS_BASE_URL = 'https://ops.example.test';
  await create(w.owner, 'SendingDomain', { Name: 'mail.example.com', Purpose: 'Sending', Status: 'Verified', IsDefault: true }, { system: true });
  contactId = (await create(w.owner, 'Contact', { FirstName: 'Ada', LastName: 'Preview', Email: 'ada.preview@example.test' })).Id as string;
});

afterAll(() => { process.env = { ...env }; });

describe('saveDraft', () => {
  it('validates and stores a good document', async () => {
    const e = await createEmailFor(w.owner, { name: 'Editor save', kind: 'Designed' });
    await saveDraft(w.owner, e.Id as string, { document: good, subject: 'Hi there' });
    const row = await get(w.owner, 'Email', e.Id as string);
    expect((row.Document as typeof good).root).toEqual(['h', 't']);
    expect(row.Subject).toBe('Hi there');
  });

  it('refuses an invalid document with a plain message and leaves the draft alone', async () => {
    const e = await createEmailFor(w.owner, { name: 'Editor invalid', kind: 'Designed' });
    const before = (await get(w.owner, 'Email', e.Id as string)).Document;
    const bad = { version: 1, root: ['b'], blocks: { b: { type: 'button', props: { label: 'Go', href: 'javascript:alert(1)' } } } };
    expect(await code(saveDraft(w.owner, e.Id as string, { document: bad }))).toBe('VALIDATION');
    const missing = { version: 1, root: ['nope'], blocks: {} };
    expect(await code(saveDraft(w.owner, e.Id as string, { document: missing }))).toBe('VALIDATION');
    expect((await get(w.owner, 'Email', e.Id as string)).Document).toEqual(before);
  });

  it('denies a read-only user', async () => {
    const e = await createEmailFor(w.owner, { name: 'Editor readonly', kind: 'Designed' });
    const { ctx } = await addUser(w, 'Reader', 'Sales');
    expect(await code(saveDraft(ctx, e.Id as string, { document: good }))).toBe('PERMISSION_DENIED');
    expect(await code(saveVersionFor(ctx, e.Id as string))).toBe('PERMISSION_DENIED');
    expect(await code(createEmailFor(ctx, { name: 'Nope', kind: 'Plain' }))).toBe('PERMISSION_DENIED');
    expect((await get(w.owner, 'Email', e.Id as string)).Document).not.toEqual(good);
  });
});

describe('versions and preview', () => {
  it('saveVersion returns the version number and its check results', async () => {
    const e = await createEmailFor(w.owner, { name: 'Editor version', kind: 'Designed' });
    await saveDraft(w.owner, e.Id as string, { document: good, subject: 'Subject line' });
    const r = await saveVersionFor(w.owner, e.Id as string);
    expect(r.versionNumber).toBe(1);
    expect(Array.isArray(r.results)).toBe(true);
    expect(['Draft', 'Ready']).toContain(r.status);
    expect((await listVersionsFor(w.owner, e.Id as string)).map((v) => v.versionNumber)).toEqual([1]);
    const back = await restoreFor(w.owner, e.Id as string, 1);
    expect((back.document as typeof good).root).toEqual(['h', 't']);
  });

  it('preview renders every mode and never writes a Send', async () => {
    const e = await createEmailFor(w.owner, { name: 'Editor preview', kind: 'Designed' });
    await saveDraft(w.owner, e.Id as string, { document: good, subject: 'Preview subject' });
    await saveVersionFor(w.owner, e.Id as string);
    const before = (await query(w.owner, 'Send', {})).records.length;
    for (const mode of ['desktop', 'mobile', 'dark', 'text'] as const) {
      const p = await previewFor(w.owner, { emailId: e.Id as string, contactId, mode });
      expect(p.html.length).toBeGreaterThan(0);
    }
    expect((await query(w.owner, 'Send', {})).records.length).toBe(before);
  });

  it('live preview (6.F): shows the autosaved draft before any version and after edits, and never writes a Send', async () => {
    const e = await createEmailFor(w.owner, { name: 'Editor live preview', kind: 'Designed' });
    const draft = (heading: string) => ({ ...good, blocks: { ...good.blocks, h: { type: 'heading', props: { text: heading, level: 1 } } } });
    await saveDraft(w.owner, e.Id as string, { document: draft('First draft heading'), subject: 'Draft subject' });
    const before = (await query(w.owner, 'Send', {})).records.length;
    const first = await previewDraftFor(w.owner, { emailId: e.Id as string, contactId, mode: 'desktop' });
    expect(first.html).toContain('First draft heading');
    expect(first.subject).toBe('Draft subject');
    await saveVersionFor(w.owner, e.Id as string);
    await saveDraft(w.owner, e.Id as string, { document: draft('Edited after the version') });
    for (const mode of ['desktop', 'mobile', 'dark', 'text'] as const) {
      const p = await previewDraftFor(w.owner, { emailId: e.Id as string, contactId, mode });
      expect(mode === 'text' ? p.text : p.html).toContain('Edited after the version');
    }
    expect((await previewFor(w.owner, { emailId: e.Id as string, contactId, mode: 'desktop' })).html).toContain('First draft heading');
    expect((await query(w.owner, 'Send', {})).records.length).toBe(before);
    expect((await listVersionsFor(w.owner, e.Id as string)).map((v) => v.versionNumber)).toEqual([1]);
  });
});
