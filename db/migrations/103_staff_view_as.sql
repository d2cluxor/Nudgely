-- 103: "View as brand" for Nudgely staff (audited, time-limited impersonation without a fake user).
--
-- What it adds
--   workspace_support_access   the brand owner's switch "Allow Nudgely support to make changes"
--   staff_view_sessions        one row per view-as session: who, which brand, why, read or write,
--                              when it started, expires (max 60 minutes) and ended
--   app.view_as_*              console functions (owned by app_staff, like migration 041) to start,
--                              end and use a session; every page view and change is logged in
--                              platform_audit_logs AND in the brand's own audit_logs
--   view_as_guard trigger      a statement trigger on every tenant table (and workspaces) that
--                              blocks writes by a staff member who is viewing a brand:
--                                read mode  -> every write is refused
--                                write mode -> writes to billing, payment/provider credentials,
--                                              API keys / OAuth / webhooks, team membership,
--                                              exports, erasure and sending are refused;
--                                              anything else is allowed and logged
--
-- The staff member stays the actor: no brand user is created or borrowed. The session is keyed on
-- the staff member's own user id, and the brand's audit log shows "Nudgely support (name)".
-- One active session per staff member is enforced by a partial unique index.

begin;

-- ------------------------------------------------------------------------------------------------
-- Brand switch: allow Nudgely support to make changes (owner only)
-- ------------------------------------------------------------------------------------------------
create table if not exists workspace_support_access (
  workspace_id   uuid primary key references workspaces(id) on delete cascade,
  allow_changes  boolean not null default false,
  updated_by     uuid references users(id),
  updated_at     timestamptz not null default now()
);
select app.apply_tenant_rls('workspace_support_access', 'select, insert, update');

-- Only an active owner of the brand may write the switch (second wall behind the app check).
drop policy if exists owner_only on workspace_support_access;
create policy owner_only on workspace_support_access as restrictive for all to app_user
  using (true)
  with check (exists (select 1 from workspace_members m
                       where m.workspace_id = workspace_support_access.workspace_id
                         and m.user_id = app.current_user_id()
                         and m.role = 'owner' and m.status = 'active' and not m.platform_staff));

-- ------------------------------------------------------------------------------------------------
-- Sessions
-- ------------------------------------------------------------------------------------------------
create table if not exists staff_view_sessions (
  id                 uuid primary key default app.uuid_v7(),
  workspace_id       uuid not null references workspaces(id) on delete cascade,
  admin_user_id      uuid not null references admin_users(id),
  staff_user_id      uuid not null references users(id),
  -- Snapshot so the brand can read who it was without seeing the users table.
  staff_label        text not null,
  staff_level        text not null check (staff_level in ('owner', 'developer', 'sales', 'support')),
  mode               text not null default 'read' check (mode in ('read', 'write')),
  reason             text not null check (length(trim(reason)) between 8 and 300),
  support_ticket_id  uuid,
  ticket_number      bigint,
  started_at         timestamptz not null default now(),
  expires_at         timestamptz not null,
  ended_at           timestamptz,
  end_reason         text check (end_reason in ('ended', 'expired', 'ended_by_brand', 'staff_removed')),
  page_views         int not null default 0,
  writes             int not null default 0,
  last_seen_at       timestamptz,
  last_path          text,
  unique (workspace_id, id),
  foreign key (workspace_id, support_ticket_id) references support_tickets (workspace_id, id),
  check (expires_at > started_at and expires_at <= started_at + interval '60 minutes'),
  check ((ended_at is null) = (end_reason is null))
);
-- One active (not ended) session per staff member, enforced by the database.
create unique index if not exists staff_view_sessions_one_active on staff_view_sessions (admin_user_id) where ended_at is null;
create index if not exists staff_view_sessions_user_ws_idx on staff_view_sessions (staff_user_id, workspace_id, started_at desc);
create index if not exists staff_view_sessions_ws_idx on staff_view_sessions (workspace_id, started_at desc);
-- Brands read their own sessions (Settings > Team > Access review); nothing else from app_user.
select app.apply_tenant_rls('staff_view_sessions', 'select');

-- app_staff (the console functions) reads and writes sessions.
drop policy if exists staff_read on staff_view_sessions;
create policy staff_read on staff_view_sessions for select to app_staff using (true);
drop policy if exists staff_write on staff_view_sessions;
create policy staff_write on staff_view_sessions for all to app_staff using (true) with check (true);
grant select, insert, update on staff_view_sessions to app_staff;
drop policy if exists staff_read on workspace_support_access;
create policy staff_read on workspace_support_access for select to app_staff using (true);
grant select on workspace_support_access to app_staff;
drop policy if exists staff_read on support_tickets;
create policy staff_read on support_tickets for select to app_staff using (true);
drop policy if exists view_as_staff_ins on notifications;
create policy view_as_staff_ins on notifications for insert to app_staff with check (true);
grant insert on notifications to app_staff;
grant select on notifications to app_staff;
drop policy if exists staff_read on notifications;
create policy staff_read on notifications for select to app_staff using (true);

-- ------------------------------------------------------------------------------------------------
-- What write mode may never touch
-- ------------------------------------------------------------------------------------------------
create or replace function app.view_as_blocked_tables()
returns text[]
language sql immutable
as $$
  select array[
    -- billing
    'subscriptions', 'wallets', 'wallet_ledger', 'wallet_holds', 'wallet_refund_requests', 'wallet_refund_lines',
    'invoices', 'invoice_lines', 'billing_profiles', 'shopify_billing_charges', 'agency_brand_markups',
    -- payment gateway and provider credentials
    'payment_gateways', 'payment_refunds', 'wa_pay_configs', 'provider_credentials', 'workspace_keys',
    'loyalty_connections', 'app_integrations',
    -- API keys, OAuth grants, webhooks (signing secrets), phone app pairings
    'api_keys', 'oauth_clients', 'oauth_codes', 'oauth_grants', 'oauth_tokens', 'webhook_endpoints',
    'mobile_pairings', 'mobile_sessions',
    -- team membership and roles, the support switch itself, legal acceptance
    'workspace_members', 'invitations', 'workspace_access_reviews', 'workspace_access_review_items',
    'workspace_support_access', 'dpa_acceptances', 'partner_members',
    -- exports and erasure
    'data_exports', 'export_jobs', 'erasure_requests', 'erasure_certificates', 'privacy_requests',
    -- sending
    'messages', 'campaign_runs', 'message_retries', 'payment_links', 'wa_payment_requests'
  ]::text[]
$$;

-- ------------------------------------------------------------------------------------------------
-- Logging helpers (app_staff)
-- ------------------------------------------------------------------------------------------------
-- One row in the brand's audit log, actor = the staff member, label "Nudgely support (name)".
create or replace function app.view_as_brand_log(p_session staff_view_sessions, p_action text, p_meta jsonb)
returns void
language sql volatile security definer set search_path = public, app
as $$
  insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after, metadata)
  values (p_session.workspace_id, 'platform_admin', p_session.staff_user_id,
          'Nudgely support (' || p_session.staff_label || ')', p_action, 'staff_view_session', p_session.id,
          jsonb_build_object('reason', p_session.reason, 'mode', p_session.mode, 'ticket', p_session.ticket_number,
                             'expires_at', p_session.expires_at) || coalesce(p_meta, '{}'),
          coalesce(p_meta, '{}'))
$$;

-- Closes one session and logs the end in both logs.
create or replace function app.view_as_close(p_id uuid, p_reason text)
returns void
language plpgsql volatile security definer set search_path = public, app
as $$
declare s staff_view_sessions;
begin
  update staff_view_sessions
     set ended_at = case when p_reason = 'expired' then least(now(), expires_at) else now() end, end_reason = p_reason
   where id = p_id and ended_at is null
  returning * into s;
  if s.id is null then return; end if;
  perform app.staff_log(s.admin_user_id, 'brand.view_as_end', 'staff_view_session', s.id::text, s.workspace_id,
                        'View as brand ' || p_reason,
                        jsonb_build_object('end_reason', p_reason, 'page_views', s.page_views, 'writes', s.writes));
  perform app.view_as_brand_log(s, 'support_view.ended',
                                jsonb_build_object('end_reason', p_reason, 'page_views', s.page_views, 'writes', s.writes));
end $$;

-- Ends a staff member's sessions that ran out of time.
create or replace function app.view_as_close_expired(p_admin uuid)
returns void
language plpgsql volatile security definer set search_path = public, app
as $$
declare r record;
begin
  for r in select id from staff_view_sessions where admin_user_id = p_admin and ended_at is null and expires_at <= now() loop
    perform app.view_as_close(r.id, 'expired');
  end loop;
end $$;

-- ------------------------------------------------------------------------------------------------
-- Console: start, end, current
-- ------------------------------------------------------------------------------------------------
-- Owner, developer and support can view any brand; sales only an assigned one (app.staff_can_see).
-- Write mode: owner or developer only, and only while the brand allows changes.
create or replace function app.view_as_start(p_user uuid, p_ws uuid, p_reason text, p_mode text,
                                             p_ticket bigint, p_minutes int)
returns jsonb
language plpgsql volatile security definer set search_path = public, app
as $$
declare
  st admin_users := app.staff_require(p_user, array['owner', 'developer', 'sales', 'support']);
  v_ws workspaces;
  v_ticket uuid;
  v_label text;
  v_mode text := coalesce(nullif(p_mode, ''), 'read');
  v_minutes int := least(greatest(coalesce(p_minutes, 30), 5), 60);
  s staff_view_sessions;
begin
  if length(trim(coalesce(p_reason, ''))) < 8 then raise exception 'reason required' using errcode = '22023'; end if;
  if v_mode not in ('read', 'write') then raise exception 'bad mode' using errcode = '22023'; end if;
  if not app.staff_can_see(st, p_ws) then raise exception 'not allowed' using errcode = '42501'; end if;
  select * into v_ws from workspaces where id = p_ws and closed_at is null;
  if v_ws.id is null then raise exception 'not allowed' using errcode = '42501'; end if;
  if v_mode = 'write' then
    if st.level not in ('owner', 'developer') then raise exception 'write not allowed' using errcode = '42501'; end if;
    if not coalesce((select allow_changes from workspace_support_access where workspace_id = p_ws), false) then
      raise exception 'write not granted' using errcode = '42501';
    end if;
  end if;
  if exists (select 1 from workspace_members where workspace_id = p_ws and user_id = p_user and status = 'active') then
    raise exception 'already member' using errcode = '22023';
  end if;
  if p_ticket is not null then
    select id into v_ticket from support_tickets where workspace_id = p_ws and number = p_ticket;
    if v_ticket is null then raise exception 'ticket not found' using errcode = '22023'; end if;
  end if;
  perform app.view_as_close_expired(st.id);
  if exists (select 1 from staff_view_sessions where admin_user_id = st.id and ended_at is null) then
    raise exception 'session active' using errcode = '22023';
  end if;
  select coalesce(nullif(trim(u.name), ''), u.email::text) into v_label from users u where u.id = p_user;
  insert into staff_view_sessions (workspace_id, admin_user_id, staff_user_id, staff_label, staff_level, mode, reason,
                                   support_ticket_id, ticket_number, started_at, expires_at)
  values (p_ws, st.id, p_user, v_label, st.level, v_mode, trim(p_reason), v_ticket, p_ticket, now(),
          now() + make_interval(mins => v_minutes))
  returning * into s;
  perform app.staff_log(st.id, 'brand.view_as_start', 'staff_view_session', s.id::text, p_ws, p_reason,
                        jsonb_build_object('mode', v_mode, 'minutes', v_minutes, 'ticket', p_ticket));
  perform app.view_as_brand_log(s, 'support_view.started', '{}');
  -- Tell the brand's owners and admins.
  insert into notifications (workspace_id, user_id, type, payload)
  select p_ws, m.user_id, 'support_view_started',
         jsonb_build_object('staff', v_label, 'reason', trim(p_reason), 'mode', v_mode, 'minutes', v_minutes,
                            'ticket', p_ticket, 'session_id', s.id)
    from workspace_members m
   where m.workspace_id = p_ws and m.status = 'active' and m.role in ('owner', 'admin') and not m.platform_staff;
  return jsonb_build_object('id', s.id, 'slug', v_ws.slug, 'mode', s.mode, 'expiresAt', s.expires_at);
end $$;

create or replace function app.view_as_end(p_user uuid)
returns boolean
language plpgsql volatile security definer set search_path = public, app
as $$
declare st admin_users := app.staff_row(p_user); v uuid;
begin
  if st.id is null then
    -- A removed staff member's open session still ends.
    select id into v from staff_view_sessions where staff_user_id = p_user and ended_at is null;
    if v is not null then perform app.view_as_close(v, 'staff_removed'); end if;
    return v is not null;
  end if;
  perform app.view_as_close_expired(st.id);
  select id into v from staff_view_sessions where admin_user_id = st.id and ended_at is null;
  if v is null then return false; end if;
  perform app.view_as_close(v, 'ended');
  return true;
end $$;

create or replace function app.view_as_session_json(s staff_view_sessions)
returns jsonb
language sql stable security definer set search_path = public, app
as $$
  select jsonb_build_object(
    'id', s.id, 'workspaceId', s.workspace_id, 'slug', w.slug, 'name', w.name, 'mode', s.mode,
    'effectiveMode', case when s.mode = 'write' and coalesce(a.allow_changes, false) then 'write' else 'read' end,
    'reason', s.reason, 'ticket', s.ticket_number, 'startedAt', s.started_at, 'expiresAt', s.expires_at,
    'endedAt', s.ended_at, 'endReason', s.end_reason, 'pageViews', s.page_views, 'writes', s.writes,
    'staff', s.staff_label, 'level', s.staff_level)
  from workspaces w left join workspace_support_access a on a.workspace_id = w.id
  where w.id = s.workspace_id
$$;

-- The caller's active session, if any (closes ones that ran out first).
create or replace function app.view_as_current(p_user uuid)
returns jsonb
language plpgsql volatile security definer set search_path = public, app
as $$
declare st admin_users := app.staff_row(p_user); s staff_view_sessions;
begin
  if st.id is null then return null; end if;
  perform app.view_as_close_expired(st.id);
  select * into s from staff_view_sessions where admin_user_id = st.id and ended_at is null;
  if s.id is null then return null; end if;
  return app.view_as_session_json(s);
end $$;

-- Recent sessions for one brand, for the console brand page.
create or replace function app.view_as_brand_history(p_user uuid, p_ws uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app
as $$
declare st admin_users := app.staff_require(p_user, array['owner', 'developer', 'sales', 'support']);
begin
  if not app.staff_can_see(st, p_ws) then return '[]'; end if;
  return jsonb_build_object(
    'allowChanges', coalesce((select allow_changes from workspace_support_access where workspace_id = p_ws), false),
    'sessions', coalesce((select jsonb_agg(app.view_as_session_json(s) order by s.started_at desc)
                            from (select * from staff_view_sessions where workspace_id = p_ws
                                   order by started_at desc limit 20) s), '[]'));
end $$;

-- ------------------------------------------------------------------------------------------------
-- Brand app: the membership stand-in for /w/[slug], with page-view logging
-- ------------------------------------------------------------------------------------------------
-- Returns the brand and session when the caller has an active session on this slug, else null.
-- p_path (the page) and p_kind ('view' | 'action') are logged in both audit logs. Returns
-- {"expired": true, "workspaceId": ...} once when the session just ran out.
create or replace function app.view_as_membership(p_user uuid, p_slug text, p_path text, p_kind text)
returns jsonb
language plpgsql volatile security definer set search_path = public, app
as $$
declare
  st admin_users := app.staff_row(p_user);
  w workspaces;
  s staff_view_sessions;
  v_path text := left(nullif(trim(coalesce(p_path, '')), ''), 300);
  v_kind text := case when p_kind = 'action' then 'action' else 'view' end;
begin
  select * into w from workspaces where slug = p_slug and closed_at is null;
  if w.id is null then return null; end if;
  select * into s from staff_view_sessions
   where staff_user_id = p_user and workspace_id = w.id and ended_at is null for update;
  if s.id is null then return null; end if;
  -- Staff removed, demoted out of reach (sales unassigned) or time is up: the session ends.
  if st.id is null or st.id <> s.admin_user_id or not app.staff_can_see(st, w.id) then
    perform app.view_as_close(s.id, 'staff_removed');
    return null;
  end if;
  if s.expires_at <= now() then
    perform app.view_as_close(s.id, 'expired');
    return jsonb_build_object('expired', true, 'workspaceId', w.id);
  end if;
  if v_path is not null then
    update staff_view_sessions set page_views = page_views + 1, last_seen_at = now(), last_path = v_path
     where id = s.id;
    perform app.staff_log(s.admin_user_id, case v_kind when 'action' then 'brand.view_as_action' else 'brand.view_as_page' end,
                          'staff_view_session', s.id::text, w.id, s.reason, jsonb_build_object('path', v_path));
    -- The brand's log gets one line per page; the same page again within a minute is not repeated.
    if v_kind = 'action' or s.last_path is distinct from v_path or s.last_seen_at < now() - interval '1 minute' then
      perform app.view_as_brand_log(s, case v_kind when 'action' then 'support_view.action' else 'support_view.page' end,
                                    jsonb_build_object('path', v_path));
    end if;
  end if;
  return app.view_as_session_json(s) || jsonb_build_object(
    'brandStatus', w.status, 'trialEndsAt', w.trial_ends_at);
end $$;

-- Called by the guard trigger for each allowed write in write mode.
create or replace function app.view_as_note_write(p_session uuid, p_table text, p_op text)
returns void
language plpgsql volatile security definer set search_path = public, app
as $$
declare s staff_view_sessions;
begin
  select * into s from staff_view_sessions
   where id = p_session and staff_user_id = app.current_user_id() and workspace_id = app.current_workspace_id()
     and ended_at is null and expires_at > now();
  if s.id is null then return; end if;
  update staff_view_sessions set writes = writes + 1 where id = s.id;
  perform app.staff_log(s.admin_user_id, 'brand.view_as_write', 'staff_view_session', s.id::text, s.workspace_id,
                        s.reason, jsonb_build_object('table', left(p_table, 63), 'op', lower(left(p_op, 10))));
  perform app.view_as_brand_log(s, 'support_view.change', jsonb_build_object('table', left(p_table, 63), 'op', lower(left(p_op, 10))));
end $$;

-- ------------------------------------------------------------------------------------------------
-- Brand side: end a session early (owner or admin)
-- ------------------------------------------------------------------------------------------------
create or replace function app.view_as_end_by_brand(p_session uuid)
returns boolean
language plpgsql volatile security definer set search_path = public, app
as $$
declare v_ws uuid := app.current_workspace_id(); v_user uuid := app.current_user_id();
begin
  if v_ws is null or v_user is null or not exists (
       select 1 from workspace_members where workspace_id = v_ws and user_id = v_user and status = 'active'
          and role in ('owner', 'admin') and not platform_staff) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if not exists (select 1 from staff_view_sessions where id = p_session and workspace_id = v_ws and ended_at is null) then
    return false;
  end if;
  perform app.view_as_close(p_session, 'ended_by_brand');
  return true;
end $$;

-- ------------------------------------------------------------------------------------------------
-- The write guard
-- ------------------------------------------------------------------------------------------------
-- Runs as the caller (SECURITY INVOKER) so current_user tells whether this is the app role. Only
-- statements by app_user with a user id and a workspace are checked: workers (no user id), ingress,
-- and the console's own SECURITY DEFINER functions (app_staff) pass straight through.
create or replace function app.view_as_guard()
returns trigger
language plpgsql
set search_path = public, app
as $$
declare
  v_uid uuid;
  v_ws uuid;
  v_id uuid;
  v_mode text;
begin
  if current_user <> 'app_user' then return null; end if;
  v_uid := app.current_user_id();
  v_ws := app.current_workspace_id();
  if v_uid is null or v_ws is null then return null; end if;

  select s.id, case when s.mode = 'write'
                         and coalesce((select a.allow_changes from workspace_support_access a where a.workspace_id = v_ws), false)
                    then 'write' else 'read' end
    into v_id, v_mode
    from staff_view_sessions s
   where s.staff_user_id = v_uid and s.workspace_id = v_ws and s.ended_at is null and s.expires_at > now()
   limit 1;

  if v_id is not null then
    if v_mode = 'read' then
      raise exception 'view_as_read_only' using errcode = 'NV001',
        hint = 'Nudgely support is viewing this brand read only.';
    end if;
    if tg_table_name = any (app.view_as_blocked_tables()) then
      raise exception 'view_as_blocked' using errcode = 'NV002',
        hint = 'Nudgely support cannot change this while viewing a brand.';
    end if;
    -- Allowed change: the brand's audit trigger rows show a platform admin, and it is logged.
    perform set_config('app.actor_type', 'platform_admin', true);
    perform app.view_as_note_write(v_id, tg_table_name, tg_op);
    return null;
  end if;

  -- Second wall: a session on this brand ended in the last two hours and the caller is not a member
  -- (a request that began before the session expired cannot finish a write after it).
  if exists (select 1 from staff_view_sessions s
              where s.staff_user_id = v_uid and s.workspace_id = v_ws
                and s.expires_at > now() - interval '2 hours')
     and not exists (select 1 from workspace_members m
                      where m.workspace_id = v_ws and m.user_id = v_uid and m.status = 'active') then
    raise exception 'view_as_ended' using errcode = 'NV001', hint = 'The view-as session has ended.';
  end if;
  return null;
end $$;

-- Row trigger on campaigns: in write mode a campaign may be edited as a draft but never scheduled
-- or sent.
create or replace function app.view_as_campaign_guard()
returns trigger
language plpgsql
set search_path = public, app
as $$
begin
  if current_user <> 'app_user' or app.current_user_id() is null then return new; end if;
  if (tg_op = 'INSERT' and new.status <> 'draft')
     or (tg_op = 'UPDATE' and new.status is distinct from old.status and new.status not in ('draft', 'paused', 'cancelled')) then
    if exists (select 1 from staff_view_sessions s
                where s.staff_user_id = app.current_user_id() and s.workspace_id = new.workspace_id
                  and s.ended_at is null and s.expires_at > now()) then
      raise exception 'view_as_blocked' using errcode = 'NV002',
        hint = 'Nudgely support cannot schedule or send campaigns while viewing a brand.';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists view_as_campaign_guard on campaigns;
create trigger view_as_campaign_guard before insert or update on campaigns
  for each row execute function app.view_as_campaign_guard();

-- Attach the guard to every tenant table (partitions inherit through their parent) and workspaces.
create or replace function app.attach_view_as_guard(p_table regclass)
returns void
language plpgsql
as $$
begin
  execute format('drop trigger if exists view_as_guard on %s', p_table);
  execute format('create trigger view_as_guard before insert or update or delete on %s
                  for each statement execute function app.view_as_guard()', p_table);
end $$;

do $$
declare t record;
begin
  for t in
    select c.oid::regclass as rel
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relispartition
       and (c.relname = 'workspaces'
            or exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'workspace_id'
                         and a.attnotnull and not a.attisdropped))
       and c.relname not in ('platform_audit_logs')
  loop
    perform app.attach_view_as_guard(t.rel);
  end loop;
end $$;

-- New tenant tables made with apply_tenant_rls get the guard too.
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
  execute format('drop trigger if exists workspace_id_immutable on %s', p_table);
  execute format('create trigger workspace_id_immutable before update of workspace_id on %s
                  for each row execute function app.forbid_workspace_change()', p_table);
  -- 103: staff "view as brand" write guard.
  perform app.attach_view_as_guard(p_table);
end
$$;

-- ------------------------------------------------------------------------------------------------
-- Ownership and grants
-- ------------------------------------------------------------------------------------------------
do $$
declare f text;
begin
  foreach f in array array[
    'app.view_as_brand_log(staff_view_sessions, text, jsonb)', 'app.view_as_close(uuid, text)',
    'app.view_as_close_expired(uuid)', 'app.view_as_start(uuid, uuid, text, text, bigint, int)',
    'app.view_as_end(uuid)', 'app.view_as_session_json(staff_view_sessions)', 'app.view_as_current(uuid)',
    'app.view_as_brand_history(uuid, uuid)', 'app.view_as_membership(uuid, text, text, text)',
    'app.view_as_note_write(uuid, text, text)', 'app.view_as_end_by_brand(uuid)']
  loop
    execute format('alter function %s owner to app_staff', f);
    execute format('revoke all on function %s from public', f);
  end loop;
end $$;

grant execute on function
  app.view_as_start(uuid, uuid, text, text, bigint, int), app.view_as_end(uuid), app.view_as_current(uuid),
  app.view_as_brand_history(uuid, uuid), app.view_as_membership(uuid, text, text, text),
  app.view_as_note_write(uuid, text, text), app.view_as_end_by_brand(uuid)
to app_user;
grant execute on function app.view_as_brand_log(staff_view_sessions, text, jsonb), app.view_as_close(uuid, text),
  app.view_as_close_expired(uuid), app.view_as_session_json(staff_view_sessions) to app_staff;
grant execute on function app.view_as_guard(), app.view_as_campaign_guard(), app.view_as_blocked_tables()
  to app_user, app_admin, app_ingress, app_staff;
grant execute on function app.current_workspace_id() to app_staff;

commit;
