/** Indexes for the job queue's claim query (runnable jobs, and Running jobs whose lock may have expired). */
export const sql0101PlatformJobs = `
create index "ix_job_runnable" on "job" ("run_at") where "status" in ('Queued', 'Failed') and not "is_deleted";
create index "ix_job_stale" on "job" ("locked_until") where "status" = 'Running' and not "is_deleted";
`;
