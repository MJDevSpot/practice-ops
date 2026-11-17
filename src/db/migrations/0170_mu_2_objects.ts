/** Generated from the object registry by scripts/gen-migration.ts, then frozen. */
export const sql0170Mu2Objects = `
alter table "mailbox_connection" add column "daily_send_cap" integer;
alter table "automation" add column "exits" jsonb;
alter table "automation" add column "exit_rules" jsonb;
alter table "automation" add column "window" jsonb;
alter table "automation" add column "pause_dates" jsonb;
alter table "automation" add column "leave_when_no_longer_matching" boolean;
alter table "automation" add column "suppression_list_ids" jsonb;
alter table "automation" add column "suppression_segment_ids" jsonb;
alter table "sequence" add column "re_enrol" text;
alter table "broadcast" add column "exclude_segment_ids" jsonb;
alter table "campaign_member" add column "source" text;
alter table "marketing_settings" add column "merge_defaults" jsonb;
`;
