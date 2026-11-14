/**
 * Package 0.9: platform MCP tools (src/mcp/platform-tools.ts), over real JSON-RPC as the owner on channel MCP.
 *
 * Argument names the builder must match (natural camelCase):
 *   object, targetType, targetId, body, mentions, fileName, contentType, contentBase64, ids, apiName, label, kind,
 *   options, name, url, events, isActive, expiresAt, userId, q, objects, limit, id
 * Plus the envelope: confirmation_token on human tools; results are { ok: true, data } / { ok: false, error }.
 * Assumed result shapes (data): add_comment -> the comment row (Id) or { comment }; list_* -> { records } or an array;
 * search -> { results: [{ object, Id, Name }] }; create_api_key done -> { key, secret }; create_webhook -> { endpoint, secret };
 * human tools: first call { status: 'confirmation_required', confirmation_token }, second call { status: 'done', ... }.
 * As everywhere in this server (see tests/mcp.test.ts), a write tool's output is under data.result, and a confirmed
 * human tool's output is under data.result after { status: 'done', confirmed }.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { handleMcp } from '../src/mcp/server';
import { runTool, TOOLS } from '../src/mcp/tools';
import { setBlobStore, type BlobStore } from '../src/platform/collab';
import { addComment } from '../src/platform/collab/comments';
import { assignToProject, makeAccount, makeProject, uniq } from './fixtures';
import { addUser, world, type World } from './helpers';

let w: World;
beforeAll(async () => { w = await world(); });
afterEach(() => { setBlobStore(null); });

type McpCtx = Awaited<ReturnType<World['as']>>;
async function rpc(ctx: McpCtx, method: string, params: unknown = {}) {
  const res = await handleMcp(ctx, new Request('http://localhost/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }));
  const body = await res.json();
  if (body.error) throw new Error(JSON.stringify(body.error));
  return body.result;
}
const call = async (ctx: McpCtx, name: string, args: unknown = {}) => (await rpc(ctx, 'tools/call', { name, arguments: args })).structuredContent;

const READ = ['search', 'list_comments', 'list_attachments', 'list_notifications', 'list_custom_fields', 'list_api_keys', 'list_webhooks'];
const WRITE = ['add_comment', 'edit_comment', 'upload_attachment', 'mark_notifications_read', 'define_custom_field', 'update_custom_field', 'create_webhook', 'update_webhook'];
const HUMAN = ['create_api_key', 'revoke_api_key', 'delete_comment', 'delete_attachment', 'rotate_webhook_secret', 'delete_webhook'];

/** Finds the first Id anywhere in a result (the row may be nested under a key such as comment, attachment or endpoint). */
function firstId(v: unknown): string {
  const seen: unknown[] = [v];
  while (seen.length) {
    const x = seen.shift();
    if (x && typeof x === 'object') {
      const o = x as Record<string, unknown>;
      if (typeof o.Id === 'string') return o.Id;
      seen.push(...Object.values(o));
    }
  }
  throw new Error(`no Id in ${JSON.stringify(v)}`);
}
const rowsOf = (data: unknown): Array<Record<string, unknown>> =>
  (Array.isArray(data) ? data : ((data as { records?: unknown[] })?.records ?? [])) as Array<Record<string, unknown>>;

/** Runs a human tool through both steps and returns the final data. */
async function confirmed(ctx: McpCtx, name: string, args: Record<string, unknown>) {
  const prep = await call(ctx, name, args);
  expect(prep.data.status, name).toBe('confirmation_required');
  expect(typeof prep.data.confirmation_token, name).toBe('string');
  const done = await call(ctx, name, { ...args, confirmation_token: prep.data.confirmation_token });
  expect(done.ok, name).toBe(true);
  return done.data;
}

describe('platform tools: listing', () => {
  it('lists exactly the 21 platform tools with honest annotations', async () => {
    const owner = await w.as('owner@example.test', 'MCP');
    const { tools } = await rpc(owner, 'tools/list');
    const byName = new Map<string, { annotations: { readOnlyHint: boolean }; inputSchema: { properties: Record<string, unknown> } }>(
      tools.map((t: { name: string }) => [t.name, t]));
    const all = [...READ, ...WRITE, ...HUMAN];
    expect(all).toHaveLength(21);
    for (const n of all) {
      const t = byName.get(n);
      expect(t, n).toBeTruthy();
      expect(t!.annotations.readOnlyHint, n).toBe(READ.includes(n));
      if (HUMAN.includes(n)) expect(Object.keys(t!.inputSchema.properties), n).toContain('confirmation_token');
    }
  });
});

describe('platform tools: collaboration', () => {
  it('search finds a fixture account by prefix', async () => {
    const owner = await w.as('owner@example.test', 'MCP');
    const stem = `Quillfeather${Math.random().toString(36).slice(2, 8)}`;
    const account = await makeAccount(w, `${stem} Holdings`);
    const res = await call(owner, 'search', { q: stem.slice(0, 12), objects: ['Account'], limit: 10 });
    expect(res.ok).toBe(true);
    expect((res.data.results as Array<{ Id: string }>).map((r) => r.Id)).toContain(account.Id);
  });

  it('adds, lists and edits a comment; delete takes two steps', async () => {
    const owner = await w.as('owner@example.test', 'MCP');
    const account = await makeAccount(w, uniq('Commented'));
    const target = { targetType: 'Account', targetId: account.Id };
    const added = await call(owner, 'add_comment', { ...target, body: 'First note' });
    expect(added.ok).toBe(true);
    const id = firstId(added.data);
    expect(rowsOf((await call(owner, 'list_comments', target)).data).map((r) => r.Id)).toContain(id);
    const edited = await call(owner, 'edit_comment', { id, body: 'Edited note' });
    expect(edited.ok).toBe(true);
    expect(JSON.stringify(edited.data)).toContain('Edited note');
    const gone = await confirmed(owner, 'delete_comment', { id });
    expect(gone.status).toBe('done');
    expect(rowsOf((await call(owner, 'list_comments', target)).data).map((r) => r.Id)).not.toContain(id);
  });

  it('uploads a small text file, lists it, deletes it in two steps; over 5 MB is VALIDATION', async () => {
    const store = new Map<string, Uint8Array>();
    const fake: BlobStore = {
      async put(k, b) { store.set(k, b); }, async get(k) { return store.get(k) ?? null; }, async delete(k) { store.delete(k); },
    };
    setBlobStore(fake);
    const owner = await w.as('owner@example.test', 'MCP');
    const account = await makeAccount(w, uniq('Attached'));
    const target = { targetType: 'Account', targetId: account.Id };
    const up = await call(owner, 'upload_attachment', {
      ...target, fileName: 'notes.txt', contentType: 'text/plain', contentBase64: Buffer.from('hello platform').toString('base64'),
    });
    expect(up.ok).toBe(true);
    const id = firstId(up.data);
    expect(rowsOf((await call(owner, 'list_attachments', target)).data).map((r) => r.Id)).toContain(id);
    const gone = await confirmed(owner, 'delete_attachment', { id });
    expect(gone.status).toBe('done');
    expect(rowsOf((await call(owner, 'list_attachments', target)).data).map((r) => r.Id)).not.toContain(id);

    // The HTTP transport caps request bodies at 4 MB, below a 5 MB file's base64, so the tool's own 5 MB rule is
    // exercised through runTool directly.
    const big = Buffer.alloc(5 * 1024 * 1024 + 1, 97).toString('base64');
    const upload = TOOLS.find((t) => t.name === 'upload_attachment')!;
    const tooBig = await runTool(owner, upload, { ...target, fileName: 'big.txt', contentType: 'text/plain', contentBase64: big }).then(() => 'OK', (e) => e.code);
    expect(tooBig).toBe('VALIDATION');
  });

  it('lists and marks notifications read for a mention from a second user', async () => {
    const owner = await w.as('owner@example.test', 'MCP');
    const { user: sam, ctx: samCtx } = await addUser(w, 'Sam', 'Contributor');
    const { project } = await makeProject(w, uniq('Mentioned'));
    await assignToProject(w, sam.Id as string, project.Id as string);
    await addComment(samCtx, { targetType: 'Project', targetId: project.Id as string, body: 'Over to you', mentions: [w.owner.actor.userId] });
    const unread = await call(owner, 'list_notifications', { limit: 50 });
    expect(unread.ok).toBe(true);
    const mine = rowsOf(unread.data).filter((n) => n.Kind === 'Mention' && n.TargetId === project.Id);
    expect(mine).toHaveLength(1);
    const marked = await call(owner, 'mark_notifications_read', { ids: [mine[0]!.Id] });
    expect(marked.ok).toBe(true);
    expect(marked.data.result.updated).toBe(1);
    const still = rowsOf((await call(owner, 'list_notifications', { unreadOnly: true })).data).filter((n) => n.Id === mine[0]!.Id);
    expect(still).toHaveLength(0);
  });
});

describe('platform tools: custom fields, API keys, webhooks', () => {
  it('defines, updates and lists a custom field on Account', async () => {
    const owner = await w.as('owner@example.test', 'MCP');
    const apiName = `Tier${Math.random().toString(36).slice(2, 8).replace(/[^a-z0-9]/g, 'x')}`;
    const def = await call(owner, 'define_custom_field', { object: 'Account', apiName, label: 'Tier', kind: 'Picklist', options: ['Gold', 'Silver'] });
    expect(def.ok).toBe(true);
    const upd = await call(owner, 'update_custom_field', { object: 'Account', apiName, label: 'Customer tier' });
    expect(upd.ok).toBe(true);
    const list = await call(owner, 'list_custom_fields', { object: 'Account' });
    expect(list.ok).toBe(true);
    expect(JSON.stringify(list.data)).toContain('Customer tier');
    expect(JSON.stringify(list.data)).toContain(apiName);
  });

  it('creates an API key in two steps, never lists its hash, and revokes it in two steps', async () => {
    const owner = await w.as('owner@example.test', 'MCP');
    const name = uniq('Zapier');
    const made = await confirmed(owner, 'create_api_key', { name });
    expect(made.result.secret).toMatch(/^fo_/);
    const listed = await call(owner, 'list_api_keys');
    expect(listed.ok).toBe(true);
    expect(JSON.stringify(listed.data)).not.toContain('SecretHash');
    expect(JSON.stringify(listed.data)).not.toContain(made.result.secret);
    const row = rowsOf(listed.data).find((k) => k.Name === name);
    expect(row).toBeTruthy();
    const revoked = await confirmed(owner, 'revoke_api_key', { id: row!.Id });
    expect(revoked.status).toBe('done');
  });

  it('creates, updates, lists, rotates and deletes a webhook', async () => {
    const owner = await w.as('owner@example.test', 'MCP');
    const name = uniq('Hook');
    const made = await call(owner, 'create_webhook', { name, url: 'https://hooks.example.com/ops', events: ['Account.created'] });
    expect(made.ok).toBe(true);
    expect(typeof made.data.result.secret).toBe('string');
    const id = firstId(made.data);
    const upd = await call(owner, 'update_webhook', { id, isActive: false, name: `${name} paused` });
    expect(upd.ok).toBe(true);
    const listed = await call(owner, 'list_webhooks');
    const row = rowsOf(listed.data).find((r) => r.Id === id);
    expect(row).toBeTruthy();
    expect(JSON.stringify(listed.data)).not.toContain(made.data.result.secret);
    const rotated = await confirmed(owner, 'rotate_webhook_secret', { id });
    expect(typeof rotated.result.secret).toBe('string');
    expect(rotated.result.secret).not.toBe(made.data.result.secret);
    const removed = await confirmed(owner, 'delete_webhook', { id });
    expect(removed.status).toBe('done');
    expect(rowsOf((await call(owner, 'list_webhooks')).data).map((r) => r.Id)).not.toContain(id);
  });
});

describe('platform tools: permissions', () => {
  it('denies a Contributor key and webhook creation, and hides unassigned projects from search', async () => {
    const { user } = await addUser(w, 'Riley', 'Contributor');
    const riley = await w.as(user.Email as string, 'MCP');
    expect((await call(riley, 'create_api_key', { name: uniq('Nope') })).error.code).toBe('PERMISSION_DENIED');
    expect((await call(riley, 'create_webhook', { name: uniq('Nope'), url: 'https://hooks.example.com/x', events: ['Account.created'] })).error.code)
      .toBe('PERMISSION_DENIED');
    const stem = `Zebratrek${Math.random().toString(36).slice(2, 8)}`;
    const { project } = await makeProject(w, `${stem} rollout`);
    const owner = await w.as('owner@example.test', 'MCP');
    const seen = await call(owner, 'search', { q: stem.slice(0, 10), objects: ['Project'] });
    expect((seen.data.results as Array<{ Id: string }>).map((r) => r.Id)).toContain(project.Id);
    const hidden = await call(riley, 'search', { q: stem.slice(0, 10), objects: ['Project'] });
    expect((hidden.data.results as Array<{ Id: string }>).map((r) => r.Id)).not.toContain(project.Id);
  });
});
