/** Generated from the object registry by scripts/gen-ddl.ts, then frozen. */
export const sql0001 = `
create table "account" (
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
  "type" text,
  "status" text,
  "industry" text,
  "website" text,
  "phone" text,
  "billing_street" text,
  "billing_city" text,
  "billing_state" text,
  "billing_postal_code" text,
  "billing_country" text,
  "parent_id" text,
  "referred_by_contact_id" text,
  "description" text
);
create table "contact" (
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
  "first_name" text,
  "last_name" text not null,
  "title" text,
  "department" text,
  "email" text,
  "phone" text,
  "mobile_phone" text,
  "preferred_contact_method" text,
  "description" text
);
create table "app_user" (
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
  "first_name" text,
  "last_name" text,
  "title" text,
  "email" text not null,
  "user_type" text,
  "is_active" boolean,
  "time_zone" text,
  "clerk_user_id" text,
  "default_time_category_id" text
);
create table "contract" (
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
  "contract_number" text,
  "account_id" text not null,
  "status" text,
  "billing_model" text,
  "start_date" date not null,
  "end_date" date,
  "contract_term" integer,
  "signed_date" date,
  "customer_signed_by_id" text,
  "document_url" text,
  "description" text,
  "originating_deal_id" text,
  "is_internal" boolean
);
create sequence "seq_contract" start 1;
create table "contract_line_item" (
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
  "contract_id" text not null,
  "project_id" text,
  "line_number" integer,
  "unit" text not null,
  "quantity" bigint not null,
  "unit_price" bigint not null,
  "total_price" bigint,
  "start_date" date,
  "end_date" date,
  "revenue_schedule" text not null,
  "quantity_delivered" bigint
);
create table "project" (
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
  "project_number" text,
  "contract_id" text not null,
  "account_id" text,
  "status" text,
  "project_manager_id" text,
  "sold_by_id" text,
  "planned_start_date" date,
  "planned_end_date" date,
  "actual_start_date" date,
  "actual_end_date" date,
  "term" integer,
  "initial_amount" bigint,
  "budgeted_minutes" bigint,
  "budgeted_cost" bigint,
  "allowed_time_category_ids" jsonb,
  "description" text,
  "originating_deal_id" text
);
create sequence "seq_project" start 1;
create table "project_team_member" (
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
  "project_id" text not null,
  "user_id" text not null,
  "project_role" text,
  "start_date" date,
  "end_date" date,
  "allocation_percent" integer
);
create table "project_task" (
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
  "task_number" text,
  "project_id" text not null,
  "parent_task_id" text,
  "description" text,
  "status" text,
  "status_group" text,
  "assignee_id" text,
  "priority" text,
  "start_date" date,
  "due_date" date,
  "completed_date" date,
  "estimated_minutes" bigint,
  "rank" text,
  "external_source" text,
  "external_id" text
);
create sequence "seq_project_task" start 1;
create table "time_entry" (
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
  "entry_number" text,
  "user_id" text not null,
  "project_id" text not null,
  "project_task_id" text,
  "contract_line_item_id" text,
  "work_date" date not null,
  "duration_minutes" bigint not null,
  "started_at" timestamptz,
  "ended_at" timestamptz,
  "time_category_id" text,
  "is_billable" boolean,
  "description" text,
  "cost_rate_snapshot" bigint,
  "cost_amount" bigint,
  "status" text,
  "approved_by_id" text,
  "approved_date" timestamptz,
  "financial_period_id" text,
  "project_cost_id" text,
  "is_prior_period_adjustment" boolean,
  "source" text
);
create sequence "seq_time_entry" start 1;
create table "time_category" (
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
  "is_billable_default" boolean,
  "color" text,
  "sort_order" integer,
  "is_active" boolean
);
create table "cost_rate" (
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
  "project_id" text,
  "hourly_cost" bigint not null,
  "effective_start_date" date not null,
  "effective_end_date" date,
  "notes" text
);
create table "project_expense" (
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
  "project_id" text not null,
  "user_id" text not null,
  "expense_date" date not null,
  "amount" bigint not null,
  "category" text,
  "vendor" text,
  "description" text,
  "is_billable" boolean,
  "receipt_url" text,
  "status" text,
  "financial_period_id" text,
  "project_cost_id" text
);
create table "financial_period" (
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
  "start_date" date not null,
  "end_date" date not null,
  "status" text,
  "version" integer,
  "closed_date" timestamptz,
  "closed_by_id" text,
  "reopened_date" timestamptz,
  "reopened_by_id" text,
  "reopen_reason" text,
  "total_revenue" bigint,
  "total_cost" bigint,
  "margin" bigint,
  "checksum" text
);
create table "project_revenue" (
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
  "project_id" text not null,
  "contract_line_item_id" text,
  "financial_period_id" text,
  "revenue_date" date not null,
  "amount" bigint not null,
  "quantity" bigint,
  "status" text,
  "source" text,
  "description" text
);
create table "project_cost" (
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
  "project_id" text not null,
  "financial_period_id" text not null,
  "period_version" integer not null,
  "cost_type" text not null,
  "user_id" text,
  "expense_category" text,
  "minutes" bigint,
  "amount" bigint not null
);
create table "project_financials" (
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
  "project_id" text not null,
  "financial_period_id" text not null,
  "period_version" integer not null,
  "is_current" boolean,
  "revenue" bigint not null,
  "labor_cost" bigint not null,
  "expense_cost" bigint not null,
  "total_cost" bigint not null,
  "margin" bigint not null,
  "minutes" bigint,
  "billable_minutes" bigint,
  "snapshot_date" timestamptz
);
create table "board" (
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
  "description" text,
  "is_default" boolean,
  "is_archived" boolean,
  "rules" jsonb
);
create table "board_column" (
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
  "board_id" text not null,
  "sort_order" integer,
  "wip_limit" integer,
  "is_done_column" boolean
);
create table "card" (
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
  "card_number" text,
  "board_id" text not null,
  "column_id" text not null,
  "description" text,
  "rank" text,
  "assignee_id" text,
  "due_date" date,
  "priority" text,
  "labels" jsonb,
  "checklist" jsonb,
  "completed_date" timestamptz,
  "is_archived" boolean,
  "source" text
);
create sequence "seq_card" start 1;
create table "card_comment" (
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
  "card_id" text not null,
  "body" text not null
);
create table "card_link" (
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
  "card_id" text not null,
  "target_type" text not null,
  "target_id" text,
  "url" text,
  "title" text
);
create table "external_connection" (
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
  "external_account_id" text,
  "external_account_name" text,
  "status" text,
  "token_ciphertext" text,
  "token_expires_at" timestamptz,
  "connected_by_id" text,
  "last_sync_date" timestamptz
);
create table "project_external_link" (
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
  "project_id" text not null,
  "connection_id" text not null,
  "external_project_id" text not null,
  "external_project_name" text,
  "external_url" text,
  "sync_mode" text,
  "included_list_ids" jsonb,
  "include_card_tables" boolean,
  "webhook_id" text,
  "status" text,
  "last_sync_date" timestamptz
);
create table "external_item" (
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
  "project_external_link_id" text not null,
  "project_id" text not null,
  "item_type" text not null,
  "external_source" text not null,
  "external_id" text not null,
  "group_name" text,
  "notes" text,
  "assignee_names" text,
  "assignee_user_id" text,
  "due_date" date,
  "is_completed" boolean,
  "completed_date" timestamptz,
  "external_url" text,
  "external_updated_at" timestamptz,
  "status" text,
  "adopted_task_id" text
);
create table "sync_run" (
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
  "project_external_link_id" text,
  "trigger" text,
  "started_at" timestamptz,
  "finished_at" timestamptz,
  "created_count" integer,
  "updated_count" integer,
  "removed_count" integer,
  "error_count" integer,
  "error_detail" text
);
create table "permission_grant" (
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
  "permission" text not null,
  "scope" text,
  "granted_by_id" text,
  "granted_date" timestamptz
);
create table "audit_event" (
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
  "actor_user_id" text,
  "channel" text,
  "client_name" text,
  "action" text,
  "object_type" text,
  "record_id" text,
  "record_name" text,
  "before" jsonb,
  "after" jsonb,
  "event_date" timestamptz,
  "request_id" text
);
create table "picklist_value" (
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
  "field_name" text not null,
  "sort_order" integer,
  "is_active" boolean,
  "is_default" boolean,
  "status_group" text,
  "project_id" text,
  "color" text
);
create table "setting" (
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
  "value" jsonb
);
create table "idempotency_key" (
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
  "tool" text not null,
  "args_hash" text,
  "result" jsonb,
  "expires_at" timestamptz
);
create table "confirmation_token" (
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
  "tool" text not null,
  "args_hash" text not null,
  "summary_hash" text not null,
  "expires_at" timestamptz not null,
  "used_at" timestamptz
);
create table "running_timer" (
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
  "project_id" text not null,
  "project_task_id" text,
  "time_category_id" text,
  "description" text,
  "started_at" timestamptz not null
);
alter table "account" add constraint "fk_account_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "account" add constraint "fk_account_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "account" add constraint "fk_account_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "account" add constraint "fk_account_parent_id" foreign key ("parent_id") references "account" ("id");
create index "ix_account_parent_id" on "account" ("parent_id");
alter table "account" add constraint "fk_account_referred_by_contact_id" foreign key ("referred_by_contact_id") references "contact" ("id");
create index "ix_account_referred_by_contact_id" on "account" ("referred_by_contact_id");
create unique index "ux_account_name" on "account" ("name") where not "is_deleted";
create index "ix_account_modstamp" on "account" ("system_modstamp");
alter table "contact" add constraint "fk_contact_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "contact" add constraint "fk_contact_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "contact" add constraint "fk_contact_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "contact" add constraint "fk_contact_account_id" foreign key ("account_id") references "account" ("id");
create index "ix_contact_account_id" on "contact" ("account_id");
create index "ix_contact_modstamp" on "contact" ("system_modstamp");
alter table "app_user" add constraint "fk_app_user_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "app_user" add constraint "fk_app_user_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "app_user" add constraint "fk_app_user_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "app_user" add constraint "fk_app_user_default_time_category_id" foreign key ("default_time_category_id") references "time_category" ("id");
create index "ix_app_user_default_time_category_id" on "app_user" ("default_time_category_id");
create unique index "ux_app_user_email" on "app_user" ("email") where not "is_deleted";
create unique index "ux_app_user_clerk_user_id" on "app_user" ("clerk_user_id") where not "is_deleted";
create index "ix_app_user_modstamp" on "app_user" ("system_modstamp");
alter table "contract" add constraint "fk_contract_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "contract" add constraint "fk_contract_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "contract" add constraint "fk_contract_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "contract" add constraint "fk_contract_account_id" foreign key ("account_id") references "account" ("id");
create index "ix_contract_account_id" on "contract" ("account_id");
alter table "contract" add constraint "fk_contract_customer_signed_by_id" foreign key ("customer_signed_by_id") references "contact" ("id");
create index "ix_contract_customer_signed_by_id" on "contract" ("customer_signed_by_id");
create index "ix_contract_modstamp" on "contract" ("system_modstamp");
alter table "contract_line_item" add constraint "fk_contract_line_item_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "contract_line_item" add constraint "fk_contract_line_item_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "contract_line_item" add constraint "fk_contract_line_item_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "contract_line_item" add constraint "fk_contract_line_item_contract_id" foreign key ("contract_id") references "contract" ("id");
create index "ix_contract_line_item_contract_id" on "contract_line_item" ("contract_id");
alter table "contract_line_item" add constraint "fk_contract_line_item_project_id" foreign key ("project_id") references "project" ("id");
create index "ix_contract_line_item_project_id" on "contract_line_item" ("project_id");
create unique index "ux_contract_line_item_contract_id_line_number" on "contract_line_item" ("contract_id", (coalesce("line_number"::text, ''))) where not "is_deleted";
create index "ix_contract_line_item_modstamp" on "contract_line_item" ("system_modstamp");
alter table "project" add constraint "fk_project_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "project" add constraint "fk_project_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "project" add constraint "fk_project_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "project" add constraint "fk_project_contract_id" foreign key ("contract_id") references "contract" ("id");
create index "ix_project_contract_id" on "project" ("contract_id");
alter table "project" add constraint "fk_project_account_id" foreign key ("account_id") references "account" ("id");
create index "ix_project_account_id" on "project" ("account_id");
alter table "project" add constraint "fk_project_project_manager_id" foreign key ("project_manager_id") references "app_user" ("id");
create index "ix_project_project_manager_id" on "project" ("project_manager_id");
alter table "project" add constraint "fk_project_sold_by_id" foreign key ("sold_by_id") references "app_user" ("id");
create index "ix_project_sold_by_id" on "project" ("sold_by_id");
create unique index "ux_project_contract_id" on "project" ("contract_id") where not "is_deleted";
create index "ix_project_modstamp" on "project" ("system_modstamp");
alter table "project_team_member" add constraint "fk_project_team_member_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "project_team_member" add constraint "fk_project_team_member_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "project_team_member" add constraint "fk_project_team_member_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "project_team_member" add constraint "fk_project_team_member_project_id" foreign key ("project_id") references "project" ("id");
create index "ix_project_team_member_project_id" on "project_team_member" ("project_id");
alter table "project_team_member" add constraint "fk_project_team_member_user_id" foreign key ("user_id") references "app_user" ("id");
create index "ix_project_team_member_user_id" on "project_team_member" ("user_id");
create index "ix_project_team_member_modstamp" on "project_team_member" ("system_modstamp");
alter table "project_task" add constraint "fk_project_task_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "project_task" add constraint "fk_project_task_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "project_task" add constraint "fk_project_task_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "project_task" add constraint "fk_project_task_project_id" foreign key ("project_id") references "project" ("id");
create index "ix_project_task_project_id" on "project_task" ("project_id");
alter table "project_task" add constraint "fk_project_task_parent_task_id" foreign key ("parent_task_id") references "project_task" ("id");
create index "ix_project_task_parent_task_id" on "project_task" ("parent_task_id");
alter table "project_task" add constraint "fk_project_task_assignee_id" foreign key ("assignee_id") references "app_user" ("id");
create index "ix_project_task_assignee_id" on "project_task" ("assignee_id");
create index "ix_project_task_modstamp" on "project_task" ("system_modstamp");
alter table "time_entry" add constraint "fk_time_entry_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "time_entry" add constraint "fk_time_entry_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "time_entry" add constraint "fk_time_entry_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "time_entry" add constraint "fk_time_entry_user_id" foreign key ("user_id") references "app_user" ("id");
create index "ix_time_entry_user_id" on "time_entry" ("user_id");
alter table "time_entry" add constraint "fk_time_entry_project_id" foreign key ("project_id") references "project" ("id");
create index "ix_time_entry_project_id" on "time_entry" ("project_id");
alter table "time_entry" add constraint "fk_time_entry_project_task_id" foreign key ("project_task_id") references "project_task" ("id");
create index "ix_time_entry_project_task_id" on "time_entry" ("project_task_id");
alter table "time_entry" add constraint "fk_time_entry_contract_line_item_id" foreign key ("contract_line_item_id") references "contract_line_item" ("id");
create index "ix_time_entry_contract_line_item_id" on "time_entry" ("contract_line_item_id");
alter table "time_entry" add constraint "fk_time_entry_time_category_id" foreign key ("time_category_id") references "time_category" ("id");
create index "ix_time_entry_time_category_id" on "time_entry" ("time_category_id");
alter table "time_entry" add constraint "fk_time_entry_approved_by_id" foreign key ("approved_by_id") references "app_user" ("id");
create index "ix_time_entry_approved_by_id" on "time_entry" ("approved_by_id");
alter table "time_entry" add constraint "fk_time_entry_financial_period_id" foreign key ("financial_period_id") references "financial_period" ("id");
create index "ix_time_entry_financial_period_id" on "time_entry" ("financial_period_id");
alter table "time_entry" add constraint "fk_time_entry_project_cost_id" foreign key ("project_cost_id") references "project_cost" ("id");
create index "ix_time_entry_project_cost_id" on "time_entry" ("project_cost_id");
create index "ix_time_entry_modstamp" on "time_entry" ("system_modstamp");
alter table "time_category" add constraint "fk_time_category_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "time_category" add constraint "fk_time_category_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "time_category" add constraint "fk_time_category_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
create unique index "ux_time_category_name" on "time_category" ("name") where not "is_deleted";
create index "ix_time_category_modstamp" on "time_category" ("system_modstamp");
alter table "cost_rate" add constraint "fk_cost_rate_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "cost_rate" add constraint "fk_cost_rate_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "cost_rate" add constraint "fk_cost_rate_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "cost_rate" add constraint "fk_cost_rate_user_id" foreign key ("user_id") references "app_user" ("id");
create index "ix_cost_rate_user_id" on "cost_rate" ("user_id");
alter table "cost_rate" add constraint "fk_cost_rate_project_id" foreign key ("project_id") references "project" ("id");
create index "ix_cost_rate_project_id" on "cost_rate" ("project_id");
create index "ix_cost_rate_modstamp" on "cost_rate" ("system_modstamp");
alter table "project_expense" add constraint "fk_project_expense_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "project_expense" add constraint "fk_project_expense_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "project_expense" add constraint "fk_project_expense_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "project_expense" add constraint "fk_project_expense_project_id" foreign key ("project_id") references "project" ("id");
create index "ix_project_expense_project_id" on "project_expense" ("project_id");
alter table "project_expense" add constraint "fk_project_expense_user_id" foreign key ("user_id") references "app_user" ("id");
create index "ix_project_expense_user_id" on "project_expense" ("user_id");
alter table "project_expense" add constraint "fk_project_expense_financial_period_id" foreign key ("financial_period_id") references "financial_period" ("id");
create index "ix_project_expense_financial_period_id" on "project_expense" ("financial_period_id");
alter table "project_expense" add constraint "fk_project_expense_project_cost_id" foreign key ("project_cost_id") references "project_cost" ("id");
create index "ix_project_expense_project_cost_id" on "project_expense" ("project_cost_id");
create index "ix_project_expense_modstamp" on "project_expense" ("system_modstamp");
alter table "financial_period" add constraint "fk_financial_period_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "financial_period" add constraint "fk_financial_period_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "financial_period" add constraint "fk_financial_period_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "financial_period" add constraint "fk_financial_period_closed_by_id" foreign key ("closed_by_id") references "app_user" ("id");
create index "ix_financial_period_closed_by_id" on "financial_period" ("closed_by_id");
alter table "financial_period" add constraint "fk_financial_period_reopened_by_id" foreign key ("reopened_by_id") references "app_user" ("id");
create index "ix_financial_period_reopened_by_id" on "financial_period" ("reopened_by_id");
create unique index "ux_financial_period_name" on "financial_period" ("name") where not "is_deleted";
create index "ix_financial_period_modstamp" on "financial_period" ("system_modstamp");
alter table "project_revenue" add constraint "fk_project_revenue_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "project_revenue" add constraint "fk_project_revenue_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "project_revenue" add constraint "fk_project_revenue_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "project_revenue" add constraint "fk_project_revenue_project_id" foreign key ("project_id") references "project" ("id");
create index "ix_project_revenue_project_id" on "project_revenue" ("project_id");
alter table "project_revenue" add constraint "fk_project_revenue_contract_line_item_id" foreign key ("contract_line_item_id") references "contract_line_item" ("id");
create index "ix_project_revenue_contract_line_item_id" on "project_revenue" ("contract_line_item_id");
alter table "project_revenue" add constraint "fk_project_revenue_financial_period_id" foreign key ("financial_period_id") references "financial_period" ("id");
create index "ix_project_revenue_financial_period_id" on "project_revenue" ("financial_period_id");
create index "ix_project_revenue_modstamp" on "project_revenue" ("system_modstamp");
alter table "project_cost" add constraint "fk_project_cost_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "project_cost" add constraint "fk_project_cost_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "project_cost" add constraint "fk_project_cost_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "project_cost" add constraint "fk_project_cost_project_id" foreign key ("project_id") references "project" ("id");
create index "ix_project_cost_project_id" on "project_cost" ("project_id");
alter table "project_cost" add constraint "fk_project_cost_financial_period_id" foreign key ("financial_period_id") references "financial_period" ("id");
create index "ix_project_cost_financial_period_id" on "project_cost" ("financial_period_id");
alter table "project_cost" add constraint "fk_project_cost_user_id" foreign key ("user_id") references "app_user" ("id");
create index "ix_project_cost_user_id" on "project_cost" ("user_id");
create index "ix_project_cost_modstamp" on "project_cost" ("system_modstamp");
alter table "project_financials" add constraint "fk_project_financials_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "project_financials" add constraint "fk_project_financials_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "project_financials" add constraint "fk_project_financials_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "project_financials" add constraint "fk_project_financials_project_id" foreign key ("project_id") references "project" ("id");
create index "ix_project_financials_project_id" on "project_financials" ("project_id");
alter table "project_financials" add constraint "fk_project_financials_financial_period_id" foreign key ("financial_period_id") references "financial_period" ("id");
create index "ix_project_financials_financial_period_id" on "project_financials" ("financial_period_id");
create unique index "ux_project_financials_project_id_financial_period_id_period_version" on "project_financials" ("project_id", "financial_period_id", "period_version") where not "is_deleted";
create index "ix_project_financials_modstamp" on "project_financials" ("system_modstamp");
alter table "board" add constraint "fk_board_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "board" add constraint "fk_board_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "board" add constraint "fk_board_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
create index "ix_board_modstamp" on "board" ("system_modstamp");
alter table "board_column" add constraint "fk_board_column_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "board_column" add constraint "fk_board_column_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "board_column" add constraint "fk_board_column_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "board_column" add constraint "fk_board_column_board_id" foreign key ("board_id") references "board" ("id");
create index "ix_board_column_board_id" on "board_column" ("board_id");
create index "ix_board_column_modstamp" on "board_column" ("system_modstamp");
alter table "card" add constraint "fk_card_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "card" add constraint "fk_card_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "card" add constraint "fk_card_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "card" add constraint "fk_card_board_id" foreign key ("board_id") references "board" ("id");
create index "ix_card_board_id" on "card" ("board_id");
alter table "card" add constraint "fk_card_column_id" foreign key ("column_id") references "board_column" ("id");
create index "ix_card_column_id" on "card" ("column_id");
alter table "card" add constraint "fk_card_assignee_id" foreign key ("assignee_id") references "app_user" ("id");
create index "ix_card_assignee_id" on "card" ("assignee_id");
create index "ix_card_modstamp" on "card" ("system_modstamp");
alter table "card_comment" add constraint "fk_card_comment_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "card_comment" add constraint "fk_card_comment_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "card_comment" add constraint "fk_card_comment_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "card_comment" add constraint "fk_card_comment_card_id" foreign key ("card_id") references "card" ("id");
create index "ix_card_comment_card_id" on "card_comment" ("card_id");
create index "ix_card_comment_modstamp" on "card_comment" ("system_modstamp");
alter table "card_link" add constraint "fk_card_link_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "card_link" add constraint "fk_card_link_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "card_link" add constraint "fk_card_link_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "card_link" add constraint "fk_card_link_card_id" foreign key ("card_id") references "card" ("id");
create index "ix_card_link_card_id" on "card_link" ("card_id");
create unique index "ux_card_link_card_id_target_type_target_id" on "card_link" ("card_id", "target_type", (coalesce("target_id"::text, ''))) where not "is_deleted";
create index "ix_card_link_modstamp" on "card_link" ("system_modstamp");
alter table "external_connection" add constraint "fk_external_connection_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "external_connection" add constraint "fk_external_connection_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "external_connection" add constraint "fk_external_connection_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "external_connection" add constraint "fk_external_connection_connected_by_id" foreign key ("connected_by_id") references "app_user" ("id");
create index "ix_external_connection_connected_by_id" on "external_connection" ("connected_by_id");
create index "ix_external_connection_modstamp" on "external_connection" ("system_modstamp");
alter table "project_external_link" add constraint "fk_project_external_link_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "project_external_link" add constraint "fk_project_external_link_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "project_external_link" add constraint "fk_project_external_link_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "project_external_link" add constraint "fk_project_external_link_project_id" foreign key ("project_id") references "project" ("id");
create index "ix_project_external_link_project_id" on "project_external_link" ("project_id");
alter table "project_external_link" add constraint "fk_project_external_link_connection_id" foreign key ("connection_id") references "external_connection" ("id");
create index "ix_project_external_link_connection_id" on "project_external_link" ("connection_id");
create index "ix_project_external_link_modstamp" on "project_external_link" ("system_modstamp");
alter table "external_item" add constraint "fk_external_item_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "external_item" add constraint "fk_external_item_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "external_item" add constraint "fk_external_item_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "external_item" add constraint "fk_external_item_project_external_link_id" foreign key ("project_external_link_id") references "project_external_link" ("id");
create index "ix_external_item_project_external_link_id" on "external_item" ("project_external_link_id");
alter table "external_item" add constraint "fk_external_item_project_id" foreign key ("project_id") references "project" ("id");
create index "ix_external_item_project_id" on "external_item" ("project_id");
alter table "external_item" add constraint "fk_external_item_assignee_user_id" foreign key ("assignee_user_id") references "app_user" ("id");
create index "ix_external_item_assignee_user_id" on "external_item" ("assignee_user_id");
alter table "external_item" add constraint "fk_external_item_adopted_task_id" foreign key ("adopted_task_id") references "project_task" ("id");
create index "ix_external_item_adopted_task_id" on "external_item" ("adopted_task_id");
create unique index "ux_external_item_external_source_external_id" on "external_item" ("external_source", "external_id") where not "is_deleted";
create index "ix_external_item_modstamp" on "external_item" ("system_modstamp");
alter table "sync_run" add constraint "fk_sync_run_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "sync_run" add constraint "fk_sync_run_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "sync_run" add constraint "fk_sync_run_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "sync_run" add constraint "fk_sync_run_project_external_link_id" foreign key ("project_external_link_id") references "project_external_link" ("id");
create index "ix_sync_run_project_external_link_id" on "sync_run" ("project_external_link_id");
create index "ix_sync_run_modstamp" on "sync_run" ("system_modstamp");
alter table "permission_grant" add constraint "fk_permission_grant_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "permission_grant" add constraint "fk_permission_grant_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "permission_grant" add constraint "fk_permission_grant_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "permission_grant" add constraint "fk_permission_grant_user_id" foreign key ("user_id") references "app_user" ("id");
create index "ix_permission_grant_user_id" on "permission_grant" ("user_id");
alter table "permission_grant" add constraint "fk_permission_grant_granted_by_id" foreign key ("granted_by_id") references "app_user" ("id");
create index "ix_permission_grant_granted_by_id" on "permission_grant" ("granted_by_id");
create unique index "ux_permission_grant_user_id_permission" on "permission_grant" ("user_id", "permission") where not "is_deleted";
create index "ix_permission_grant_modstamp" on "permission_grant" ("system_modstamp");
alter table "audit_event" add constraint "fk_audit_event_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "audit_event" add constraint "fk_audit_event_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "audit_event" add constraint "fk_audit_event_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "audit_event" add constraint "fk_audit_event_actor_user_id" foreign key ("actor_user_id") references "app_user" ("id");
create index "ix_audit_event_actor_user_id" on "audit_event" ("actor_user_id");
create index "ix_audit_event_modstamp" on "audit_event" ("system_modstamp");
alter table "picklist_value" add constraint "fk_picklist_value_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "picklist_value" add constraint "fk_picklist_value_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "picklist_value" add constraint "fk_picklist_value_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "picklist_value" add constraint "fk_picklist_value_project_id" foreign key ("project_id") references "project" ("id");
create index "ix_picklist_value_project_id" on "picklist_value" ("project_id");
create unique index "ux_picklist_value_object_name_field_name_project_id_name" on "picklist_value" ("object_name", "field_name", (coalesce("project_id"::text, '')), (coalesce("name"::text, ''))) where not "is_deleted";
create index "ix_picklist_value_modstamp" on "picklist_value" ("system_modstamp");
alter table "setting" add constraint "fk_setting_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "setting" add constraint "fk_setting_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "setting" add constraint "fk_setting_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
create unique index "ux_setting_name" on "setting" ("name") where not "is_deleted";
create index "ix_setting_modstamp" on "setting" ("system_modstamp");
alter table "idempotency_key" add constraint "fk_idempotency_key_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "idempotency_key" add constraint "fk_idempotency_key_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "idempotency_key" add constraint "fk_idempotency_key_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "idempotency_key" add constraint "fk_idempotency_key_user_id" foreign key ("user_id") references "app_user" ("id");
create index "ix_idempotency_key_user_id" on "idempotency_key" ("user_id");
create unique index "ux_idempotency_key_user_id_tool_name" on "idempotency_key" ("user_id", "tool", (coalesce("name"::text, ''))) where not "is_deleted";
create index "ix_idempotency_key_modstamp" on "idempotency_key" ("system_modstamp");
alter table "confirmation_token" add constraint "fk_confirmation_token_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "confirmation_token" add constraint "fk_confirmation_token_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "confirmation_token" add constraint "fk_confirmation_token_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "confirmation_token" add constraint "fk_confirmation_token_user_id" foreign key ("user_id") references "app_user" ("id");
create index "ix_confirmation_token_user_id" on "confirmation_token" ("user_id");
create index "ix_confirmation_token_modstamp" on "confirmation_token" ("system_modstamp");
alter table "running_timer" add constraint "fk_running_timer_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "running_timer" add constraint "fk_running_timer_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "running_timer" add constraint "fk_running_timer_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "running_timer" add constraint "fk_running_timer_user_id" foreign key ("user_id") references "app_user" ("id");
create index "ix_running_timer_user_id" on "running_timer" ("user_id");
alter table "running_timer" add constraint "fk_running_timer_project_id" foreign key ("project_id") references "project" ("id");
create index "ix_running_timer_project_id" on "running_timer" ("project_id");
alter table "running_timer" add constraint "fk_running_timer_project_task_id" foreign key ("project_task_id") references "project_task" ("id");
create index "ix_running_timer_project_task_id" on "running_timer" ("project_task_id");
alter table "running_timer" add constraint "fk_running_timer_time_category_id" foreign key ("time_category_id") references "time_category" ("id");
create index "ix_running_timer_time_category_id" on "running_timer" ("time_category_id");
create unique index "ux_running_timer_user_id" on "running_timer" ("user_id") where not "is_deleted";
create index "ix_running_timer_modstamp" on "running_timer" ("system_modstamp");
`;
