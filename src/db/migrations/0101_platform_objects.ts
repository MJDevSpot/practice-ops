/** Generated from the object registry by scripts/gen-migration.ts, then frozen. */
export const sql0101PlatformObjects = `
create table "job" (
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
  "payload" jsonb,
  "run_at" timestamptz not null,
  "attempts" integer,
  "max_attempts" integer,
  "status" text,
  "locked_until" timestamptz,
  "last_error" text,
  "dedupe_key" text,
  "actor_user_id" text,
  "started_at" timestamptz,
  "finished_at" timestamptz
);
create table "custom_field" (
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
  "api_name" text not null,
  "label" text not null,
  "kind" text not null,
  "options" jsonb,
  "help_text" text,
  "sort_order" integer,
  "is_active" boolean
);
create table "api_key" (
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
  "prefix" text not null,
  "secret_hash" text not null,
  "expires_at" timestamptz,
  "revoked_at" timestamptz,
  "revoked_by_id" text,
  "last_used_at" timestamptz
);
create table "webhook_endpoint" (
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
  "url" text not null,
  "secret_ciphertext" text,
  "events" jsonb not null,
  "is_active" boolean,
  "owner_user_id" text not null,
  "description" text
);
create table "webhook_delivery" (
  "id" text primary key,
  "created_date" timestamptz not null,
  "webhook_endpoint_id" text not null,
  "event" text not null,
  "object_type" text,
  "record_id" text,
  "job_id" text,
  "attempt" integer not null,
  "outcome" text not null,
  "status_code" integer,
  "duration_ms" integer,
  "error" text
);
create table "comment" (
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
  "target_type" text not null,
  "target_id" text not null,
  "body" text not null,
  "mentions" jsonb
);
create table "attachment" (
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
  "target_type" text not null,
  "target_id" text not null,
  "file_name" text not null,
  "content_type" text not null,
  "size_bytes" integer not null,
  "storage_key" text not null,
  "sha256" text
);
create table "notification" (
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
  "kind" text not null,
  "title" text not null,
  "body" text,
  "target_type" text,
  "target_id" text,
  "read_at" timestamptz
);
alter table "job" add constraint "fk_job_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "job" add constraint "fk_job_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "job" add constraint "fk_job_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "job" add constraint "fk_job_actor_user_id" foreign key ("actor_user_id") references "app_user" ("id");
create index "ix_job_actor_user_id" on "job" ("actor_user_id");
create unique index "ux_job_dedupe_key" on "job" ("dedupe_key") where not "is_deleted";
create index "ix_job_modstamp" on "job" ("system_modstamp");
alter table "custom_field" add constraint "fk_custom_field_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "custom_field" add constraint "fk_custom_field_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "custom_field" add constraint "fk_custom_field_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
create unique index "ux_custom_field_object_name_api_name" on "custom_field" ("object_name", "api_name") where not "is_deleted";
create index "ix_custom_field_modstamp" on "custom_field" ("system_modstamp");
alter table "api_key" add constraint "fk_api_key_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "api_key" add constraint "fk_api_key_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "api_key" add constraint "fk_api_key_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "api_key" add constraint "fk_api_key_user_id" foreign key ("user_id") references "app_user" ("id");
create index "ix_api_key_user_id" on "api_key" ("user_id");
alter table "api_key" add constraint "fk_api_key_revoked_by_id" foreign key ("revoked_by_id") references "app_user" ("id");
create index "ix_api_key_revoked_by_id" on "api_key" ("revoked_by_id");
create unique index "ux_api_key_prefix" on "api_key" ("prefix") where not "is_deleted";
create index "ix_api_key_modstamp" on "api_key" ("system_modstamp");
alter table "webhook_endpoint" add constraint "fk_webhook_endpoint_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "webhook_endpoint" add constraint "fk_webhook_endpoint_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "webhook_endpoint" add constraint "fk_webhook_endpoint_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "webhook_endpoint" add constraint "fk_webhook_endpoint_owner_user_id" foreign key ("owner_user_id") references "app_user" ("id");
create index "ix_webhook_endpoint_owner_user_id" on "webhook_endpoint" ("owner_user_id");
create index "ix_webhook_endpoint_modstamp" on "webhook_endpoint" ("system_modstamp");
alter table "webhook_delivery" add constraint "fk_webhook_delivery_webhook_endpoint_id" foreign key ("webhook_endpoint_id") references "webhook_endpoint" ("id");
create index "ix_webhook_delivery_webhook_endpoint_id" on "webhook_delivery" ("webhook_endpoint_id");
create index "ix_webhook_delivery_created" on "webhook_delivery" ("created_date");
alter table "comment" add constraint "fk_comment_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "comment" add constraint "fk_comment_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "comment" add constraint "fk_comment_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
create index "ix_comment_modstamp" on "comment" ("system_modstamp");
alter table "attachment" add constraint "fk_attachment_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "attachment" add constraint "fk_attachment_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "attachment" add constraint "fk_attachment_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
create index "ix_attachment_modstamp" on "attachment" ("system_modstamp");
alter table "notification" add constraint "fk_notification_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "notification" add constraint "fk_notification_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "notification" add constraint "fk_notification_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "notification" add constraint "fk_notification_user_id" foreign key ("user_id") references "app_user" ("id");
create index "ix_notification_user_id" on "notification" ("user_id");
create index "ix_notification_modstamp" on "notification" ("system_modstamp");
create index "ix_comment_target" on "comment" ("target_id", "created_date");
create index "ix_attachment_target" on "attachment" ("target_id");
create index "ix_notification_user_unread" on "notification" ("user_id", "created_date" desc) where "read_at" is null and not "is_deleted";
alter table "account" add column "custom" jsonb;
alter table "contact" add column "custom" jsonb;
`;
