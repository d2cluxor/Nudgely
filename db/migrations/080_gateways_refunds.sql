-- 080_gateways_refunds.sql — Cashfree and PayU next to Razorpay, refunds through the gateway,
-- and Cashfree for Nudgely's own plan payments.
--
-- Gateways: a brand connects ONE gateway at a time (Razorpay, Cashfree or PayU) with its own
-- keys; the secret goes into the credential vault and the money always goes to the brand's own
-- account. The key id format depends on the gateway: Razorpay `rzp_test_`/`rzp_live_`, a
-- Cashfree app id (sandbox ones start with TEST), a PayU merchant key (the brand says whether
-- it is a test key).
--
-- Refunds: an owner or admin refunds a paid link in full or in part. Each refund is a row here;
-- its id is sent to the gateway as the idempotency key / refund reference, so a retry never
-- refunds twice. The worker submits refunds the web request could not, and polls pending ones
-- until the gateway says processed or failed. The gateway's payment reference (Razorpay payment
-- id, Cashfree order id, PayU mihpayid) is kept on the link when it is seen paid.

begin;

-- Gateways ---------------------------------------------------------------------------------------
alter table payment_gateways drop constraint if exists payment_gateways_provider_check;
alter table payment_gateways add constraint payment_gateways_provider_check
  check (provider in ('razorpay', 'cashfree', 'payu'));
alter table payment_gateways drop constraint if exists payment_gateways_key_id_check;
alter table payment_gateways add constraint payment_gateways_key_id_check check (
  (provider = 'razorpay' and key_id ~ '^rzp_(test|live)_[A-Za-z0-9]{6,32}$')
  or (provider = 'cashfree' and key_id ~ '^[A-Za-z0-9]{8,64}$')
  or (provider = 'payu' and key_id ~ '^[A-Za-z0-9]{4,32}$'));

-- Links: what a refund is made against.
alter table payment_links add column if not exists provider_payment_ref text;
alter table payment_links drop constraint if exists payment_links_provider_payment_ref_check;
alter table payment_links add constraint payment_links_provider_payment_ref_check
  check (provider_payment_ref is null or provider_payment_ref ~ '^[A-Za-z0-9_-]{1,64}$');

-- Refunds ----------------------------------------------------------------------------------------
create table if not exists payment_refunds (
  id                  uuid primary key default app.uuid_v7(),
  workspace_id        uuid not null references workspaces(id) on delete cascade,
  payment_link_id     uuid not null,
  gateway_id          uuid not null,
  provider            text not null check (provider in ('razorpay', 'cashfree', 'payu')),
  amount              numeric(14,2) not null check (amount > 0),
  status              text not null default 'pending' check (status in ('pending', 'processed', 'failed')),
  reason              text check (reason is null or char_length(reason) <= 200),
  provider_refund_id  text check (provider_refund_id is null or provider_refund_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  provider_status     text,
  test_mode           boolean not null default false,
  attempts            int not null default 0,
  last_error          text,
  check_after         timestamptz,
  created_by          uuid references users(id) on delete set null,
  created_at          timestamptz not null default now(),
  processed_at        timestamptz,
  updated_at          timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, payment_link_id) references payment_links (workspace_id, id) on delete cascade,
  foreign key (workspace_id, gateway_id) references payment_gateways (workspace_id, id)
);
create index if not exists payment_refunds_link_idx on payment_refunds (workspace_id, payment_link_id);
create index if not exists payment_refunds_open_idx on payment_refunds (workspace_id, check_after)
  where status = 'pending';
select app.apply_tenant_rls('payment_refunds', 'select, insert, update');

-- Workspaces whose gateway links need creating or checking, or whose refunds need sending or
-- checking.
create or replace function app.workspaces_with_payment_work(p_limit int default 200)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select w from (
    select l.workspace_id as w from payment_links l
     where l.gateway_id is not null and l.status = 'created'
       and (l.expires_at is null or l.expires_at > now() - interval '1 hour')
       and ((l.provider_ref is null and l.provision_attempts < 5)
            or l.check_requested_at is not null
            or l.check_after is null or l.check_after <= now())
    union
    select r.workspace_id from payment_refunds r
     where r.status = 'pending' and r.created_at > now() - interval '30 days'
       and (r.check_after is null or r.check_after <= now())
       and (r.provider_refund_id is not null or r.attempts < 5)
  ) x
  limit least(greatest(p_limit, 1), 1000)
$$;

drop policy if exists definer_read on payment_refunds;
create policy definer_read on payment_refunds for select to app_definer using (true);
grant select (workspace_id, status, created_at, check_after, provider_refund_id, attempts) on payment_refunds to app_definer;
alter function app.workspaces_with_payment_work(int) owner to app_definer;
revoke all on function app.workspaces_with_payment_work(int) from public;
grant execute on function app.workspaces_with_payment_work(int) to app_user;

-- Nudgely's own plan payments: Cashfree as well as Razorpay ----------------------------------------
alter table payment_transactions drop constraint if exists payment_transactions_provider_check;
alter table payment_transactions add constraint payment_transactions_provider_check
  check (provider in ('razorpay', 'cashfree', 'shopify_billing', 'bank_transfer', 'sandbox'));

create or replace function app.workspaces_with_open_payments(p_limit int)
returns setof uuid
language sql stable security definer set search_path = public, app
as $$
  select distinct workspace_id from payment_transactions
   where status = 'created' and provider in ('razorpay', 'cashfree', 'sandbox')
     and created_at > now() - interval '3 days'
   limit least(greatest(p_limit, 1), 1000)
$$;
alter function app.workspaces_with_open_payments(int) owner to app_definer;
revoke all on function app.workspaces_with_open_payments(int) from public;
grant execute on function app.workspaces_with_open_payments(int) to app_user;

commit;
