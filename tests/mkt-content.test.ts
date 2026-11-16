/** Package 2.A: emails, versions, templates, saved sections, brand kit apply, asset library. */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { assetResponse, assetUrl, uploadAsset } from '../src/marketing/assets';
import { createEmail, restoreVersion, saveAsTemplate, saveSection, saveVersion, setVersionChecker } from '../src/marketing/content';
import { setBlobStore, type BlobStore } from '../src/platform/collab';
import { versionChecker } from '../src/marketing/checks';
import { create, get, query, update } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

let w: World;
let subId: string;
const env = { ...process.env };
const mem = new Map<string, { bytes: Uint8Array; type: string }>();
const store: BlobStore = {
  async put(k, b, t) { mem.set(k, { bytes: b, type: t }); },
  async get(k) { return mem.get(k)?.bytes ?? null; },
  async delete(k) { mem.delete(k); },
};
beforeAll(async () => {
  w = await world();
  setBlobStore(store);
  process.env.OPS_BASE_URL = 'https://ops.example.test';
  subId = ((await query(w.owner, 'SubscriptionType', {})).records[0]!).Id;
  const kit = (await query(w.owner, 'BrandKit', {})).records[0]!;
  await update(w.owner, 'BrandKit', kit.Id, { PostalAddress: '1 High St, London', Colors: { primary: '#123456' } });
});
afterEach(() => { setVersionChecker(null); });
afterAll(() => { setBlobStore(null); process.env = { ...env }; });

const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const le16 = (n: number) => [n & 255, (n >> 8) & 255];
function pad(a: number[], size = 0): Uint8Array { const out = new Uint8Array(Math.max(a.length, size)); out.set(a); return out; }
function png(wd: number, ht: number, size = 0) {
  return pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, ...be32(wd), ...be32(ht), 8, 6, 0, 0, 0], size);
}
const gif = (wd: number, ht: number) => pad([...Buffer.from('GIF89a'), ...le16(wd), ...le16(ht), 0, 0, 0]);
const jpeg = (wd: number, ht: number) => pad([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, (ht >> 8) & 255, ht & 255, (wd >> 8) & 255, wd & 255, 1, 1, 0x11, 0]);
const webp = (wd: number, ht: number) => pad([...Buffer.from('RIFF'), 30, 0, 0, 0, ...Buffer.from('WEBPVP8X'), 10, 0, 0, 0, 0, 0, 0, 0,
  (wd - 1) & 255, ((wd - 1) >> 8) & 255, ((wd - 1) >> 16) & 255, (ht - 1) & 255, ((ht - 1) >> 8) & 255, ((ht - 1) >> 16) & 255]);

const sectionDoc = { version: 1, root: ['h', 's', 'f'], blocks: {
  h: { type: 'heading', props: { text: 'Hi', level: 1 } },
  s: { type: 'section', props: { savedSectionId: '' } },
  f: { type: 'footer', props: {} },
} };

describe('createEmail and templates', () => {
  it('starts a designed email from a starter document', async () => {
    const e = await createEmail(w.owner, { name: 'Starter', kind: 'Designed', subscriptionTypeId: subId });
    const types = Object.values((e.Document as { blocks: Record<string, { type: string }> }).blocks).map((b) => b.type);
    expect(types).toEqual(expect.arrayContaining(['heading', 'text', 'footer']));
    expect(e.Status).toBe('Draft');
  });

  it('keeps a plain email body in one text block', async () => {
    const e = await createEmail(w.owner, { name: 'Plain one', kind: 'Plain', document: 'Hello there\n\nSee https://x.test/a', subscriptionTypeId: subId });
    const d = e.Document as { root: string[]; blocks: Record<string, { type: string }> };
    expect(d.root).toEqual(['body']);
    expect(d.blocks.body!.type).toBe('text');
    const empty = await createEmail(w.owner, { name: 'Plain empty', kind: 'Plain', subscriptionTypeId: subId });
    expect(empty.Document).toEqual({ version: 1, root: [], blocks: {} });
  });

  it('copies Document, Subject and Kind from a template', async () => {
    const src = await createEmail(w.owner, { name: 'Tpl src', kind: 'Designed', subscriptionTypeId: subId });
    await update(w.owner, 'Email', src.Id, { Subject: 'Template subject' });
    const tpl = await saveAsTemplate(w.owner, src.Id, 'My template');
    expect(tpl.IsTemplate).toBe(true);
    expect(tpl.Id).not.toBe(src.Id);
    const copy = await createEmail(w.owner, { name: 'From tpl', kind: 'Plain', fromTemplateId: tpl.Id, subscriptionTypeId: subId });
    expect(copy.IsTemplate).toBe(false);
    expect(copy.Kind).toBe('Designed');
    expect(copy.Subject).toBe('Template subject');
    expect(copy.Document).toEqual(src.Document);
  });

  it('refuses a source that is not a template', async () => {
    const src = await createEmail(w.owner, { name: 'Not tpl', kind: 'Designed', subscriptionTypeId: subId });
    expect(await code(createEmail(w.owner, { name: 'x', kind: 'Designed', fromTemplateId: src.Id, subscriptionTypeId: subId }))).toBe('VALIDATION');
  });
});

describe('Email hook', () => {
  it('refuses an invalid document and defaults a Marketing email subscription type', async () => {
    expect(await code(create(w.owner, 'Email', { Name: 'Bad doc', Kind: 'Designed', Class: 'Marketing', SubscriptionTypeId: subId,
      Document: { version: 1, root: ['zzz'], blocks: {} } }))).toBe('VALIDATION');
    // PM: a Marketing email with no type gets the first active subscription type (refused only when none exists).
    const noType = await create(w.owner, 'Email', { Name: 'No type', Kind: 'Designed', Class: 'Marketing' });
    expect(noType.SubscriptionTypeId).toBeTruthy();
    expect(await code(create(w.owner, 'Email', { Name: 'Op no type', Kind: 'Designed', Class: 'Operational' }))).toBe('OK');
  });

  it('refuses Operational unless the actor can configure marketing', async () => {
    const m = await addUser(w, 'Mark', 'Marketing');
    expect(await code(createEmail(m.ctx, { name: 'Op by marketer', kind: 'Designed', class: 'Operational' }))).toBe('PERMISSION_DENIED');
    expect(await code(createEmail(w.owner, { name: 'Op by owner', kind: 'Designed', class: 'Operational' }))).toBe('OK');
    expect(await code(createEmail(m.ctx, { name: 'Mkt by marketer', kind: 'Designed', subscriptionTypeId: subId }))).toBe('OK');
  });

  it('lets a marketer save a version of an operational email (computed fields only)', async () => {
    const m = await addUser(w, 'Maya', 'Marketing');
    const op = await createEmail(w.owner, { name: 'Op saveable', kind: 'Plain', class: 'Operational', document: 'Your invoice is ready.' });
    expect(await code(saveVersion(m.ctx, op.Id))).toBe('OK');
  });

  it('refuses people without marketing.edit', async () => {
    const d = await addUser(w, 'Dana', 'Contributor');
    expect(await code(createEmail(d.ctx, { name: 'Nope', kind: 'Designed', subscriptionTypeId: subId }))).toBe('PERMISSION_DENIED');
  });
});

describe('versions', () => {
  it('numbers versions, stores the render, and sets Ready', async () => {
    const e = await createEmail(w.owner, { name: 'Versioned', kind: 'Designed', subscriptionTypeId: subId });
    const v1 = await saveVersion(w.owner, e.Id);
    const v2 = await saveVersion(w.owner, e.Id);
    expect([v1.VersionNumber, v2.VersionNumber]).toEqual([1, 2]);
    expect(v2.Html).toContain('<html');
    expect(typeof v2.Text).toBe('string');
    expect(v2.SizeBytes).toBeGreaterThan(0);
    expect(v2.ContentHash).toMatch(/^[0-9a-f]{64}$/);
    const after = await get(w.owner, 'Email', e.Id);
    expect(after.CurrentVersionId).toBe(v2.Id);
    expect(after.Status).toBe('Ready');
  });

  it('leaves the email Draft when the render reports an error', async () => {
    const e = await createEmail(w.owner, { name: 'No footer', kind: 'Designed', subscriptionTypeId: subId,
      document: { version: 1, root: ['h'], blocks: { h: { type: 'heading', props: { text: 'Hi', level: 1 } } } } });
    const v = await saveVersion(w.owner, e.Id);
    expect((v.CheckResults as { level: string }[]).some((c) => c.level === 'error')).toBe(true);
    expect((await get(w.owner, 'Email', e.Id)).Status).toBe('Draft');
  });

  it('restores an old version into the draft and never edits versions', async () => {
    const e = await createEmail(w.owner, { name: 'Restorable', kind: 'Designed', subscriptionTypeId: subId });
    const v1 = await saveVersion(w.owner, e.Id);
    const edited = { version: 1, root: ['h', 'f'], blocks: { h: { type: 'heading', props: { text: 'Changed', level: 1 } }, f: { type: 'footer', props: {} } } };
    await update(w.owner, 'Email', e.Id, { Document: edited });
    const v2 = await saveVersion(w.owner, e.Id);
    expect(v2.Html).toContain('Changed');
    const back = await restoreVersion(w.owner, e.Id, 1);
    expect(back.Document).toEqual(v1.Document);
    expect(back.Status).toBe('Draft');
    const stored = await get(w.owner, 'EmailVersion', v2.Id);
    expect(stored.Html).toContain('Changed');
    expect((await query(w.owner, 'EmailVersion', { where: [{ field: 'EmailId', value: e.Id }] })).records).toHaveLength(2);
    expect(await code(restoreVersion(w.owner, e.Id, 99))).toBe('NOT_FOUND');
  });

  it('merges the results of a registered version checker', async () => {
    setVersionChecker(async () => [{ code: 'test.check', level: 'error', message: 'blocked by a check' }]);
    const e = await createEmail(w.owner, { name: 'Checked', kind: 'Designed', subscriptionTypeId: subId });
    const v = await saveVersion(w.owner, e.Id);
    expect((v.CheckResults as { code: string }[]).map((c) => c.code)).toContain('test.check');
    expect((await get(w.owner, 'Email', e.Id)).Status).toBe('Draft');
  });

  it('reports a missing postal address once when the real checker runs', async () => {
    setVersionChecker(versionChecker);
    const e = await createEmail(w.owner, { name: 'No footer checked', kind: 'Designed', subscriptionTypeId: subId,
      document: { version: 1, root: ['h'], blocks: { h: { type: 'heading', props: { text: 'Hi', level: 1 } } } } });
    const v = await saveVersion(w.owner, e.Id);
    const hits = (v.CheckResults as { message: string }[]).filter((c) => /postal address/i.test(c.message));
    expect(hits).toHaveLength(1);
    expect((v.CheckResults as { code: string }[]).some((c) => c.code === 'postal_address_missing')).toBe(true);
  });

  it('renders a plain email from its body', async () => {
    const e = await createEmail(w.owner, { name: 'Plain version', kind: 'Plain', document: 'Hello\n\nhttps://x.test/p', subscriptionTypeId: subId });
    const v = await saveVersion(w.owner, e.Id);
    expect(v.Text).toContain('Hello');
    expect(v.Links).toEqual(['https://x.test/p']);
  });
});

describe('saved sections', () => {
  const frag = { root: ['t'], blocks: { t: { type: 'text', props: { html: '<p>Shared offer text</p>' } } } };

  it('validates blocks with the block schema', async () => {
    expect(await code(saveSection(w.owner, { name: 'Bad section', blocks: { root: ['q'], blocks: {} } }))).toBe('VALIDATION');
    expect(await code(saveSection(w.owner, { name: 'Nested', blocks: { root: ['s'], blocks: { s: { type: 'section', props: { savedSectionId: 'x' } } } } }))).toBe('VALIDATION');
  });

  it('expands section blocks with new ids when saving a version', async () => {
    const sec = await saveSection(w.owner, { name: 'Offer', blocks: frag });
    const doc = structuredClone(sectionDoc);
    doc.blocks.s.props.savedSectionId = sec.Id;
    const e = await createEmail(w.owner, { name: 'With section', kind: 'Designed', subscriptionTypeId: subId, document: doc });
    const v = await saveVersion(w.owner, e.Id);
    const vd = v.Document as { root: string[]; blocks: Record<string, { type: string }> };
    expect(Object.values(vd.blocks).some((b) => b.type === 'section')).toBe(false);
    expect(vd.root).toHaveLength(3);
    expect(vd.root[1]).not.toBe('t');
    expect(vd.blocks[vd.root[1]!]!.type).toBe('text');
    expect(v.Html).toContain('Shared offer text');
    expect(JSON.stringify((await get(w.owner, 'Email', e.Id)).Document)).toContain(sec.Id);
  });

  it('expands the same section twice with distinct ids', async () => {
    const sec = await saveSection(w.owner, { name: 'Twice', blocks: frag });
    const doc = { version: 1, root: ['a', 'b', 'f'], blocks: { a: { type: 'section', props: { savedSectionId: sec.Id } },
      b: { type: 'section', props: { savedSectionId: sec.Id } }, f: { type: 'footer', props: {} } } };
    const e = await createEmail(w.owner, { name: 'Twice email', kind: 'Designed', subscriptionTypeId: subId, document: doc });
    const vd = (await saveVersion(w.owner, e.Id)).Document as { root: string[] };
    expect(new Set(vd.root).size).toBe(3);
  });

  it('refuses a missing saved section', async () => {
    const doc = structuredClone(sectionDoc);
    doc.blocks.s.props.savedSectionId = 'sec_missing';
    const e = await createEmail(w.owner, { name: 'Missing section', kind: 'Designed', subscriptionTypeId: subId, document: doc });
    expect(await code(saveVersion(w.owner, e.Id))).toBe('VALIDATION');
  });
});

describe('brand kit applies at render time', () => {
  it('changes the next render of an unchanged email', async () => {
    const e = await createEmail(w.owner, { name: 'Brand follows', kind: 'Designed', subscriptionTypeId: subId });
    const v1 = await saveVersion(w.owner, e.Id);
    const kit = (await query(w.owner, 'BrandKit', {})).records[0]!;
    await update(w.owner, 'BrandKit', kit.Id, { CompanyName: 'Brand New Co Ltd' });
    const v2 = await saveVersion(w.owner, e.Id);
    expect(v1.Html).not.toContain('Brand New Co Ltd');
    expect(v2.Html).toContain('Brand New Co Ltd');
    expect(v2.ContentHash).not.toBe(v1.ContentHash);
  });
});

describe('assets', () => {
  it('accepts the four image types and reads their dimensions', async () => {
    const cases: [string, Uint8Array, number, number][] = [
      ['image/png', png(640, 480), 640, 480], ['image/gif', gif(120, 60), 120, 60],
      ['image/jpeg', jpeg(800, 300), 800, 300], ['image/webp', webp(1000, 250), 1000, 250],
    ];
    for (const [type, bytes, wd, ht] of cases) {
      const a = await uploadAsset(w.owner, { fileName: `pic.${type.split('/')[1]}`, contentType: type, bytes, altText: 'A picture' });
      expect([a.Width, a.Height, a.ContentType, a.SizeBytes, a.AltText]).toEqual([wd, ht, type, bytes.byteLength, 'A picture']);
    }
  });

  it('refuses other types, oversize files, mismatched or unreadable images, and people who cannot edit', async () => {
    expect(await code(uploadAsset(w.owner, { fileName: 'a.svg', contentType: 'image/svg+xml', bytes: png(1, 1) }))).toBe('VALIDATION');
    expect(await code(uploadAsset(w.owner, { fileName: 'a.pdf', contentType: 'application/pdf', bytes: png(1, 1) }))).toBe('VALIDATION');
    expect(await code(uploadAsset(w.owner, { fileName: 'big.png', contentType: 'image/png', bytes: png(10, 10, 1024 * 1024 + 1) }))).toBe('VALIDATION');
    expect(await code(uploadAsset(w.owner, { fileName: 'max.png', contentType: 'image/png', bytes: png(10, 10, 1024 * 1024) }))).toBe('OK');
    expect(await code(uploadAsset(w.owner, { fileName: 'lie.png', contentType: 'image/png', bytes: gif(5, 5) }))).toBe('VALIDATION');
    expect(await code(uploadAsset(w.owner, { fileName: 'junk.png', contentType: 'image/png', bytes: new Uint8Array(40) }))).toBe('VALIDATION');
    const d = await addUser(w, 'Dev', 'Contributor');
    expect(await code(uploadAsset(d.ctx, { fileName: 'a.png', contentType: 'image/png', bytes: png(1, 1) }))).toBe('PERMISSION_DENIED');
  });

  it('builds the url on the app host while no Links domain is verified', async () => {
    const a = await uploadAsset(w.owner, { fileName: 'logo.png', contentType: 'image/png', bytes: png(10, 10) });
    expect(await assetUrl(w.owner, a.Id)).toBe(`https://ops.example.test/p/mkt/a/${a.Id}`);
    expect(await code(assetUrl(w.owner, 'mas_missing'))).toBe('NOT_FOUND');
  });

  it('serves bytes with cache headers from the public handler, or 404', async () => {
    const bytes = png(20, 20);
    const a = await uploadAsset(w.owner, { fileName: 'served.png', contentType: 'image/png', bytes });
    const r = await assetResponse(w.handle.db, a.Id);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('image/png');
    expect(r.headers.get('cache-control')).toContain('max-age');
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(bytes);
    expect((await assetResponse(w.handle.db, 'mas_nope')).status).toBe(404);
  });

  it('fills an image block that has only an asset id', async () => {
    const a = await uploadAsset(w.owner, { fileName: 'hero.png', contentType: 'image/png', bytes: png(600, 200) });
    const doc = { version: 1, root: ['i', 'f'], blocks: { i: { type: 'image', props: { assetId: a.Id, alt: 'Hero' } }, f: { type: 'footer', props: {} } } };
    const e = await createEmail(w.owner, { name: 'With image', kind: 'Designed', subscriptionTypeId: subId, document: doc });
    const v = await saveVersion(w.owner, e.Id);
    expect(v.Html).toContain(`https://ops.example.test/p/mkt/a/${a.Id}`);
    expect((v.CheckResults as { level: string }[]).filter((c) => c.level === 'error')).toEqual([]);
  });
});
