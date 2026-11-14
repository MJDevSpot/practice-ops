/** Database-level guards: the rules that must hold even if application code is wrong. */
export const sql0002 = `
-- The audit trail is append-only: no screen, tool or job can change or remove a row.
create function forbid_change() returns trigger language plpgsql as $$
begin
  raise exception '% rows are append-only', tg_table_name using errcode = 'P0001';
end $$;
create trigger audit_event_append_only before update or delete on "audit_event"
  for each row execute function forbid_change();

-- Locked time and expenses belong to a closed period. Only the reopen routine, which sets
-- ops.allow_locked for its own transaction, may touch them.
create function guard_locked() returns trigger language plpgsql as $$
begin
  if old."status" = 'Locked' and coalesce(current_setting('ops.allow_locked', true), '') <> 'on' then
    raise exception 'This record is locked by a closed period' using errcode = 'P0002';
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end $$;
create trigger time_entry_locked before update or delete on "time_entry"
  for each row execute function guard_locked();
create trigger project_expense_locked before update or delete on "project_expense"
  for each row execute function guard_locked();

-- Close snapshots are frozen: the only permitted change is superseding a version.
create function guard_snapshot() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception 'Close snapshots cannot be deleted' using errcode = 'P0003'; end if;
  if (to_jsonb(new) - 'is_current' - 'system_modstamp' - 'last_modified_date' - 'last_modified_by_id')
     is distinct from
     (to_jsonb(old) - 'is_current' - 'system_modstamp' - 'last_modified_date' - 'last_modified_by_id') then
    raise exception 'Close snapshots cannot be edited' using errcode = 'P0003';
  end if;
  return new;
end $$;
create trigger project_financials_frozen before update or delete on "project_financials"
  for each row execute function guard_snapshot();
create trigger project_cost_frozen before update or delete on "project_cost"
  for each row execute function guard_snapshot();

alter table "time_entry" add constraint "ck_time_entry_duration" check ("duration_minutes" <> 0);
alter table "time_entry" add constraint "ck_time_entry_cost" check ("cost_rate_snapshot" is null or "cost_rate_snapshot" >= 0);
alter table "contract_line_item" add constraint "ck_line_quantity" check ("quantity" >= 0);
alter table "contract_line_item" add constraint "ck_line_dates" check ("end_date" is null or "start_date" is null or "end_date" >= "start_date");
alter table "contract" add constraint "ck_contract_dates" check ("end_date" is null or "end_date" >= "start_date");
alter table "cost_rate" add constraint "ck_cost_rate_amount" check ("hourly_cost" >= 0);
alter table "cost_rate" add constraint "ck_cost_rate_dates" check ("effective_end_date" is null or "effective_end_date" >= "effective_start_date");
alter table "financial_period" add constraint "ck_period_dates" check ("end_date" >= "start_date");
create index "ix_time_entry_user_date" on "time_entry" ("user_id", "work_date");
create index "ix_time_entry_project_date" on "time_entry" ("project_id", "work_date");
create index "ix_audit_event_date" on "audit_event" ("event_date" desc);
create index "ix_audit_event_record" on "audit_event" ("record_id");
`;
