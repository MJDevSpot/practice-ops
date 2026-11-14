/** Generated from the object registry by scripts/gen-migration.ts, then frozen. Hand SQL at the end: Contact.AccountId becomes optional. */
export const sql0110CrmObjects = `
create table "pipeline" (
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
  "is_default" boolean,
  "is_active" boolean,
  "sort_order" integer,
  "description" text
);
create table "pipeline_stage" (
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
  "pipeline_id" text not null,
  "sort_order" integer not null,
  "probability" integer not null,
  "stage_group" text not null,
  "forecast_category" text not null,
  "required_fields" jsonb,
  "is_active" boolean
);
create table "product" (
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
  "code" text,
  "unit" text not null,
  "default_unit_price" bigint,
  "revenue_schedule" text,
  "is_active" boolean,
  "description" text
);
create table "mailbox_connection" (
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
  "user_id" text not null,
  "provider" text not null,
  "email_address" text not null,
  "status" text,
  "token_ciphertext" text,
  "token_expires_at" timestamptz,
  "sync_mail" boolean,
  "sync_calendar" boolean,
  "store_bodies" boolean,
  "excluded_domains" jsonb,
  "excluded_thread_ids" jsonb,
  "mail_cursor" text,
  "calendar_cursor" text,
  "last_sync_at" timestamptz,
  "last_error" text
);
create table "deal" (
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
  "account_id" text,
  "primary_contact_id" text,
  "pipeline_id" text not null,
  "stage_id" text not null,
  "amount" bigint,
  "close_date" date not null,
  "probability" integer,
  "forecast_category" text,
  "status" text,
  "stage_entered_at" timestamptz,
  "closed_date" date,
  "source" text,
  "lost_reason" text,
  "next_step" text,
  "description" text,
  "converted_contract_id" text,
  "import_key" text,
  "custom" jsonb
);
create table "deal_contact" (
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
  "deal_id" text not null,
  "contact_id" text not null,
  "role" text
);
create table "deal_line_item" (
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
  "deal_id" text not null,
  "product_id" text,
  "line_number" integer,
  "unit" text not null,
  "quantity" bigint not null,
  "unit_price" bigint not null,
  "total_price" bigint,
  "start_date" date,
  "end_date" date,
  "revenue_schedule" text not null
);
create table "deal_stage_history" (
  "id" text primary key,
  "created_date" timestamptz not null,
  "deal_id" text not null,
  "pipeline_id" text,
  "from_stage_id" text,
  "to_stage_id" text not null,
  "changed_by_id" text,
  "changed_at" timestamptz not null,
  "minutes_in_from_stage" integer,
  "amount" bigint,
  "forecast_category" text
);
create table "activity" (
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
  "type" text not null,
  "status" text,
  "due_date" date,
  "start_at" timestamptz,
  "end_at" timestamptz,
  "completed_at" timestamptz,
  "outcome" text,
  "direction" text,
  "body" text,
  "snippet" text,
  "from_address" text,
  "participants" jsonb,
  "mailbox_connection_id" text,
  "external_id" text,
  "external_thread_id" text,
  "external_message_id" text,
  "source" text,
  "import_key" text
);
create table "activity_link" (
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
  "activity_id" text not null,
  "target_type" text not null,
  "target_id" text not null
);
create table "quote" (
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
  "quote_number" text,
  "deal_id" text not null,
  "status" text,
  "expires_on" date,
  "total_amount" bigint,
  "accepted_date" date,
  "terms" text
);
create sequence "seq_quote" start 1;
create table "quote_line_item" (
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
  "quote_id" text not null,
  "product_id" text,
  "line_number" integer,
  "unit" text not null,
  "quantity" bigint not null,
  "unit_price" bigint not null,
  "total_price" bigint,
  "start_date" date,
  "end_date" date,
  "revenue_schedule" text not null
);
create table "saved_view" (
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
  "object_name" text not null,
  "view_type" text not null,
  "filters" jsonb,
  "columns" jsonb,
  "sort" jsonb,
  "group_by" text,
  "visibility" text not null,
  "is_default" boolean
);
alter table "pipeline" add constraint "fk_pipeline_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "pipeline" add constraint "fk_pipeline_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "pipeline" add constraint "fk_pipeline_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
create unique index "ux_pipeline_name" on "pipeline" ("name") where not "is_deleted";
create index "ix_pipeline_modstamp" on "pipeline" ("system_modstamp");
alter table "pipeline_stage" add constraint "fk_pipeline_stage_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "pipeline_stage" add constraint "fk_pipeline_stage_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "pipeline_stage" add constraint "fk_pipeline_stage_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "pipeline_stage" add constraint "fk_pipeline_stage_pipeline_id" foreign key ("pipeline_id") references "pipeline" ("id");
create index "ix_pipeline_stage_pipeline_id" on "pipeline_stage" ("pipeline_id");
create unique index "ux_pipeline_stage_pipeline_id_name" on "pipeline_stage" ("pipeline_id", (coalesce("name"::text, ''))) where not "is_deleted";
create index "ix_pipeline_stage_modstamp" on "pipeline_stage" ("system_modstamp");
alter table "product" add constraint "fk_product_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "product" add constraint "fk_product_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "product" add constraint "fk_product_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
create unique index "ux_product_code" on "product" ("code") where not "is_deleted";
create index "ix_product_modstamp" on "product" ("system_modstamp");
alter table "mailbox_connection" add constraint "fk_mailbox_connection_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "mailbox_connection" add constraint "fk_mailbox_connection_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "mailbox_connection" add constraint "fk_mailbox_connection_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "mailbox_connection" add constraint "fk_mailbox_connection_user_id" foreign key ("user_id") references "app_user" ("id");
create index "ix_mailbox_connection_user_id" on "mailbox_connection" ("user_id");
create unique index "ux_mailbox_connection_provider_email_address" on "mailbox_connection" ("provider", "email_address") where not "is_deleted";
create index "ix_mailbox_connection_modstamp" on "mailbox_connection" ("system_modstamp");
alter table "deal" add constraint "fk_deal_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "deal" add constraint "fk_deal_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "deal" add constraint "fk_deal_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "deal" add constraint "fk_deal_account_id" foreign key ("account_id") references "account" ("id");
create index "ix_deal_account_id" on "deal" ("account_id");
alter table "deal" add constraint "fk_deal_primary_contact_id" foreign key ("primary_contact_id") references "contact" ("id");
create index "ix_deal_primary_contact_id" on "deal" ("primary_contact_id");
alter table "deal" add constraint "fk_deal_pipeline_id" foreign key ("pipeline_id") references "pipeline" ("id");
create index "ix_deal_pipeline_id" on "deal" ("pipeline_id");
alter table "deal" add constraint "fk_deal_stage_id" foreign key ("stage_id") references "pipeline_stage" ("id");
create index "ix_deal_stage_id" on "deal" ("stage_id");
alter table "deal" add constraint "fk_deal_converted_contract_id" foreign key ("converted_contract_id") references "contract" ("id");
create index "ix_deal_converted_contract_id" on "deal" ("converted_contract_id");
create unique index "ux_deal_import_key" on "deal" ("import_key") where not "is_deleted";
create index "ix_deal_modstamp" on "deal" ("system_modstamp");
alter table "deal_contact" add constraint "fk_deal_contact_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "deal_contact" add constraint "fk_deal_contact_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "deal_contact" add constraint "fk_deal_contact_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "deal_contact" add constraint "fk_deal_contact_deal_id" foreign key ("deal_id") references "deal" ("id");
create index "ix_deal_contact_deal_id" on "deal_contact" ("deal_id");
alter table "deal_contact" add constraint "fk_deal_contact_contact_id" foreign key ("contact_id") references "contact" ("id");
create index "ix_deal_contact_contact_id" on "deal_contact" ("contact_id");
create unique index "ux_deal_contact_deal_id_contact_id" on "deal_contact" ("deal_id", "contact_id") where not "is_deleted";
create index "ix_deal_contact_modstamp" on "deal_contact" ("system_modstamp");
alter table "deal_line_item" add constraint "fk_deal_line_item_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "deal_line_item" add constraint "fk_deal_line_item_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "deal_line_item" add constraint "fk_deal_line_item_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "deal_line_item" add constraint "fk_deal_line_item_deal_id" foreign key ("deal_id") references "deal" ("id");
create index "ix_deal_line_item_deal_id" on "deal_line_item" ("deal_id");
alter table "deal_line_item" add constraint "fk_deal_line_item_product_id" foreign key ("product_id") references "product" ("id");
create index "ix_deal_line_item_product_id" on "deal_line_item" ("product_id");
create unique index "ux_deal_line_item_deal_id_line_number" on "deal_line_item" ("deal_id", (coalesce("line_number"::text, ''))) where not "is_deleted";
create index "ix_deal_line_item_modstamp" on "deal_line_item" ("system_modstamp");
create index "ix_deal_stage_history_created" on "deal_stage_history" ("created_date");
alter table "activity" add constraint "fk_activity_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "activity" add constraint "fk_activity_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "activity" add constraint "fk_activity_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "activity" add constraint "fk_activity_mailbox_connection_id" foreign key ("mailbox_connection_id") references "mailbox_connection" ("id");
create index "ix_activity_mailbox_connection_id" on "activity" ("mailbox_connection_id");
create unique index "ux_activity_import_key" on "activity" ("import_key") where not "is_deleted";
create index "ix_activity_modstamp" on "activity" ("system_modstamp");
alter table "activity_link" add constraint "fk_activity_link_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "activity_link" add constraint "fk_activity_link_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "activity_link" add constraint "fk_activity_link_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "activity_link" add constraint "fk_activity_link_activity_id" foreign key ("activity_id") references "activity" ("id");
create index "ix_activity_link_activity_id" on "activity_link" ("activity_id");
create unique index "ux_activity_link_activity_id_target_type_target_id" on "activity_link" ("activity_id", "target_type", "target_id") where not "is_deleted";
create index "ix_activity_link_modstamp" on "activity_link" ("system_modstamp");
alter table "quote" add constraint "fk_quote_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "quote" add constraint "fk_quote_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "quote" add constraint "fk_quote_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "quote" add constraint "fk_quote_deal_id" foreign key ("deal_id") references "deal" ("id");
create index "ix_quote_deal_id" on "quote" ("deal_id");
create index "ix_quote_modstamp" on "quote" ("system_modstamp");
alter table "quote_line_item" add constraint "fk_quote_line_item_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "quote_line_item" add constraint "fk_quote_line_item_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "quote_line_item" add constraint "fk_quote_line_item_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "quote_line_item" add constraint "fk_quote_line_item_quote_id" foreign key ("quote_id") references "quote" ("id");
create index "ix_quote_line_item_quote_id" on "quote_line_item" ("quote_id");
alter table "quote_line_item" add constraint "fk_quote_line_item_product_id" foreign key ("product_id") references "product" ("id");
create index "ix_quote_line_item_product_id" on "quote_line_item" ("product_id");
create unique index "ux_quote_line_item_quote_id_line_number" on "quote_line_item" ("quote_id", (coalesce("line_number"::text, ''))) where not "is_deleted";
create index "ix_quote_line_item_modstamp" on "quote_line_item" ("system_modstamp");
alter table "saved_view" add constraint "fk_saved_view_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "saved_view" add constraint "fk_saved_view_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "saved_view" add constraint "fk_saved_view_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
create index "ix_saved_view_modstamp" on "saved_view" ("system_modstamp");
alter table "account" add column "domain" text;
alter table "account" add column "import_key" text;
alter table "account" add column "merged_into_id" text;
alter table "account" add constraint "fk_account_merged_into_id" foreign key ("merged_into_id") references "account" ("id");
create index "ix_account_merged_into_id" on "account" ("merged_into_id");
alter table "contact" add column "lifecycle_stage" text;
alter table "contact" add column "source" text;
alter table "contact" add column "time_zone" text;
alter table "contact" add column "linked_in_url" text;
alter table "contact" add column "import_key" text;
alter table "contact" add column "merged_into_id" text;
alter table "contact" add constraint "fk_contact_merged_into_id" foreign key ("merged_into_id") references "contact" ("id");
create index "ix_contact_merged_into_id" on "contact" ("merged_into_id");
alter table "contact" alter column "account_id" drop not null;
`;
