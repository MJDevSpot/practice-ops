/** CRM guards and indexes (hand-written, frozen). */
export const sql0110CrmGuards = `
create trigger "deal_stage_history_append_only" before update or delete on "deal_stage_history"
  for each row execute function forbid_change();
create unique index "ux_activity_mailbox_external" on "activity" ("mailbox_connection_id", "external_id")
  where not "is_deleted" and "mailbox_connection_id" is not null and "external_id" is not null;
create index "ix_activity_external_message_id" on "activity" ("external_message_id") where "external_message_id" is not null;
create index "ix_activity_task_due" on "activity" ("due_date") where "type" = 'Task' and not "is_deleted";
create index "ix_activity_link_target" on "activity_link" ("target_type", "target_id") where not "is_deleted";
create index "ix_contact_email_lower" on "contact" (lower("email"));
create index "ix_account_domain_lower" on "account" (lower("domain"));
create index "ix_deal_stage_id_live" on "deal" ("stage_id") where not "is_deleted";
create index "ix_deal_stage_history_deal" on "deal_stage_history" ("deal_id", "changed_at");
create unique index "ux_account_import_key" on "account" ("import_key") where not "is_deleted";
create unique index "ux_contact_import_key" on "contact" ("import_key") where not "is_deleted";
`;
