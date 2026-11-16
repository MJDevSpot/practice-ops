/** Generated from the object registry by scripts/gen-migration.ts, then frozen. */
export const sql0150P5Objects = `
create table "ad_account" (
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
  "platform" text not null,
  "external_account_id" text not null,
  "currency" text,
  "time_zone" text,
  "status" text,
  "token_ciphertext" text,
  "token_expires_at" timestamptz,
  "refresh_expires_at" timestamptz,
  "granted_scopes" text,
  "connected_by_id" text,
  "conversions_enabled" boolean,
  "conversions_dry_run" boolean,
  "conversion_map" jsonb,
  "last_import_date" date,
  "last_import_at" timestamptz,
  "last_error" text
);
create table "ad_entity" (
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
  "ad_account_id" text not null,
  "level" text not null,
  "external_id" text not null,
  "parent_external_id" text,
  "external_status" text,
  "campaign_id" text,
  "mapped_by" text
);
create table "lead_gen_form" (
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
  "ad_account_id" text not null,
  "external_form_id" text not null,
  "form_id" text not null,
  "field_map" jsonb,
  "consent_wording" text,
  "campaign_id" text,
  "status" text,
  "cursor" text,
  "last_sync_at" timestamptz
);
create table "attribution_settings" (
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
  "default_model" text,
  "position_weights" jsonb,
  "lookback_days" integer,
  "key_page_prefixes" jsonb,
  "qualified_stage_ids" jsonb
);
create table "report_definition" (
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
  "spec" jsonb not null,
  "visualization" text,
  "shared" boolean,
  "description" text
);
create table "dashboard" (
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
  "tiles" jsonb,
  "shared" boolean,
  "default_range" text
);
create table "ad_spend_daily" (
  "id" text primary key,
  "created_date" timestamptz not null,
  "ad_account_id" text not null,
  "level" text not null,
  "entity_external_id" text not null,
  "campaign_external_id" text not null,
  "date" date not null,
  "currency" text not null,
  "cost" integer not null,
  "impressions" integer,
  "clicks" integer,
  "platform_conversions" integer,
  "imported_at" timestamptz not null
);
create table "touchpoint" (
  "id" text primary key,
  "created_date" timestamptz not null,
  "contact_id" text not null,
  "kind" text not null,
  "channel" text not null,
  "campaign_id" text,
  "ad_entity_id" text,
  "platform" text,
  "utm" jsonb,
  "click_id_type" text,
  "source_type" text not null,
  "source_id" text not null,
  "occurred_at" timestamptz not null,
  "touch_key" text not null
);
create table "attribution_result" (
  "id" text primary key,
  "created_date" timestamptz not null,
  "deal_id" text not null,
  "moment" text not null,
  "model" text not null,
  "touchpoint_id" text,
  "campaign_id" text,
  "channel" text,
  "weight" integer not null,
  "deal_amount" integer,
  "computed_at" timestamptz not null
);
create table "conversion_upload" (
  "id" text primary key,
  "created_date" timestamptz not null,
  "ad_account_id" text not null,
  "platform" text not null,
  "deal_id" text not null,
  "contact_id" text not null,
  "event" text not null,
  "conversion_action" text not null,
  "click_id_type" text,
  "value" integer,
  "currency" text,
  "occurred_at" timestamptz not null,
  "status" text not null,
  "skip_reason" text,
  "payload_preview" jsonb,
  "response_code" integer,
  "error" text,
  "attempts" integer,
  "sent_at" timestamptz,
  "upload_key" text not null
);
alter table "ad_account" add constraint "fk_ad_account_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "ad_account" add constraint "fk_ad_account_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "ad_account" add constraint "fk_ad_account_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "ad_account" add constraint "fk_ad_account_connected_by_id" foreign key ("connected_by_id") references "app_user" ("id");
create index "ix_ad_account_connected_by_id" on "ad_account" ("connected_by_id");
create unique index "ux_ad_account_platform_external_account_id" on "ad_account" ("platform", "external_account_id") where not "is_deleted";
create index "ix_ad_account_modstamp" on "ad_account" ("system_modstamp");
alter table "ad_entity" add constraint "fk_ad_entity_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "ad_entity" add constraint "fk_ad_entity_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "ad_entity" add constraint "fk_ad_entity_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "ad_entity" add constraint "fk_ad_entity_ad_account_id" foreign key ("ad_account_id") references "ad_account" ("id");
create index "ix_ad_entity_ad_account_id" on "ad_entity" ("ad_account_id");
alter table "ad_entity" add constraint "fk_ad_entity_campaign_id" foreign key ("campaign_id") references "campaign" ("id");
create index "ix_ad_entity_campaign_id" on "ad_entity" ("campaign_id");
create unique index "ux_ad_entity_ad_account_id_level_external_id" on "ad_entity" ("ad_account_id", "level", "external_id") where not "is_deleted";
create index "ix_ad_entity_modstamp" on "ad_entity" ("system_modstamp");
alter table "lead_gen_form" add constraint "fk_lead_gen_form_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "lead_gen_form" add constraint "fk_lead_gen_form_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "lead_gen_form" add constraint "fk_lead_gen_form_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "lead_gen_form" add constraint "fk_lead_gen_form_ad_account_id" foreign key ("ad_account_id") references "ad_account" ("id");
create index "ix_lead_gen_form_ad_account_id" on "lead_gen_form" ("ad_account_id");
alter table "lead_gen_form" add constraint "fk_lead_gen_form_form_id" foreign key ("form_id") references "form" ("id");
create index "ix_lead_gen_form_form_id" on "lead_gen_form" ("form_id");
alter table "lead_gen_form" add constraint "fk_lead_gen_form_campaign_id" foreign key ("campaign_id") references "campaign" ("id");
create index "ix_lead_gen_form_campaign_id" on "lead_gen_form" ("campaign_id");
create unique index "ux_lead_gen_form_ad_account_id_external_form_id" on "lead_gen_form" ("ad_account_id", "external_form_id") where not "is_deleted";
create index "ix_lead_gen_form_modstamp" on "lead_gen_form" ("system_modstamp");
alter table "attribution_settings" add constraint "fk_attribution_settings_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "attribution_settings" add constraint "fk_attribution_settings_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "attribution_settings" add constraint "fk_attribution_settings_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
create unique index "ux_attribution_settings_name" on "attribution_settings" ("name") where not "is_deleted";
create index "ix_attribution_settings_modstamp" on "attribution_settings" ("system_modstamp");
alter table "report_definition" add constraint "fk_report_definition_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "report_definition" add constraint "fk_report_definition_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "report_definition" add constraint "fk_report_definition_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
create index "ix_report_definition_modstamp" on "report_definition" ("system_modstamp");
alter table "dashboard" add constraint "fk_dashboard_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "dashboard" add constraint "fk_dashboard_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "dashboard" add constraint "fk_dashboard_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
create index "ix_dashboard_modstamp" on "dashboard" ("system_modstamp");
create unique index "ux_ad_spend_daily_ad_account_id_level_entity_external_id_date" on "ad_spend_daily" ("ad_account_id", "level", "entity_external_id", "date");
create index "ix_ad_spend_daily_created" on "ad_spend_daily" ("created_date");
create unique index "ux_touchpoint_touch_key" on "touchpoint" ("touch_key");
create index "ix_touchpoint_created" on "touchpoint" ("created_date");
create unique index "ux_attribution_result_deal_id_moment_model_touchpoint_id" on "attribution_result" ("deal_id", "moment", "model", (coalesce("touchpoint_id"::text, '')));
create index "ix_attribution_result_created" on "attribution_result" ("created_date");
create unique index "ux_conversion_upload_upload_key" on "conversion_upload" ("upload_key");
create index "ix_conversion_upload_created" on "conversion_upload" ("created_date");
alter table "contact" add column "latest_touch" jsonb;
alter table "web_session" add column "click_ids" jsonb;
alter table "form_submission" add column "external_id" text;
`;
