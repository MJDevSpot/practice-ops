/** Generated from the object registry by scripts/gen-migration.ts, then frozen. */
export const sql0160P6Objects = `
create table "retention_policy" (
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
  "target" text not null,
  "days" integer not null,
  "enabled" boolean,
  "last_run_at" timestamptz,
  "last_removed" integer
);
create table "deletion_request" (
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
  "kind" text not null,
  "contact_id" text,
  "subject_hash" text,
  "status" text,
  "requested_by_id" text,
  "confirmed_by_id" text,
  "confirmed_at" timestamptz,
  "completed_at" timestamptz,
  "counts" jsonb,
  "export_attachment_id" text,
  "expires_at" timestamptz,
  "error" text
);
create table "alert_threshold" (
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
  "metric" text not null,
  "scope" text not null,
  "warn_bps" integer not null,
  "pause_bps" integer not null,
  "min_volume" integer not null,
  "enabled" boolean
);
create table "alert_state" (
  "id" text primary key,
  "created_date" timestamptz not null,
  "key" text not null,
  "level" text not null,
  "fired_at" timestamptz not null,
  "detail" jsonb
);
create table "marketing_rollup_daily" (
  "id" text primary key,
  "created_date" timestamptz not null,
  "rollup_key" text not null,
  "day" date not null,
  "medium" text not null,
  "campaign_id" text,
  "broadcast_id" text,
  "sequence_id" text,
  "automation_id" text,
  "sent" integer,
  "delivered" integer,
  "opened" integer,
  "clicked" integer,
  "bounced" integer,
  "complained" integer,
  "unsubscribed" integer,
  "replied" integer,
  "failed" integer,
  "built_at" timestamptz not null
);
alter table "retention_policy" add constraint "fk_retention_policy_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "retention_policy" add constraint "fk_retention_policy_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "retention_policy" add constraint "fk_retention_policy_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
create unique index "ux_retention_policy_target" on "retention_policy" ("target") where not "is_deleted";
create index "ix_retention_policy_modstamp" on "retention_policy" ("system_modstamp");
alter table "deletion_request" add constraint "fk_deletion_request_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "deletion_request" add constraint "fk_deletion_request_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "deletion_request" add constraint "fk_deletion_request_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "deletion_request" add constraint "fk_deletion_request_contact_id" foreign key ("contact_id") references "contact" ("id");
create index "ix_deletion_request_contact_id" on "deletion_request" ("contact_id");
alter table "deletion_request" add constraint "fk_deletion_request_requested_by_id" foreign key ("requested_by_id") references "app_user" ("id");
create index "ix_deletion_request_requested_by_id" on "deletion_request" ("requested_by_id");
alter table "deletion_request" add constraint "fk_deletion_request_confirmed_by_id" foreign key ("confirmed_by_id") references "app_user" ("id");
create index "ix_deletion_request_confirmed_by_id" on "deletion_request" ("confirmed_by_id");
create index "ix_deletion_request_modstamp" on "deletion_request" ("system_modstamp");
alter table "alert_threshold" add constraint "fk_alert_threshold_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "alert_threshold" add constraint "fk_alert_threshold_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "alert_threshold" add constraint "fk_alert_threshold_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
create unique index "ux_alert_threshold_metric_scope" on "alert_threshold" ("metric", "scope") where not "is_deleted";
create index "ix_alert_threshold_modstamp" on "alert_threshold" ("system_modstamp");
create unique index "ux_alert_state_key" on "alert_state" ("key");
create index "ix_alert_state_created" on "alert_state" ("created_date");
create unique index "ux_marketing_rollup_daily_rollup_key" on "marketing_rollup_daily" ("rollup_key");
create index "ix_marketing_rollup_daily_created" on "marketing_rollup_daily" ("created_date");
`;
