/**
 * Phase 8 load-test fix (hand-written, index-only, frozen once committed). See docs/build/reports/load-test.md,
 * "Full-scale run on Neon".
 *
 * The erase find for FormSubmission (src/ops/person-data.ts) runs one query per arm: by contact_id, by the person's
 * visitor ids, and lead-gen rows by their answers. The first two arms had no index, so each read every submission.
 * web_event already has ix_web_event_contact_type and ix_web_event_visitor. Plain CREATE INDEX (migrations run in one
 * transaction). Registered last in src/db/client.ts.
 */
export const sql0180P84IndexFormSubmissionPerson = `
create index if not exists "ix_form_submission_contact" on "form_submission" ("contact_id") where "contact_id" is not null;
create index if not exists "ix_form_submission_visitor" on "form_submission" ("visitor_id") where "visitor_id" is not null;
`;
