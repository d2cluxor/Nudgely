-- 009_rls_policies.sql — Row Level Security, grants, and the narrow SECURITY DEFINER entry points.
--
-- Model (doc 05 §4):
--   * Tenant tables (workspace_id NOT NULL): RLS ENABLE + FORCE, one permissive policy
--     `tenant_isolation` FOR ALL: workspace_id = app.current_workspace_id(), USING + WITH CHECK.
--   * Partitions: RLS ENABLE + FORCE, no policies, no grants -> direct partition access is denied.
--   * app_admin: extra SELECT-only policy that needs a per-transaction reason GUC.
--   * app_definer: owns pre-tenant lookup functions; narrow per-table policies.
--   * Global catalogue tables (plans, playbooks, roles, feature_flags): RLS ENABLE (not FORCE,
--     so migrations/seeds as owner can write), read-only policies for app roles.

begin;

-- ---------------------------------------------------------------------------
-- 0. Start from zero privileges for app roles
-- ---------------------------------------------------------------------------
revoke all on all tables in schema public from public;
revoke all on all tables in schema public from app_user, app_admin, app_ingress, app_definer;
revoke all on all functions in schema app from public;
grant execute on function app.current_workspace_id(), app.current_user_id(), app.admin_access_enabled(),
                          app.uuid_v7(), app.api_scopes()
  to app_user, app_admin, app_ingress, app_definer;

-- ---------------------------------------------------------------------------
-- 1. Tenant tables: ENABLE + FORCE + tenant_isolation (+ admin_read) — generic loop
-- ---------------------------------------------------------------------------
do $$
declare
  t record;
begin
  for t in
    select c.oid::regclass as rel, c.relname, c.relispartition
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public'
       and c.relkind in ('r', 'p')
       and exists (select 1 from pg_attribute a
                    where a.attrelid = c.oid and a.attname = 'workspace_id'
                      and a.attnotnull and not a.attisdropped)
  loop
    execute format('alter table %s enable row level security', t.rel);
    execute format('alter table %s force row level security', t.rel);
    continue when t.relispartition;   -- partitions: deny-all (no policy, no grant)

    execute format('drop policy if exists tenant_isolation on %s', t.rel);
    execute format($p$create policy tenant_isolation on %s as permissive for all to public
                      using (workspace_id = app.current_workspace_id())
                      with check (workspace_id = app.current_workspace_id())$p$, t.rel);

    -- secret-bearing tables: no admin read; workspace_keys has no app_user grant either (011)
    if t.relname not in ('provider_credentials', 'workspace_keys') then
      execute format('drop policy if exists admin_read on %s', t.rel);
      execute format($p$create policy admin_read on %s as permissive for select to app_admin
                        using (app.admin_access_enabled())$p$, t.rel);
      execute format('grant select on %s to app_admin', t.rel);
    end if;

    -- default app_user privileges (tightened below for special tables)
    if t.relname <> 'workspace_keys' then
      execute format('grant select, insert, update, delete on %s to app_user', t.rel);
    end if;
  end loop;
end
$$;

-- ---------------------------------------------------------------------------
-- 2. Tighten app_user privileges on special tenant tables
-- ---------------------------------------------------------------------------
-- append-only ledgers (guards also in 010)
revoke update, delete on audit_logs, consent_events, wallet_ledger from app_user;
-- consents is a projection maintained by the consent_events trigger only
revoke insert, update, delete on consents from app_user;
-- raw ingress: normalizer may read + update status, never insert/delete
revoke insert, delete on inbound_events from app_user;
revoke insert, update, delete on inbound_event_keys from app_user;
-- credentials: no hard delete (revoke = set revoked_at)
revoke delete on provider_credentials from app_user;
-- billing truth is written by billing workers through the same role but never deleted
revoke delete on invoices, payment_transactions, message_charges from app_user;

-- ---------------------------------------------------------------------------
-- 3. workspaces (tenant root, keyed by id) and users/memberships
-- ---------------------------------------------------------------------------
alter table workspaces enable row level security;
alter table workspaces force row level security;
drop policy if exists tenant_isolation on workspaces;
create policy tenant_isolation on workspaces for all to public
  using (id = app.current_workspace_id())
  with check (id = app.current_workspace_id());
drop policy if exists member_read on workspaces;
create policy member_read on workspaces for select to app_user
  using (exists (select 1 from workspace_members m
                  where m.workspace_id = workspaces.id
                    and m.user_id = app.current_user_id()
                    and m.status = 'active'));
drop policy if exists admin_read on workspaces;
create policy admin_read on workspaces for select to app_admin using (app.admin_access_enabled());
drop policy if exists definer_read on workspaces;
create policy definer_read on workspaces for select to app_definer using (true);
grant select, insert, update on workspaces to app_user;
grant select on workspaces to app_admin, app_definer;

-- a user can list their own memberships before choosing a workspace (workspace switcher)
drop policy if exists self_read on workspace_members;
create policy self_read on workspace_members for select to app_user
  using (user_id = app.current_user_id());

alter table users enable row level security;
alter table users force row level security;
drop policy if exists self_rw on users;
create policy self_rw on users for all to app_user
  using (id = app.current_user_id()) with check (id = app.current_user_id());
drop policy if exists coworker_read on users;
create policy coworker_read on users for select to app_user
  using (exists (select 1 from workspace_members m
                  where m.user_id = users.id and m.workspace_id = app.current_workspace_id()));
drop policy if exists admin_read on users;
create policy admin_read on users for select to app_admin using (app.admin_access_enabled());
grant select, insert, update on users to app_user;
grant select on users to app_admin;

-- ---------------------------------------------------------------------------
-- 4. Global catalogue tables
-- ---------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array['plans', 'playbooks', 'roles', 'feature_flags'] loop
    execute format('alter table %I enable row level security', t);
    execute format('drop policy if exists read_all on %I', t);
    execute format('create policy read_all on %I for select to app_user, app_admin, app_definer using (true)', t);
    execute format('grant select on %I to app_user, app_admin, app_definer', t);
  end loop;
end
$$;
drop policy if exists admin_write on feature_flags;
create policy admin_write on feature_flags for all to app_admin
  using (app.admin_access_enabled()) with check (app.admin_access_enabled());
grant insert, update on feature_flags to app_admin;

alter table admin_users enable row level security;
alter table admin_users force row level security;
drop policy if exists self_read on admin_users;
create policy self_read on admin_users for select to app_admin using (user_id = app.current_user_id());
grant select on admin_users to app_admin;

alter table platform_audit_logs enable row level security;
alter table platform_audit_logs force row level security;
drop policy if exists admin_rw on platform_audit_logs;
create policy admin_rw on platform_audit_logs for select to app_admin using (true);
drop policy if exists admin_ins on platform_audit_logs;
create policy admin_ins on platform_audit_logs for insert to app_admin with check (admin_user_id is not null);
grant select, insert on platform_audit_logs to app_admin;

alter table inbound_events_unrouted enable row level security;
alter table inbound_events_unrouted force row level security;
drop policy if exists definer_ins on inbound_events_unrouted;
create policy definer_ins on inbound_events_unrouted for insert to app_definer with check (true);
drop policy if exists admin_read on inbound_events_unrouted;
create policy admin_read on inbound_events_unrouted for select to app_admin using (app.admin_access_enabled());
grant insert on inbound_events_unrouted to app_definer;
grant select on inbound_events_unrouted to app_admin;

-- views
grant select on wallet_balances to app_user, app_admin;

-- ---------------------------------------------------------------------------
-- 5. app_ingress: INSERT into inbound_events only (+ the routing function)
-- ---------------------------------------------------------------------------
grant insert on inbound_events to app_ingress;   -- still bound by tenant_isolation WITH CHECK

-- ---------------------------------------------------------------------------
-- 6. app_definer: narrow policies for pre-tenant lookups
-- ---------------------------------------------------------------------------
drop policy if exists definer_read on api_keys;
create policy definer_read on api_keys for select to app_definer using (true);
drop policy if exists definer_read on stores;
create policy definer_read on stores for select to app_definer using (true);
drop policy if exists definer_read on channel_accounts;
create policy definer_read on channel_accounts for select to app_definer using (true);
drop policy if exists definer_rw on short_links;
create policy definer_rw on short_links for all to app_definer using (true) with check (true);
drop policy if exists definer_ins on inbound_events;
create policy definer_ins on inbound_events for insert to app_definer with check (true);
drop policy if exists definer_read on inbound_events;
create policy definer_read on inbound_events for select to app_definer using (true);
drop policy if exists definer_rw on inbound_event_keys;
create policy definer_rw on inbound_event_keys for all to app_definer using (true) with check (true);
drop policy if exists definer_read on webhook_deliveries;
create policy definer_read on webhook_deliveries for select to app_definer using (true);
drop policy if exists definer_read on domain_events;
create policy definer_read on domain_events for select to app_definer using (true);

grant select (id, workspace_id, key_prefix, key_hash, scopes, environment, revoked_at, expires_at)
  on api_keys to app_definer;
grant select on stores, channel_accounts, short_links, inbound_event_keys, webhook_deliveries,
                inbound_events, domain_events to app_definer;
grant insert on inbound_events, inbound_event_keys to app_definer;
grant update (click_count, first_clicked_at, last_clicked_at) on short_links to app_definer;

-- ---------------------------------------------------------------------------
-- 7. SECURITY DEFINER entry points (owned by app_definer)
-- ---------------------------------------------------------------------------

-- 7a. Ingress: resolve workspace from provider account, dedupe, insert raw event.
-- Meta batches may hold several entries; ingress splits per phone_number_id first.
create or replace function app.ingest_inbound_event(
  p_provider            inbound_provider,
  p_external_account_id text,
  p_topic               text,
  p_dedupe_key          text,
  p_signature_valid     boolean,
  p_headers             jsonb,
  p_payload             jsonb)
returns table (outcome text, out_workspace_id uuid, out_event_id uuid)
language plpgsql
volatile
security definer
set search_path = public, app
as $$
declare
  v_ws uuid;
  v_id uuid := app.uuid_v7();
  v_n  int;
  v_is_uuid boolean := p_external_account_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
begin
  if p_provider in ('shopify', 'woocommerce') then
    -- latest connection for the shop; uninstalled shops still route (GDPR redact webhooks arrive later)
    select s.workspace_id into v_ws
      from stores s
     where s.shop_domain = p_external_account_id::citext
     order by s.uninstalled_at desc nulls first, s.created_at desc
     limit 1;
  elsif p_provider = 'meta_whatsapp' then
    select c.workspace_id into v_ws
      from channel_accounts c
     where c.phone_number_id = p_external_account_id
     order by (c.status = 'disconnected'), c.created_at desc
     limit 1;
  elsif v_is_uuid and p_provider in ('ses', 'resend', 'sms_aggregator') then
    -- outbound mail/SMS is tagged with our channel_account id; providers echo it back
    select c.workspace_id into v_ws from channel_accounts c where c.id = p_external_account_id::uuid;
  elsif v_is_uuid and p_provider in ('razorpay', 'shopify_billing', 'storefront_pixel') then
    select w.id into v_ws from workspaces w where w.id = p_external_account_id::uuid;
  end if;

  if v_ws is null or not p_signature_valid then
    insert into inbound_events_unrouted (provider, external_account_id, topic, signature_valid, reason, payload)
    values (p_provider, p_external_account_id, p_topic, p_signature_valid,
            case when not p_signature_valid then 'bad_signature' else 'unknown_account' end, p_payload);
    return query select 'unrouted'::text, null::uuid, null::uuid;
    return;
  end if;

  insert into inbound_event_keys (workspace_id, provider, dedupe_key, event_id)
  values (v_ws, p_provider, p_dedupe_key, v_id)
  on conflict do nothing;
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

-- 7b. Click redirect: code -> destination, count the click (touch row written by worker)
create or replace function app.resolve_short_link(p_code text)
returns table (out_workspace_id uuid, out_link_id uuid, destination_url text,
               message_id uuid, message_created_at timestamptz)
language sql
volatile
security definer
set search_path = public, app
as $$
  update short_links l
     set click_count = l.click_count + 1,
         first_clicked_at = coalesce(l.first_clicked_at, now()),
         last_clicked_at = now()
   where l.code = p_code
     and (l.expires_at is null or l.expires_at > now())
  returning l.workspace_id, l.id, l.destination_url, l.message_id, l.message_created_at
$$;

-- 7c. Backlog sweepers: return (workspace_id, id) only; worker then sets the GUC per workspace.
create or replace function app.due_webhook_deliveries(p_limit int default 500)
returns table (out_workspace_id uuid, out_delivery_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select d.workspace_id, d.id from webhook_deliveries d
   where d.status in ('pending', 'retrying') and d.next_attempt_at <= now()
   order by d.next_attempt_at
   limit least(p_limit, 5000)
$$;

create or replace function app.pending_inbound_events(p_limit int default 500, p_older_than interval default '2 minutes')
returns table (out_workspace_id uuid, out_event_id uuid, out_received_at timestamptz)
language sql stable security definer set search_path = public, app
as $$
  select e.workspace_id, e.id, e.received_at from inbound_events e
   where e.status in ('received', 'failed') and e.received_at < now() - p_older_than
     and e.attempts < 10
   order by e.received_at
   limit least(p_limit, 5000)
$$;

create or replace function app.undispatched_domain_events(p_limit int default 500)
returns table (out_workspace_id uuid, out_event_id uuid, out_occurred_at timestamptz)
language sql stable security definer set search_path = public, app
as $$
  select d.workspace_id, d.id, d.occurred_at from domain_events d
   where d.dispatched_at is null and d.occurred_at < now() - interval '30 seconds'
   order by d.occurred_at
   limit least(p_limit, 5000)
$$;

alter function app.authenticate_api_key(text, bytea) owner to app_definer;
alter function app.ingest_inbound_event(inbound_provider, text, text, text, boolean, jsonb, jsonb) owner to app_definer;
alter function app.resolve_short_link(text) owner to app_definer;
alter function app.due_webhook_deliveries(int) owner to app_definer;
alter function app.pending_inbound_events(int, interval) owner to app_definer;
alter function app.undispatched_domain_events(int) owner to app_definer;

revoke all on function app.authenticate_api_key(text, bytea) from public;
revoke all on function app.ingest_inbound_event(inbound_provider, text, text, text, boolean, jsonb, jsonb) from public;
revoke all on function app.resolve_short_link(text) from public;
revoke all on function app.due_webhook_deliveries(int) from public;
revoke all on function app.pending_inbound_events(int, interval) from public;
revoke all on function app.undispatched_domain_events(int) from public;

grant execute on function app.authenticate_api_key(text, bytea) to app_user;
grant execute on function app.ingest_inbound_event(inbound_provider, text, text, text, boolean, jsonb, jsonb) to app_ingress;
grant execute on function app.resolve_short_link(text) to app_user;
grant execute on function app.due_webhook_deliveries(int), app.pending_inbound_events(int, interval),
                          app.undispatched_domain_events(int) to app_user;
-- consent projection trigger runs as owner under the caller's GUC (FORCE RLS applies)
grant execute on function app.apply_consent_event() to app_user;
grant execute on function app.set_updated_at() to app_user, app_admin;

commit;
