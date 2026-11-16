/** Generated from the object registry by scripts/gen-migration.ts, then frozen. */
export const sql0130P3Objects = `
create table "form" (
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
  "key" text,
  "status" text,
  "fields" jsonb not null,
  "submit_label" text,
  "success_message" text,
  "redirect_url" text,
  "allowed_origins" jsonb,
  "subscription_type_id" text,
  "consent_wording" text,
  "consent_required" boolean,
  "double_opt_in" boolean,
  "confirm_email_id" text,
  "progressive_fields" boolean,
  "list_id" text,
  "sequence_id" text,
  "campaign_id" text,
  "notify_user_ids" jsonb,
  "use_turnstile" boolean,
  "submissions" integer
);
create table "tracking_settings" (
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
  "allowed_hosts" jsonb,
  "cookie_domain" text,
  "retention_days" integer,
  "respect_do_not_track" boolean,
  "max_events_per_visitor_per_minute" integer
);
create table "tracked_link" (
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
  "kind" text not null,
  "target_url" text,
  "asset_id" text,
  "campaign_id" text,
  "utm" jsonb,
  "clicks" integer
);
create table "scoring_model" (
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
  "service_line" text,
  "is_default" boolean,
  "fit_cap" integer,
  "engagement_cap" integer,
  "thresholds" jsonb,
  "status" text
);
create table "score_rule" (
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
  "model_id" text not null,
  "dimension" text not null,
  "rule" jsonb not null,
  "points" integer not null,
  "decay_days" integer,
  "max_points_per30_days" integer,
  "is_active" boolean
);
create table "booking_page" (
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
  "mailbox_connection_id" text not null,
  "slug" text not null,
  "duration_minutes" integer,
  "buffer_minutes" integer,
  "min_notice_minutes" integer,
  "max_days_ahead" integer,
  "availability" jsonb,
  "questions" jsonb,
  "location" text,
  "location_detail" text,
  "confirm_email_id" text,
  "status" text,
  "service_line" text
);
create table "automation" (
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
  "subject_type" text not null,
  "status" text,
  "triggers" jsonb not null,
  "entry_policy" text,
  "re_entry_trigger_ids" jsonb,
  "suppression_list_id" text,
  "suppression_segment_id" text,
  "goal" jsonb,
  "current_version" integer,
  "campaign_id" text,
  "activated_by_id" text,
  "activated_at" timestamptz,
  "active" integer,
  "completed" integer,
  "exited" integer
);
create table "automation_version" (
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
  "automation_id" text not null,
  "version_number" integer not null,
  "graph" jsonb not null,
  "note" text
);
create table "form_submission" (
  "id" text primary key,
  "created_date" timestamptz not null,
  "form_id" text not null,
  "contact_id" text,
  "visitor_id" text,
  "values" jsonb,
  "utm" jsonb,
  "page_url" text,
  "referrer" text,
  "channel" text not null,
  "status" text not null,
  "spam_reason" text,
  "consent_given" boolean,
  "consent_wording" text,
  "consent_event_id" text,
  "submitted_at" timestamptz not null,
  "confirmed_at" timestamptz,
  "dedupe_key" text not null
);
create table "visitor" (
  "id" text primary key,
  "created_date" timestamptz not null,
  "visitor_id" text not null,
  "contact_id" text,
  "first_seen_at" timestamptz not null,
  "last_seen_at" timestamptz,
  "first_touch" jsonb,
  "identified_at" timestamptz,
  "identified_by" text
);
create table "web_session" (
  "id" text primary key,
  "created_date" timestamptz not null,
  "session_id" text not null,
  "visitor_id" text not null,
  "started_at" timestamptz not null,
  "last_at" timestamptz not null,
  "client_hash" text,
  "user_agent" text,
  "landing_path" text,
  "referrer" text,
  "utm" jsonb,
  "is_bot" boolean,
  "page_views" integer
);
create table "web_event" (
  "id" text primary key,
  "created_date" timestamptz not null,
  "visitor_id" text,
  "contact_id" text,
  "session_id" text,
  "type" text not null,
  "name" text not null,
  "url" text,
  "path" text,
  "referrer" text,
  "utm" jsonb,
  "properties" jsonb,
  "is_bot" boolean,
  "source" text not null,
  "event_key" text not null,
  "occurred_at" timestamptz not null,
  "received_at" timestamptz not null
);
create table "score_event" (
  "id" text primary key,
  "created_date" timestamptz not null,
  "contact_id" text not null,
  "model_id" text not null,
  "rule_id" text,
  "dimension" text not null,
  "kind" text not null,
  "points" integer not null,
  "reason" text,
  "source_key" text,
  "occurred_at" timestamptz not null,
  "expires_at" timestamptz
);
create table "contact_score" (
  "id" text primary key,
  "created_date" timestamptz not null,
  "contact_id" text not null,
  "model_id" text not null,
  "fit" integer,
  "engagement" integer,
  "label" text,
  "updated_at" timestamptz not null
);
create table "automation_signal" (
  "id" text primary key,
  "created_date" timestamptz not null,
  "kind" text not null,
  "subject_type" text not null,
  "subject_id" text not null,
  "contact_id" text,
  "payload" jsonb,
  "caused_by_run_id" text,
  "depth" integer,
  "status" text not null,
  "occurred_at" timestamptz not null,
  "processed_at" timestamptz,
  "dedupe_key" text not null
);
create table "automation_run" (
  "id" text primary key,
  "created_date" timestamptz not null,
  "automation_id" text not null,
  "subject_type" text not null,
  "subject_id" text not null,
  "contact_id" text,
  "status" text not null,
  "current_step_id" text,
  "wake_at" timestamptz,
  "wait_for" jsonb,
  "entry_number" integer not null,
  "trigger_signal_id" text,
  "entered_at" timestamptz not null,
  "exited_at" timestamptz,
  "exit_reason" text,
  "last_error" text,
  "attempts" integer
);
create table "automation_step_log" (
  "id" text primary key,
  "created_date" timestamptz not null,
  "run_id" text not null,
  "automation_id" text not null,
  "step_id" text not null,
  "version_number" integer not null,
  "outcome" text not null,
  "detail" text,
  "send_id" text,
  "record_id" text,
  "occurred_at" timestamptz not null,
  "step_key" text not null
);
create table "booking" (
  "id" text primary key,
  "created_date" timestamptz not null,
  "booking_page_id" text,
  "owner_id" text not null,
  "contact_id" text,
  "source" text not null,
  "status" text not null,
  "start_at" timestamptz not null,
  "end_at" timestamptz not null,
  "time_zone" text,
  "answers" jsonb,
  "calendar_event_id" text,
  "activity_id" text,
  "external_id" text,
  "held_until" timestamptz,
  "cancelled_at" timestamptz,
  "dedupe_key" text not null
);
alter table "form" add constraint "fk_form_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "form" add constraint "fk_form_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "form" add constraint "fk_form_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "form" add constraint "fk_form_subscription_type_id" foreign key ("subscription_type_id") references "subscription_type" ("id");
create index "ix_form_subscription_type_id" on "form" ("subscription_type_id");
alter table "form" add constraint "fk_form_confirm_email_id" foreign key ("confirm_email_id") references "email" ("id");
create index "ix_form_confirm_email_id" on "form" ("confirm_email_id");
alter table "form" add constraint "fk_form_list_id" foreign key ("list_id") references "list" ("id");
create index "ix_form_list_id" on "form" ("list_id");
alter table "form" add constraint "fk_form_sequence_id" foreign key ("sequence_id") references "sequence" ("id");
create index "ix_form_sequence_id" on "form" ("sequence_id");
alter table "form" add constraint "fk_form_campaign_id" foreign key ("campaign_id") references "campaign" ("id");
create index "ix_form_campaign_id" on "form" ("campaign_id");
create unique index "ux_form_key" on "form" ("key") where not "is_deleted";
create index "ix_form_modstamp" on "form" ("system_modstamp");
alter table "tracking_settings" add constraint "fk_tracking_settings_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "tracking_settings" add constraint "fk_tracking_settings_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "tracking_settings" add constraint "fk_tracking_settings_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
create unique index "ux_tracking_settings_name" on "tracking_settings" ("name") where not "is_deleted";
create index "ix_tracking_settings_modstamp" on "tracking_settings" ("system_modstamp");
alter table "tracked_link" add constraint "fk_tracked_link_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "tracked_link" add constraint "fk_tracked_link_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "tracked_link" add constraint "fk_tracked_link_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "tracked_link" add constraint "fk_tracked_link_asset_id" foreign key ("asset_id") references "marketing_asset" ("id");
create index "ix_tracked_link_asset_id" on "tracked_link" ("asset_id");
alter table "tracked_link" add constraint "fk_tracked_link_campaign_id" foreign key ("campaign_id") references "campaign" ("id");
create index "ix_tracked_link_campaign_id" on "tracked_link" ("campaign_id");
create unique index "ux_tracked_link_code" on "tracked_link" ("code") where not "is_deleted";
create index "ix_tracked_link_modstamp" on "tracked_link" ("system_modstamp");
alter table "scoring_model" add constraint "fk_scoring_model_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "scoring_model" add constraint "fk_scoring_model_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "scoring_model" add constraint "fk_scoring_model_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
create unique index "ux_scoring_model_name" on "scoring_model" ("name") where not "is_deleted";
create index "ix_scoring_model_modstamp" on "scoring_model" ("system_modstamp");
alter table "score_rule" add constraint "fk_score_rule_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "score_rule" add constraint "fk_score_rule_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "score_rule" add constraint "fk_score_rule_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "score_rule" add constraint "fk_score_rule_model_id" foreign key ("model_id") references "scoring_model" ("id");
create index "ix_score_rule_model_id" on "score_rule" ("model_id");
create index "ix_score_rule_modstamp" on "score_rule" ("system_modstamp");
alter table "booking_page" add constraint "fk_booking_page_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "booking_page" add constraint "fk_booking_page_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "booking_page" add constraint "fk_booking_page_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "booking_page" add constraint "fk_booking_page_mailbox_connection_id" foreign key ("mailbox_connection_id") references "mailbox_connection" ("id");
create index "ix_booking_page_mailbox_connection_id" on "booking_page" ("mailbox_connection_id");
alter table "booking_page" add constraint "fk_booking_page_confirm_email_id" foreign key ("confirm_email_id") references "email" ("id");
create index "ix_booking_page_confirm_email_id" on "booking_page" ("confirm_email_id");
create unique index "ux_booking_page_slug" on "booking_page" ("slug") where not "is_deleted";
create index "ix_booking_page_modstamp" on "booking_page" ("system_modstamp");
alter table "automation" add constraint "fk_automation_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "automation" add constraint "fk_automation_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "automation" add constraint "fk_automation_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "automation" add constraint "fk_automation_suppression_list_id" foreign key ("suppression_list_id") references "list" ("id");
create index "ix_automation_suppression_list_id" on "automation" ("suppression_list_id");
alter table "automation" add constraint "fk_automation_suppression_segment_id" foreign key ("suppression_segment_id") references "segment" ("id");
create index "ix_automation_suppression_segment_id" on "automation" ("suppression_segment_id");
alter table "automation" add constraint "fk_automation_campaign_id" foreign key ("campaign_id") references "campaign" ("id");
create index "ix_automation_campaign_id" on "automation" ("campaign_id");
alter table "automation" add constraint "fk_automation_activated_by_id" foreign key ("activated_by_id") references "app_user" ("id");
create index "ix_automation_activated_by_id" on "automation" ("activated_by_id");
create index "ix_automation_modstamp" on "automation" ("system_modstamp");
alter table "automation_version" add constraint "fk_automation_version_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "automation_version" add constraint "fk_automation_version_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "automation_version" add constraint "fk_automation_version_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "automation_version" add constraint "fk_automation_version_automation_id" foreign key ("automation_id") references "automation" ("id");
create index "ix_automation_version_automation_id" on "automation_version" ("automation_id");
create unique index "ux_automation_version_automation_id_version_number" on "automation_version" ("automation_id", "version_number") where not "is_deleted";
create index "ix_automation_version_modstamp" on "automation_version" ("system_modstamp");
create unique index "ux_form_submission_dedupe_key" on "form_submission" ("dedupe_key");
create index "ix_form_submission_created" on "form_submission" ("created_date");
create unique index "ux_visitor_visitor_id" on "visitor" ("visitor_id");
create index "ix_visitor_created" on "visitor" ("created_date");
create unique index "ux_web_session_session_id" on "web_session" ("session_id");
create index "ix_web_session_created" on "web_session" ("created_date");
create unique index "ux_web_event_event_key" on "web_event" ("event_key");
create index "ix_web_event_created" on "web_event" ("created_date");
create index "ix_score_event_created" on "score_event" ("created_date");
create unique index "ux_contact_score_contact_id_model_id" on "contact_score" ("contact_id", "model_id");
create index "ix_contact_score_created" on "contact_score" ("created_date");
create unique index "ux_automation_signal_dedupe_key" on "automation_signal" ("dedupe_key");
create index "ix_automation_signal_created" on "automation_signal" ("created_date");
create index "ix_automation_run_created" on "automation_run" ("created_date");
create unique index "ux_automation_step_log_step_key" on "automation_step_log" ("step_key");
create index "ix_automation_step_log_created" on "automation_step_log" ("created_date");
create unique index "ux_booking_dedupe_key" on "booking" ("dedupe_key");
create index "ix_booking_created" on "booking" ("created_date");
alter table "contact" add column "fit_score" integer;
alter table "contact" add column "engagement_score" integer;
alter table "contact" add column "score_label" text;
alter table "contact" add column "first_seen_at" timestamptz;
alter table "contact" add column "first_touch" jsonb;
alter table "send" add column "automation_run_id" text;
alter table "send" add column "automation_step_id" text;
`;
