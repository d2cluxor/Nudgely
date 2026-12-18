-- 034_storefront_events.sql — storefront pixel events for browse abandonment (F-11E, spike S-3).
-- Real events arrive at ingress as provider 'storefront_pixel' routed by workspace id (011). The
-- test store can simulate them: this function stores one as if the pixel had sent it.
begin;

create or replace function app.ingest_test_storefront_event(p_topic text, p_payload jsonb)
returns uuid
language plpgsql volatile security definer set search_path = public, app
as $$
declare
  v_ws  uuid := app.current_workspace_id();
  v_id  uuid;
  v_out text;
begin
  if v_ws is null then raise exception 'no workspace context'; end if;
  if p_topic not in ('product_viewed', 'product_added_to_cart', 'checkout_started') then raise exception 'invalid topic'; end if;
  if not exists (select 1 from stores s where s.workspace_id = v_ws and s.external_shop_id like 'test:%' and s.uninstalled_at is null) then
    raise exception 'this workspace has no test store';
  end if;
  select i.outcome, i.out_event_id into v_out, v_id
    from app.ingest_inbound_event('storefront_pixel', v_ws::text, p_topic, 'sim:' || app.uuid_v7()::text, true,
                                  jsonb_build_object('x-nudgely-simulated', '1'), p_payload) i;
  if v_out <> 'accepted' then raise exception 'test event not accepted: %', v_out; end if;
  return v_id;
end
$$;

alter function app.ingest_test_storefront_event(text, jsonb) owner to app_definer;
revoke all on function app.ingest_test_storefront_event(text, jsonb) from public;
grant execute on function app.ingest_test_storefront_event(text, jsonb) to app_user;

commit;
