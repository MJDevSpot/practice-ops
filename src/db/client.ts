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
import { sql0160P6Objects } from './migrations/0160_p6_objects';
import { sql0160P6Guards } from './migrations/0160_p6_guards';
import { sql0160P6Guards2 } from './migrations/0160_p6_guards2';
import { sql0160P61IndexRollups } from './migrations/0160_p6_1_index_rollups';
import { sql0160P62IndexSendAddress } from './migrations/0160_p6_2_index_send_address';
import { sql0160P63Jobs } from './migrations/0160_p6_3_jobs';
import { sql0111CrmRelations } from './migrations/0111_crm_relations';
import { sql0170Mu1JobDedupeDrop } from './migrations/0170_mu_1_job_dedupe_drop';
import { sql0170Mu2Objects } from './migrations/0170_mu_2_objects';
import { sql0180P81Objects } from './migrations/0180_p8_1_objects';
import { sql0180P82ReplyHeaders } from './migrations/0180_p8_2_reply_headers';
import { sql0190CrmStandardFields } from './migrations/0190_crm_standard_fields';
import { sql0180P83IndexSendContactQueued } from './migrations/0180_p8_3_index_send_contact_queued';
import { sql0180P84IndexFormSubmissionPerson } from './migrations/0180_p8_4_index_form_submission_person';
import { sql0180P85SendAutoanalyze } from './migrations/0180_p8_5_send_autoanalyze';
import { sql0180P86IndexSendMailbox } from './migrations/0180_p8_6_index_send_mailbox';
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
  { id: '0160_p6_objects', sql: sql0160P6Objects },
  { id: '0160_p6_guards', sql: sql0160P6Guards },
  { id: '0160_p6_guards2', sql: sql0160P6Guards2 },
  { id: '0160_p6_1_index_rollups', sql: sql0160P61IndexRollups },
  { id: '0160_p6_2_index_send_address', sql: sql0160P62IndexSendAddress },
  { id: '0160_p6_3_jobs', sql: sql0160P63Jobs },
  // Company relationships and contact referrals (CRM details branch); appended after the last migration on main.
  { id: '0111_crm_relations', sql: sql0111CrmRelations },
  // Phase 7 (marketing usability): job dedupe keys scoped by kind, step 2 (drops the old global index).
  { id: '0170_mu_1_job_dedupe_drop', sql: sql0170Mu1JobDedupeDrop },
  // Phase 7 B0: journey exits and timing, mailbox cap, re-enrolment, exclude segments, member source, merge defaults.
  { id: '0170_mu_2_objects', sql: sql0170Mu2Objects },
  // Phase 8: allowed senders, DMARC path, sender per email, resend, journey reply matching.
  { id: '0180_p8_1_objects', sql: sql0180P81Objects },
  // Phase 8 P8.5: In-Reply-To and References on synced emails, for journey reply matching.
  { id: '0180_p8_2_reply_headers', sql: sql0180P82ReplyHeaders },
  // Phase 8 load-test fix: the frequency-cap read's queued arm by contact (load-test.md, full-scale run on Neon).
  { id: '0180_p8_3_index_send_contact_queued', sql: sql0180P83IndexSendContactQueued },
  // Phase 8 load-test fix: the erase find's FormSubmission arms by contact and by visitor.
  { id: '0180_p8_4_index_form_submission_person', sql: sql0180P84IndexFormSubmissionPerson },
  // Phase 8 load-test fix B2: analyze send sooner, so a large snapshot's queue reaches the statistics.
  { id: '0180_p8_5_send_autoanalyze', sql: sql0180P85SendAutoanalyze },
  // Phase 8 load-test fix M: the mailbox cap reads by mailbox.
  { id: '0180_p8_6_index_send_mailbox', sql: sql0180P86IndexSendMailbox },
  // Standard CRM fields on accounts, contacts and deals (shipping and mailing address, revenue, employees, rating, deal type and so on).
  { id: '0190_crm_standard_fields', sql: sql0190CrmStandardFields },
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
