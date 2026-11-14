import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  addAttachment, addComment, blobStore, deleteAttachment, deleteComment, editComment, listAttachments, listComments, listNotifications,
  localDiskStore, markNotificationsRead, MAX_ATTACHMENT_BYTES, notify, readAttachment, setBlobStore, type BlobStore,
} from '../src/platform/collab';
import { query, update } from '../src/platform/records';
import { assignToProject, makeProject, uniq } from './fixtures';
import { addUser, world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => (e as { code?: string }).code ?? String(e));
const bytesOf = (s: string) => new TextEncoder().encode(s);
const noKey = (r: Record<string, unknown>) => !('StorageKey' in r) || r.StorageKey == null;

let w: World;
beforeAll(async () => { w = await world(); });
afterAll(async () => { await w.handle.close?.(); });

let store: Map<string, Uint8Array>;
beforeEach(() => {
  store = new Map();
  const fake: BlobStore = {
    async put(key, bytes) { store.set(key, bytes); },
    async get(key) { return store.get(key) ?? null; },
    async delete(key) { store.delete(key); },
  };
  setBlobStore(fake);
});
afterEach(() => { setBlobStore(null); });

const handle = (prefix: string) => uniq(prefix).replace(' ', '');

/** A project plus a Delivery lead (write access), an assigned Contributor, and an unassigned Contributor. */
async function setup() {
  const { project } = await makeProject(w);
  const lead = await addUser(w, handle('Lead'), 'Delivery lead');
  const member = await addUser(w, handle('Member'), 'Contributor');
  const outsider = await addUser(w, handle('Outsider'), 'Contributor');
  await assignToProject(w, member.user.Id as string, project.Id as string);
  const t = { targetType: 'Project', targetId: project.Id as string };
  return { project, t, lead, member, outsider };
}

describe('comments', () => {
  it('adds a comment on a readable project; Name is the first 80 chars of Body', async () => {
    const { t, member } = await setup();
    const body = 'x'.repeat(120);
    const c = await addComment(member.ctx, { ...t, body });
    expect(c.Body).toBe(body);
    expect(c.Name).toBe('x'.repeat(80));
    expect(c.TargetId).toBe(t.targetId);
    const short = await addComment(member.ctx, { ...t, body: 'hello' });
    expect(short.Name).toBe('hello');
  });

  it('hides an unassigned project from a Contributor: NOT_FOUND everywhere', async () => {
    const { t, lead, outsider } = await setup();
    const c = await addComment(lead.ctx, { ...t, body: 'secret plans' });
    const a = await addAttachment(lead.ctx, { ...t, fileName: 'a.txt', contentType: 'text/plain', bytes: bytesOf('hi') });
    expect(await code(addComment(outsider.ctx, { ...t, body: 'hi' }))).toBe('NOT_FOUND');
    expect(await code(listComments(outsider.ctx, t))).toBe('NOT_FOUND');
    expect(await code(addAttachment(outsider.ctx, { ...t, fileName: 'a.txt', contentType: 'text/plain', bytes: bytesOf('x') }))).toBe('NOT_FOUND');
    expect(await code(listAttachments(outsider.ctx, t))).toBe('NOT_FOUND');
    expect(await code(readAttachment(outsider.ctx, a.Id as string))).toBe('NOT_FOUND');
    const seen = await query(outsider.ctx, 'Comment', { where: [{ field: 'TargetId', value: t.targetId }] });
    expect(seen.records.map((r) => r.Id)).not.toContain(c.Id);
    expect(seen.records).toHaveLength(0);
    const seenByLead = await query(lead.ctx, 'Comment', { where: [{ field: 'TargetId', value: t.targetId }] });
    expect(seenByLead.records.map((r) => r.Id)).toContain(c.Id);
  });

  it('lists comments oldest first with cursor paging', async () => {
    const { t, lead } = await setup();
    const ids: string[] = [];
    for (const body of ['one', 'two', 'three']) ids.push((await addComment(lead.ctx, { ...t, body })).Id as string);
    const p1 = await listComments(lead.ctx, t, { limit: 2 });
    expect(p1.records.map((r) => r.Id)).toEqual(ids.slice(0, 2));
    expect(p1.nextCursor).toBeTruthy();
    const p2 = await listComments(lead.ctx, t, { limit: 2, cursor: p1.nextCursor! });
    expect(p2.records.map((r) => r.Id)).toEqual(ids.slice(2));
    expect(p2.nextCursor).toBeNull();
  });

  it('lets only the author edit', async () => {
    const { t, lead, member } = await setup();
    const c = await addComment(member.ctx, { ...t, body: 'original' });
    const edited = await editComment(member.ctx, c.Id as string, 'changed');
    expect(edited.Body).toBe('changed');
    expect(edited.Name).toBe('changed');
    expect(await code(editComment(lead.ctx, c.Id as string, 'hijack'))).toBe('PERMISSION_DENIED');
  });

  it('lets the author or a holder of the target write permission delete; others get PERMISSION_DENIED', async () => {
    const { t, lead, member, outsider } = await setup();
    const other = await addUser(w, handle('Other'), 'Contributor');
    await assignToProject(w, other.user.Id as string, t.targetId);
    const mine = await addComment(member.ctx, { ...t, body: 'mine' });
    await deleteComment(member.ctx, mine.Id as string);
    const theirs = await addComment(member.ctx, { ...t, body: 'theirs' });
    expect(await code(deleteComment(other.ctx, theirs.Id as string))).toBe('PERMISSION_DENIED');
    await deleteComment(lead.ctx, theirs.Id as string);
    const after = await listComments(lead.ctx, t);
    expect(after.records.map((r) => r.Id)).not.toContain(mine.Id);
    expect(after.records.map((r) => r.Id)).not.toContain(theirs.Id);
    const again = await addComment(member.ctx, { ...t, body: 'again' });
    expect(await code(deleteComment(outsider.ctx, again.Id as string))).toBe('NOT_FOUND');
  });
});

describe('notifications', () => {
  it('notifies a mentioned user who can read the target, and none who cannot', async () => {
    const { t, lead, member, outsider } = await setup();
    await addComment(lead.ctx, { ...t, body: 'ping', mentions: [member.user.Id as string, outsider.user.Id as string] });
    const got = (await listNotifications(member.ctx)).filter((n) => n.TargetId === t.targetId);
    expect(got).toHaveLength(1);
    expect(got[0]!.Kind).toBe('Mention');
    expect(got[0]!.ReadAt ?? null).toBeNull();
    const none = (await listNotifications(outsider.ctx)).filter((n) => n.TargetId === t.targetId);
    expect(none).toHaveLength(0);
  });

  it('notifies the target owner with Comment unless author or mentioned', async () => {
    const { project, t, lead, member } = await setup();
    await update(w.owner, 'Project', project.Id as string, { OwnerId: lead.user.Id }, { system: true });
    await addComment(member.ctx, { ...t, body: 'hello owner' });
    const got = (await listNotifications(lead.ctx)).filter((n) => n.TargetId === t.targetId);
    expect(got.map((n) => n.Kind)).toEqual(['Comment']);
    // author is the owner: nothing for themselves
    await addComment(lead.ctx, { ...t, body: 'my own note' });
    expect((await listNotifications(lead.ctx)).filter((n) => n.TargetId === t.targetId)).toHaveLength(1);
    // owner mentioned: Mention only, not also Comment
    await addComment(member.ctx, { ...t, body: 'hey', mentions: [lead.user.Id as string] });
    const after = (await listNotifications(lead.ctx)).filter((n) => n.TargetId === t.targetId);
    expect(after).toHaveLength(2);
    expect(after.filter((n) => n.Kind === 'Mention')).toHaveLength(1);
    expect(after.filter((n) => n.Kind === 'Comment')).toHaveLength(1);
  });

  it('notify to self is a no-op', async () => {
    const { lead } = await setup();
    const title = uniq('self');
    const r = await notify(lead.ctx, lead.user.Id as string, { kind: 'System', title });
    expect(r).toBeNull();
    expect((await listNotifications(lead.ctx)).filter((n) => n.Title === title)).toHaveLength(0);
  });

  it('lists newest first and supports unreadOnly', async () => {
    const { lead, member } = await setup();
    const a = await notify(lead.ctx, member.user.Id as string, { kind: 'System', title: 'first' });
    const b = await notify(lead.ctx, member.user.Id as string, { kind: 'System', title: 'second' });
    const c = await notify(lead.ctx, member.user.Id as string, { kind: 'System', title: 'third' });
    const all = await listNotifications(member.ctx);
    expect(all.map((n) => n.Id).slice(0, 3)).toEqual([c!.Id, b!.Id, a!.Id]);
    await markNotificationsRead(member.ctx, [b!.Id as string]);
    const unread = await listNotifications(member.ctx, { unreadOnly: true });
    expect(unread.map((n) => n.Id)).toContain(a!.Id);
    expect(unread.map((n) => n.Id)).not.toContain(b!.Id);
    expect(await listNotifications(member.ctx, { limit: 1 })).toHaveLength(1);
  });

  it('never shows another user their notifications, including through records.query', async () => {
    const { lead, member, outsider } = await setup();
    const n = await notify(lead.ctx, member.user.Id as string, { kind: 'System', title: uniq('private') });
    expect((await listNotifications(outsider.ctx)).map((r) => r.Id)).not.toContain(n!.Id);
    expect((await listNotifications(lead.ctx)).map((r) => r.Id)).not.toContain(n!.Id);
    for (const ctx of [outsider.ctx, lead.ctx]) {
      const q = await query(ctx, 'Notification', { limit: 500 });
      expect(q.records.map((r) => r.Id)).not.toContain(n!.Id);
    }
    const mine = await query(member.ctx, 'Notification', { limit: 500 });
    expect(mine.records.map((r) => r.Id)).toContain(n!.Id);
  });

  it('markNotificationsRead ignores other users Ids; all marks only own', async () => {
    const { lead, member, outsider } = await setup();
    const forMember = await notify(lead.ctx, member.user.Id as string, { kind: 'System', title: uniq('m') });
    const forOutsider = await notify(lead.ctx, outsider.user.Id as string, { kind: 'System', title: uniq('o') });
    const r = await markNotificationsRead(member.ctx, [forOutsider!.Id as string]);
    expect(r.updated).toBe(0);
    expect((await listNotifications(outsider.ctx, { unreadOnly: true })).map((n) => n.Id)).toContain(forOutsider!.Id);
    const all = await markNotificationsRead(member.ctx, 'all');
    expect(all.updated).toBeGreaterThanOrEqual(1);
    expect((await listNotifications(member.ctx, { unreadOnly: true })).map((n) => n.Id)).not.toContain(forMember!.Id);
    expect((await listNotifications(outsider.ctx, { unreadOnly: true })).map((n) => n.Id)).toContain(forOutsider!.Id);
    expect((await markNotificationsRead(member.ctx, 'all')).updated).toBe(0);
  });
});

describe('attachments', () => {
  const input = (t: { targetType: string; targetId: string }, over: Record<string, unknown> = {}) =>
    ({ ...t, fileName: 'notes.txt', contentType: 'text/plain', bytes: bytesOf('hello world'), ...over }) as Parameters<typeof addAttachment>[1];

  it('stores bytes in the blob store with SizeBytes and Sha256, and never returns StorageKey', async () => {
    const { t, member } = await setup();
    const bytes = bytesOf('hello world');
    const a = await addAttachment(member.ctx, input(t, { bytes }));
    expect(a.SizeBytes).toBe(bytes.length);
    expect(a.Sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(a.FileName).toBe('notes.txt');
    expect(a.ContentType).toBe('text/plain');
    expect(noKey(a)).toBe(true);
    expect(store.size).toBe(1);
    expect([...store.values()][0]).toEqual(bytes);
    const listed = await listAttachments(member.ctx, t);
    expect(listed.map((r) => r.Id)).toContain(a.Id);
    for (const r of listed) expect(noKey(r)).toBe(true);
  });

  it('rejects files over MAX_ATTACHMENT_BYTES', async () => {
    const { t, member } = await setup();
    const big = new Uint8Array(MAX_ATTACHMENT_BYTES + 1);
    expect(await code(addAttachment(member.ctx, input(t, { bytes: big })))).toBe('VALIDATION');
    expect(store.size).toBe(0);
  });

  it('rejects script-capable content types', async () => {
    const { t, member } = await setup();
    for (const contentType of ['text/html', 'image/svg+xml', 'application/xml', 'application/javascript']) {
      expect(await code(addAttachment(member.ctx, input(t, { contentType })))).toBe('VALIDATION');
    }
    expect(store.size).toBe(0);
  });

  it('rejects empty and over-long file names, accepts 255', async () => {
    const { t, member } = await setup();
    expect(await code(addAttachment(member.ctx, input(t, { fileName: '' })))).toBe('VALIDATION');
    expect(await code(addAttachment(member.ctx, input(t, { fileName: 'a'.repeat(256) })))).toBe('VALIDATION');
    expect(await code(addAttachment(member.ctx, input(t, { fileName: 'a'.repeat(255) })))).toBe('OK');
  });

  it('readAttachment returns the same bytes and metadata', async () => {
    const { t, lead, member } = await setup();
    const bytes = Uint8Array.from([0, 1, 2, 250, 255]);
    const a = await addAttachment(member.ctx, input(t, { fileName: 'x.pdf', contentType: 'application/pdf', bytes }));
    const got = await readAttachment(lead.ctx, a.Id as string);
    expect(Array.from(got.bytes)).toEqual(Array.from(bytes));
    expect(got.meta.ContentType).toBe('application/pdf');
    expect(got.meta.FileName).toBe('x.pdf');
    expect(noKey(got.meta)).toBe(true);
  });

  it('deleteAttachment: uploader or target write holder; others PERMISSION_DENIED', async () => {
    const { t, lead, member } = await setup();
    const other = await addUser(w, handle('Other'), 'Contributor');
    await assignToProject(w, other.user.Id as string, t.targetId);
    const mine = await addAttachment(member.ctx, input(t));
    await deleteAttachment(member.ctx, mine.Id as string);
    const theirs = await addAttachment(member.ctx, input(t));
    expect(await code(deleteAttachment(other.ctx, theirs.Id as string))).toBe('PERMISSION_DENIED');
    await deleteAttachment(lead.ctx, theirs.Id as string);
    const left = await listAttachments(lead.ctx, t);
    expect(left.map((r) => r.Id)).not.toContain(mine.Id);
    expect(left.map((r) => r.Id)).not.toContain(theirs.Id);
    expect(await code(readAttachment(lead.ctx, theirs.Id as string))).toBe('NOT_FOUND');
  });
});

describe('blob stores', () => {
  it('localDiskStore round-trips put/get/delete and rejects traversal keys', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ops-blob-'));
    try {
      const s = localDiskStore(dir);
      await s.put('abc123', bytesOf('payload'), 'text/plain');
      expect(Array.from((await s.get('abc123'))!)).toEqual(Array.from(bytesOf('payload')));
      expect(await s.get('missing')).toBeNull();
      await s.delete('abc123');
      expect(await s.get('abc123')).toBeNull();
      for (const key of ['../evil', 'a/../b', 'a/b', 'a\\b', '..']) {
        expect(await code(s.put(key, bytesOf('x'), 'text/plain'))).not.toBe('OK');
        expect(await code(s.get(key))).not.toBe('OK');
        expect(await code(s.delete(key))).not.toBe('OK');
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  describe('production', () => {
    const env = process.env as Record<string, string | undefined>;
    const saved = { NODE_ENV: env.NODE_ENV, BLOB_READ_WRITE_TOKEN: env.BLOB_READ_WRITE_TOKEN };
    afterEach(() => {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete env[k]; else env[k] = v; }
      setBlobStore(null);
    });
    it('blobStore() throws in production without BLOB_READ_WRITE_TOKEN', () => {
      setBlobStore(null);
      env.NODE_ENV = 'production';
      delete env.BLOB_READ_WRITE_TOKEN;
      expect(() => blobStore()).toThrow();
    });
  });
});
