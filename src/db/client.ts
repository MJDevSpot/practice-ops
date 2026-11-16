import { sql, type SQL } from 'drizzle-orm';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import { sql0001 } from './migrations/0001_init';
import { sql0002 } from './migrations/0002_guards';
import { sql0003 } from './migrations/0003_close';
import { sql0004Bank } from './migrations/0004_bank';
import { sql0110CrmObjects } from './migrations/0110_crm_objects';
import { sql0110CrmGuards } from './migrations/0110_crm_guards';
import { sql0120MktObjects } from './migrations/0120_mkt_objects';
import { sql0120MktGuards } from './migrations/0120_mkt_guards';
import { sql0130P3Objects } from './migrations/0130_p3_objects';
import { sql0130P3Guards } from './migrations/0130_p3_guards';
import { sql0140P4Objects } from './migrations/0140_p4_objects';
import { sql0140P4Guards } from './migrations/0140_p4_guards';
import { sql0150P5Objects } from './migrations/0150_p5_objects';
import { sql0150P5Guards } from './migrations/0150_p5_guards';
import { sql0110CrmSearch } from './migrations/0110_crm_search';
import { sql0110Crm1DealCloseDate } from './migrations/0110_crm_1_deal_close_date';
import { sql0005TaskVisibility } from './migrations/0005_task_visibility';
import { sql0006Portal } from './migrations/0006_portal';
import { sql0007MercuryInvoices } from './migrations/0007_mercury_invoices';
import { sql0101PlatformJobs } from './migrations/0101_platform_jobs';
import { sql0101PlatformLedger } from './migrations/0101_platform_ledger';
import { sql0101PlatformObjects } from './migrations/0101_platform_objects';
import { sql0101PlatformRatelimit } from './migrations/0101_platform_ratelimit';
import { sql0101PlatformSearch } from './migrations/0101_platform_search';

export type Db = PgDatabase<any, any, any>;
export type Row = Record<string, any>;

export interface DbHandle {
  db: Db;
  /** Runs a multi-statement script (migrations only). */
  exec(script: string): Promise<void>;
  close(): Promise<void>;
  kind: 'pglite' | 'neon';
}

const MIGRATIONS: { id: string; sql: string }[] = [
  { id: '0001_init', sql: sql0001 },
  { id: '0002_guards', sql: sql0002 },
  { id: '0003_close', sql: sql0003 },
  // Phase 0 platform groundwork. The 0101 range avoids collisions with 0003+ on main; they apply after 0003_close; order here is apply order.
  { id: '0101_platform_objects', sql: sql0101PlatformObjects },
  { id: '0101_platform_ledger', sql: sql0101PlatformLedger },
  { id: '0101_platform_jobs', sql: sql0101PlatformJobs },
  { id: '0101_platform_ratelimit', sql: sql0101PlatformRatelimit },
  { id: '0101_platform_search', sql: sql0101PlatformSearch },
  // Applied after the platform set: production already has those, and order here is apply order.
  { id: '0004_bank', sql: sql0004Bank },
  // Phase 1 CRM, after main's migrations; order here is apply order.
  { id: '0110_crm_objects', sql: sql0110CrmObjects },
  { id: '0110_crm_guards', sql: sql0110CrmGuards },
  { id: '0110_crm_search', sql: sql0110CrmSearch },
  { id: '0110_crm_1_deal_close_date', sql: sql0110Crm1DealCloseDate },
  { id: '0005_task_visibility', sql: sql0005TaskVisibility },
  { id: '0006_portal', sql: sql0006Portal },
  { id: '0007_mercury_invoices', sql: sql0007MercuryInvoices },
  // Phase 2 marketing, after main's migrations; order here is apply order.
  { id: '0120_mkt_objects', sql: sql0120MktObjects },
  { id: '0120_mkt_guards', sql: sql0120MktGuards },
  // Phase 3: forms, website data, scoring, automation, booking.
  { id: '0130_p3_objects', sql: sql0130P3Objects },
  { id: '0130_p3_guards', sql: sql0130P3Guards },
  { id: '0140_p4_objects', sql: sql0140P4Objects },
  { id: '0140_p4_guards', sql: sql0140P4Guards },
  // Phase 5: ads, touchpoints, attribution, reports.
  { id: '0150_p5_objects', sql: sql0150P5Objects },
  { id: '0150_p5_guards', sql: sql0150P5Guards },
];

export async function rows<T = Row>(db: Db, q: SQL): Promise<T[]> {
  const res = (await db.execute(q)) as unknown as { rows: T[] };
  return res.rows;
}

export async function migrate(h: DbHandle): Promise<string[]> {
  await h.exec('create table if not exists "_migration" ("id" text primary key, "applied_at" timestamptz not null default now())');
  const done = new Set((await rows<{ id: string }>(h.db, sql`select "id" from "_migration"`)).map((r) => r.id));
  const applied: string[] = [];
  for (const m of MIGRATIONS) {
    if (done.has(m.id)) continue;
    await h.exec(`begin;\n${m.sql}\ninsert into "_migration" ("id") values ('${m.id}');\ncommit;`);
    applied.push(m.id);
  }
  return applied;
}

/** Ids of migrations in MIGRATIONS that the database has not recorded as applied (all of them when it has none). */
export async function unappliedMigrations(db: Db): Promise<string[]> {
  const exists = await rows<{ t: string | null }>(db, sql`select to_regclass('"_migration"')::text as t`);
  if (!exists[0]?.t) return MIGRATIONS.map((m) => m.id);
  const done = new Set((await rows<{ id: string }>(db, sql`select "id" from "_migration"`)).map((r) => r.id));
  return MIGRATIONS.filter((m) => !done.has(m.id)).map((m) => m.id);
}

/** PGlite: real Postgres in-process. Used for local development and tests; `dir` undefined means in-memory. */
export async function openPglite(dir?: string): Promise<DbHandle> {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  if (dir) (await import('node:fs')).mkdirSync(dir, { recursive: true });
  const client = new PGlite(dir);
  await client.waitReady;
  return {
    kind: 'pglite',
    db: drizzle(client) as unknown as Db,
    exec: async (script) => { await client.exec(script); },
    close: () => client.close(),
  };
}

/** Neon Postgres over WebSockets, so interactive transactions work on Vercel. */
export async function openNeon(url: string): Promise<DbHandle> {
  const { Pool } = await import('@neondatabase/serverless');
  const { drizzle } = await import('drizzle-orm/neon-serverless');
  const pool = new Pool({ connectionString: url });
  return {
    kind: 'neon',
    db: drizzle(pool) as unknown as Db,
    exec: async (script) => { await pool.query(script); },
    close: () => pool.end(),
  };
}
