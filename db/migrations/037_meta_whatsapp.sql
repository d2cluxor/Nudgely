-- 037: real WhatsApp numbers (Meta Cloud API).
--  1. Ingress routing: Meta sends template and account updates keyed by the WABA id only, so a
--     meta_whatsapp event routes by phone_number_id first, then by waba_id.
--  2. channel_accounts: a WABA id is looked up on every such webhook.
begin;

create index if not exists channel_accounts_waba_idx on channel_accounts (waba_id) where waba_id is not null;

create or replace function app.resolve_workspace_for_ingress(p_provider text, p_external_account_id text)
returns uuid
language plpgsql stable security definer set search_path = public, app
as $$
declare
  v_ws uuid;
  v_is_uuid boolean := p_external_account_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
begin
  if p_provider in ('shopify', 'woocommerce') then
    -- latest connection for the shop; uninstalled shops still route (privacy webhooks arrive later)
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
  elsif v_is_uuid and p_provider in ('ses', 'resend', 'sms_aggregator') then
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

-- Connected Meta numbers due a health and template check (hourly), ids only.
create or replace function app.meta_accounts_to_check(p_limit int default 500)
returns table (out_workspace_id uuid, out_account_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select c.workspace_id, c.id from channel_accounts c
   where c.provider = 'meta_cloud' and c.status <> 'disconnected'
     and (c.last_health_check_at is null or c.last_health_check_at < now() - interval '1 hour')
   order by c.last_health_check_at nulls first
   limit least(greatest(p_limit, 1), 2000)
$$;
alter function app.meta_accounts_to_check(int) owner to app_definer;
revoke all on function app.meta_accounts_to_check(int) from public;
grant execute on function app.meta_accounts_to_check(int) to app_user;

commit;
