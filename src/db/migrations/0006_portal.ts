/** Generated from the object registry by scripts/gen-migration.ts, then frozen. */
export const sql0006Portal = `
create table "portal_access" (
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
  "contact_id" text not null,
  "project_id" text not null,
  "is_active" boolean,
  "invited_by_id" text,
  "invited_date" timestamptz,
  "clerk_user_id" text,
  "last_seen_date" timestamptz
);
alter table "portal_access" add constraint "fk_portal_access_owner_id" foreign key ("owner_id") references "app_user" ("id");
alter table "portal_access" add constraint "fk_portal_access_created_by_id" foreign key ("created_by_id") references "app_user" ("id");
alter table "portal_access" add constraint "fk_portal_access_last_modified_by_id" foreign key ("last_modified_by_id") references "app_user" ("id");
alter table "portal_access" add constraint "fk_portal_access_contact_id" foreign key ("contact_id") references "contact" ("id");
create index "ix_portal_access_contact_id" on "portal_access" ("contact_id");
alter table "portal_access" add constraint "fk_portal_access_project_id" foreign key ("project_id") references "project" ("id");
create index "ix_portal_access_project_id" on "portal_access" ("project_id");
alter table "portal_access" add constraint "fk_portal_access_invited_by_id" foreign key ("invited_by_id") references "app_user" ("id");
create index "ix_portal_access_invited_by_id" on "portal_access" ("invited_by_id");
create unique index "ux_portal_access_contact_id_project_id" on "portal_access" ("contact_id", "project_id") where not "is_deleted";
create index "ix_portal_access_modstamp" on "portal_access" ("system_modstamp");
`;
