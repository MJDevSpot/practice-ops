/**
 * Phase 7 wave 0 (hand-written, frozen once pushed): job dedupe keys scoped by job kind, step 2 of 2.
 * 0160_p6_3_jobs added the unique index on ("kind", "dedupe_key") and left the old global "ux_job_dedupe_key" because
 * the deployment serving during that build still used `on conflict ("dedupe_key")`. Phase 6 is live and its enqueue has
 * no conflict target, so the deployment serving while this runs works under the pair index alone. After this, two kinds
 * may hold the same key. No data changes: existing rows are already unique on the pair.
 */
export const sql0170Mu1JobDedupeDrop = `
drop index if exists "ux_job_dedupe_key";
`;
