/** Task visibility: columns generated from the object registry by scripts/gen-migration.ts, plus the backfill and guard below. Frozen. */
export const sql0005TaskVisibility = `
alter table "project_task" add column "visibility" text;
alter table "project_task" add column "client_title" text;
alter table "project_task" add column "client_description" text;
alter table "project_task" add column "waiting_on_client" boolean;
alter table "project_task" add column "shared_by_id" text;
alter table "project_task" add constraint "fk_project_task_shared_by_id" foreign key ("shared_by_id") references "app_user" ("id");
create index "ix_project_task_shared_by_id" on "project_task" ("shared_by_id");
alter table "project_task" add column "shared_date" timestamptz;
-- Every existing task is internal. Only the share service ever writes 'Client'.
update "project_task" set "visibility" = 'Internal', "waiting_on_client" = false where "visibility" is null;
alter table "project_task" add constraint "ck_project_task_visibility" check ("visibility" is null or "visibility" in ('Internal', 'Client'));
create index "ix_project_task_client" on "project_task" ("project_id") where "visibility" = 'Client';
`;
