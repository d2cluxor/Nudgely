-- 040_razorpay.sql — real payment links through the merchant's own Razorpay account (BUILD-PLAN
-- step 5, spike S-5 decided for Razorpay by default).
--
-- The merchant pastes their Razorpay API key id and secret; the secret goes into the credential
-- vault. Journeys keep creating payment_links rows with our own token and short URL
-- (`/pay/<token>` on the link domain), so the WhatsApp message can go out at once. The worker
-- then creates the matching Razorpay link (reference_id = our link id, so a retry never makes a
-- second one) and the pay page redirects to it. Payment is confirmed by polling Razorpay: no
-- webhook to set up, and nothing unsigned is ever trusted. When the customer comes back from
-- Razorpay the pay page asks for an early check.
-- Without a connected gateway, journeys keep using the built-in test provider.

begin;

create table if not exists payment_gateways (
  id               uuid primary key default app.uuid_v7(),
  workspace_id     uuid not null references workspaces(id) on delete cascade,
  provider         text not null check (provider in ('razorpay')),
  mode             text not null check (mode in ('test', 'live')),
  key_id           text not null check (key_id ~ '^rzp_(test|live)_[A-Za-z0-9]{6,32}$'),
  credential_id    uuid not null,
  status           text not null default 'active' check (status in ('active', 'error', 'disconnected')),
  last_error       text,
  connected_by     uuid,
  connected_at     timestamptz not null default now(),
  disconnected_at  timestamptz,
  updated_at       timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, credential_id) references provider_credentials (workspace_id, id)
);
create unique index if not exists payment_gateways_one_live on payment_gateways (workspace_id)
  where status <> 'disconnected';
select app.apply_tenant_rls('payment_gateways', 'select, insert, update');

alter table payment_links add column if not exists gateway_id uuid;
alter table payment_links add column if not exists test_mode boolean not null default false;
alter table payment_links add column if not exists provider_ref text;
alter table payment_links add column if not exists provider_url text;
alter table payment_links add column if not exists provider_status text;
alter table payment_links add column if not exists provision_attempts int not null default 0;
alter table payment_links add column if not exists last_error text;
alter table payment_links add column if not exists check_after timestamptz;
alter table payment_links add column if not exists check_requested_at timestamptz;
alter table payment_links add column if not exists checked_at timestamptz;
do $$ begin
  alter table payment_links add constraint payment_links_gateway_fk
    foreign key (workspace_id, gateway_id) references payment_gateways (workspace_id, id);
exception when duplicate_object then null; end $$;
alter table payment_links drop constraint if exists payment_links_provider_url_check;
alter table payment_links add constraint payment_links_provider_url_check
  check (provider_url is null or provider_url ~ '^https://');
create index if not exists payment_links_gateway_open_idx on payment_links (workspace_id, check_after)
  where gateway_id is not null and status = 'created';

-- Workspaces whose gateway links need creating at Razorpay or checking for payment.
create or replace function app.workspaces_with_payment_work(p_limit int default 200)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select distinct l.workspace_id from payment_links l
   where l.gateway_id is not null and l.status = 'created'
     and (l.expires_at is null or l.expires_at > now() - interval '1 hour')
     and ((l.provider_ref is null and l.provision_attempts < 5)
          or l.check_requested_at is not null
          or l.check_after is null or l.check_after <= now())
   limit least(greatest(p_limit, 1), 1000)
$$;

-- What the pay page shows for any provider. Null for an unknown token. Never personal data.
-- For a gateway link, `redirect` is the gateway's payment page once it exists.
create or replace function app.payment_link_page(p_token text)
returns jsonb
language plpgsql stable security definer set search_path = public, app
as $$
declare
  r record;
begin
  if p_token is null or p_token !~ '^[A-Za-z0-9]{24}$' then
    return null;
  end if;
  select l.provider::text as provider, l.amount, l.discount_amount, l.currency, l.status, l.expires_at,
         l.paid_at, l.provider_url, l.test_mode, o.order_number, o.cancelled_at, w.name as shop
    into r
    from payment_links l
    join orders o on o.workspace_id = l.workspace_id and o.id = l.order_id
    join workspaces w on w.id = l.workspace_id
   where l.provider_link_id = p_token;
  if not found then
    return null;
  end if;
  return jsonb_build_object(
    'provider', r.provider,
    'test', r.provider = 'test' or r.test_mode,
    'shop', r.shop,
    'order_number', r.order_number,
    'amount', r.amount,
    'discount', r.discount_amount,
    'currency', r.currency,
    'redirect', r.provider_url,
    'status', case
      when r.status = 'paid' then 'paid'
      when r.status <> 'created' or r.cancelled_at is not null then 'closed'
      when r.expires_at is not null and r.expires_at <= now() then 'expired'
      else 'open' end);
end
$$;

-- The customer is back from the gateway: check this link at the next worker pass.
create or replace function app.request_payment_link_check(p_token text)
returns boolean
language plpgsql volatile security definer set search_path = public, app
as $$
begin
  if p_token is null or p_token !~ '^[A-Za-z0-9]{24}$' then
    return false;
  end if;
  update payment_links set check_requested_at = now()
   where provider_link_id = p_token and gateway_id is not null and status = 'created'
     and (check_requested_at is null or check_requested_at < now() - interval '20 seconds');
  return found;
end
$$;

grant update (check_requested_at) on payment_links to app_definer;

alter function app.workspaces_with_payment_work(int) owner to app_definer;
alter function app.payment_link_page(text) owner to app_definer;
alter function app.request_payment_link_check(text) owner to app_definer;
revoke all on function app.workspaces_with_payment_work(int) from public;
revoke all on function app.payment_link_page(text) from public;
revoke all on function app.request_payment_link_check(text) from public;
grant execute on function app.workspaces_with_payment_work(int) to app_user;
grant execute on function app.payment_link_page(text), app.request_payment_link_check(text) to app_ingress, app_user;

commit;
