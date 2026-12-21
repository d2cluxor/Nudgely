-- 038_shopify_app.sql — the real Shopify app (FR-SHOP-001…015, doc 03 F-03).
-- A store connects through Shopify OAuth; its offline token sits in the credential vault
-- (provider shopify, purpose offline_access_token). Webhooks arrive at ingress as before. On top:
--   * a backfill of the last 365 days, then a reconcile every 15 minutes, both read through the
--     Admin GraphQL API and fed into inbound_events as Shopify-shaped records, so the same
--     normaliser applies them (no second write path);
--   * write-back to Shopify: an order tag when a COD order is confirmed, cancelled or left
--     unconfirmed, and "mark as paid" when a payment link for a COD order is paid.
begin;

-- ---------------------------------------------------------------------------
-- 1. Write-back bookkeeping
-- ---------------------------------------------------------------------------
alter table cod_confirmations add column if not exists shopify_tagged_state cod_confirmation_state;
alter table payment_links add column if not exists shopify_marked_paid boolean not null default false;
alter table workspace_settings add column if not exists shopify_order_tags boolean not null default true;
alter table workspace_settings add column if not exists shopify_mark_paid boolean not null default true;

create index if not exists cod_confirmations_tag_pending_idx on cod_confirmations (workspace_id, state_changed_at)
  where state in ('confirmed', 'manually_confirmed', 'cancel_requested', 'unconfirmed', 'address_change_requested');
create index if not exists payment_links_mark_paid_idx on payment_links (workspace_id, paid_at)
  where status = 'paid' and not shopify_marked_paid;

-- ---------------------------------------------------------------------------
-- 2. Records read from the Admin API go through the same inbound path as webhooks.
--    Called as app_user inside the workspace context; only the live, real (not test) store.
-- ---------------------------------------------------------------------------
create or replace function app.ingest_store_sync_event(p_topic text, p_dedupe text, p_payload jsonb)
returns text
language plpgsql volatile security definer set search_path = public, app
as $$
declare
  v_ws   uuid := app.current_workspace_id();
  v_shop text;
  v_out  text;
begin
  if v_ws is null then raise exception 'no workspace context'; end if;
  if p_topic not in ('products/update', 'customers/update', 'orders/updated') then raise exception 'invalid topic'; end if;
  if p_dedupe is null or length(p_dedupe) > 200 then raise exception 'invalid dedupe key'; end if;
  select s.shop_domain::text into v_shop from stores s
   where s.workspace_id = v_ws and s.platform = 'shopify' and s.external_shop_id not like 'test:%'
     and s.uninstalled_at is null;
  if v_shop is null then raise exception 'this workspace has no connected Shopify store'; end if;
  select i.outcome into v_out
    from app.ingest_inbound_event('shopify', v_shop, p_topic, 'sync:' || p_dedupe, true,
                                  jsonb_build_object('x-shopify-topic', p_topic, 'x-nudgely-sync', '1'),
                                  p_payload) i;
  return v_out;   -- accepted | duplicate | …
end
$$;

-- ---------------------------------------------------------------------------
-- 3. Stores the worker should visit: backfill running, reconcile due, or write-back pending.
-- ---------------------------------------------------------------------------
grant select (id, workspace_id, order_id, state, state_changed_at, shopify_tagged_state) on cod_confirmations to app_definer;
drop policy if exists definer_read on cod_confirmations;
create policy definer_read on cod_confirmations for select to app_definer using (true);
grant select (store_id) on orders to app_definer;
grant select (workspace_id, shopify_order_tags, shopify_mark_paid) on workspace_settings to app_definer;
drop policy if exists definer_read on workspace_settings;
create policy definer_read on workspace_settings for select to app_definer using (true);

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
     )
   order by s.last_synced_at nulls first
   limit least(greatest(p_limit, 1), 1000)
$$;

alter function app.ingest_store_sync_event(text, text, jsonb) owner to app_definer;
alter function app.shopify_stores_with_work(int) owner to app_definer;
revoke all on function app.ingest_store_sync_event(text, text, jsonb) from public;
revoke all on function app.shopify_stores_with_work(int) from public;
grant execute on function app.ingest_store_sync_event(text, text, jsonb), app.shopify_stores_with_work(int) to app_user;

commit;
