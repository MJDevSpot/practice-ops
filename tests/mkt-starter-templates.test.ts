import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createEmail, saveVersion } from '../src/marketing/content';
import { blockDocumentSchema } from '../src/marketing/render';
import { documentFrom, ensureStarterTemplates, STARTER_TEMPLATES } from '../src/marketing/starter-templates';
import { query, remove } from '../src/platform/records';
import { world, type World } from './helpers';

let w: World;
beforeAll(async () => { w = await world(); });
afterEach(() => { vi.unstubAllEnvs(); });

const templates = async () => (await query(w.owner, 'Email', { where: [{ field: 'IsTemplate', value: true }], orderBy: [{ field: 'Name' }], limit: 200 })).records;

describe('starter templates', () => {
  it('every designed template is a valid block document that ends in a footer, and every token has a fallback', () => {
    expect(new Set(STARTER_TEMPLATES.map((t) => t.name)).size).toBe(STARTER_TEMPLATES.length);
    for (const t of STARTER_TEMPLATES) {
      const text = `${t.subject} ${t.previewText ?? ''} ${t.body ?? ''} ${JSON.stringify(t.parts ?? [])}`;
      for (const token of text.match(/\{\{[^}]*\}\}/g) ?? []) expect(token, t.name).toMatch(/\| default: \\?"[^"]+\\?" \}\}$/);
      if (t.kind !== 'Designed') { expect(t.body, t.name).toBeTruthy(); continue; }
      const doc = documentFrom(t.parts!);
      expect(blockDocumentSchema.safeParse(doc).success, t.name).toBe(true);
      expect(doc.blocks[doc.root[doc.root.length - 1]!]!.type, t.name).toBe('footer');
      expect(Object.values(doc.blocks).some((b) => b.type === 'image'), t.name).toBe(false);
    }
  });

  it('seeds once, and a deleted starter is not put back', async () => {
    expect((await ensureStarterTemplates(w.handle.db)).created).toBe(STARTER_TEMPLATES.length);
    const first = await templates();
    expect(first.map((t) => t.Name)).toEqual(STARTER_TEMPLATES.map((t) => t.name).sort());
    expect(first.every((t) => t.SubscriptionTypeId)).toBe(true);
    await remove(w.owner, 'Email', first[0]!.Id as string);
    expect((await ensureStarterTemplates(w.handle.db)).created).toBe(0);
    expect(await templates()).toHaveLength(STARTER_TEMPLATES.length - 1);
  });

  it('an email made from a starter can be saved as a version', async () => {
    vi.stubEnv('OPS_BASE_URL', 'https://ops.example.test');
    const t = (await templates()).find((x) => x.Name === 'Starter: Newsletter')!;
    const email = await createEmail(w.owner, { name: 'From the newsletter starter', kind: 'Designed', fromTemplateId: t.Id as string });
    expect(email.Subject).toBe(t.Subject);
    const v = await saveVersion(w.owner, email.Id as string);
    expect(v.VersionNumber).toBe(1);
  });
});
