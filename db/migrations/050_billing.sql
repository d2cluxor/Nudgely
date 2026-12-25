-- 050: plans you can buy, GST invoices, wallet top-ups and what stops when a brand has not paid
-- (BUILD-PLAN A8, doc 13). Tables come from 008/012; this adds what paying needs.
--
-- Payment model in this release: each plan period is paid up front through a Razorpay payment
-- link on Nudgely's own account (UPI, card, net banking), renewed by the merchant from Billing
-- with reminders. Card/UPI autopay mandates and Shopify Billing come later (doc 13 §6).
-- Prices are HYPOTHESIS (doc 13 §3); GST treatment is to be confirmed by a CA (doc 13 §12).

begin;

-- Plans: annual price per year, monthly messages handled (MMH, doc 13 §3.2), trial caps (§5.1).
alter table plans add column if not exists price_inr_annual numeric(12,2);
update plans set price_inr_annual = 24990, price_inr_annual_pm = 2083, price_usd_monthly = 29,
                 limits = limits || '{"mmh": 15000, "contacts": 5000, "seats": 3}' where code = 'starter';
update plans set price_inr_annual = 59990, price_inr_annual_pm = 4999, price_usd_monthly = 69,
                 limits = limits || '{"mmh": 75000, "contacts": 25000, "seats": 8}' where code = 'growth';
update plans set price_inr_annual = 149990, price_inr_annual_pm = 12499, price_usd_monthly = 179,
                 limits = limits || '{"mmh": 300000, "contacts": 100000, "seats": 20}' where code = 'scale';
update plans set limits = limits || '{"mmh": 2000, "contacts": 2000, "seats": 3}' where code = 'trial';

-- Subscriptions: a downgrade waits for the period end; billing_hold says what is paused.
alter table subscriptions add column if not exists scheduled_plan_id uuid references plans(id);
alter table subscriptions add column if not exists scheduled_interval text check (scheduled_interval in ('month', 'year'));
alter table subscriptions add column if not exists cancel_at_period_end boolean not null default false;
alter table subscriptions add column if not exists billing_hold text not null default 'none'
  check (billing_hold in ('none', 'marketing', 'all'));
alter table subscriptions add column if not exists billing_hold_since timestamptz;
alter table subscriptions add column if not exists reminded_at timestamptz;

-- Payments: what the payment is for, and the gateway link it is collected through.
alter table payment_transactions drop constraint if exists payment_transactions_provider_check;
alter table payment_transactions add constraint payment_transactions_provider_check
  check (provider in ('razorpay', 'shopify_billing', 'bank_transfer', 'sandbox'));
alter table payment_transactions add column if not exists intent jsonb not null default '{}';
alter table payment_transactions add column if not exists link_id text;
alter table payment_transactions add column if not exists link_url text;
alter table payment_transactions add column if not exists expires_at timestamptz;
alter table payment_transactions add column if not exists created_by uuid;
create index if not exists payment_transactions_open_idx on payment_transactions (created_at)
  where status = 'created';

-- Invoices: tax split and snapshots of both parties as they were on the invoice date.
alter table invoices add column if not exists invoice_type text not null default 'tax_invoice'
  check (invoice_type in ('tax_invoice', 'credit_note'));
alter table invoices add column if not exists supplier jsonb;
alter table invoices add column if not exists buyer jsonb;
alter table invoices add column if not exists sac text;
alter table invoices add column if not exists cgst numeric(14,2) not null default 0;
alter table invoices add column if not exists sgst numeric(14,2) not null default 0;
alter table invoices add column if not exists igst numeric(14,2) not null default 0;
alter table invoices add column if not exists payment_transaction_id uuid;
alter table invoices add column if not exists purpose text;

-- Invoice lines are written with the invoice (rows are never updated).
grant insert on invoice_lines to app_user;

-- One invoice series for the whole platform, sequential per financial year (doc 13 §12.1).
create table if not exists invoice_sequences (
  fy        text primary key check (fy ~ '^[0-9]{4}$'),
  last_seq  int not null default 0
);
alter table invoice_sequences enable row level security;
alter table invoice_sequences force row level security;

create or replace function app.next_invoice_seq(p_fy text)
returns int
language sql volatile security definer set search_path = public, app
as $$
  insert into invoice_sequences (fy, last_seq) values (p_fy, 1)
  on conflict (fy) do update set last_seq = invoice_sequences.last_seq + 1
  returning last_seq
$$;

drop policy if exists definer_all on invoice_sequences;
create policy definer_all on invoice_sequences for all to app_definer using (true) with check (true);
grant select, insert, update on invoice_sequences to app_definer;
alter function app.next_invoice_seq(text) owner to app_definer;
revoke all on function app.next_invoice_seq(text) from public;
grant execute on function app.next_invoice_seq(text) to app_user;

-- What may be sent right now: 'ok', 'marketing_paused' (order updates still go) or 'paused'.
-- A console suspension and an unpaid hold both count; neither undoes the other.
create or replace function app.workspace_send_standing(p_ws uuid)
returns text
language sql stable security definer set search_path = public, app
as $$
  select case
    when w.id is null or w.status in ('suspended', 'closed') or w.closed_at is not null then 'paused'
    when s.billing_hold = 'all' then 'paused'
    when s.billing_hold = 'marketing' then 'marketing_paused'
    else 'ok' end
  from (select p_ws as id) x
  left join workspaces w on w.id = x.id
  left join lateral (select billing_hold from subscriptions where workspace_id = p_ws
                      and status in ('trialing', 'active', 'past_due', 'paused')
                      order by created_at desc limit 1) s on true
$$;

create or replace function app.workspace_can_send(p_ws uuid)
returns boolean
language sql stable security definer set search_path = public, app
as $$
  select app.workspace_send_standing(p_ws) <> 'paused'
$$;

alter function app.workspace_send_standing(uuid) owner to app_staff;
revoke all on function app.workspace_send_standing(uuid) from public;
grant execute on function app.workspace_send_standing(uuid) to app_user, app_staff;

-- The worker's billing sweeps: workspaces whose trial or paid period needs attention, and open
-- payments to check with the gateway.
create or replace function app.workspaces_for_billing(p_limit int)
returns setof uuid
language sql stable security definer set search_path = public, app
as $$
  select s.workspace_id from subscriptions s
   where s.status in ('trialing', 'active', 'past_due', 'paused')
     and coalesce(case when s.status = 'trialing' then s.trial_ends_at else s.current_period_end end, now())
         < now() + interval '7 days'
   order by s.updated_at
   limit least(greatest(p_limit, 1), 1000)
$$;

create or replace function app.workspaces_with_open_payments(p_limit int)
returns setof uuid
language sql stable security definer set search_path = public, app
as $$
  select distinct workspace_id from payment_transactions
   where status = 'created' and provider in ('razorpay', 'sandbox')
     and created_at > now() - interval '3 days'
   limit least(greatest(p_limit, 1), 1000)
$$;

alter function app.workspaces_for_billing(int) owner to app_definer;
alter function app.workspaces_with_open_payments(int) owner to app_definer;
revoke all on function app.workspaces_for_billing(int) from public;
revoke all on function app.workspaces_with_open_payments(int) from public;
grant execute on function app.workspaces_for_billing(int), app.workspaces_with_open_payments(int) to app_user;

-- The console's brand page shows the plan; staff also see wallets and invoices read-only.
drop policy if exists staff_read on invoices;
create policy staff_read on invoices for select to app_staff using (true);
grant select on invoices to app_staff;

commit;
