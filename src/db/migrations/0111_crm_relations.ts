/** Generated from the object registry by scripts/gen-migration.ts, then frozen. */
export const sql0111CrmRelations = `
create table "account_contact_relation" (
  "id" text primary key,
  "name" text not null,
  "owner_id" text,
  "created_date" timestamptz not null,
  "created_by_id" text,
  "last_modified_date" timestamptz not null,
  "last_modified_by_id" text,
  "system_modstamp" timestamptz not null,
  "is_deleted" boolean not null default false,
  "deleted_date" timestamptz,
  "account_id" text not null,
  "contact_id" text not null,
  "role" text not null,
  "is_active" boolean,
  "start_date" date,
  "end_date" date,
  "notes" text
);
alter table "account_contact_relation" add constraint "fk_account_contact_relation_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "account_contact_relation" add constraint "fk_account_contact_relation_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "account_contact_relation" add constraint "fk_account_contact_relation_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "account_contact_relation" add constraint "fk_account_contact_relation_account_id" foreign key ("account_id") references "account" ("id");
create index "ix_account_contact_relation_account_id" on "account_contact_relation" ("account_id");
alter table "account_contact_relation" add constraint "fk_account_contact_relation_contact_id" foreign key ("contact_id") references "contact" ("id");
create index "ix_account_contact_relation_contact_id" on "account_contact_relation" ("contact_id");
create unique index "ux_account_contact_relation_account_id_contact_id" on "account_contact_relation" ("account_id", "contact_id") where not "is_deleted";
create index "ix_account_contact_relation_modstamp" on "account_contact_relation" ("system_modstamp");
alter table "contact" add column "referred_by_contact_id" text;
alter table "contact" add constraint "fk_contact_referred_by_contact_id" foreign key ("referred_by_contact_id") references "contact" ("id");
create index "ix_contact_referred_by_contact_id" on "contact" ("referred_by_contact_id");
alter table "list" add column "purpose" text;
`;
