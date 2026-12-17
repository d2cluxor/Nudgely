-- 021_shopify_sync.sql — Shopify normaliser support (doc 03 F-03, FR-SHOP-007..013):
--   * orders.is_test (test orders are kept but excluded from attribution and COD flows)
--   * cross-workspace "who has work" listings for the worker sweeps (SECURITY DEFINER, ids only)
--   * test-store events: the web app's simulator inserts Shopify-shaped events for a test store
--     through the same ingest path real webhooks use, without the app_ingress role.

begin;

alter table orders add column if not exists is_test boolean not null default false;
create index if not exists checkouts_ws_token_idx on checkouts (workspace_id, store_id, token) where token is not null;
create index if not exists checkouts_open_idx on checkouts (coalesce(external_updated_at, updated_at)) where status = 'open';
create index if not exists inbound_events_ws_pending_idx on inbound_events (workspace_id, provider, received_at)
  where status in ('received', 'failed');

-- ---------------------------------------------------------------------------
-- 1. Workspaces with unprocessed inbound events for one provider. Failed events are retried
--    up to 5 attempts, with a growing pause (1, 4, 9, 16 minutes) between them.
-- ---------------------------------------------------------------------------
create or replace function app.workspaces_with_pending_inbound(p_provider inbound_provider, p_limit int default 200)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select distinct e.workspace_id from inbound_events e
   where e.provider = p_provider
     and (e.status = 'received'
          or (e.status = 'failed' and e.attempts < 5
              and coalesce(e.processed_at, e.received_at) <= now() - make_interval(mins => e.attempts * e.attempts)))
   limit least(greatest(p_limit, 1), 1000)
$$;

-- ---------------------------------------------------------------------------
-- 2. Workspaces with open checkouts that went quiet (abandonment sweep, doc 08 §8.1).
-- ---------------------------------------------------------------------------
drop policy if exists definer_read on checkouts;
create policy definer_read on checkouts for select to app_definer using (true);
grant select (workspace_id, status, updated_at, external_updated_at, completed_at) on checkouts to app_definer;

create or replace function app.workspaces_with_checkouts_to_abandon(p_minutes int, p_limit int default 200)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select distinct c.workspace_id from checkouts c
   where c.status = 'open' and c.completed_at is null
     and coalesce(c.external_updated_at, c.updated_at) <= now() - make_interval(mins => greatest(p_minutes, 1))
   limit least(greatest(p_limit, 1), 1000)
$$;

-- ---------------------------------------------------------------------------
-- 3. Test-store events. Only for the current workspace's own test store (external_shop_id
--    'test:…', created by the web app when ENABLE_SANDBOX_CHANNEL=1), so a member can never
--    inject events for a real shop or another workspace.
-- ---------------------------------------------------------------------------
create or replace function app.ingest_test_store_event(p_topic text, p_payload jsonb)
returns uuid
language plpgsql volatile security definer set search_path = public, app
as $$
declare
  v_ws   uuid := app.current_workspace_id();
  v_shop text;
  v_id   uuid;
  v_out  text;
begin
  if v_ws is null then raise exception 'no workspace context'; end if;
  if p_topic !~ '^[a-z_]+/[a-z_]+$' then raise exception 'invalid topic'; end if;
  select s.shop_domain::text into v_shop from stores s
   where s.workspace_id = v_ws and s.external_shop_id like 'test:%' and s.uninstalled_at is null;
  if v_shop is null then raise exception 'this workspace has no test store'; end if;
  select i.outcome, i.out_event_id into v_out, v_id
    from app.ingest_inbound_event('shopify', v_shop, p_topic, 'sim:' || app.uuid_v7()::text, true,
                                  jsonb_build_object('x-shopify-topic', p_topic, 'x-nudgely-simulated', '1'),
                                  p_payload) i;
  if v_out <> 'accepted' then raise exception 'test event not accepted: %', v_out; end if;
  return v_id;
end
$$;

alter function app.workspaces_with_pending_inbound(inbound_provider, int) owner to app_definer;
alter function app.workspaces_with_checkouts_to_abandon(int, int) owner to app_definer;
alter function app.ingest_test_store_event(text, jsonb) owner to app_definer;
revoke all on function app.workspaces_with_pending_inbound(inbound_provider, int) from public;
revoke all on function app.workspaces_with_checkouts_to_abandon(int, int) from public;
revoke all on function app.ingest_test_store_event(text, jsonb) from public;
grant execute on function app.workspaces_with_pending_inbound(inbound_provider, int),
                          app.workspaces_with_checkouts_to_abandon(int, int),
                          app.ingest_test_store_event(text, jsonb) to app_user;
-- ingest_test_store_event calls ingest_inbound_event as its owner
grant execute on function app.ingest_inbound_event(inbound_provider, text, text, text, boolean, jsonb, jsonb) to app_definer;

commit;
