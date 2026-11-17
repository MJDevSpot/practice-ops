/**
 * Phase 6 load-test fix 6.LF1 (P8; hand-written, index-only, frozen once pushed). See docs/build/reports/load-test.md.
 *
 * The erase find for Send (src/ops/person-data.ts) matches a person's addresses with lower("to_address") = any(array(...));
 * without an expression index that arm scans every Send. Plain CREATE INDEX (migrations run in one transaction).
 * Register in src/db/client.ts after 0160_p6_1_index_rollups.
 */
export const sql0160P62IndexSendAddress = `
create index if not exists "ix_send_to_address_lower" on "send" (lower("to_address"));
create index if not exists "ix_send_to_phone_all" on "send" ("to_phone") where "to_phone" is not null;
`;
