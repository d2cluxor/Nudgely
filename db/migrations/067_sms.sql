-- C2 SMS over India DLT, as a journey step and as a fallback when WhatsApp fails.
--
-- * An SMS sender is a channel_accounts row (channel 'sms', provider 'sms_msg91', or
--   'sms_sandbox' for a test sender) with the brand's DLT Principal Entity id and its headers:
--   a 6-letter service header and, for offers, a 6-digit promotional header.
-- * sms_templates: the brand's text with our {{tokens}}, the purpose (→ DLT category) and the DLT
--   template id it registered. A template can only send once it has a DLT id; a test send to the
--   brand's own number marks it verified.
-- * SMS messages are ordinary messages rows (channel 'sms', status 'queued') sent by the SMS task;
--   promotional ones wait (scheduled_at) for 10:00–21:00 India time.
-- * A WhatsApp message carrying rendered.sms_fallback gets one SMS ('smsfb:<message id>') when it
--   fails, whenever the failure is reported.
-- * Delivery reports arrive at /webhooks/sms/<provider>/<key>; the key on the sender routes them.

alter table channel_accounts add column if not exists dlt_entity_id text
  check (dlt_entity_id is null or dlt_entity_id ~ '^[0-9]{12,25}$');
alter table channel_accounts add column if not exists sms_header text
  check (sms_header is null or sms_header ~ '^[A-Z]{6}$');
alter table channel_accounts add column if not exists sms_promo_header text
  check (sms_promo_header is null or sms_promo_header ~ '^[0-9]{6}$');
alter table channel_accounts add column if not exists sms_webhook_key text
  check (sms_webhook_key is null or sms_webhook_key ~ '^[A-Za-z0-9_-]{24,64}$');
create unique index if not exists channel_accounts_sms_key_uq on channel_accounts (sms_webhook_key)
  where sms_webhook_key is not null;

alter table suppression_list drop constraint if exists suppression_list_reason_check;
alter table suppression_list add constraint suppression_list_reason_check
  check (reason in ('opt_out_keyword', 'hard_bounce', 'complaint', 'manual', 'erasure', 'invalid_number',
                    'provider_block', 'soft_bounce_repeated', 'dnd'));

create table if not exists sms_templates (
  id                uuid primary key default app.uuid_v7(),
  workspace_id      uuid not null references workspaces(id) on delete cascade,
  name              text not null check (char_length(name) between 1 and 80),
  purpose           text not null check (purpose in ('transactional', 'marketing')),
  body              text not null check (char_length(body) between 1 and 1000),
  dlt_template_id   text check (dlt_template_id is null or dlt_template_id ~ '^[0-9]{12,25}$'),
  verified_at       timestamptz,
  last_test_status  text check (last_test_status is null or char_length(last_test_status) <= 40),
  archived_at       timestamptz,
  created_by        uuid references users(id) on delete set null,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (workspace_id, id)
);
create unique index if not exists sms_templates_name_uq on sms_templates (workspace_id, lower(name)) where archived_at is null;
select app.apply_tenant_rls('sms_templates', 'select, insert, update, delete');

do $$ begin
  create trigger audit_changes after insert or update or delete on sms_templates
    for each row execute function app.audit_row_change();
exception when duplicate_object then null; end $$;

alter table messages add column if not exists sms_template_id uuid;
alter table messages add column if not exists sms_segments smallint check (sms_segments is null or sms_segments between 0 and 20);
create index if not exists messages_sms_queued_idx on messages (workspace_id, created_at)
  where channel = 'sms' and status = 'queued';
create index if not exists messages_sms_fallback_idx on messages (workspace_id, failed_at)
  where channel = 'whatsapp' and status = 'failed' and rendered ? 'sms_fallback';

-- Ingress: SMS delivery reports are routed by the sender's secret webhook key.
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

-- Sweep: workspaces with SMS to send, or failed WhatsApp messages owed a fallback SMS.
drop policy if exists definer_read_sms on messages;
create policy definer_read_sms on messages for select to app_definer
  using ((channel = 'sms' and status = 'queued')
      or (channel = 'whatsapp' and status = 'failed' and rendered ? 'sms_fallback'));
grant select (workspace_id, channel, status, scheduled_at, failed_at, rendered, created_at) on messages to app_definer;

create or replace function app.workspaces_with_sms_work(p_limit int default 200)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select distinct m.workspace_id from messages m
   where (m.channel = 'sms' and m.status = 'queued' and (m.scheduled_at is null or m.scheduled_at <= now())
          and m.created_at > now() - interval '3 days')
      or (m.channel = 'whatsapp' and m.status = 'failed' and m.rendered ? 'sms_fallback'
          and m.failed_at > now() - interval '1 day' and m.rendered->>'sms_fallback_done' is null)
   limit least(greatest(p_limit, 1), 1000)
$$;
alter function app.workspaces_with_sms_work(int) owner to app_definer;
revoke all on function app.workspaces_with_sms_work(int) from public;
grant execute on function app.workspaces_with_sms_work(int) to app_user;

