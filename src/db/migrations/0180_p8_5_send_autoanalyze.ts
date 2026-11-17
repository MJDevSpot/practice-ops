/**
 * Phase 8 load-test fix B2 (hand-written, frozen once committed). See docs/build/reports/load-test.md, "Full-scale run on
 * Neon".
 *
 * Auto-analyze waits for 10% of a table to change; on a million sends a 100,000-recipient snapshot barely reaches it, so
 * the statistics still say "no queued sends" and the gate's frequency-cap read scans every queued send. Analyze `send`
 * after 5,000 + 2% of its rows change. An engine that does not support storage parameters skips this (the block ignores
 * feature_not_supported) and still migrates. Registered last in src/db/client.ts.
 */
export const sql0180P85SendAutoanalyze = `
do $$
begin
  alter table "send" set (autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 5000);
exception when feature_not_supported then
  null;
end
$$;
`;
