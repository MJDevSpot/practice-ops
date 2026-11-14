/** Fixed-window rate-limit counters (package 0.4). Infrastructure table: written by src/public/ratelimit.ts only. */
export const sql0101PlatformRatelimit = `
create table "rate_limit" (
  "bucket" text not null,
  "window_start" timestamptz not null,
  "hits" integer not null,
  primary key ("bucket", "window_start")
);
`;
