/** The monthly close: checklist items per period, close timestamps, and monthly capacity on a project. */
export const sql0003 = `
create table "close_item" (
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
  "financial_period_id" text not null,
  "key" text not null,
  "step" integer not null,
  "kind" text not null,
  "severity" text not null,
  "status" text,
  "assignee_id" text,
  "detail" text,
  "options" jsonb,
  "fix_href" text,
  "answer" text,
  "answer_note" text,
  "answered_by_id" text,
  "answered_date" timestamptz,
  "fingerprint" text
);
alter table "close_item" add constraint "fk_close_item_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "close_item" add constraint "fk_close_item_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "close_item" add constraint "fk_close_item_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "close_item" add constraint "fk_close_item_financial_period_id" foreign key ("financial_period_id") references "financial_period" ("id");
create index "ix_close_item_financial_period_id" on "close_item" ("financial_period_id");
alter table "close_item" add constraint "fk_close_item_assignee_id" foreign key ("assignee_id") references "app_user" ("id");
create index "ix_close_item_assignee_id" on "close_item" ("assignee_id");
alter table "close_item" add constraint "fk_close_item_answered_by_id" foreign key ("answered_by_id") references "app_user" ("id");
create unique index "ux_close_item_financial_period_id_key" on "close_item" ("financial_period_id", "key") where not "is_deleted";
create index "ix_close_item_modstamp" on "close_item" ("system_modstamp");

alter table "financial_period" add column "close_started_date" timestamptz;
alter table "financial_period" add column "last_checked_date" timestamptz;
alter table "project" add column "monthly_capacity_minutes" bigint;
`;
