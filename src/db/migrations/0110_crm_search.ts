/**
 * Search indexes for CRM objects, generated once from searchExpr(o); frozen. Account gained Domain, so its index is
 * rebuilt here (0101_platform_search stays frozen). Contact's expression is unchanged.
 */
export const sql0110CrmSearch = `
drop index if exists "ix_account_search";
create index "ix_account_search" on "account" using gin ((to_tsvector('simple', coalesce("name",'') || ' ' || coalesce("website",'') || ' ' || coalesce("domain",'') || ' ' || coalesce("description",''))));
create index "ix_deal_search" on "deal" using gin ((to_tsvector('simple', coalesce("name",'') || ' ' || coalesce("description",''))));
create index "ix_activity_search" on "activity" using gin ((to_tsvector('simple', coalesce("name",''))));
`;
