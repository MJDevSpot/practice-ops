/**
 * Phase 6 load-test indexes (package 6.L, hand-written, index-only, frozen once pushed). See docs/build/reports/load-test.md.
 *
 * The hourly rollup job (src/marketing/rollups.ts buildRollups) reads the last three days of MessageEvents by OccurredAt and
 * the last three days of finished Sends by coalesce(SentAt, SendingAt). Without these indexes both halves scan the whole
 * table every hour, which grows with retention (MessageEvent keeps months). The engagement segment rule and the Phase 5
 * report builder filter MessageEvent by Type and OccurredAt as well.
 *
 * Plain CREATE INDEX (migrations run in one transaction): it blocks writes to the table while it builds, which is seconds
 * at today's volume. Register in src/db/client.ts after 0160_p6_guards2.
 */
export const sql0160P61IndexRollups = `
create index if not exists "ix_message_event_type_occurred" on "message_event" ("type", "occurred_at");
create index if not exists "ix_message_event_occurred" on "message_event" ("occurred_at");
create index if not exists "ix_message_event_contact" on "message_event" ("contact_id");
create index if not exists "ix_send_broadcast_created" on "send" ("broadcast_id", "created_date", "id");
create index if not exists "ix_send_finished_at" on "send" ((coalesce("sent_at", "sending_at"))) where "status" in ('Sent', 'Failed');
`;
