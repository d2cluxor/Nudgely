-- 008_billing.sql — plans (global), subscriptions, invoices, wallets, wallet_ledger (append-only),
-- usage_counters, payment_transactions. All money in numeric; INR unless stated.

begin;

create table if not exists plans (
  id                     uuid primary key default app.uuid_v7(),
  code                   text not null unique check (code ~ '^[a-z0-9_]+$'),
  name                   text not null,
  price_inr_monthly      numeric(12,2),            -- null = custom (Enterprise)
  price_inr_annual_pm    numeric(12,2),            -- per-month price when billed annually
  price_usd_monthly      numeric(12,2),            -- Shopify Billing channel (USD)
  is_hypothesis          boolean not null default true,   -- doc 00 §5: prices are HYPOTHESIS
  limits                 jsonb not null,           -- contacts, mtu, seats, api_rpm, webhook_endpoints ...
  features               jsonb not null default '{}',  -- NOT used to gate API/webhooks/RBAC (doc 00 §5)
  is_public              boolean not null default true,
  sort_order             int not null default 0,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);

create table if not exists subscriptions (
  id                         uuid primary key default app.uuid_v7(),
  workspace_id               uuid not null references workspaces(id) on delete cascade,
  plan_id                    uuid not null references plans(id),
  billing_channel            billing_channel not null,
  status                     text not null check (status in ('trialing', 'active', 'past_due', 'paused', 'cancelled')),
  external_subscription_id   text,          -- Razorpay subscription id / Shopify AppSubscription GID
  interval                   text not null default 'month' check (interval in ('month', 'year')),
  current_period_start       timestamptz,
  current_period_end         timestamptz,
  trial_ends_at              timestamptz,
  cancel_at                  timestamptz,
  cancelled_at               timestamptz,
  created_at                 timestamptz not null default now(),
  updated_at                 timestamptz not null default now(),
  unique (workspace_id, id)
);
create unique index if not exists subscriptions_one_live_uq on subscriptions (workspace_id)
  where status in ('trialing', 'active', 'past_due', 'paused');

create table if not exists invoices (
  id                 uuid primary key default app.uuid_v7(),
  workspace_id       uuid not null references workspaces(id) on delete restrict,
  subscription_id    uuid,
  invoice_number     text not null unique,      -- GST invoice series (platform-wide)
  billing_channel    billing_channel not null,
  status             text not null check (status in ('draft', 'open', 'paid', 'void', 'uncollectible')),
  currency           char(3) not null default 'INR',
  subtotal           numeric(14,2) not null,
  tax_total          numeric(14,2) not null default 0,   -- GST
  total              numeric(14,2) not null,
  buyer_gstin        text,
  place_of_supply    text,
  period_start       date,
  period_end         date,
  issued_at          timestamptz,
  due_at             timestamptz,
  paid_at            timestamptz,
  pdf_storage_path   text,                      -- Supabase Storage: invoices/<workspace_id>/<number>.pdf
  external_id        text,
  lines              jsonb not null default '[]',
  created_at         timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, subscription_id) references subscriptions (workspace_id, id)
);

create table if not exists wallets (
  id                       uuid primary key default app.uuid_v7(),
  workspace_id             uuid not null unique references workspaces(id) on delete restrict,
  currency                 char(3) not null default 'INR',
  balance_cached           numeric(14,4) not null default 0,  -- cache only; truth = sum(wallet_ledger.amount)
  balance_cached_at        timestamptz,
  low_balance_threshold    numeric(14,2) not null default 500,
  status                   text not null default 'active' check (status in ('active', 'frozen')),
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),
  unique (workspace_id, id)
);

create table if not exists payment_transactions (
  id                    uuid primary key default app.uuid_v7(),
  workspace_id          uuid not null references workspaces(id) on delete restrict,
  provider              text not null check (provider in ('razorpay', 'shopify_billing', 'bank_transfer')),
  purpose               text not null check (purpose in ('wallet_topup', 'subscription', 'invoice')),
  external_payment_id   text,
  invoice_id            uuid,
  method                text,                      -- upi, card, netbanking, bank_transfer
  amount                numeric(14,2) not null check (amount > 0),
  fee_amount            numeric(14,2) not null default 0,
  tax_amount            numeric(14,2) not null default 0,
  currency              char(3) not null default 'INR',
  status                text not null check (status in ('created', 'authorized', 'captured', 'failed', 'refunded')),
  raw                   jsonb,
  created_at            timestamptz not null default now(),
  captured_at           timestamptz,
  unique (workspace_id, id),
  foreign key (workspace_id, invoice_id) references invoices (workspace_id, id)
);
create unique index if not exists payment_transactions_ext_uq on payment_transactions (provider, external_payment_id)
  where external_payment_id is not null;

-- wallet_ledger: append-only money movements (guards in 010). Signed amounts:
-- credit > 0 (topup, refund, promo), debit < 0 (message charge, fee). Corrections are
-- new 'reversal' rows pointing at the original; rows are never updated or deleted.
create table if not exists wallet_ledger (
  id                       uuid primary key default app.uuid_v7(),
  workspace_id             uuid not null,
  wallet_id                uuid not null,
  entry_type               text not null check (entry_type in ('topup', 'message_debit', 'refund', 'adjustment',
                                                              'reversal', 'gateway_fee', 'promo_credit')),
  amount                   numeric(14,4) not null check (amount <> 0),
  currency                 char(3) not null default 'INR',
  payment_transaction_id   uuid,
  message_charge_id        uuid,
  reverses_entry_id        uuid,
  idempotency_key          text not null,
  description              text,
  actor_type               actor_type not null default 'system',
  actor_id                 uuid,
  created_at               timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, idempotency_key),
  check ((entry_type = 'reversal') = (reverses_entry_id is not null)),
  check (entry_type not in ('topup', 'refund', 'promo_credit') or amount > 0),
  check (entry_type not in ('message_debit', 'gateway_fee') or amount < 0),
  foreign key (workspace_id, wallet_id) references wallets (workspace_id, id),
  foreign key (workspace_id, payment_transaction_id) references payment_transactions (workspace_id, id),
  foreign key (workspace_id, message_charge_id) references message_charges (workspace_id, id),
  foreign key (workspace_id, reverses_entry_id) references wallet_ledger (workspace_id, id)
);
create index if not exists wallet_ledger_wallet_idx on wallet_ledger (workspace_id, wallet_id, created_at);

-- one wallet debit per message charge line (debits link ledger -> charge, never the reverse)
create unique index if not exists wallet_ledger_charge_uq on wallet_ledger (workspace_id, message_charge_id)
  where message_charge_id is not null and entry_type = 'message_debit';

-- Derived balance (truth). security_invoker so RLS of the caller applies.
create or replace view wallet_balances with (security_invoker = true) as
  select w.workspace_id, w.id as wallet_id, w.currency,
         coalesce(sum(l.amount), 0)::numeric(14,4) as balance,
         count(l.id) as entries
    from wallets w
    left join wallet_ledger l on l.workspace_id = w.workspace_id and l.wallet_id = w.id
   group by w.workspace_id, w.id, w.currency;

create table if not exists usage_counters (
  id             uuid primary key default app.uuid_v7(),
  workspace_id   uuid not null references workspaces(id) on delete cascade,
  period_start   date not null,
  metric         text not null check (metric in ('contacts', 'mtu', 'seats', 'messages_whatsapp', 'messages_email',
                                                 'messages_sms', 'api_calls', 'webhook_deliveries', 'ai_resolutions')),
  value          bigint not null default 0 check (value >= 0),
  updated_at     timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, period_start, metric)
);

create or replace trigger plans_updated_at before update on plans for each row execute function app.set_updated_at();
create or replace trigger subscriptions_updated_at before update on subscriptions for each row execute function app.set_updated_at();
create or replace trigger wallets_updated_at before update on wallets for each row execute function app.set_updated_at();

commit;
