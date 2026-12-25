-- B9 Pay inside WhatsApp (Meta Payments API — India).
--
-- * wa_pay_settings: one row per brand. The payment configuration is made in WhatsApp Manager
--   (India → Payment configurations) and linked there to the brand's Razorpay, PayU, BillDesk or
--   Zaakpay account, or to their own UPI ID. We keep only its name.
-- * wa_payment_requests: each "Review and pay" order card sent from the inbox. A payment is
--   marked paid only after a lookup at Meta says it was captured for exactly the amount asked;
--   webhooks only make the worker look sooner. The order card then follows the order:
--   processing, shipped, completed (or cancelled before payment).
-- * Sandbox numbers cannot reach Meta: `sim_status` is the simulator's stand-in for the lookup.

create table if not exists wa_pay_settings (
  workspace_id        uuid primary key references workspaces (id) on delete cascade,
  enabled             boolean not null default false,
  provider            text not null default 'razorpay'
                        check (provider in ('razorpay', 'payu', 'billdesk', 'zaakpay', 'upi')),
  configuration_name  text not null default '' check (length(configuration_name) <= 60),
  goods_type          text not null default 'physical-goods' check (goods_type in ('physical-goods', 'digital-goods')),
  expiry_minutes      int not null default 1440 check (expiry_minutes between 5 and 10080),
  -- Send "Payment received" on the order card as soon as a payment is confirmed.
  auto_processing     boolean not null default true,
  updated_by          uuid,
  updated_at          timestamptz not null default now(),
  check (not enabled or configuration_name <> '')
);
select app.apply_tenant_rls('wa_pay_settings', 'select, insert, update');

create table if not exists wa_payment_requests (
  id                  uuid primary key default app.uuid_v7(),
  workspace_id        uuid not null references workspaces (id) on delete cascade,
  contact_id          uuid,
  channel_account_id  uuid not null,
  message_id          uuid,
  order_id            uuid,
  reference_id        text not null check (reference_id ~ '^[A-Za-z0-9_.-]{1,35}$'),
  provider            text not null check (provider in ('razorpay', 'payu', 'billdesk', 'zaakpay', 'upi')),
  configuration_name  text not null check (length(configuration_name) between 1 and 60),
  -- How it went out: an interactive order card, or the "Review and Pay" template.
  sent_as             text not null default 'interactive' check (sent_as in ('interactive', 'template')),
  items               jsonb not null check (jsonb_typeof(items) = 'array'),
  note                text check (length(note) <= 120),
  subtotal_paise      bigint not null check (subtotal_paise >= 0),
  tax_paise           bigint not null default 0 check (tax_paise >= 0),
  shipping_paise      bigint not null default 0 check (shipping_paise >= 0),
  discount_paise      bigint not null default 0 check (discount_paise >= 0),
  total_paise         bigint not null check (total_paise > 0 and total_paise <= 100000000),
  currency            char(3) not null default 'INR' check (currency = 'INR'),
  status              text not null default 'pending' check (status in ('pending', 'paid', 'expired', 'canceled')),
  order_status        text not null default 'pending'
                        check (order_status in ('pending', 'processing', 'partially_shipped', 'shipped', 'completed', 'canceled')),
  -- The last attempt Meta told us about (webhook or lookup).
  transaction_id      text check (length(transaction_id) <= 100),
  pg_transaction_id   text check (length(pg_transaction_id) <= 100),
  method              text check (length(method) <= 30),
  last_attempt_status text check (last_attempt_status in ('pending', 'success', 'failed')),
  last_error          text check (length(last_error) <= 200),
  failed_attempts     int not null default 0,
  -- Verification: when to look the payment up next, and how often we have.
  check_after         timestamptz,
  checks              int not null default 0,
  check_error         text check (length(check_error) <= 200),
  sim_status          text check (sim_status in ('captured', 'failed')),
  expires_at          timestamptz not null,
  paid_at             timestamptz,
  canceled_at         timestamptz,
  created_by          uuid,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, reference_id),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id),
  foreign key (workspace_id, channel_account_id) references channel_accounts (workspace_id, id) on delete cascade,
  foreign key (workspace_id, order_id) references orders (workspace_id, id) on delete set null (order_id)
);
create index if not exists wa_payment_requests_contact_idx on wa_payment_requests (workspace_id, contact_id, created_at desc);
create index if not exists wa_payment_requests_created_idx on wa_payment_requests (workspace_id, created_at desc);
create index if not exists wa_payment_requests_due_idx on wa_payment_requests (check_after) where status = 'pending';
select app.apply_tenant_rls('wa_payment_requests', 'select, insert, update');

-- Brands with payments to look up or expire (the worker's sweep; ids only).
create or replace function app.workspaces_with_wa_payment_work(p_limit int default 200)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select distinct r.workspace_id from wa_payment_requests r
   where r.status = 'pending' and (r.check_after <= now() or r.expires_at <= now())
   limit least(greatest(p_limit, 1), 1000)
$$;

drop policy if exists definer_read on wa_payment_requests;
create policy definer_read on wa_payment_requests for select to app_definer using (true);
grant select (workspace_id, status, check_after, expires_at) on wa_payment_requests to app_definer;

alter function app.workspaces_with_wa_payment_work(int) owner to app_definer;
revoke all on function app.workspaces_with_wa_payment_work(int) from public;
grant execute on function app.workspaces_with_wa_payment_work(int) to app_user;
