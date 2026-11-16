/** Phase 3 guards, partial uniques and indexes (hand-written, frozen once pushed). forbid_change comes from 0002. */
export const sql0130P3Guards = `
create trigger "score_event_append_only" before update or delete on "score_event"
  for each row execute function forbid_change();
create trigger "automation_step_log_append_only" before update or delete on "automation_step_log"
  for each row execute function forbid_change();
-- Web events are never changed; retention may delete them.
create function forbid_update() returns trigger language plpgsql as $$
begin
  raise exception '% rows cannot be changed', tg_table_name using errcode = 'P0001';
end $$;
create trigger "web_event_no_update" before update on "web_event"
  for each row execute function forbid_update();
create unique index "ux_automation_run_live" on "automation_run" ("automation_id", "subject_id") where "status" in ('Active', 'Waiting');
create unique index "ux_booking_live_slot" on "booking" ("booking_page_id", "start_at") where "status" in ('Held', 'Confirmed') and "booking_page_id" is not null;
create unique index "ux_booking_external_id" on "booking" ("external_id") where "external_id" is not null;
create unique index "ux_score_event_rule_source" on "score_event" ("rule_id", "source_key") where "source_key" is not null;
create index "ix_web_event_visitor" on "web_event" ("visitor_id", "occurred_at");
create index "ix_web_event_contact_type" on "web_event" ("contact_id", "type", "occurred_at");
create index "ix_web_event_type_path" on "web_event" ("type", "path", "occurred_at");
create index "ix_visitor_contact" on "visitor" ("contact_id");
create index "ix_automation_run_due" on "automation_run" ("status", "wake_at");
create index "ix_automation_signal_pending" on "automation_signal" ("status", "occurred_at");
create index "ix_score_event_contact_model" on "score_event" ("contact_id", "model_id", "occurred_at" desc);
create index "ix_web_session_visitor" on "web_session" ("visitor_id", "started_at");
create index "ix_booking_owner_start" on "booking" ("owner_id", "start_at");
create index "ix_form_submission_form" on "form_submission" ("form_id", "submitted_at");
`;
