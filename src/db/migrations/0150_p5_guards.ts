/** Phase 5 guards, partial uniques and indexes (hand-written, frozen once pushed). */
export const sql0150P5Guards = `
-- FormSubmission.ExternalId (li:<lead id>) is unique when set: a replayed lead is a no-op.
create unique index "ux_form_submission_external_id" on "form_submission" ("external_id") where "external_id" is not null;
-- The coalesced unique on attribution_result (deal, moment, model, touchpoint) is generated in 0150_p5_objects.
create index "ix_touchpoint_contact" on "touchpoint" ("contact_id", "occurred_at");
create index "ix_touchpoint_campaign" on "touchpoint" ("campaign_id", "occurred_at");
create index "ix_ad_spend_daily_date_campaign" on "ad_spend_daily" ("date", "campaign_external_id");
create index "ix_attribution_result_campaign" on "attribution_result" ("campaign_id", "moment", "model");
-- Ledger rows have no updated_at; pending and failed uploads are found by status and age.
create index "ix_conversion_upload_status" on "conversion_upload" ("status", "created_date");
create index "ix_ad_entity_campaign" on "ad_entity" ("campaign_id");
-- Only sealed ciphertext: refuse plain Google (ya29.), Meta (EAA) and LinkedIn (AQ) access tokens.
alter table "ad_account" add constraint "ck_ad_account_token_sealed" check (
  "token_ciphertext" is null or not ("token_ciphertext" like 'ya29.%' or "token_ciphertext" like 'EAA%' or "token_ciphertext" like 'AQ%')
);
`;
