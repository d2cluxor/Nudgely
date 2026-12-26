-- 070: loyalty programs, Nector first (BUILD-PLAN C4).
--
-- * loyalty_connections: one per brand. Nector posts to /webhooks/loyalty/nector/<webhook_key>;
--   the key routes the event, and the worker also checks the x-nudgely-secret header against
--   secret_hash (sha256) before using it. Nector's own signing is not documented.
-- * contact_loyalty: the latest points balance, tier and referral link per contact.
-- * loyalty_events: what arrived and what happened to it (shown in Settings → Loyalty); also
--   the dedupe guard, since Nector events carry no id.
-- * Points earned, points expiring, coupon issued, tier changed and referral reward become
--   domain events that start journeys (new trigger types below).

alter type inbound_provider add value if not exists 'nector';

begin;

create table if not exists loyalty_connections (
  id               uuid primary key default app.uuid_v7(),
  workspace_id     uuid not null unique references workspaces(id) on delete cascade,
  provider         text not null default 'nector' check (provider in ('nector')),
  status           text not null default 'active' check (status in ('active', 'disconnected')),
  webhook_key      text not null unique check (webhook_key ~ '^[A-Za-z0-9_-]{24,64}$'),
  secret_hash      text not null check (secret_hash ~ '^[0-9a-f]{64}$'),
  created_by       uuid references users(id) on delete set null,
  created_at       timestamptz not null default now(),
  last_event_at    timestamptz,
  events_received  int not null default 0,
  unique (workspace_id, id)
);
select app.apply_tenant_rls('loyalty_connections', 'select, insert, update, delete');

create table if not exists contact_loyalty (
  id             uuid primary key default app.uuid_v7(),
  workspace_id   uuid not null references workspaces(id) on delete cascade,
  contact_id     uuid not null,
  provider       text not null default 'nector' check (provider in ('nector')),
  points         numeric(14, 2),
  tier           text check (tier is null or length(tier) <= 60),
  referral_code  text check (referral_code is null or length(referral_code) <= 60),
  referral_link  text check (referral_link is null or length(referral_link) <= 500),
  points_name    text check (points_name is null or length(points_name) <= 60),
  updated_at     timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, contact_id),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade
);
select app.apply_tenant_rls('contact_loyalty', 'select, insert, update, delete');

create table if not exists loyalty_events (
  id            uuid primary key default app.uuid_v7(),
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  provider      text not null default 'nector' check (provider in ('nector')),
  topic         text check (topic is null or length(topic) <= 80),
  kind          text check (kind is null or kind in ('points_earned', 'points_expiring', 'coupon_issued', 'tier_changed', 'referral_reward', 'profile')),
  status        text not null check (status in ('applied', 'no_contact', 'ignored', 'rejected', 'duplicate')),
  reason        text check (reason is null or length(reason) <= 80),
  contact_id    uuid,
  dedupe_key    text check (dedupe_key is null or length(dedupe_key) <= 80),
  summary       jsonb not null default '{}'::jsonb check (jsonb_typeof(summary) = 'object' and pg_column_size(summary) < 4096),
  received_at   timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id)
);
create unique index if not exists loyalty_events_dedupe_uq on loyalty_events (workspace_id, dedupe_key) where dedupe_key is not null;
create index if not exists loyalty_events_recent_idx on loyalty_events (workspace_id, received_at desc);
select app.apply_tenant_rls('loyalty_events', 'select, insert, update, delete');

create or replace function app.journey_trigger_types()
returns text[] language sql immutable as $$
  select array['checkout_abandoned', 'order_created', 'order_cod_created', 'order_cod_confirmed', 'order_paid', 'order_cancelled',
               'fulfillment_created', 'fulfillment_status_changed', 'customer_created', 'marketing_consent_granted',
               'product_viewed', 'cart_updated', 'segment_entered', 'api_event', 'date_attribute',
               'back_in_stock', 'price_drop', 'birthday',
               'loyalty_points_earned', 'loyalty_points_expiring', 'loyalty_coupon_issued',
               'loyalty_tier_changed', 'loyalty_referral_reward']::text[]
$$;

-- The ingress routes a webhook key to its brand (it cannot read tenant tables itself).
drop policy if exists definer_read on loyalty_connections;
create policy definer_read on loyalty_connections for select to app_definer using (true);
grant select (workspace_id, webhook_key, status) on loyalty_connections to app_definer;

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
