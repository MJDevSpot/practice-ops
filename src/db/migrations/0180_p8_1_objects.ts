/** Generated from the object registry by scripts/gen-migration.ts, then frozen. */
export const sql0180P81Objects = `
alter table "sending_domain" add column "allowed_senders" jsonb;
alter table "sending_domain" add column "dmarc_stage" text;
alter table "sending_domain" add column "clean_since" date;
alter table "email" add column "sending_domain_id" text;
alter table "email" add constraint "fk_email_sending_domain_id" foreign key ("sending_domain_id") references "sending_domain" ("id");
create index "ix_email_sending_domain_id" on "email" ("sending_domain_id");
alter table "email" add column "from_local_part" text;
alter table "email" add column "send_as_owner" boolean;
alter table "broadcast" add column "resend_of_id" text;
alter table "broadcast" add constraint "fk_broadcast_resend_of_id" foreign key ("resend_of_id") references "broadcast" ("id");
create index "ix_broadcast_resend_of_id" on "broadcast" ("resend_of_id");
alter table "broadcast" add column "resend_rule" text;
alter table "automation" add column "reply_match" text;
`;
