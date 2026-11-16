/** Phase 2 marketing guards and indexes (hand-written, frozen). */
export const sql0120MktGuards = `
create trigger "message_event_append_only" before update or delete on "message_event"
  for each row execute function forbid_change();
create trigger "consent_event_append_only" before update or delete on "consent_event"
  for each row execute function forbid_change();
create unique index "ux_suppression_live_address" on "suppression" (lower("email_address")) where "lifted_at" is null;
create unique index "ux_segment_member_live" on "segment_member" ("segment_id", "contact_id") where "exited_at" is null;
create unique index "ux_enrollment_one_per_kind" on "enrollment" ("contact_id", "kind") where "status" in ('Active', 'Paused');
create unique index "ux_send_provider_message_id" on "send" ("provider_message_id") where "provider_message_id" is not null;
create index "ix_send_contact_sent" on "send" ("contact_id", "sent_at");
create index "ix_send_due" on "send" ("status", "scheduled_for");
create index "ix_send_email_contact" on "send" ("email_id", "contact_id");
create index "ix_send_broadcast" on "send" ("broadcast_id", "status");
create index "ix_send_enrollment" on "send" ("enrollment_id", "step_number");
create index "ix_consent_event_lookup" on "consent_event" (lower("email_address"), "subscription_type_id", "occurred_at" desc);
create index "ix_message_event_send" on "message_event" ("send_id", "type");
create index "ix_enrollment_due" on "enrollment" ("status", "next_step_at");
create index "ix_enrollment_sequence" on "enrollment" ("sequence_id", "status");
create index "ix_list_member_contact" on "list_member" ("contact_id");
create index "ix_email_search" on "email" using gin ((to_tsvector('simple', coalesce("name",'') || ' ' || coalesce("subject",''))));
`;
