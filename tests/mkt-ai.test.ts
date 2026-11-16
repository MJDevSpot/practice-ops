/** Package 2.15: AI drafting by injected fetch. No network. */
import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rows } from '../src/db/client';
import { aiAvailable, draftEmail } from '../src/marketing/ai';
import { blockDocumentSchema } from '../src/marketing/render';
import { settingsRow } from '../src/marketing/setup';
import type { Ctx } from '../src/platform/context';
import { OBJECTS } from '../src/platform/objects';
import { create, update } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const KEY = 'sk-ant-api03-' + 'Zq8'.repeat(30) + 'AA';

let w: World;
let mkt: Ctx;
let saved: string | undefined;
beforeAll(async () => {
  w = await world();
  mkt = (await addUser(w, 'Marta', 'Marketing')).ctx;
});
beforeEach(() => { saved = process.env.ANTHROPIC_API_KEY; process.env.ANTHROPIC_API_KEY = KEY; });
afterEach(() => { if (saved === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = saved; });

const draft = {
  subject: 'A quieter way to plan your quarter',
  blocks: [
    { type: 'heading', props: { text: 'Plan the quarter without the scramble', level: 1 } },
    { type: 'text', props: { html: '<p>Hello {{ contact.first_name }}, here is what we learned this season.</p>' } },
    { type: 'button', props: { label: 'Read the notes', href: 'https://example.com/notes' } },
  ],
};
function reply(body: unknown, status = 200): Response {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(JSON.stringify(status === 200
    ? { id: 'msg_01XFDUDYJgAACzvnptvVoYEL', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 412, output_tokens: 188 } }
    : { type: 'error', error: { type: 'authentication_error', message: `bad key ${KEY}` } }), { status, headers: { 'content-type': 'application/json' } });
}
function spy(res: () => Response) {
  const calls: { url: string; init: RequestInit; body: Record<string, unknown> }[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init, body: JSON.parse(String(init.body)) as Record<string, unknown> });
    return res();
  }) as unknown as typeof fetch;
  return { fn, calls };
}
const count = async (name: string) => Number((await rows<{ n: number }>(w.owner.db, sql`select count(*)::int as n from ${sql.raw(`"${OBJECTS[name]!.table}"`)}`))[0]!.n);

describe('aiAvailable', () => {
  it('is true only with a non-empty key', () => {
    expect(aiAvailable({ ANTHROPIC_API_KEY: 'x' })).toBe(true);
    expect(aiAvailable({ ANTHROPIC_API_KEY: '' })).toBe(false);
    expect(aiAvailable({})).toBe(false);
  });
});

describe('draftEmail', () => {
  it('without a key throws UNAVAILABLE and makes no fetch', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    const s = spy(() => reply(draft));
    expect(await code(draftEmail(mkt, { brief: 'spring news', mode: 'draft', fetch: s.fn }))).toBe('UNAVAILABLE');
    expect(s.calls).toHaveLength(0);
  });

  it('needs marketing.edit', async () => {
    const plain = (await addUser(w, 'Dana', 'Delivery lead')).ctx;
    const s = spy(() => reply(draft));
    expect(await code(draftEmail(plain, { brief: 'x', mode: 'draft', fetch: s.fn }))).toBe('PERMISSION_DENIED');
    expect(s.calls).toHaveLength(0);
  });

  it('calls the Messages API with the model from the setting, including a changed setting', async () => {
    const s = spy(() => reply(draft));
    await draftEmail(mkt, { brief: 'spring news', mode: 'draft', fetch: s.fn });
    expect(s.calls[0]!.url).toBe('https://api.anthropic.com/v1/messages');
    expect(s.calls[0]!.body.model).toBe('claude-sonnet-5-5');
    const h = s.calls[0]!.init.headers as Record<string, string>;
    expect(h['x-api-key']).toBe(KEY);
    expect(h['anthropic-version']).toBe('2023-06-01');
    expect(h['content-type']).toMatch(/json/);
    const row = await settingsRow(w.owner);
    await update(w.owner, 'MarketingSettings', String(row.Id), { AiModel: 'claude-test-model-9' });
    await draftEmail(mkt, { brief: 'spring news', mode: 'draft', fetch: s.fn });
    expect(s.calls[1]!.body.model).toBe('claude-test-model-9');
    await update(w.owner, 'MarketingSettings', String(row.Id), { AiModel: 'claude-sonnet-5-5' });
  });

  it('returns a schema-valid document ending in a footer, plus the subject', async () => {
    const s = spy(() => reply('```json\n' + JSON.stringify(draft) + '\n```'));
    const r = await draftEmail(mkt, { brief: 'spring news', mode: 'draft', fetch: s.fn });
    expect(r.subject).toBe(draft.subject);
    expect(blockDocumentSchema.safeParse(r.document).success).toBe(true);
    const last = r.document.blocks[r.document.root.at(-1)!]!;
    expect(last.type).toBe('footer');
    expect(r.document.root).toHaveLength(4);
    expect(new Set(r.document.root).size).toBe(4);
    expect(String(s.calls[0]!.body.system)).toMatch(/unsubscribe/i);
  });

  it('never leaks the key in errors or results', async () => {
    const bad = spy(() => reply({}, 401));
    const err = await draftEmail(mkt, { brief: 'x', mode: 'draft', fetch: bad.fn }).then(() => null, (e) => e as Error & { code: string; hint?: string; details?: unknown });
    expect(err?.code).toBe('UNAVAILABLE');
    expect(JSON.stringify({ m: err?.message, h: err?.hint, d: err?.details })).not.toContain(KEY);
    expect(String(err?.message) + String(err?.hint)).not.toMatch(/bad key/);
    expect(String(err?.message) + String(err?.hint)).toContain('401');
    const ok = spy(() => reply(draft));
    expect(JSON.stringify(await draftEmail(mkt, { brief: 'x', mode: 'draft', fetch: ok.fn }))).not.toContain(KEY);
  });

  it('invalid JSON gives UNAVAILABLE', async () => {
    expect(await code(draftEmail(mkt, { brief: 'x', mode: 'draft', fetch: spy(() => reply('Sure! Here is your email.')).fn }))).toBe('UNAVAILABLE');
    expect(await code(draftEmail(mkt, { brief: 'x', mode: 'draft', fetch: spy(() => reply({ subject: 's', blocks: [{ type: 'button', props: { label: 'Go', href: 'javascript:alert(1)' } }] })).fn }))).toBe('UNAVAILABLE');
  });

  it('drops html blocks from the model', async () => {
    const s = spy(() => reply({ ...draft, blocks: [...draft.blocks, { type: 'html', props: { html: '<script>alert(1)</script>' } }] }));
    const r = await draftEmail(mkt, { brief: 'x', mode: 'draft', fetch: s.fn });
    const types = r.document.root.map((id) => r.document.blocks[id]!.type);
    expect(Object.values(r.document.blocks).map((b) => b.type)).not.toContain('html');
    expect(types).toEqual(['heading', 'text', 'button', 'footer']);
  });

  it('rewrite sends the existing text', async () => {
    const doc = { version: 1, root: ['a'], blocks: { a: { type: 'text', props: { html: '<p>Our harvest festival is back, bring a chair.</p>' } } } };
    const email = await create(w.owner, 'Email', { Name: 'Rw ' + Math.random(), Kind: 'Designed', Class: 'Marketing', Subject: 'Harvest', Document: doc }, { system: true });
    const s = spy(() => reply(draft));
    await draftEmail(mkt, { brief: 'make it warmer', emailId: String(email.Id), mode: 'rewrite', fetch: s.fn });
    const sent = JSON.stringify(s.calls[0]!.body);
    expect(sent).toContain('harvest festival is back');
    expect(sent).toContain('make it warmer');
  });

  it('never creates a Send or Broadcast row, or writes the Email', async () => {
    const before = [await count('Send'), await count('Broadcast'), await count('Email')];
    await draftEmail(mkt, { brief: 'x', mode: 'draft', fetch: spy(() => reply(draft)).fn });
    expect([await count('Send'), await count('Broadcast'), await count('Email')]).toEqual(before);
  });
});
