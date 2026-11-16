/** Generated from the object registry by scripts/gen-migration.ts, then frozen. */
export const sql0140P4Objects = `
create table "text_settings" (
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
  "enabled" boolean,
  "sender_number" text,
  "messaging_service_sid" text,
  "brand_status" text,
  "campaign_status" text,
  "brand_registration_id" text,
  "campaign_registration_id" text,
  "status_confirmed_by_id" text,
  "quiet_start_minute" integer,
  "quiet_end_minute" integer,
  "cap_count" integer,
  "cap_days" integer,
  "max_segments" integer,
  "per_minute" integer,
  "brand_prefix" text,
  "opt_out_text" text,
  "opt_out_reminder_days" integer,
  "help_text" text,
  "consent_wording" text,
  "program_description" text,
  "confirmation_text" text,
  "keyword_replies" text,
  "allowed_countries" jsonb,
  "webhook_base_url" text
);
create table "text_template" (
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
  "body" text not null,
  "campaign_id" text,
  "status" text,
  "version" integer,
  "check_results" jsonb,
  "allow_repeat" boolean,
  "approved_by_id" text,
  "approved_at" timestamptz
);
create table "text_consent_event" (
  "id" text primary key,
  "created_date" timestamptz not null,
  "phone" text not null,
  "contact_id" text,
  "action" text not null,
  "source" text not null,
  "wording" text not null,
  "evidence" text,
  "actor_id" text,
  "inbound_text_id" text,
  "confirmation_send_id" text,
  "occurred_at" timestamptz not null
);
create table "number_suppression" (
  "id" text primary key,
  "created_date" timestamptz not null,
  "phone" text not null,
  "reason" text not null,
  "source_event_id" text,
  "error_code" text,
  "note" text,
  "lifted_at" timestamptz,
  "lifted_by_id" text
);
create table "inbound_text" (
  "id" text primary key,
  "created_date" timestamptz not null,
  "from_phone" text not null,
  "to_phone" text not null,
  "contact_id" text,
  "body" text not null,
  "num_media" integer,
  "keyword" text not null,
  "possible_opt_out" boolean,
  "ambiguous" boolean,
  "status" text not null,
  "assigned_to_id" text,
  "provider_message_id" text not null,
  "received_at" timestamptz not null
);
alter table "text_settings" add constraint "fk_text_settings_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "text_settings" add constraint "fk_text_settings_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "text_settings" add constraint "fk_text_settings_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "text_settings" add constraint "fk_text_settings_status_confirmed_by_id" foreign key ("status_confirmed_by_id") references "app_user" ("id");
create index "ix_text_settings_status_confirmed_by_id" on "text_settings" ("status_confirmed_by_id");
create unique index "ux_text_settings_name" on "text_settings" ("name") where not "is_deleted";
create index "ix_text_settings_modstamp" on "text_settings" ("system_modstamp");
alter table "text_template" add constraint "fk_text_template_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "text_template" add constraint "fk_text_template_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "text_template" add constraint "fk_text_template_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "text_template" add constraint "fk_text_template_campaign_id" foreign key ("campaign_id") references "campaign" ("id");
create index "ix_text_template_campaign_id" on "text_template" ("campaign_id");
alter table "text_template" add constraint "fk_text_template_approved_by_id" foreign key ("approved_by_id") references "app_user" ("id");
create index "ix_text_template_approved_by_id" on "text_template" ("approved_by_id");
create index "ix_text_template_modstamp" on "text_template" ("system_modstamp");
alter table "text_consent_event" add constraint "fk_text_consent_event_actor_id" foreign key ("actor_id") references "app_user" ("id");
create index "ix_text_consent_event_actor_id" on "text_consent_event" ("actor_id");
create index "ix_text_consent_event_created" on "text_consent_event" ("created_date");
alter table "number_suppression" add constraint "fk_number_suppression_lifted_by_id" foreign key ("lifted_by_id") references "app_user" ("id");
create index "ix_number_suppression_lifted_by_id" on "number_suppression" ("lifted_by_id");
create index "ix_number_suppression_created" on "number_suppression" ("created_date");
alter table "inbound_text" add constraint "fk_inbound_text_assigned_to_id" foreign key ("assigned_to_id") references "app_user" ("id");
create index "ix_inbound_text_assigned_to_id" on "inbound_text" ("assigned_to_id");
create unique index "ux_inbound_text_provider_message_id" on "inbound_text" ("provider_message_id");
create index "ix_inbound_text_created" on "inbound_text" ("created_date");
alter table "contact" add column "text_number" text;
alter table "contact" add column "phone_issue" text;
alter table "send" add column "medium" text;
alter table "send" add column "to_phone" text;
alter table "send" add column "from_phone" text;
alter table "send" add column "text_template_id" text;
alter table "send" add column "text_version" integer;
alter table "send" add column "text_body" text;
alter table "send" add column "segments" integer;
alter table "send" add column "encoding" text;
alter table "send" add column "short_key" text;
alter table "send" add column "error_code" text;
alter table "send" add column "inbound_text_id" text;
alter table "broadcast" add column "medium" text;
alter table "broadcast" add column "text_template_id" text;
alter table "broadcast" add constraint "fk_broadcast_text_template_id" foreign key ("text_template_id") references "text_template" ("id");
create index "ix_broadcast_text_template_id" on "broadcast" ("text_template_id");
alter table "sequence_step" add column "text_template_id" text;
alter table "sequence_step" add constraint "fk_sequence_step_text_template_id" foreign key ("text_template_id") references "text_template" ("id");
create index "ix_sequence_step_text_template_id" on "sequence_step" ("text_template_id");
`;
