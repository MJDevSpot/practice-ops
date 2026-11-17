/**
 * Phase 6 audit redaction guard (hand-written, frozen once pushed). Ruling R10.
 * Audit rows are never deleted, and the erasure setting of 0160_p6_guards never reaches them. Under the separate transaction-local setting
 * `ops.audit_redact` (set only in `src/ops/privacy.ts`) an UPDATE may change only `record_name`, `before` and `after`,
 * and only to a redacted form: `record_name` becomes the marker or null; in `before` and `after` the keys stay exactly
 * the same and each value either stays as it was or becomes the marker. Every other column must be unchanged.
 */
export const sql0160P6Guards2 = `
create function audit_redacted_json(o jsonb, n jsonb) returns boolean language plpgsql immutable as $$
declare k text;
begin
  if o is null or n is null then return o is null and n is null; end if;
  if jsonb_typeof(o) <> 'object' or jsonb_typeof(n) <> 'object' then return o = n; end if;
  if (select coalesce(array_agg(x order by x), '{}') from jsonb_object_keys(o) x)
     is distinct from (select coalesce(array_agg(x order by x), '{}') from jsonb_object_keys(n) x) then
    return false;
  end if;
  for k in select jsonb_object_keys(n) loop
    if (n -> k) is distinct from (o -> k) and (n -> k) is distinct from to_jsonb('[redacted]'::text) then return false; end if;
  end loop;
  return true;
end $$;

create function guard_audit() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' or coalesce(current_setting('ops.audit_redact', true), '') <> 'on' then
    raise exception '% rows are append-only', tg_table_name using errcode = 'P0001';
  end if;
  if (to_jsonb(new) - array['record_name', 'before', 'after']) is distinct from (to_jsonb(old) - array['record_name', 'before', 'after']) then
    raise exception 'Audit redaction may change only the record name and the before and after values' using errcode = 'P0001';
  end if;
  if new."record_name" is distinct from old."record_name" and new."record_name" is not null and new."record_name" <> '[redacted]' then
    raise exception 'Audit redaction may only replace the record name with the marker' using errcode = 'P0001';
  end if;
  if not audit_redacted_json(old."before", new."before") or not audit_redacted_json(old."after", new."after") then
    raise exception 'Audit redaction may only replace values with the marker, keeping every field name' using errcode = 'P0001';
  end if;
  return new;
end $$;

drop trigger audit_event_append_only on "audit_event";
create trigger audit_event_guard before update or delete on "audit_event"
  for each row execute function guard_audit();
create index if not exists "ix_audit_event_record" on "audit_event" ("record_id");
`;
