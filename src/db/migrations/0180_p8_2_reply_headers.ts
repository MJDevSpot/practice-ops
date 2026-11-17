/** Generated from the object registry by scripts/gen-migration.ts, then frozen. */
export const sql0180P82ReplyHeaders = `
alter table "activity" add column "in_reply_to" text;
`;
