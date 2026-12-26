-- 071: app integrations — Shiprocket, GoKwik, Shopflo, Judge.me (BUILD-PLAN C5).
--
-- * app_integrations: one row per brand and app. Each app posts to /webhooks/apps/<webhook_key>
--   (40 hex characters: Shiprocket refuses addresses containing "sr"/"kr"). Shiprocket also
--   sends our token unchanged in x-api-key / Authorization; only its sha256 is kept.
-- * app_integration_events: what arrived and what happened to it (Settings → Integrations);
--   also the dedupe guard (Shiprocket may send an update twice and has no event id).
-- * checkouts.source: abandoned carts from GoKwik / Shopflo go into the same checkouts table as
--   Shopify's, so the cart recovery journey and its abandonment sweep work unchanged.
-- * New journey triggers: delivery_failed (Shiprocket NDR) and review_created (Judge.me).

alter type inbound_provider add value if not exists 'app_webhook';

begin;

create table if not exists app_integrations (
  id               uuid primary key default app.uuid_v7(),
  workspace_id     uuid not null references workspaces(id) on delete cascade,
  app              text not null check (app in ('shiprocket', 'gokwik', 'shopflo', 'judgeme')),
  status           text not null default 'active' check (status in ('active', 'disconnected')),
  webhook_key      text not null unique check (webhook_key ~ '^[0-9a-f]{40}$'),
  secret_hash      text check (secret_hash is null or secret_hash ~ '^[0-9a-f]{64}$'),
  created_by       uuid references users(id) on delete set null,
  created_at       timestamptz not null default now(),
  last_event_at    timestamptz,
  events_received  int not null default 0,
  unique (workspace_id, id),
  unique (workspace_id, app)
);
select app.apply_tenant_rls('app_integrations', 'select, insert, update, delete');

create table if not exists app_integration_events (
  id            uuid primary key default app.uuid_v7(),
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  app           text not null check (app in ('shiprocket', 'gokwik', 'shopflo', 'judgeme')),
  kind          text check (kind is null or length(kind) <= 40),
  status        text not null check (status in ('applied', 'no_match', 'ignored', 'rejected', 'duplicate')),
  reason        text check (reason is null or length(reason) <= 80),
  contact_id    uuid,
  dedupe_key    text check (dedupe_key is null or length(dedupe_key) <= 80),
  summary       jsonb not null default '{}'::jsonb check (jsonb_typeof(summary) = 'object' and pg_column_size(summary) < 4096),
  received_at   timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id)
);
create unique index if not exists app_integration_events_dedupe_uq on app_integration_events (workspace_id, dedupe_key) where dedupe_key is not null;
create index if not exists app_integration_events_recent_idx on app_integration_events (workspace_id, app, received_at desc);
select app.apply_tenant_rls('app_integration_events', 'select, insert, update, delete');

alter table checkouts add column if not exists source text not null default 'shopify'
  check (source in ('shopify', 'gokwik', 'shopflo'));

-- Shiprocket updates are matched to parcels by AWB.
create index if not exists fulfillments_ws_tracking_idx on fulfillments (workspace_id, tracking_number) where tracking_number is not null;

create or replace function app.journey_trigger_types()
returns text[] language sql immutable as $$
  select array['checkout_abandoned', 'order_created', 'order_cod_created', 'order_cod_confirmed', 'order_paid', 'order_cancelled',
               'fulfillment_created', 'fulfillment_status_changed', 'customer_created', 'marketing_consent_granted',
               'product_viewed', 'cart_updated', 'segment_entered', 'api_event', 'date_attribute',
               'back_in_stock', 'price_drop', 'birthday',
               'loyalty_points_earned', 'loyalty_points_expiring', 'loyalty_coupon_issued',
               'loyalty_tier_changed', 'loyalty_referral_reward',
               'delivery_failed', 'review_created']::text[]
$$;

drop policy if exists definer_read on app_integrations;
create policy definer_read on app_integrations for select to app_definer using (true);
grant select (workspace_id, webhook_key, status) on app_integrations to app_definer;

create or replace function app.resolve_workspace_for_ingress(p_provider text, p_external_account_id text)
returns uuid
language plpgsql stable security definer set search_path = public, app
as $$
declare
  v_ws uuid;
  v_is_uuid boolean := p_external_account_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
begin
  if p_provider in ('shopify', 'woocommerce') then
    select s.workspace_id into v_ws from stores s
     where s.shop_domain = p_external_account_id::citext
     order by s.uninstalled_at desc nulls first, s.created_at desc limit 1;
  elsif p_provider = 'meta_whatsapp' then
    select c.workspace_id into v_ws from channel_accounts c
     where c.phone_number_id = p_external_account_id
     order by (c.status = 'disconnected'), c.created_at desc limit 1;
    if v_ws is null then
      select c.workspace_id into v_ws from channel_accounts c
       where c.waba_id = p_external_account_id
       order by (c.status = 'disconnected'), c.created_at desc limit 1;
    end if;
  elsif p_provider = 'meta_instagram' then
    select c.workspace_id into v_ws from channel_accounts c
     where c.instagram_user_id = p_external_account_id and c.channel = 'instagram'
     order by (c.status = 'disconnected'), c.created_at desc limit 1;
  elsif p_provider = 'sms_aggregator' then
    select c.workspace_id into v_ws from channel_accounts c
     where c.sms_webhook_key = p_external_account_id and c.channel = 'sms' limit 1;
  elsif p_provider = 'google_rbm' then
    select c.workspace_id into v_ws from channel_accounts c
     where c.rcs_webhook_key = p_external_account_id and c.channel = 'rcs' limit 1;
  elsif p_provider = 'nector' then
    select l.workspace_id into v_ws from loyalty_connections l
     where l.webhook_key = p_external_account_id and l.status = 'active' limit 1;
  elsif p_provider = 'app_webhook' then
    select a.workspace_id into v_ws from app_integrations a
     where a.webhook_key = p_external_account_id and a.status = 'active' limit 1;
  elsif v_is_uuid and p_provider in ('ses', 'resend') then
    select c.workspace_id into v_ws from channel_accounts c where c.id = p_external_account_id::uuid;
  elsif v_is_uuid and p_provider in ('razorpay', 'shopify_billing', 'storefront_pixel') then
    select w.id into v_ws from workspaces w where w.id = p_external_account_id::uuid;
  end if;
  return v_ws;
end
$$;
alter function app.resolve_workspace_for_ingress(text, text) owner to app_definer;
revoke all on function app.resolve_workspace_for_ingress(text, text) from public;
grant execute on function app.resolve_workspace_for_ingress(text, text) to app_ingress;

commit;
