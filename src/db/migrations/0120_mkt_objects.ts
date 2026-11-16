/** Generated from the object registry by scripts/gen-migration.ts, then frozen. */
export const sql0120MktObjects = `
create table "marketing_settings" (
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
  "frequency_cap_count" integer,
  "frequency_cap_days" integer,
  "unengaged_sends" integer,
  "soft_bounce_limit" integer,
  "quiet_start_minute" integer,
  "quiet_end_minute" integer,
  "default_time_zone" text,
  "sending_subdomain" text,
  "links_base_url" text,
  "seed_list" jsonb,
  "agent_send_threshold" integer,
  "ai_model" text,
  "pause_complaint_permille" integer,
  "pause_hard_bounce_percent" integer,
  "pause_min_sample" integer
);
create table "sending_domain" (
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
  "purpose" text not null,
  "status" text,
  "dns_records" jsonb,
  "check_results" jsonb,
  "last_checked_at" timestamptz,
  "verified_at" timestamptz,
  "from_local_part" text,
  "from_name" text,
  "reply_to" text,
  "warmup_started_on" date,
  "warmup_plan" jsonb,
  "is_default" boolean
);
create table "brand_kit" (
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
  "logo_asset_id" text,
  "colors" jsonb,
  "fonts" jsonb,
  "button_style" jsonb,
  "company_name" text not null,
  "postal_address" text,
  "footer_text" text
);
create table "subscription_type" (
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
  "public_label" text not null,
  "default_state" text not null,
  "is_active" boolean,
  "sort_order" integer
);
create table "marketing_asset" (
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
  "blob_url" text not null,
  "content_type" text not null,
  "size_bytes" integer not null,
  "width" integer,
  "height" integer,
  "alt_text" text
);
create table "email" (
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
  "class" text not null,
  "subscription_type_id" text,
  "subject" text,
  "preview_text" text,
  "from_name" text,
  "reply_to" text,
  "document" jsonb,
  "is_template" boolean,
  "template_category" text,
  "campaign_id" text,
  "current_version_id" text,
  "status" text,
  "allow_repeat" boolean
);
create table "email_version" (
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
  "email_id" text not null,
  "version_number" integer not null,
  "document" jsonb not null,
  "subject" text,
  "preview_text" text,
  "html" text,
  "text" text,
  "size_bytes" integer,
  "links" jsonb,
  "check_results" jsonb,
  "content_hash" text,
  "approved_by_id" text,
  "approved_at" timestamptz
);
create table "saved_section" (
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
  "blocks" jsonb not null,
  "category" text,
  "description" text
);
create table "list" (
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
  "source_segment_id" text,
  "description" text,
  "member_count" integer
);
create table "segment" (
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
  "rules" jsonb not null,
  "description" text,
  "member_count" integer,
  "last_refreshed_at" timestamptz,
  "refresh_minutes" integer
);
create table "campaign" (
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
  "status" text,
  "goal" text,
  "goal_metric" text,
  "goal_target" integer,
  "budget" bigint,
  "start_date" date,
  "end_date" date,
  "utm_campaign" text
);
create table "broadcast" (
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
  "email_id" text not null,
  "email_version_id" text,
  "campaign_id" text,
  "segment_id" text,
  "list_id" text,
  "exclude_list_ids" jsonb,
  "status" text,
  "scheduled_at" timestamptz,
  "recipient_time_zone" boolean,
  "throttle_per_hour" integer,
  "ab_test" jsonb,
  "winner_variant" text,
  "include_unengaged" boolean,
  "cap_exempt" boolean,
  "paused_reason" text,
  "approved_by_id" text,
  "approved_at" timestamptz,
  "recipients" integer,
  "queued" integer,
  "blocked" integer,
  "sent" integer,
  "delivered" integer,
  "bounced" integer,
  "complained" integer,
  "opened" integer,
  "clicked" integer,
  "unsubscribed" integer
);
create table "sequence" (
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
  "status" text,
  "campaign_id" text,
  "subscription_type_id" text,
  "exit_rules" jsonb,
  "goal" jsonb,
  "end_for_company_on_reply" boolean,
  "send_window" jsonb,
  "mailbox_daily_cap" integer,
  "pace_minutes" integer
);
create table "sequence_step" (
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
  "sequence_id" text not null,
  "step_number" integer not null,
  "type" text not null,
  "delay_minutes" integer not null,
  "email_id" text,
  "subject" text,
  "body" text,
  "task_title" text,
  "variants" jsonb,
  "is_active" boolean
);
create table "send" (
  "id" text primary key,
  "created_date" timestamptz not null,
  "contact_id" text not null,
  "to_address" text not null,
  "origin" text not null,
  "broadcast_id" text,
  "enrollment_id" text,
  "step_number" integer,
  "email_id" text,
  "email_version_id" text,
  "variant" text,
  "class" text not null,
  "channel" text not null,
  "subscription_type_id" text,
  "sending_domain_id" text,
  "mailbox_connection_id" text,
  "status" text not null,
  "block_reason" text,
  "block_detail" text,
  "defer_reason" text,
  "scheduled_for" timestamptz,
  "sending_at" timestamptz,
  "sent_at" timestamptz,
  "provider_message_id" text,
  "thread_id" text,
  "redirected" boolean,
  "delivered_at" timestamptz,
  "first_open_at" timestamptz,
  "first_click_at" timestamptz,
  "bounced_at" timestamptz,
  "bounce_type" text,
  "complained_at" timestamptz,
  "unsubscribed_at" timestamptz,
  "replied_at" timestamptz,
  "dedupe_key" text not null
);
create table "message_event" (
  "id" text primary key,
  "created_date" timestamptz not null,
  "send_id" text not null,
  "contact_id" text,
  "type" text not null,
  "bounce_type" text,
  "link_index" integer,
  "is_bot" boolean,
  "is_machine_open" boolean,
  "source" text not null,
  "provider_event_id" text not null,
  "occurred_at" timestamptz not null,
  "detail" jsonb
);
create table "consent_event" (
  "id" text primary key,
  "created_date" timestamptz not null,
  "contact_id" text,
  "email_address" text not null,
  "subscription_type_id" text,
  "action" text not null,
  "source" text not null,
  "wording" text not null,
  "actor_id" text,
  "occurred_at" timestamptz not null
);
create table "suppression" (
  "id" text primary key,
  "created_date" timestamptz not null,
  "email_address" text not null,
  "reason" text not null,
  "source_event_id" text,
  "note" text,
  "lifted_at" timestamptz,
  "lifted_by_id" text
);
create table "list_member" (
  "id" text primary key,
  "created_date" timestamptz not null,
  "list_id" text not null,
  "contact_id" text not null,
  "added_at" timestamptz not null,
  "removed_at" timestamptz,
  "source" text
);
create table "segment_member" (
  "id" text primary key,
  "created_date" timestamptz not null,
  "segment_id" text not null,
  "contact_id" text not null,
  "entered_at" timestamptz not null,
  "exited_at" timestamptz
);
create table "enrollment" (
  "id" text primary key,
  "created_date" timestamptz not null,
  "sequence_id" text not null,
  "contact_id" text not null,
  "kind" text not null,
  "status" text not null,
  "step_number" integer not null,
  "next_step_at" timestamptz,
  "mailbox_connection_id" text,
  "thread_id" text,
  "variants" jsonb,
  "enrolled_by_id" text,
  "enrolled_at" timestamptz not null,
  "exit_reason" text,
  "exited_at" timestamptz
);
create table "campaign_member" (
  "id" text primary key,
  "created_date" timestamptz not null,
  "campaign_id" text not null,
  "contact_id" text not null,
  "status" text not null,
  "first_at" timestamptz,
  "updated_at" timestamptz
);
create table "sender_health_daily" (
  "id" text primary key,
  "created_date" timestamptz not null,
  "sending_domain_id" text not null,
  "day" date not null,
  "sent" integer,
  "delivered" integer,
  "hard_bounced" integer,
  "soft_bounced" integer,
  "complained" integer,
  "human_opened" integer,
  "human_clicked" integer
);
alter table "marketing_settings" add constraint "fk_marketing_settings_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "marketing_settings" add constraint "fk_marketing_settings_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "marketing_settings" add constraint "fk_marketing_settings_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
create unique index "ux_marketing_settings_name" on "marketing_settings" ("name") where not "is_deleted";
create index "ix_marketing_settings_modstamp" on "marketing_settings" ("system_modstamp");
alter table "sending_domain" add constraint "fk_sending_domain_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "sending_domain" add constraint "fk_sending_domain_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "sending_domain" add constraint "fk_sending_domain_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
create unique index "ux_sending_domain_name" on "sending_domain" ("name") where not "is_deleted";
create index "ix_sending_domain_modstamp" on "sending_domain" ("system_modstamp");
alter table "brand_kit" add constraint "fk_brand_kit_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "brand_kit" add constraint "fk_brand_kit_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "brand_kit" add constraint "fk_brand_kit_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "brand_kit" add constraint "fk_brand_kit_logo_asset_id" foreign key ("logo_asset_id") references "marketing_asset" ("id");
create index "ix_brand_kit_logo_asset_id" on "brand_kit" ("logo_asset_id");
create unique index "ux_brand_kit_name" on "brand_kit" ("name") where not "is_deleted";
create index "ix_brand_kit_modstamp" on "brand_kit" ("system_modstamp");
alter table "subscription_type" add constraint "fk_subscription_type_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "subscription_type" add constraint "fk_subscription_type_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "subscription_type" add constraint "fk_subscription_type_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
create unique index "ux_subscription_type_name" on "subscription_type" ("name") where not "is_deleted";
create index "ix_subscription_type_modstamp" on "subscription_type" ("system_modstamp");
alter table "marketing_asset" add constraint "fk_marketing_asset_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "marketing_asset" add constraint "fk_marketing_asset_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "marketing_asset" add constraint "fk_marketing_asset_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
create index "ix_marketing_asset_modstamp" on "marketing_asset" ("system_modstamp");
alter table "email" add constraint "fk_email_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "email" add constraint "fk_email_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "email" add constraint "fk_email_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "email" add constraint "fk_email_subscription_type_id" foreign key ("subscription_type_id") references "subscription_type" ("id");
create index "ix_email_subscription_type_id" on "email" ("subscription_type_id");
alter table "email" add constraint "fk_email_campaign_id" foreign key ("campaign_id") references "campaign" ("id");
create index "ix_email_campaign_id" on "email" ("campaign_id");
alter table "email" add constraint "fk_email_current_version_id" foreign key ("current_version_id") references "email_version" ("id");
create index "ix_email_current_version_id" on "email" ("current_version_id");
create index "ix_email_modstamp" on "email" ("system_modstamp");
alter table "email_version" add constraint "fk_email_version_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "email_version" add constraint "fk_email_version_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "email_version" add constraint "fk_email_version_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "email_version" add constraint "fk_email_version_email_id" foreign key ("email_id") references "email" ("id");
create index "ix_email_version_email_id" on "email_version" ("email_id");
alter table "email_version" add constraint "fk_email_version_approved_by_id" foreign key ("approved_by_id") references "app_user" ("id");
create index "ix_email_version_approved_by_id" on "email_version" ("approved_by_id");
create unique index "ux_email_version_email_id_version_number" on "email_version" ("email_id", "version_number") where not "is_deleted";
create index "ix_email_version_modstamp" on "email_version" ("system_modstamp");
alter table "saved_section" add constraint "fk_saved_section_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "saved_section" add constraint "fk_saved_section_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "saved_section" add constraint "fk_saved_section_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
create index "ix_saved_section_modstamp" on "saved_section" ("system_modstamp");
alter table "list" add constraint "fk_list_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "list" add constraint "fk_list_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "list" add constraint "fk_list_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "list" add constraint "fk_list_source_segment_id" foreign key ("source_segment_id") references "segment" ("id");
create index "ix_list_source_segment_id" on "list" ("source_segment_id");
create unique index "ux_list_name" on "list" ("name") where not "is_deleted";
create index "ix_list_modstamp" on "list" ("system_modstamp");
alter table "segment" add constraint "fk_segment_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "segment" add constraint "fk_segment_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "segment" add constraint "fk_segment_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
create unique index "ux_segment_name" on "segment" ("name") where not "is_deleted";
create index "ix_segment_modstamp" on "segment" ("system_modstamp");
alter table "campaign" add constraint "fk_campaign_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "campaign" add constraint "fk_campaign_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "campaign" add constraint "fk_campaign_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
create unique index "ux_campaign_utm_campaign" on "campaign" ("utm_campaign") where not "is_deleted";
create index "ix_campaign_modstamp" on "campaign" ("system_modstamp");
alter table "broadcast" add constraint "fk_broadcast_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "broadcast" add constraint "fk_broadcast_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "broadcast" add constraint "fk_broadcast_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "broadcast" add constraint "fk_broadcast_email_id" foreign key ("email_id") references "email" ("id");
create index "ix_broadcast_email_id" on "broadcast" ("email_id");
alter table "broadcast" add constraint "fk_broadcast_email_version_id" foreign key ("email_version_id") references "email_version" ("id");
create index "ix_broadcast_email_version_id" on "broadcast" ("email_version_id");
alter table "broadcast" add constraint "fk_broadcast_campaign_id" foreign key ("campaign_id") references "campaign" ("id");
create index "ix_broadcast_campaign_id" on "broadcast" ("campaign_id");
alter table "broadcast" add constraint "fk_broadcast_segment_id" foreign key ("segment_id") references "segment" ("id");
create index "ix_broadcast_segment_id" on "broadcast" ("segment_id");
alter table "broadcast" add constraint "fk_broadcast_list_id" foreign key ("list_id") references "list" ("id");
create index "ix_broadcast_list_id" on "broadcast" ("list_id");
alter table "broadcast" add constraint "fk_broadcast_approved_by_id" foreign key ("approved_by_id") references "app_user" ("id");
create index "ix_broadcast_approved_by_id" on "broadcast" ("approved_by_id");
create index "ix_broadcast_modstamp" on "broadcast" ("system_modstamp");
alter table "sequence" add constraint "fk_sequence_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "sequence" add constraint "fk_sequence_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "sequence" add constraint "fk_sequence_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "sequence" add constraint "fk_sequence_campaign_id" foreign key ("campaign_id") references "campaign" ("id");
create index "ix_sequence_campaign_id" on "sequence" ("campaign_id");
alter table "sequence" add constraint "fk_sequence_subscription_type_id" foreign key ("subscription_type_id") references "subscription_type" ("id");
create index "ix_sequence_subscription_type_id" on "sequence" ("subscription_type_id");
create index "ix_sequence_modstamp" on "sequence" ("system_modstamp");
alter table "sequence_step" add constraint "fk_sequence_step_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "sequence_step" add constraint "fk_sequence_step_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "sequence_step" add constraint "fk_sequence_step_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "sequence_step" add constraint "fk_sequence_step_sequence_id" foreign key ("sequence_id") references "sequence" ("id");
create index "ix_sequence_step_sequence_id" on "sequence_step" ("sequence_id");
alter table "sequence_step" add constraint "fk_sequence_step_email_id" foreign key ("email_id") references "email" ("id");
create index "ix_sequence_step_email_id" on "sequence_step" ("email_id");
create unique index "ux_sequence_step_sequence_id_step_number" on "sequence_step" ("sequence_id", "step_number") where not "is_deleted";
create index "ix_sequence_step_modstamp" on "sequence_step" ("system_modstamp");
create unique index "ux_send_dedupe_key" on "send" ("dedupe_key");
create index "ix_send_created" on "send" ("created_date");
create unique index "ux_message_event_provider_event_id" on "message_event" ("provider_event_id");
create index "ix_message_event_created" on "message_event" ("created_date");
create index "ix_consent_event_created" on "consent_event" ("created_date");
create index "ix_suppression_created" on "suppression" ("created_date");
create unique index "ux_list_member_list_id_contact_id" on "list_member" ("list_id", "contact_id");
create index "ix_list_member_created" on "list_member" ("created_date");
create index "ix_segment_member_created" on "segment_member" ("created_date");
create index "ix_enrollment_created" on "enrollment" ("created_date");
create unique index "ux_campaign_member_campaign_id_contact_id" on "campaign_member" ("campaign_id", "contact_id");
create index "ix_campaign_member_created" on "campaign_member" ("created_date");
create unique index "ux_sender_health_daily_sending_domain_id_day" on "sender_health_daily" ("sending_domain_id", "day");
create index "ix_sender_health_daily_created" on "sender_health_daily" ("created_date");
alter table "contact" add column "sends_since_engagement" integer;
alter table "contact" add column "last_engaged_at" timestamptz;
alter table "mailbox_connection" add column "granted_scopes" text;
`;
