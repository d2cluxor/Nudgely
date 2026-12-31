-- 111: Outcome pricing through Shopify, and a proper wallet entry type for AI voice agent minutes.
--
-- 1. Shopify-billed outcome pricing (H5 follow-up). A brand that pays through Shopify (Billing
--    API, SHOPIFY_PRICING_MODE=billing_api) opts in by approving one Shopify app subscription: a
--    30-day recurring line for the fixed fee plus a usage line capped at the plan's monthly cap.
--    The enrolment is 'pending' until Shopify says the subscription is ACTIVE, then 'active'.
--    New columns keep what Shopify told us; activated_at separates enrolments that really started
--    from approvals that were declined or expired (those never get a statement).
--    Each final statement becomes one usage record (idempotency key per statement); what was
--    charged and any cap note are kept on the statement.
-- 2. wallet_ledger gets the entry type 'voice_minutes' (always a debit). AI voice agent calls
--    were recorded as negative 'adjustment' rows with idempotency key voice:<session>; those rows
--    are re-typed here (only the type changes; amounts, keys and dates stay as they were).

begin;

-- ---------------------------------------------------------------------------------------------
-- 1. Outcome enrolments billed through Shopify
-- ---------------------------------------------------------------------------------------------
alter table outcome_enrolments add column if not exists activated_at timestamptz;
alter table outcome_enrolments add column if not exists shopify_status text;
alter table outcome_enrolments add column if not exists shopify_confirmation_url text;
alter table outcome_enrolments add column if not exists shopify_capped_minor bigint;
alter table outcome_enrolments add column if not exists shopify_test boolean;
-- The flat Shopify plan charge this subscription replaces (cancelled once the new one is ACTIVE).
alter table outcome_enrolments add column if not exists shopify_replaced_gid text;
-- When we cancelled the Shopify subscription after the last statement was charged (opt-out).
alter table outcome_enrolments add column if not exists shopify_cancelled_at timestamptz;

do $$ begin
  alter table outcome_enrolments add constraint outcome_enrolments_shopify_status_check
    check (shopify_status is null or shopify_status in ('pending', 'active', 'frozen', 'declined', 'expired', 'cancelled', 'uninstalled', 'failed'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table outcome_enrolments add constraint outcome_enrolments_shopify_url_check
    check (shopify_confirmation_url is null or (shopify_confirmation_url ~ '^https://' and length(shopify_confirmation_url) <= 1000));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table outcome_enrolments add constraint outcome_enrolments_shopify_cap_check
    check (shopify_capped_minor is null or shopify_capped_minor > 0);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table outcome_enrolments add constraint outcome_enrolments_shopify_replaced_check
    check (shopify_replaced_gid is null or shopify_replaced_gid ~ '^gid://shopify/AppSubscription/[0-9]{1,20}$');
exception when duplicate_object then null; end $$;
do $$ begin
  alter table outcome_enrolments add constraint outcome_enrolments_channel_status_check
    check (channel = 'shopify' or shopify_status is null);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table outcome_enrolments add constraint outcome_enrolments_active_started_check
    check (status <> 'active' or activated_at is not null) not valid;
exception when duplicate_object then null; end $$;

-- Enrolments from 108 (all direct and active from the start).
update outcome_enrolments set activated_at = started_at where activated_at is null and status <> 'pending' and channel = 'direct';
alter table outcome_enrolments validate constraint outcome_enrolments_active_started_check;

create index if not exists outcome_enrolments_shopify_idx on outcome_enrolments (workspace_id, shopify_status)
  where channel = 'shopify';

-- ---------------------------------------------------------------------------------------------
-- 2. What a Shopify usage record charged
-- ---------------------------------------------------------------------------------------------
alter table outcome_statements add column if not exists shopify_charged_minor bigint;
alter table outcome_statements add column if not exists charge_note text;
do $$ begin
  alter table outcome_statements add constraint outcome_statements_shopify_charged_check
    check (shopify_charged_minor is null or shopify_charged_minor >= 0);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table outcome_statements add constraint outcome_statements_charge_note_check
    check (charge_note is null or length(charge_note) <= 500);
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------------------------------------
-- 3. wallet_ledger: 'voice_minutes'
-- ---------------------------------------------------------------------------------------------
alter table wallet_ledger drop constraint if exists wallet_ledger_entry_type_check;
alter table wallet_ledger add constraint wallet_ledger_entry_type_check
  check (entry_type in ('topup', 'message_debit', 'refund', 'adjustment', 'reversal', 'gateway_fee', 'promo_credit',
                        'voice_minutes'));
do $$ begin
  alter table wallet_ledger add constraint wallet_ledger_voice_minutes_debit_check
    check (entry_type <> 'voice_minutes' or amount < 0);
exception when duplicate_object then null; end $$;

-- Re-type the AI voice agent debits written before this migration. The ledger is append-only
-- (010); the guard is lifted for this one statement inside this transaction only.
do $$
begin
  if exists (select 1 from wallet_ledger where entry_type = 'adjustment' and idempotency_key like 'voice:%' and amount < 0) then
    alter table wallet_ledger disable trigger wallet_ledger_no_update_delete;
    update wallet_ledger set entry_type = 'voice_minutes'
     where entry_type = 'adjustment' and idempotency_key like 'voice:%' and amount < 0;
    alter table wallet_ledger enable trigger wallet_ledger_no_update_delete;
  end if;
end $$;

create index if not exists wallet_ledger_voice_idx on wallet_ledger (workspace_id, created_at)
  where entry_type = 'voice_minutes';

commit;
