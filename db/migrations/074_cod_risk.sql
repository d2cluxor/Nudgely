-- 074: COD address check and RTO risk score (BUILD-PLAN C7).
--
-- * Each new COD order is scored when it syncs: an address check (pincode, state, house number,
--   placeholder text...) and an explainable risk score from the brand's OWN order history
--   (earlier returns, cancellations and deliveries of this customer, same-phone repeats, order
--   value, how often parcels to this pincode come back). Never a network or "AI" score.
-- * Only the result is kept: pincode, city and state (needed for per-pincode history), the
--   issues found, the score, band and reasons. Address lines are not stored.
-- * Outcomes: a parcel is "returned" (RTO) when a fulfilment ends in failure (Shiprocket RTO,
--   Shopify) or the order carries one of the brand's RTO tags; "delivered" when a fulfilment was
--   delivered. Reports compare the bands with what actually happened.
-- * Shopify write-back: high-risk orders get the tag `nudgely-high-rto-risk` (setting).
-- * New journey triggers: cod_high_risk, address_check_needed.

begin;

alter table orders add column if not exists ship_pincode text check (ship_pincode is null or ship_pincode ~ '^[1-9][0-9]{5}$');
alter table orders add column if not exists ship_city text check (ship_city is null or length(ship_city) <= 80);
alter table orders add column if not exists ship_state text check (ship_state is null or length(ship_state) <= 60);
alter table orders add column if not exists address_quality text check (address_quality is null or address_quality in ('good', 'check', 'poor'));
alter table orders add column if not exists address_issues text[] not null default '{}' check (cardinality(address_issues) <= 12);
alter table orders add column if not exists rto_risk_score smallint check (rto_risk_score is null or rto_risk_score between 0 and 100);
alter table orders add column if not exists rto_risk_band text check (rto_risk_band is null or rto_risk_band in ('low', 'medium', 'high'));
alter table orders add column if not exists rto_risk_reasons jsonb check (rto_risk_reasons is null or (jsonb_typeof(rto_risk_reasons) = 'array' and pg_column_size(rto_risk_reasons) < 4096));
alter table orders add column if not exists risk_scored_at timestamptz;
alter table orders add column if not exists risk_tag_written boolean not null default false;
-- The merchant's own Shopify order tags (Nudgely's own tags stay in orders.tags), and a return
-- mark from the courier that later Shopify fulfilment updates cannot overwrite.
alter table orders add column if not exists shop_tags text[] not null default '{}' check (cardinality(shop_tags) <= 100);
alter table orders add column if not exists returned_at timestamptz;

-- Store-wide numbers for the score (RTO rate, usual COD order value), refreshed at most hourly so
-- each new order does not scan the whole history.
create table if not exists cod_risk_stats (
  workspace_id  uuid primary key references workspaces(id) on delete cascade,
  computed_at   timestamptz not null default now(),
  known         int not null check (known >= 0),
  rto           int not null check (rto >= 0),
  median_n      int not null check (median_n >= 0),
  median_cod    numeric(14,2)
);
select app.apply_tenant_rls('cod_risk_stats', 'select, insert, update');

create index if not exists orders_ws_cod_pincode_idx on orders (workspace_id, ship_pincode) where payment_method = 'cod' and ship_pincode is not null;
create index if not exists orders_ws_risk_idx on orders (workspace_id, rto_risk_band, placed_at desc) where rto_risk_band is not null;
create index if not exists orders_ws_phone_placed_idx on orders (workspace_id, phone_e164, placed_at desc) where phone_e164 is not null;

alter table workspace_settings add column if not exists cod_risk_enabled boolean not null default true;
alter table workspace_settings add column if not exists cod_risk_medium_at smallint not null default 30 check (cod_risk_medium_at between 1 and 99);
alter table workspace_settings add column if not exists cod_risk_high_at smallint not null default 60 check (cod_risk_high_at between 2 and 100);
alter table workspace_settings add column if not exists cod_rto_tags text[] not null default '{RTO}' check (cardinality(cod_rto_tags) <= 10);
alter table workspace_settings add column if not exists shopify_risk_tags boolean not null default true;
do $$ begin
  alter table workspace_settings add constraint workspace_settings_cod_risk_order check (cod_risk_medium_at < cod_risk_high_at);
exception when duplicate_object then null; end $$;

grant select (workspace_id, shopify_order_tags, shopify_mark_paid, shopify_risk_tags, cod_risk_enabled) on workspace_settings to app_definer;
grant select (id, workspace_id, store_id, is_test, rto_risk_band, risk_tag_written, risk_scored_at) on orders to app_definer;

create or replace function app.journey_trigger_types()
returns text[] language sql immutable as $$
  select array['checkout_abandoned', 'order_created', 'order_cod_created', 'order_cod_confirmed', 'order_paid', 'order_cancelled',
               'fulfillment_created', 'fulfillment_status_changed', 'customer_created', 'marketing_consent_granted',
               'product_viewed', 'cart_updated', 'segment_entered', 'api_event', 'date_attribute',
               'back_in_stock', 'price_drop', 'birthday',
               'loyalty_points_earned', 'loyalty_points_expiring', 'loyalty_coupon_issued',
               'loyalty_tier_changed', 'loyalty_referral_reward',
               'delivery_failed', 'review_created',
               'ticket_created', 'ticket_resolved',
               'churn_risk_high', 'order_due',
               'cod_high_risk', 'address_check_needed']::text[]
$$;

-- The Shopify sweep also picks up stores with high-risk orders still to tag.
create or replace function app.shopify_stores_with_work(p_limit int default 200)
returns table (out_workspace_id uuid, out_store_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select s.workspace_id, s.id from stores s
   where s.platform = 'shopify' and s.uninstalled_at is null and s.external_shop_id not like 'test:%'
     and s.credential_id is not null and s.status in ('active', 'error')
     and coalesce((s.sync_state->>'lease_until')::timestamptz, '-infinity') < now()
     and (
       coalesce(s.sync_state->>'phase', 'backfill') = 'backfill'
       or coalesce((s.sync_state->>'next_reconcile_at')::timestamptz, '-infinity') <= now()
       or exists (
         select 1 from cod_confirmations c join orders o on o.id = c.order_id and o.workspace_id = c.workspace_id
           left join workspace_settings w on w.workspace_id = c.workspace_id
          where c.workspace_id = s.workspace_id and o.store_id = s.id and coalesce(w.shopify_order_tags, true)
            and c.state in ('confirmed', 'manually_confirmed', 'cancel_requested', 'unconfirmed', 'address_change_requested')
            and c.shopify_tagged_state is distinct from c.state
            and c.state_changed_at > now() - interval '3 days')
       or exists (
         select 1 from payment_links p join orders o on o.id = p.order_id and o.workspace_id = p.workspace_id
           left join workspace_settings w on w.workspace_id = p.workspace_id
          where p.workspace_id = s.workspace_id and o.store_id = s.id and coalesce(w.shopify_mark_paid, true)
            and p.status = 'paid' and not p.shopify_marked_paid and p.provider <> 'test'
            and p.paid_at > now() - interval '3 days')
       or exists (
         select 1 from orders o left join workspace_settings w on w.workspace_id = o.workspace_id
          where o.workspace_id = s.workspace_id and o.store_id = s.id and coalesce(w.shopify_risk_tags, true) and coalesce(w.cod_risk_enabled, true)
            and o.rto_risk_band = 'high' and not o.risk_tag_written and not o.is_test
            and o.risk_scored_at > now() - interval '3 days')
     )
   order by s.last_synced_at nulls first
   limit least(greatest(p_limit, 1), 1000)
$$;
alter function app.shopify_stores_with_work(int) owner to app_definer;
revoke all on function app.shopify_stores_with_work(int) from public;
grant execute on function app.shopify_stores_with_work(int) to app_user;

commit;
