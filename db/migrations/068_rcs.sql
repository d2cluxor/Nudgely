-- C2 part 2: RCS Business Messaging as an upgrade of an SMS template.
--
-- * An RCS agent is a channel_accounts row (channel 'rcs', provider 'rcs_google', or 'rcs_sandbox'
--   for a test agent) with its RBM agent id; the credential is the agent's service-account key and
--   webhook client token. Webhooks arrive at /webhooks/rcs/<provider>/<key>; the key routes them,
--   and the worker checks X-Goog-Signature with the client token before using an event.
-- * sms_templates.rcs_card: an optional rich card (title, text, picture, buttons). When a template
--   with a card is sent and the brand has an RCS agent, an 'rcs' message is queued instead of the
--   SMS, carrying rendered.sms_fallback. If the phone has no RCS, or the card is not delivered
--   within rcs_wait_seconds (it is revoked first), the same SMS goes ('smsfb:<rcs message id>').
-- * RCS messages pass the SMS gate (same consent, DND and 10:00–21:00 rules: TRAI treats RCS
--   business messages like SMS).

alter type inbound_provider add value if not exists 'google_rbm';

alter table channel_accounts add column if not exists rcs_agent_id text
  check (rcs_agent_id is null or rcs_agent_id ~ '^[a-z0-9_.-]{3,100}@rbm\.goog$');
alter table channel_accounts add column if not exists rcs_webhook_key text
  check (rcs_webhook_key is null or rcs_webhook_key ~ '^[A-Za-z0-9_-]{24,64}$');
create unique index if not exists channel_accounts_rcs_key_uq on channel_accounts (rcs_webhook_key)
  where rcs_webhook_key is not null;

alter table sms_templates add column if not exists rcs_card jsonb
  check (rcs_card is null or (jsonb_typeof(rcs_card) = 'object' and pg_column_size(rcs_card) < 16384));
alter table sms_templates add column if not exists rcs_wait_seconds int not null default 300
  check (rcs_wait_seconds between 60 and 3600);

create index if not exists messages_rcs_open_idx on messages (workspace_id, created_at)
  where channel = 'rcs' and status in ('queued', 'sent');
create index if not exists messages_rcs_fallback_idx on messages (workspace_id, failed_at)
  where channel = 'rcs' and status = 'failed' and rendered ? 'sms_fallback';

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

-- Sweep: SMS work now includes RCS cards to send, cards past their wait, and failed cards owed an SMS.
drop policy if exists definer_read_sms on messages;
create policy definer_read_sms on messages for select to app_definer
  using ((channel in ('sms', 'rcs') and status = 'queued')
      or (channel = 'rcs' and status = 'sent')
      or (channel in ('whatsapp', 'rcs') and status = 'failed' and rendered ? 'sms_fallback'));

create or replace function app.workspaces_with_sms_work(p_limit int default 200)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select distinct m.workspace_id from messages m
   where (m.channel in ('sms', 'rcs') and m.status = 'queued' and (m.scheduled_at is null or m.scheduled_at <= now())
          and m.created_at > now() - interval '3 days')
      or (m.channel = 'rcs' and m.status = 'sent' and m.created_at > now() - interval '3 days'
          and (m.rendered->>'rcs_expires_at')::timestamptz <= now())
      or (m.channel in ('whatsapp', 'rcs') and m.status = 'failed' and m.rendered ? 'sms_fallback'
          and m.failed_at > now() - interval '1 day' and m.rendered->>'sms_fallback_done' is null)
   limit least(greatest(p_limit, 1), 1000)
$$;
alter function app.workspaces_with_sms_work(int) owner to app_definer;
revoke all on function app.workspaces_with_sms_work(int) from public;
grant execute on function app.workspaces_with_sms_work(int) to app_user;
