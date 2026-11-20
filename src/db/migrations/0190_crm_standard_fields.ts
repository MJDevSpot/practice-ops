/** Generated from the object registry by scripts/gen-migration.ts, then frozen. */
export const sql0190CrmStandardFields = `
alter table "account" add column "shipping_street" text;
alter table "account" add column "shipping_city" text;
alter table "account" add column "shipping_state" text;
alter table "account" add column "shipping_postal_code" text;
alter table "account" add column "shipping_country" text;
alter table "account" add column "account_number" text;
alter table "account" add column "site" text;
alter table "account" add column "annual_revenue" bigint;
alter table "account" add column "number_of_employees" integer;
alter table "account" add column "rating" text;
alter table "account" add column "ownership" text;
alter table "account" add column "account_source" text;
alter table "contact" add column "salutation" text;
alter table "contact" add column "reports_to_id" text;
alter table "contact" add constraint "fk_contact_reports_to_id" foreign key ("reports_to_id") references "contact" ("id");
create index "ix_contact_reports_to_id" on "contact" ("reports_to_id");
alter table "contact" add column "mailing_street" text;
alter table "contact" add column "mailing_city" text;
alter table "contact" add column "mailing_state" text;
alter table "contact" add column "mailing_postal_code" text;
alter table "contact" add column "mailing_country" text;
alter table "contact" add column "birthdate" date;
alter table "contact" add column "assistant_name" text;
alter table "contact" add column "assistant_phone" text;
alter table "contact" add column "do_not_call" boolean;
alter table "deal" add column "type" text;
alter table "deal" add column "primary_campaign_id" text;
alter table "deal" add constraint "fk_deal_primary_campaign_id" foreign key ("primary_campaign_id") references "campaign" ("id");
create index "ix_deal_primary_campaign_id" on "deal" ("primary_campaign_id");
alter table "deal" add column "expected_revenue" bigint;
-- Hand-added: fill expected revenue for the deals that already exist (amount times probability).
update "deal" set "expected_revenue" = round("amount" * "probability" / 100.0) where "amount" is not null and "probability" is not null;
`;
