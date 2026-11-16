/** Generated from the object registry by scripts/gen-migration.ts, then frozen. */
export const sql0007MercuryInvoices = `
create table "mercury_invoice" (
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
  "external_id" text not null,
  "invoice_number" text not null,
  "mercury_customer_id" text,
  "customer_name" text,
  "amount" bigint not null,
  "status" text not null,
  "invoice_date" date not null,
  "due_date" date,
  "paid_date" date,
  "contract_id" text,
  "link_source" text
);
create table "mercury_customer" (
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
  "external_id" text not null,
  "email" text,
  "removed_in_mercury" boolean,
  "account_id" text,
  "mapped_by_id" text,
  "mapped_date" timestamptz
);
alter table "mercury_invoice" add constraint "fk_mercury_invoice_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "mercury_invoice" add constraint "fk_mercury_invoice_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "mercury_invoice" add constraint "fk_mercury_invoice_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "mercury_invoice" add constraint "fk_mercury_invoice_contract_id" foreign key ("contract_id") references "contract" ("id");
create index "ix_mercury_invoice_contract_id" on "mercury_invoice" ("contract_id");
create unique index "ux_mercury_invoice_external_id" on "mercury_invoice" ("external_id") where not "is_deleted";
create index "ix_mercury_invoice_modstamp" on "mercury_invoice" ("system_modstamp");
alter table "mercury_customer" add constraint "fk_mercury_customer_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "mercury_customer" add constraint "fk_mercury_customer_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "mercury_customer" add constraint "fk_mercury_customer_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "mercury_customer" add constraint "fk_mercury_customer_account_id" foreign key ("account_id") references "account" ("id");
create index "ix_mercury_customer_account_id" on "mercury_customer" ("account_id");
alter table "mercury_customer" add constraint "fk_mercury_customer_mapped_by_id" foreign key ("mapped_by_id") references "app_user" ("id");
create index "ix_mercury_customer_mapped_by_id" on "mercury_customer" ("mapped_by_id");
create unique index "ux_mercury_customer_external_id" on "mercury_customer" ("external_id") where not "is_deleted";
create index "ix_mercury_customer_modstamp" on "mercury_customer" ("system_modstamp");
alter table "bank_match" add column "mercury_invoice_id" text;
alter table "bank_match" add constraint "fk_bank_match_mercury_invoice_id" foreign key ("mercury_invoice_id") references "mercury_invoice" ("id");
create index "ix_bank_match_mercury_invoice_id" on "bank_match" ("mercury_invoice_id");
alter table "bank_match" add column "fee_amount" bigint;
`;
