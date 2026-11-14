/** Generated from the object registry by scripts/gen-migration.ts, then frozen. */
export const sql0004Bank = `
create table "bank_account" (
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
  "provider" text not null,
  "external_id" text not null,
  "kind" text,
  "status" text,
  "last4" text,
  "current_balance" bigint,
  "available_balance" bigint,
  "last_sync_date" timestamptz
);
create table "bank_transaction" (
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
  "bank_account_id" text not null,
  "external_id" text not null,
  "amount" bigint not null,
  "transaction_date" date not null,
  "posted_at" timestamptz,
  "status" text not null,
  "kind" text,
  "counterparty" text,
  "bank_description" text,
  "note" text,
  "bank_category" text,
  "external_url" text,
  "match_status" text
);
create table "match_rule" (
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
  "counterparty_contains" text not null,
  "direction" text not null,
  "contract_id" text,
  "reason" text,
  "is_active" boolean
);
create table "bank_match" (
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
  "bank_transaction_id" text not null,
  "contract_id" text,
  "project_expense_id" text,
  "reason" text,
  "note" text,
  "source" text,
  "match_rule_id" text
);
alter table "bank_account" add constraint "fk_bank_account_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "bank_account" add constraint "fk_bank_account_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "bank_account" add constraint "fk_bank_account_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
create unique index "ux_bank_account_provider_external_id" on "bank_account" ("provider", "external_id") where not "is_deleted";
create index "ix_bank_account_modstamp" on "bank_account" ("system_modstamp");
alter table "bank_transaction" add constraint "fk_bank_transaction_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "bank_transaction" add constraint "fk_bank_transaction_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "bank_transaction" add constraint "fk_bank_transaction_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "bank_transaction" add constraint "fk_bank_transaction_bank_account_id" foreign key ("bank_account_id") references "bank_account" ("id");
create index "ix_bank_transaction_bank_account_id" on "bank_transaction" ("bank_account_id");
create unique index "ux_bank_transaction_bank_account_id_external_id" on "bank_transaction" ("bank_account_id", "external_id") where not "is_deleted";
create index "ix_bank_transaction_modstamp" on "bank_transaction" ("system_modstamp");
alter table "match_rule" add constraint "fk_match_rule_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "match_rule" add constraint "fk_match_rule_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "match_rule" add constraint "fk_match_rule_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "match_rule" add constraint "fk_match_rule_contract_id" foreign key ("contract_id") references "contract" ("id");
create index "ix_match_rule_contract_id" on "match_rule" ("contract_id");
create index "ix_match_rule_modstamp" on "match_rule" ("system_modstamp");
alter table "bank_match" add constraint "fk_bank_match_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "bank_match" add constraint "fk_bank_match_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "bank_match" add constraint "fk_bank_match_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "bank_match" add constraint "fk_bank_match_bank_transaction_id" foreign key ("bank_transaction_id") references "bank_transaction" ("id");
create index "ix_bank_match_bank_transaction_id" on "bank_match" ("bank_transaction_id");
alter table "bank_match" add constraint "fk_bank_match_contract_id" foreign key ("contract_id") references "contract" ("id");
create index "ix_bank_match_contract_id" on "bank_match" ("contract_id");
alter table "bank_match" add constraint "fk_bank_match_project_expense_id" foreign key ("project_expense_id") references "project_expense" ("id");
create index "ix_bank_match_project_expense_id" on "bank_match" ("project_expense_id");
alter table "bank_match" add constraint "fk_bank_match_match_rule_id" foreign key ("match_rule_id") references "match_rule" ("id");
create index "ix_bank_match_match_rule_id" on "bank_match" ("match_rule_id");
create unique index "ux_bank_match_bank_transaction_id" on "bank_match" ("bank_transaction_id") where not "is_deleted";
create index "ix_bank_match_modstamp" on "bank_match" ("system_modstamp");
`;
