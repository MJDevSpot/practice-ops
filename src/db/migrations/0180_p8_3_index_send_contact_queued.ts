/**
 * Phase 8 load-test fix (hand-written, index-only, frozen once committed). See docs/build/reports/load-test.md,
 * "Full-scale run on Neon".
 *
 * The send gate's frequency-cap read (src/marketing/gate.ts) and the confirm step's cap count (src/marketing/broadcast.ts)
 * select a chunk of contacts' Sent sends in the window or Queued sends due in it. The Queued arm had no index on
 * contact_id, so Postgres read it from ix_send_due (status, scheduled_for): every queued send in the system, per chunk.
 * A partial index on contact_id for queued rows lets that arm read only the chunk's queued sends. Plain CREATE INDEX
 * (migrations run in one transaction). Registered last in src/db/client.ts.
 */
export const sql0180P83IndexSendContactQueued = `
create index if not exists "ix_send_contact_queued" on "send" ("contact_id") where "status" = 'Queued';
`;
