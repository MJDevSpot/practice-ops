/** Phase 4 guards, partial uniques and indexes (hand-written, frozen once pushed). forbid_change comes from 0002. */
export const sql0140P4Guards = `
create trigger "text_consent_event_append_only" before update or delete on "text_consent_event"
  for each row execute function forbid_change();
-- Existing sends and broadcasts are email; a write that leaves Medium blank means email (ledger inserts send nulls).
create function default_medium_email() returns trigger language plpgsql as $$
begin
  new."medium" := coalesce(new."medium", 'Email');
  return new;
end $$;
create trigger "send_default_medium" before insert or update on "send" for each row execute function default_medium_email();
create trigger "broadcast_default_medium" before insert or update on "broadcast" for each row execute function default_medium_email();
update "send" set "medium" = 'Email' where "medium" is null;
alter table "send" alter column "medium" set default 'Email';
update "broadcast" set "medium" = 'Email' where "medium" is null;
alter table "broadcast" alter column "medium" set default 'Email';
alter table "send" alter column "to_address" drop not null;
alter table "broadcast" alter column "email_id" drop not null;
alter table "send" add constraint "ck_send_medium_address" check (
  ("medium" = 'Email' and "to_address" is not null) or ("medium" = 'Text' and "to_phone" is not null));
alter table "broadcast" add constraint "ck_broadcast_medium_content" check (
  ("medium" = 'Email' and "email_id" is not null) or ("medium" = 'Text' and "text_template_id" is not null));
create unique index "ux_number_suppression_live" on "number_suppression" ("phone", "reason") where "lifted_at" is null;
create unique index "ux_send_short_key" on "send" ("short_key") where "short_key" is not null;
-- Addition A: one live confirmation text per number.
create unique index "ux_send_live_confirmation" on "send" ("to_phone") where "origin" = 'Confirmation' and "status" in ('Queued', 'Sending', 'Sent');
create index "ix_contact_text_number" on "contact" ("text_number");
create index "ix_text_consent_event_phone" on "text_consent_event" ("phone", "occurred_at" desc);
create index "ix_inbound_text_from" on "inbound_text" ("from_phone", "received_at");
create index "ix_inbound_text_status" on "inbound_text" ("status", "received_at");
create index "ix_send_text_phone" on "send" ("to_phone", "sent_at") where "medium" = 'Text';
create index "ix_number_suppression_phone" on "number_suppression" ("phone");
`;
