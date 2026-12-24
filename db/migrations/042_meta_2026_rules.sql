-- 042: WhatsApp rules that changed in 2026.
--
-- 1. Pricing from status webhooks. Since 1 Oct 2026 service replies are free only for the first
--    1,000 per number per month, and utility templates inside the reply window are charged again.
--    Meta's status webhook says what it charged (pricing.category, pricing.type, pricing.billable),
--    so we store that instead of guessing.
-- 2. Rupee billing. Indian WhatsApp accounts not billed in INR stop delivering on 1 Jan 2027. The
--    account check reads the account's currency from Meta and stores it.
-- 3. Business-scoped user IDs (BSUID). A customer who sets a WhatsApp username can reach us without
--    a phone number; webhooks then carry only their BSUID. Contacts keep it so replies still match.

begin;

alter table messages add column if not exists pricing_type text;
alter table messages add column if not exists billable boolean;

alter table channel_accounts add column if not exists billing_currency text
  check (billing_currency is null or billing_currency ~ '^[A-Z]{3}$');
alter table channel_accounts add column if not exists billing_checked_at timestamptz;

alter table contacts add column if not exists whatsapp_bsuid text
  check (whatsapp_bsuid is null or length(whatsapp_bsuid) between 4 and 128);
create unique index if not exists contacts_ws_bsuid_uq on contacts (workspace_id, whatsapp_bsuid)
  where whatsapp_bsuid is not null and deleted_at is null;

-- Monthly service-reply count per number: messages created this month with Meta's service category.
create index if not exists messages_ws_account_category_idx
  on messages (workspace_id, channel_account_id, created_at)
  where pricing_category = 'service';

commit;
