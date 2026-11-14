import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { twentyImportResponse } from '../src/crm/twenty-upload';
import { rows } from '../src/db/client';
import type { Ctx } from '../src/platform/context';
import { addUser, world, type World } from './helpers';

const FIXTURES = resolve(__dirname, 'fixtures/twenty');
const ALL: Record<string, string> = Object.fromEntries(
  readdirSync(FIXTURES).filter((f) => f.endsWith('.csv')).map((f) => [f, readFileSync(join(FIXTURES, f), 'utf8')]),
);
/** Companies and people only: the fixture rows for these have no errors. */
const CLEAN: Record<string, string> = { 'company.csv': ALL['company.csv']!, 'person.csv': ALL['person.csv']! };

let w: World;
beforeAll(async () => { w = await world(); });

type Files = Record<string, string | Uint8Array>;
type Env = { ok: boolean; data?: any; error?: { code: string; message: string; hint?: string } };
function post(files: Files, fields: Record<string, string> = {}): Request {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  for (const [name, body] of Object.entries(files)) fd.append('files', new File([body as BlobPart], name, { type: 'text/csv' }));
  return new Request('http://localhost/api/crm/import-twenty', { method: 'POST', body: fd });
}
async function call(req: Request, ctx: () => Promise<Ctx> = async () => w.owner): Promise<{ status: number; body: Env }> {
  const res = await twentyImportResponse(req, ctx);
  return { status: res.status, body: (await res.json()) as Env };
}
const check = (files: Files) => call(post(files, { mode: 'check' }));
const apply = (files: Files, digest: string, extra: Record<string, string> = {}) => call(post(files, { mode: 'apply', digest, ...extra }));
const imports = async () => Number((await rows<{ n: string }>(w.handle.db, sql`select count(*) as n from "audit_event" where "action" = 'Import' and "record_name" = 'Twenty import'`))[0]!.n);
const count = async (table: string) => Number((await rows<{ n: string }>(w.handle.db, sql`select count(*) as n from ${sql.raw(`"${table}"`)}`))[0]!.n);

describe('POST /api/crm/import-twenty (route logic)', () => {
  it('a check returns the report and a digest, and writes nothing, not even an audit event', async () => {
    const before = { audit: await imports(), account: await count('account'), contact: await count('contact') };
    const r = await check(CLEAN);
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.data.report.dryRun).toBe(true);
    expect(r.body.data.digest).toMatch(/^[0-9a-f]{64}$/);
    expect([...r.body.data.files.present].sort()).toEqual(['company.csv', 'person.csv']);
    expect(r.body.data.files.missing).toContain('opportunity.csv');
    expect(await imports()).toBe(before.audit);
    expect(await count('account')).toBe(before.account);
    expect(await count('contact')).toBe(before.contact);
  });

  it('the digest is stable for the same bytes and changes with any byte', async () => {
    const a = (await check(CLEAN)).body.data.digest;
    expect((await check({ 'person.csv': CLEAN['person.csv']!, 'company.csv': CLEAN['company.csv']! })).body.data.digest).toBe(a);
    expect((await check({ ...CLEAN, 'company.csv': CLEAN['company.csv']! + ' ' })).body.data.digest).not.toBe(a);
    expect((await check({ ...CLEAN, 'company.csv': CLEAN['company.csv']!.replace('\n', '\r\n') })).body.data.digest).not.toBe(a);
  });

  it('check equals apply, a second apply creates nothing, and the audit event exists only after apply', async () => {
    const before = await imports();
    const c = await check(ALL);
    expect(c.body.data.report.objects.opportunities.errors.length).toBeGreaterThan(0);
    expect(await imports()).toBe(before);
    const a = await apply(ALL, c.body.data.digest, { acceptErrors: 'true' });
    expect(a.status).toBe(200);
    expect(a.body.data.report.dryRun).toBe(false);
    expect({ ...a.body.data.report, dryRun: true }).toEqual(c.body.data.report);
    expect(a.body.data.digest).toBe(c.body.data.digest);
    expect(await imports()).toBe(before + 1);

    const [event] = await rows<{ after: Record<string, any> }>(w.handle.db,
      sql`select "after" from "audit_event" where "action" = 'Import' and "record_name" = 'Twenty import' order by "event_date" desc limit 1`);
    expect(event!.after.companies.created).toBe(c.body.data.report.objects.companies.created);
    expect(JSON.stringify(event!.after)).not.toContain('Harbor Lane'); // counts only, no file contents

    const again = await check(ALL);
    for (const o of ['companies', 'people', 'opportunities', 'notes', 'tasks'] as const) expect(again.body.data.report.objects[o].created).toBe(0);
    const accounts = await count('account');
    const deals = await count('deal');
    const second = await apply(ALL, again.body.data.digest, { acceptErrors: 'true' });
    expect(second.status).toBe(200);
    for (const o of ['companies', 'people', 'opportunities', 'notes', 'tasks'] as const) expect(second.body.data.report.objects[o].created).toBe(0);
    expect(await count('account')).toBe(accounts);
    expect(await count('deal')).toBe(deals);
  });

  it('apply with a changed file is refused', async () => {
    const c = await check(CLEAN);
    const before = await imports();
    const r = await apply({ ...CLEAN, 'person.csv': CLEAN['person.csv']! + '\r\n' }, c.body.data.digest);
    expect(r.status).toBe(409);
    expect(r.body.error).toMatchObject({ code: 'CONFLICT', message: 'The files changed since the check. Check them again.' });
    expect(await imports()).toBe(before);
    expect((await apply(CLEAN, '')).body.error?.code).toBe('CONFLICT');
  });

  it('apply with row errors needs acceptErrors', async () => {
    const files = { ...ALL, 'task.csv': ALL['task.csv']! + '\r\n' }; // new bytes, so the opportunities are still unimported errors
    const c = await check(files);
    expect(c.body.data.report.objects.opportunities.errors.length).toBeGreaterThan(0);
    const refused = await apply(files, c.body.data.digest);
    expect(refused.status).toBe(409);
    expect(refused.body.error?.code).toBe('CONFLICT');
    expect(refused.body.error?.message).toMatch(/error/i);
    expect((await apply(files, c.body.data.digest, { acceptErrors: 'false' })).status).toBe(409);
    expect((await apply(files, c.body.data.digest, { acceptErrors: 'true' })).status).toBe(200);
  });

  it('an unknown file name is refused, and the message does not echo file contents', async () => {
    const r = await check({ ...CLEAN, 'secrets.csv': 'Id\nTOP-SECRET-CELL\n' });
    expect(r.status).toBe(400);
    expect(r.body.error?.code).toBe('VALIDATION');
    expect(JSON.stringify(r.body)).not.toContain('TOP-SECRET-CELL');
    expect((await check({ ...CLEAN, '../company.csv': 'x' })).body.error?.code).toBe('VALIDATION');
  });

  it('more than 5 MB in total is refused, counted on raw bytes', async () => {
    const max = 5 * 1024 * 1024;
    const big = new Uint8Array(max + 1).fill(0x61);
    const r = await check({ ...CLEAN, 'note.csv': big });
    expect(r.status).toBe(400);
    expect(r.body.error?.code).toBe('VALIDATION');
    // A multi-byte character counts as its bytes: fewer than 5M characters, more than 5 MB.
    expect((await check({ ...CLEAN, 'note.csv': '€'.repeat(Math.ceil(max / 3) + 1) })).body.error?.code).toBe('VALIDATION');
    // Two files that are each under the limit but together over it.
    const half = new Uint8Array(Math.ceil(max / 2)).fill(0x61);
    expect((await check({ ...CLEAN, 'note.csv': half, 'task.csv': half })).body.error?.code).toBe('VALIDATION');
  });

  it('a missing company.csv or person.csv is refused; other missing files are reported', async () => {
    const noCompany = await check({ 'person.csv': CLEAN['person.csv']! });
    expect(noCompany.body.error?.code).toBe('VALIDATION');
    expect(noCompany.body.error?.message).toContain('company.csv');
    expect((await check({ 'company.csv': CLEAN['company.csv']! })).body.error?.message).toContain('person.csv');
    expect((await check({})).body.error?.code).toBe('VALIDATION');
    const ok = await check(CLEAN);
    expect(ok.body.data.files.missing).toEqual(expect.arrayContaining(['opportunity.csv', 'note.csv', 'task.csv']));
  });

  it('a user without crm.import is refused', async () => {
    const { ctx } = await addUser(w, 'Sally', 'Sales');
    const r = await call(post(CLEAN, { mode: 'check' }), async () => ctx);
    expect(r.status).toBe(403);
    expect(r.body.error?.code).toBe('PERMISSION_DENIED');
    const c = await check(CLEAN);
    const a = await call(post(CLEAN, { mode: 'apply', digest: c.body.data.digest }), async () => ctx);
    expect(a.status).toBe(403);
  });

  it('a bad mode or a body that is not a form is a VALIDATION error', async () => {
    expect((await call(post(CLEAN, { mode: 'nope' }))).body.error?.code).toBe('VALIDATION');
    expect((await call(post(CLEAN))).body.error?.code).toBe('VALIDATION');
    const json = new Request('http://localhost/x', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    expect((await call(json)).body.error?.code).toBe('VALIDATION');
  });

  it('a file with no Id column is reported as VALIDATION, not as a crash', async () => {
    const r = await check({ ...CLEAN, 'note.csv': 'Title\nHello\n' });
    expect(r.status).toBe(400);
    expect(r.body.error?.message).toContain('note.csv');
  });
});
