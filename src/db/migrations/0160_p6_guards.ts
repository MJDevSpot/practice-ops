/**
 * Phase 6 guards (hand-written, frozen once pushed). Ruling R3:
 * - `forbid_change()` (append-only ledgers) now lets a change through only when the transaction has set
 *   `ops.erasure` locally. Only `src/ops/privacy.ts` and `src/ops/retention.ts` set it.
 * - The audit log never yields: it moves to `forbid_change_always()`.
 * - Consent records are the legal record: never deleted; under `ops.erasure` an update may null only the
 *   non-identifying fields (contact, actor, evidence, inbound text and confirmation send links).
 * - Suppression rows are never deleted (lifting is an update).
 */
export const sql0160P6Guards = `
create function forbid_change_always() returns trigger language plpgsql as $$
begin
  raise exception '% rows are append-only', tg_table_name using errcode = 'P0001';
end $$;
drop trigger audit_event_append_only on "audit_event";
create trigger audit_event_append_only before update or delete on "audit_event"
  for each row execute function forbid_change_always();

create or replace function forbid_change() returns trigger language plpgsql as $$
begin
  if coalesce(current_setting('ops.erasure', true), '') = 'on' then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  raise exception '% rows are append-only', tg_table_name using errcode = 'P0001';
end $$;

create function guard_consent() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' or coalesce(current_setting('ops.erasure', true), '') <> 'on' then
    raise exception '% rows are the consent record and cannot be changed or deleted', tg_table_name using errcode = 'P0001';
  end if;
  if (to_jsonb(new) - array['contact_id', 'actor_id', 'evidence', 'inbound_text_id', 'confirmation_send_id'])
     is distinct from (to_jsonb(old) - array['contact_id', 'actor_id', 'evidence', 'inbound_text_id', 'confirmation_send_id']) then
    raise exception 'Erasure may only clear non-identifying fields of % rows', tg_table_name using errcode = 'P0001';
  end if;
  if (new."contact_id" is not null and new."contact_id" is distinct from old."contact_id")
     or (new."actor_id" is not null and new."actor_id" is distinct from old."actor_id") then
    raise exception 'Erasure may only clear fields of % rows, not set them', tg_table_name using errcode = 'P0001';
  end if;
  return new;
end $$;
drop trigger consent_event_append_only on "consent_event";
create trigger consent_event_guard before update or delete on "consent_event"
  for each row execute function guard_consent();
drop trigger text_consent_event_append_only on "text_consent_event";
create trigger text_consent_event_guard before update or delete on "text_consent_event"
  for each row execute function guard_consent();

create function forbid_delete() returns trigger language plpgsql as $$
begin
  raise exception '% rows cannot be deleted', tg_table_name using errcode = 'P0001';
end $$;
create trigger suppression_no_delete before delete on "suppression" for each row execute function forbid_delete();
create trigger number_suppression_no_delete before delete on "number_suppression" for each row execute function forbid_delete();

create index "ix_marketing_rollup_daily_day" on "marketing_rollup_daily" ("day");
`;
