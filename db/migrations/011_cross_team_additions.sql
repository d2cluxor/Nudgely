-- 011_cross_team_additions.sql — additions requested by Messaging (docs 07/08/14), Product (docs 02/03)
-- and Security (doc 10) via the integrator, 15 Dec 2026. Same D8 rules as 001–010.
-- Settings homes (one per setting, see doc 05 §3.2):
--   quiet hours, frequency caps, email warm-up, auto-pause  -> messaging_policies
--   opt-out / opt-in keywords                                 -> inbound_keyword_rules (rows, is_default)
--   attribution windows / model                               -> attribution_settings
--   COD gateway names, derive_transactional_consent,
--   allow_journey_order_cancel, offer codes                   -> workspace_settings

-- ---------------------------------------------------------------------------
-- 0. Enum extensions. ADD VALUE must commit before the new values are used,
--    so these run outside the transaction below (each statement autocommits).
-- ---------------------------------------------------------------------------
alter type message_event_type add value if not exists 'skipped';
alter type message_event_type add value if not exists 'deferred';
alter type message_status     add value if not exists 'skipped';

begin;

-- ---------------------------------------------------------------------------
-- Helper: apply the standard tenant RLS block to a table (use in every future migration)
-- ---------------------------------------------------------------------------
create or replace function app.apply_tenant_rls(p_table regclass, p_user_privs text, p_admin_read boolean default true)
returns void
language plpgsql
as $$
begin
  execute format('alter table %s enable row level security', p_table);
  execute format('alter table %s force row level security', p_table);
  execute format('drop policy if exists tenant_isolation on %s', p_table);
  execute format($p$create policy tenant_isolation on %s as permissive for all to public
                    using (workspace_id = app.current_workspace_id())
                    with check (workspace_id = app.current_workspace_id())$p$, p_table);
  execute format('revoke all on %s from public, app_user, app_admin, app_ingress', p_table);
  if p_user_privs is not null and p_user_privs <> '' then
    execute format('grant %s on %s to app_user', p_user_privs, p_table);
  end if;
  execute format('drop policy if exists admin_read on %s', p_table);
  if p_admin_read then
    execute format($p$create policy admin_read on %s as permissive for select to app_admin
                      using (app.admin_access_enabled())$p$, p_table);
    execute format('grant select on %s to app_admin', p_table);
  end if;
  -- workspace_id immutability (same as 010)
  execute format('drop trigger if exists workspace_id_immutable on %s', p_table);
  execute format('create trigger workspace_id_immutable before update of workspace_id on %s
                  for each row execute function app.forbid_workspace_change()', p_table);
end
$$;

-- ---------------------------------------------------------------------------
-- 1. Messaging: skip reasons on messages + message_events (doc 07 §17)
-- ---------------------------------------------------------------------------
create or replace function app.skip_reasons()
returns text[] language sql immutable as $$
  select array['no_consent', 'quiet_hours', 'frequency_cap', 'suppressed', 'insufficient_balance',
               'template_not_approved', 'invalid_recipient', 'journey_inactive', 'channel_paused']::text[]
$$;
grant execute on function app.skip_reasons() to app_user, app_admin;

alter table messages       add column if not exists skip_reason text;
alter table message_events add column if not exists skip_reason text;
do $$ begin
  alter table messages add constraint messages_skip_reason_chk
    check ((status = 'skipped') = (skip_reason is not null) and (skip_reason is null or skip_reason = any (app.skip_reasons())));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table message_events add constraint message_events_skip_reason_chk
    check ((event_type = 'skipped') = (skip_reason is not null) and (skip_reason is null or skip_reason = any (app.skip_reasons())));
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------------------
-- 2. Journeys: doc 08 node types (incl. commerce_action), trigger types, step outcome,
--    enrollment short id (column, not a table)
-- ---------------------------------------------------------------------------
create or replace function app.journey_node_types()
returns text[] language sql immutable as $$
  select array['wait_delay', 'wait_until_event', 'condition', 'split_random', 'send_whatsapp', 'send_email',
               'send_sms', 'update_contact', 'commerce_action', 'webhook_call', 'exit']::text[]
$$;
create or replace function app.journey_trigger_types()
returns text[] language sql immutable as $$
  select array['checkout_abandoned', 'order_created', 'order_cod_created', 'order_paid', 'fulfillment_created',
               'fulfillment_status_changed', 'customer_created', 'marketing_consent_granted', 'product_viewed',
               'cart_updated', 'segment_entered', 'api_event', 'date_attribute']::text[]
$$;
grant execute on function app.journey_node_types(), app.journey_trigger_types() to app_user, app_admin;

do $$ begin
  alter table journey_step_runs add constraint journey_step_runs_node_type_chk
    check (node_type = any (app.journey_node_types()));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table journeys add constraint journeys_trigger_type_chk
    check (trigger_type = any (app.journey_trigger_types()));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table playbooks add constraint playbooks_trigger_type_chk
    check (trigger_type = any (app.journey_trigger_types()));
exception when duplicate_object then null; end $$;

alter table journey_step_runs add column if not exists outcome text;          -- sent, skipped_no_consent, branch:true, timeout ...
alter table journey_step_runs add column if not exists idempotency_key text;
alter table journey_step_runs drop constraint if exists journey_step_runs_status_check;
alter table journey_step_runs add constraint journey_step_runs_status_check
  check (status in ('scheduled', 'running', 'waiting', 'succeeded', 'failed', 'skipped', 'deferred', 'cancelled'));
create unique index if not exists journey_step_runs_idem_uq on journey_step_runs (workspace_id, idempotency_key)
  where idempotency_key is not null;

alter table journey_enrollments add column if not exists short_id text not null
  default encode(gen_random_bytes(5), 'hex');   -- 10 hex chars, used in button payloads
create unique index if not exists journey_enrollments_short_id_uq on journey_enrollments (workspace_id, short_id);

-- journey_wait_tokens (doc 08 §16): event-router finds waiting enrollments without scanning
create table if not exists journey_wait_tokens (
  id                uuid primary key default app.uuid_v7(),
  workspace_id      uuid not null,
  enrollment_id     uuid not null,
  node_id           text,                       -- null for the interrupt/goal token
  kind              text not null check (kind in ('interrupt', 'event')),
  event_type        text not null,
  match             jsonb not null default '{}',
  trigger_token_id  text not null,              -- Trigger.dev waitpoint token id
  expires_at        timestamptz,
  completed_at      timestamptz,
  created_at        timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, trigger_token_id),
  foreign key (workspace_id, enrollment_id) references journey_enrollments (workspace_id, id) on delete cascade
);
create index if not exists journey_wait_tokens_open_idx on journey_wait_tokens (workspace_id, event_type, completed_at);
select app.apply_tenant_rls('journey_wait_tokens', 'select, insert, update, delete');

-- ---------------------------------------------------------------------------
-- 3. Channel health history (doc 07)
-- ---------------------------------------------------------------------------
create table if not exists channel_account_status_events (
  id                  uuid primary key default app.uuid_v7(),
  workspace_id        uuid not null,
  channel_account_id  uuid not null,
  kind                text not null check (kind in ('quality', 'limit_tier', 'display_name', 'account_status',
                                                    'dns_check', 'auto_pause', 'throughput')),
  old_value           text,
  new_value           text,
  raw                 jsonb,
  inbound_event_id    uuid,
  occurred_at         timestamptz not null,
  recorded_at         timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, channel_account_id) references channel_accounts (workspace_id, id) on delete cascade
);
create index if not exists channel_account_status_events_idx
  on channel_account_status_events (workspace_id, channel_account_id, occurred_at desc);
select app.apply_tenant_rls('channel_account_status_events', 'select, insert');

-- ---------------------------------------------------------------------------
-- 4. Consent notices (one table for docs 02 + 07). consents.notice_version stores
--    the notice version as text ('<version>'); app validates it exists.
-- ---------------------------------------------------------------------------
create table if not exists consent_notices (
  id            uuid primary key default app.uuid_v7(),
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  version       int not null check (version > 0),
  channel       channel_type not null,
  purpose       consent_purpose not null,
  language      text not null default 'en',
  text          text not null,
  text_sha256   bytea generated always as (digest(text, 'sha256')) stored,
  url           text,
  published_at  timestamptz,
  retired_at    timestamptz,
  created_by    uuid references users(id),
  created_at    timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, channel, purpose, language, version)
);
select app.apply_tenant_rls('consent_notices', 'select, insert, update');

-- ---------------------------------------------------------------------------
-- 5. Inbound keyword rules (home of opt-out / opt-in keywords; defaults inserted per
--    workspace at provisioning with is_default = true: STOP, UNSUBSCRIBE, START ...)
-- ---------------------------------------------------------------------------
create table if not exists inbound_keyword_rules (
  id            uuid primary key default app.uuid_v7(),
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  channel       channel_type not null default 'whatsapp',
  match_type    text not null check (match_type in ('exact', 'prefix')),
  pattern       citext not null check (length(pattern) between 1 and 64),
  action        text not null check (action in ('optout_marketing', 'optout_all', 'optin_marketing')),
  is_default    boolean not null default false,
  is_active     boolean not null default true,
  created_by    uuid references users(id),
  created_at    timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, channel, match_type, pattern)
);
select app.apply_tenant_rls('inbound_keyword_rules', 'select, insert, update, delete');

-- ---------------------------------------------------------------------------
-- 6. Messaging policies (home of quiet hours + frequency caps). One row per workspace.
--    Defaults are HYPOTHESIS; doc 07 owns the values.
-- ---------------------------------------------------------------------------
create table if not exists messaging_policies (
  id                     uuid primary key default app.uuid_v7(),
  workspace_id           uuid not null unique references workspaces(id) on delete cascade,
  quiet_hours            jsonb not null default
    '{"marketing":{"start":"21:00","end":"09:00","timezone":"contact_or_workspace","behaviour":"defer"}}',
  freq_caps              jsonb not null default
    '{"marketing":{"whatsapp":{"max":2,"per":"P1D"},"email":{"max":3,"per":"P1D"}}}',
  email_warmup           jsonb not null default '{}',
  auto_pause_thresholds  jsonb not null default '{}',
  updated_by             uuid references users(id),
  updated_at             timestamptz not null default now(),
  unique (workspace_id, id)
);
select app.apply_tenant_rls('messaging_policies', 'select, insert, update');

-- ---------------------------------------------------------------------------
-- 7. Attribution settings (doc 14 §6). Default = last click, 1 day.
-- ---------------------------------------------------------------------------
create table if not exists attribution_settings (
  id                              uuid primary key default app.uuid_v7(),
  workspace_id                    uuid not null unique references workspaces(id) on delete cascade,
  model                           text not null default 'last_click' check (model in ('last_click')),
  click_window_seconds            int not null default 86400 check (click_window_seconds between 3600 and 2592000),
  max_message_age_seconds         int not null default 604800,
  influenced_view_window_seconds  int not null default 0,
  revenue_measure                 text not null default 'order_total'
                                    check (revenue_measure in ('order_total', 'subtotal', 'net_of_refunds')),
  count_multiple_orders           boolean not null default false,
  include_pos                     boolean not null default false,
  settings_version                int not null default 1,
  updated_by                      uuid references users(id),
  updated_at                      timestamptz not null default now(),
  unique (workspace_id, id)
);
select app.apply_tenant_rls('attribution_settings', 'select, insert, update');

-- ---------------------------------------------------------------------------
-- 8. Workspace settings (Product doc 02 §12): COD + consent derivation + offers
-- ---------------------------------------------------------------------------
create table if not exists workspace_settings (
  id                             uuid primary key default app.uuid_v7(),
  workspace_id                   uuid not null unique references workspaces(id) on delete cascade,
  cod_gateway_names              text[] not null default array['Cash on Delivery (COD)', 'COD', 'cash_on_delivery'],
  derive_transactional_consent   boolean not null default false,   -- counsel OPEN (doc 00 §6.1)
  allow_journey_order_cancel     boolean not null default false,   -- gates commerce_action cancel_order
  cod_confirmation_timeout_hours int not null default 24 check (cod_confirmation_timeout_hours between 1 and 168),
  cart_offer_code                text,
  prepaid_offer_text             text,
  updated_by                     uuid references users(id),
  updated_at                     timestamptz not null default now(),
  unique (workspace_id, id)
);
select app.apply_tenant_rls('workspace_settings', 'select, insert, update');

-- ---------------------------------------------------------------------------
-- 9. Short links: align with doc 14 columns
-- ---------------------------------------------------------------------------
alter table short_links add column if not exists utm jsonb not null default '{}';
alter table short_links add column if not exists source_type text;     -- campaign | journey | template_static
alter table short_links add column if not exists source_id uuid;
alter table short_links add column if not exists node_id text;
alter table short_links alter column expires_at set default now() + interval '90 days';

-- ---------------------------------------------------------------------------
-- 10. Export jobs (doc 14)
-- ---------------------------------------------------------------------------
create table if not exists export_jobs (
  id             uuid primary key default app.uuid_v7(),
  workspace_id   uuid not null references workspaces(id) on delete cascade,
  kind           text not null check (kind in ('contacts', 'messages', 'campaign_report', 'journey_report',
                                               'attribution', 'audit_logs', 'consents')),
  params         jsonb not null default '{}',
  status         text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed', 'expired')),
  row_count      bigint,
  file_path      text,            -- Storage: exports/{workspace_id}/{id}.csv.gz
  error          text,
  requested_by   uuid references users(id),
  requested_at   timestamptz not null default now(),
  completed_at   timestamptz,
  expires_at     timestamptz not null default now() + interval '7 days',
  unique (workspace_id, id)
);
create index if not exists export_jobs_ws_idx on export_jobs (workspace_id, requested_at desc);
select app.apply_tenant_rls('export_jobs', 'select, insert, update');

-- ---------------------------------------------------------------------------
-- 11. COD: confirmations, payment links, per-contact stats (Product doc 02/03)
-- ---------------------------------------------------------------------------
do $$ begin
  create type cod_confirmation_state as enum ('pending', 'sent', 'reminded', 'confirmed', 'cancel_requested',
    'address_change_requested', 'unconfirmed', 'failed', 'manually_confirmed');
exception when duplicate_object then null; end $$;

create table if not exists cod_confirmations (
  id                     uuid primary key default app.uuid_v7(),
  workspace_id           uuid not null,
  order_id               uuid not null,
  contact_id             uuid,
  journey_enrollment_id  uuid,
  state                  cod_confirmation_state not null default 'pending',
  state_changed_at       timestamptz not null default now(),
  actor                  text not null default 'system' check (actor in ('system', 'contact', 'member')),
  actor_id               uuid,
  shopify_tag_written    boolean not null default false,
  auto_cancel_applied    boolean not null default false,
  created_at             timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, order_id),
  foreign key (workspace_id, order_id) references orders (workspace_id, id) on delete cascade,
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id),
  foreign key (workspace_id, journey_enrollment_id) references journey_enrollments (workspace_id, id)
    on delete set null (journey_enrollment_id)
);
create index if not exists cod_confirmations_state_idx on cod_confirmations (workspace_id, state, state_changed_at desc);
select app.apply_tenant_rls('cod_confirmations', 'select, insert, update');

do $$ begin
  create type payment_link_provider as enum ('razorpay', 'cashfree', 'payu', 'shopify');
exception when duplicate_object then null; end $$;

create table if not exists payment_links (
  id                     uuid primary key default app.uuid_v7(),
  workspace_id           uuid not null,
  order_id               uuid not null,
  contact_id             uuid,
  journey_enrollment_id  uuid,
  provider               payment_link_provider not null,
  provider_link_id       text not null,
  url                    text,
  amount                 numeric(14,2) not null check (amount > 0),
  discount_amount        numeric(14,2) not null default 0 check (discount_amount >= 0),
  currency               char(3) not null default 'INR',
  status                 text not null default 'created' check (status in ('created', 'paid', 'expired', 'cancelled')),
  expires_at             timestamptz,
  paid_at                timestamptz,
  created_at             timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, provider, provider_link_id),
  foreign key (workspace_id, order_id) references orders (workspace_id, id) on delete cascade,
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id),
  foreign key (workspace_id, journey_enrollment_id) references journey_enrollments (workspace_id, id)
    on delete set null (journey_enrollment_id)
);
select app.apply_tenant_rls('payment_links', 'select, insert, update');

create table if not exists contact_cod_stats (
  workspace_id    uuid not null,
  contact_id      uuid not null,
  cod_orders      int not null default 0,
  cod_confirmed   int not null default 0,
  cod_cancelled   int not null default 0,
  rto_count       int not null default 0,
  prepaid_orders  int not null default 0,
  last_cod_at     timestamptz,
  updated_at      timestamptz not null default now(),
  primary key (workspace_id, contact_id),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade
);
select app.apply_tenant_rls('contact_cod_stats', 'select, insert, update');

-- ---------------------------------------------------------------------------
-- 12. In-app notifications (doc 03 F-16). A member sees only their own rows
--     (restrictive policy); workers (no app.user_id) can write for any member.
-- ---------------------------------------------------------------------------
create table if not exists notifications (
  id            uuid primary key default app.uuid_v7(),
  workspace_id  uuid not null,
  user_id       uuid not null,
  type          text not null,          -- template_rejected, wallet_low, webhook_paused, quality_drop ...
  payload       jsonb not null default '{}',
  read_at       timestamptz,
  created_at    timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, user_id) references workspace_members (workspace_id, user_id) on delete cascade
);
create index if not exists notifications_user_idx on notifications (workspace_id, user_id, created_at desc)
  where read_at is null;
select app.apply_tenant_rls('notifications', 'select, insert, update, delete');
drop policy if exists own_rows_only on notifications;
create policy own_rows_only on notifications as restrictive for all to app_user
  using (app.current_user_id() is null or user_id = app.current_user_id())
  with check (true);

-- ---------------------------------------------------------------------------
-- 13. Partners (global) + workspaces.partner_id (doc 01 §17, doc 03 F-16)
-- ---------------------------------------------------------------------------
create table if not exists partners (
  id                 uuid primary key default app.uuid_v7(),
  name               text not null,
  slug               citext not null unique,
  kind               text not null check (kind in ('agency', 'affiliate', 'reseller')),
  rev_share_percent  numeric(5,2) check (rev_share_percent between 0 and 100),   -- HYPOTHESIS per contract
  contact_email      citext,
  status             text not null default 'active' check (status in ('active', 'suspended', 'closed')),
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
alter table workspaces add column if not exists partner_id uuid references partners(id) on delete set null;
create index if not exists workspaces_partner_idx on workspaces (partner_id) where partner_id is not null;

alter table partners enable row level security;
alter table partners force row level security;
drop policy if exists admin_read on partners;
create policy admin_read on partners for select to app_admin using (true);
drop policy if exists own_partner_read on partners;
create policy own_partner_read on partners for select to app_user
  using (id = (select w.partner_id from workspaces w where w.id = app.current_workspace_id()));
revoke all on partners from public, app_user, app_admin;
grant select on partners to app_admin;
grant select (id, name, slug, kind) on partners to app_user;   -- no rev share / email for merchants

-- ---------------------------------------------------------------------------
-- 14. workspace_keys (Security doc 10): per-workspace wrapped data keys.
--     No direct grants to any app role: access ONLY through the definer functions,
--     which are themselves bound to app.current_workspace_id() by RLS.
-- ---------------------------------------------------------------------------
create table if not exists workspace_keys (
  workspace_id      uuid not null references workspaces(id) on delete cascade,
  purpose           text not null check (purpose in ('provider_credentials', 'webhook_secrets', 'pseudonymisation')),
  key_version       int not null check (key_version > 0),
  wrapped_data_key  bytea not null,
  kms_key_arn       text not null,
  created_at        timestamptz not null default now(),
  rotated_at        timestamptz,
  retired_at        timestamptz,
  primary key (workspace_id, purpose, key_version)
);
create unique index if not exists workspace_keys_one_active_uq on workspace_keys (workspace_id, purpose)
  where retired_at is null;
select app.apply_tenant_rls('workspace_keys', null, false);   -- no app_user / app_admin grants
grant select, insert, update (retired_at, rotated_at) on workspace_keys to app_definer;

create or replace function app.get_workspace_data_key(p_purpose text)
returns table (wrapped_data_key bytea, kms_key_arn text, key_version int)
language sql stable security definer set search_path = public, app
as $$
  select k.wrapped_data_key, k.kms_key_arn, k.key_version
    from workspace_keys k
   where k.workspace_id = app.current_workspace_id()   -- RLS enforces the same
     and k.purpose = p_purpose and k.retired_at is null
$$;

create or replace function app.put_workspace_data_key(p_purpose text, p_wrapped bytea, p_kms_key_arn text)
returns int
language plpgsql volatile security definer set search_path = public, app
as $$
declare
  v_ws uuid := app.current_workspace_id();
  v_next int;
begin
  if v_ws is null then
    raise exception 'no workspace context' using errcode = 'insufficient_privilege';
  end if;
  select coalesce(max(k.key_version), 0) + 1 into v_next
    from workspace_keys k where k.workspace_id = v_ws and k.purpose = p_purpose;
  update workspace_keys set retired_at = now(), rotated_at = now()
   where workspace_id = v_ws and purpose = p_purpose and retired_at is null;
  insert into workspace_keys (workspace_id, purpose, key_version, wrapped_data_key, kms_key_arn)
  values (v_ws, p_purpose, v_next, p_wrapped, p_kms_key_arn);
  return v_next;
end
$$;

-- ---------------------------------------------------------------------------
-- 15. Ingress routing function (Security doc 10). app_ingress stays insert-only on
--     inbound_events / inbound_events_unrouted; the shared routing logic lives here and
--     app.ingest_inbound_event (009) is re-pointed to use it.
-- ---------------------------------------------------------------------------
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
  elsif v_is_uuid and p_provider in ('ses', 'resend', 'sms_aggregator') then
    select c.workspace_id into v_ws from channel_accounts c where c.id = p_external_account_id::uuid;
  elsif v_is_uuid and p_provider in ('razorpay', 'shopify_billing', 'storefront_pixel') then
    select w.id into v_ws from workspaces w where w.id = p_external_account_id::uuid;
  end if;
  return v_ws;
end
$$;

create or replace function app.ingest_inbound_event(
  p_provider inbound_provider, p_external_account_id text, p_topic text, p_dedupe_key text,
  p_signature_valid boolean, p_headers jsonb, p_payload jsonb)
returns table (outcome text, out_workspace_id uuid, out_event_id uuid)
language plpgsql volatile security definer set search_path = public, app
as $$
declare
  v_ws uuid := app.resolve_workspace_for_ingress(p_provider::text, p_external_account_id);
  v_id uuid := app.uuid_v7();
  v_n  int;
begin
  if v_ws is null or not p_signature_valid then
    insert into inbound_events_unrouted (provider, external_account_id, topic, signature_valid, reason, payload)
    values (p_provider, p_external_account_id, p_topic, p_signature_valid,
            case when not p_signature_valid then 'bad_signature' else 'unknown_account' end, p_payload);
    return query select 'unrouted'::text, null::uuid, null::uuid;
    return;
  end if;
  insert into inbound_event_keys (workspace_id, provider, dedupe_key, event_id)
  values (v_ws, p_provider, p_dedupe_key, v_id) on conflict do nothing;
  get diagnostics v_n = row_count;
  if v_n = 0 then
    return query select 'duplicate'::text, v_ws, null::uuid;
    return;
  end if;
  insert into inbound_events (id, workspace_id, provider, external_account_id, topic, dedupe_key,
                              signature_valid, headers, payload)
  values (v_id, v_ws, p_provider, p_external_account_id, p_topic, p_dedupe_key,
          p_signature_valid, coalesce(p_headers, '{}'), p_payload);
  return query select 'accepted'::text, v_ws, v_id;
end
$$;

-- direct path for app_ingress: resolve -> set GUC -> INSERT (RLS WITH CHECK); unrouted -> INSERT
drop policy if exists ingress_ins on inbound_events_unrouted;
create policy ingress_ins on inbound_events_unrouted for insert to app_ingress with check (true);
grant insert on inbound_events_unrouted to app_ingress;

alter function app.resolve_workspace_for_ingress(text, text) owner to app_definer;
alter function app.ingest_inbound_event(inbound_provider, text, text, text, boolean, jsonb, jsonb) owner to app_definer;
alter function app.get_workspace_data_key(text) owner to app_definer;
alter function app.put_workspace_data_key(text, bytea, text) owner to app_definer;

revoke all on function app.resolve_workspace_for_ingress(text, text) from public;
revoke all on function app.ingest_inbound_event(inbound_provider, text, text, text, boolean, jsonb, jsonb) from public;
revoke all on function app.get_workspace_data_key(text) from public;
revoke all on function app.put_workspace_data_key(text, bytea, text) from public;
revoke all on function app.apply_tenant_rls(regclass, text, boolean) from public;

grant execute on function app.resolve_workspace_for_ingress(text, text) to app_ingress;   -- app_ingress ONLY
grant execute on function app.ingest_inbound_event(inbound_provider, text, text, text, boolean, jsonb, jsonb) to app_ingress;
grant execute on function app.get_workspace_data_key(text), app.put_workspace_data_key(text, bytea, text) to app_user;

-- ---------------------------------------------------------------------------
-- 16. Audit + updated_at on new settings tables
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['messaging_policies', 'attribution_settings', 'workspace_settings',
                           'inbound_keyword_rules', 'consent_notices'] loop
    execute format('drop trigger if exists audit_changes on %I', t);
    execute format('create trigger audit_changes after insert or update or delete on %I
                    for each row execute function app.audit_row_change()', t);
  end loop;
  foreach t in array array['messaging_policies', 'attribution_settings', 'workspace_settings',
                           'contact_cod_stats', 'partners'] loop
    execute format('drop trigger if exists %I on %I', t || '_updated_at', t);
    execute format('create trigger %I before update on %I for each row execute function app.set_updated_at()',
                   t || '_updated_at', t);
  end loop;
end
$$;

commit;
