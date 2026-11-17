/**
 * Phase 8 load-test fix M (hand-written, index-only, frozen once committed). See docs/build/reports/load-test.md,
 * "Full-scale run on Neon".
 *
 * The gate's two mailbox cap reads (src/marketing/gate.ts: Sent in the last 24 hours or Queued due in the next 24, and
 * the mailbox day cap: Sent today or any Queued or Sending) select by mailbox_connection_id, which had no index, so each
 * read scanned every send. Only sequence sends carry a mailbox, so the index is partial. Plain CREATE INDEX (migrations
 * run in one transaction). Registered last in src/db/client.ts.
 */
export const sql0180P86IndexSendMailbox = `
create index if not exists "ix_send_mailbox" on "send" ("mailbox_connection_id", "status", "sent_at") where "mailbox_connection_id" is not null;
`;
