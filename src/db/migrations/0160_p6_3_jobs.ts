/**
 * Phase 6 6.J (hand-written, frozen once pushed): job dedupe keys scoped by job kind, step 1 of 2.
 * The unique index on "job"("dedupe_key") makes keys global, so two kinds using the same key (attr.deal and ads.convert
 * on "<deal>:Won") silently swallow one job. This adds a unique index on ("kind", "dedupe_key") for live rows (keys stay
 * null-distinct). It does NOT drop "ux_job_dedupe_key": migrations run in vercel-build while the previous deployment
 * still serves, and that code's `on conflict ("dedupe_key")` needs the old index, so dropping it here would fail every
 * enqueue until promotion. The cross-kind fix therefore takes effect only when the old index is dropped, in a recorded
 * follow-up migration for the first deploy after Phase 6 is live. Existing rows are unique on the key alone, so they are
 * unique on the pair too: no data changes, and a job queued before either step still blocks the same kind and key.
 */
export const sql0160P63Jobs = `
create unique index if not exists "ux_job_kind_dedupe_key" on "job" ("kind", "dedupe_key") where not "is_deleted";
`;
