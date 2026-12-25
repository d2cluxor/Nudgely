-- 059: back-in-stock, price-drop and birthday journeys (BUILD-PLAN B6).
-- product_alerts: a customer asked to hear when a product is back or cheaper (through the API
-- today; a storefront "notify me" button later). Viewing a product or leaving it in a cart
-- also counts as interest, read from domain_events and checkouts at the time of the change.
begin;

create table if not exists product_alerts (
  id            uuid primary key default app.uuid_v7(),
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  contact_id    uuid not null,
  product_id    uuid not null,
  variant_id    uuid,
  kind          text not null check (kind in ('back_in_stock', 'price_drop')),
  source        text not null default 'api' check (length(source) between 1 and 40),
  created_at    timestamptz not null default now(),
  notified_at   timestamptz,
  unique (workspace_id, id),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade,
  foreign key (workspace_id, product_id) references products (workspace_id, id) on delete cascade,
  foreign key (workspace_id, variant_id) references product_variants (workspace_id, id) on delete cascade
);
-- One open request per person, product and kind.
create unique index if not exists product_alerts_open_uq on product_alerts (workspace_id, contact_id, product_id, kind) where notified_at is null;
create index if not exists product_alerts_product_idx on product_alerts (workspace_id, product_id, kind) where notified_at is null;
select app.apply_tenant_rls('product_alerts', 'select, insert, update, delete');

-- Interest from storefront views: events per product.
create index if not exists domain_events_product_view_idx on domain_events (workspace_id, aggregate_id, occurred_at)
  where event_type = 'storefront.product_viewed';

-- New journey triggers (api_event and date_attribute already existed as names).
create or replace function app.journey_trigger_types()
returns text[] language sql immutable as $$
  select array['checkout_abandoned', 'order_created', 'order_cod_created', 'order_cod_confirmed', 'order_paid', 'order_cancelled',
               'fulfillment_created', 'fulfillment_status_changed', 'customer_created', 'marketing_consent_granted',
               'product_viewed', 'cart_updated', 'segment_entered', 'api_event', 'date_attribute',
               'back_in_stock', 'price_drop', 'birthday']::text[]
$$;

-- Workspaces with an active journey on a trigger (the birthday sweep looks for 'birthday').
-- The definer reads only which workspaces have an active journey on a trigger.
drop policy if exists definer_read on journeys;
create policy definer_read on journeys for select to app_definer using (true);
grant select (workspace_id, status, trigger_type) on journeys to app_definer;

create or replace function app.workspaces_with_active_trigger(p_trigger text, p_limit int default 500)
returns table (out_workspace_id uuid, out_timezone text)
language sql stable security definer set search_path = public, app
as $$
  select distinct j.workspace_id, coalesce(w.timezone, 'Asia/Kolkata')
    from journeys j join workspaces w on w.id = j.workspace_id
   where j.status = 'active' and j.trigger_type = p_trigger and w.closed_at is null
   limit least(greatest(p_limit, 1), 5000)
$$;
alter function app.workspaces_with_active_trigger(text, int) owner to app_definer;
revoke all on function app.workspaces_with_active_trigger(text, int) from public;
grant execute on function app.workspaces_with_active_trigger(text, int) to app_user;

commit;
