/** One GIN expression index per searchable object. Generated once from searchExpr(o); frozen. */
export const sql0101PlatformSearch = `
create index "ix_account_search" on "account" using gin ((to_tsvector('simple', coalesce("name",'') || ' ' || coalesce("website",'') || ' ' || coalesce("description",''))));
create index "ix_contact_search" on "contact" using gin ((to_tsvector('simple', coalesce("name",'') || ' ' || coalesce("email",'') || ' ' || coalesce("title",'') || ' ' || coalesce("description",''))));
create index "ix_contract_search" on "contract" using gin ((to_tsvector('simple', coalesce("name",'') || ' ' || coalesce("contract_number",'') || ' ' || coalesce("description",''))));
create index "ix_project_search" on "project" using gin ((to_tsvector('simple', coalesce("name",'') || ' ' || coalesce("project_number",'') || ' ' || coalesce("description",''))));
create index "ix_project_task_search" on "project_task" using gin ((to_tsvector('simple', coalesce("name",'') || ' ' || coalesce("task_number",'') || ' ' || coalesce("description",''))));
`;
