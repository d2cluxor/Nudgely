-- 116: the Shopify charge's real renewal date, for the overlap credit (migration 115).
--
-- Shopify runs one 30-day billing cycle per store, and a new charge can join that cycle part-way,
-- so renewals counted from the approval day can be off. The daily outcome sync now keeps the
-- charge's currentPeriodEnd from Shopify, and renewals are counted from it when known.
-- (checked 2 Jan 2027: shopify.dev/docs/apps/launch/billing/subscription-billing)

alter table outcome_enrolments add column if not exists shopify_period_end timestamptz;

comment on column outcome_enrolments.shopify_period_end is
  'Last currentPeriodEnd Shopify reported for this enrolment''s charge; anchors the 30-day renewals for the overlap credit.';
