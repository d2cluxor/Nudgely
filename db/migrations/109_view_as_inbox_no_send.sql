-- 109: "View as brand" follow-ups (builds on 103).
--
-- 1. Inbox for Nudgely support, brand-controlled. Two new owner switches on
--    workspace_support_access: "Let support read the inbox" (allow_inbox, off by default) and
--    "Show customers' phone numbers and emails" (inbox_show_contacts, off by default = masked).
--    Every inbox / conversation view in a session goes through app.view_as_note_inbox: counted on
--    the session (inbox_views) and logged in platform_audit_logs and in the brand's audit_logs
--    (support_view.inbox / support_view.conversation with the contact id), so the brand's access
--    review can list which conversations were opened. Read mode still refuses every write.
-- 2. Make-changes mode never starts sending to customers. A row guard (app.view_as_send_guard)
--    refuses turning a journey on (status -> active, or "switch on when Meta approves") and turning
--    on the voice agent's outbound calls; the statement guard refuses WhatsApp calls in write mode.
--    These raise SQLSTATE NV003. Campaign scheduling/sending and ad launches stay refused by the
--    103/104 row guards. Inbox notes and assignment are refused in write mode too (support can
--    read the inbox, never act in it).
-- 3. app.view_as_mode(): 'read' | 'write' | null for the current user on the current brand, so
--    page-view bookkeeping (cached pre-send scores, lazy defaults) can skip itself quietly.
-- 4. Staff invites: the second wall in the guard (a session on this brand ended in the last two
--    hours) no longer blocks a staff member accepting a real invitation to that brand. Accepting is
--    refused only while a session is active (read mode: every write; write mode: invitations and
--    workspace_members are blocked tables). Sessions and their audit rows are untouched.
--
-- Does not redefine app.view_as_blocked_tables() (other migrations append to it); the extra
-- tables live in app.view_as_inbox_tables() and app.view_as_send_tables().

begin;

-- ------------------------------------------------------------------------------------------------
-- 1. Inbox switches and per-session inbox counters
-- ------------------------------------------------------------------------------------------------
alter table workspace_support_access add column if not exists allow_inbox boolean not null default false;
alter table workspace_support_access add column if not exists inbox_show_contacts boolean not null default false;

alter table staff_view_sessions add column if not exists inbox_views int not null default 0;
alter table staff_view_sessions add column if not exists last_inbox_contact uuid;
alter table staff_view_sessions add column if not exists last_inbox_at timestamptz;

-- Session JSON (console, banner, membership stand-in): adds what the brand allows in the inbox.
create or replace function app.view_as_session_json(s staff_view_sessions)
returns jsonb
language sql stable security definer set search_path = public, app
as $$
  select jsonb_build_object(
    'id', s.id, 'workspaceId', s.workspace_id, 'slug', w.slug, 'name', w.name, 'mode', s.mode,
    'effectiveMode', case when s.mode = 'write' and coalesce(a.allow_changes, false) then 'write' else 'read' end,
    'reason', s.reason, 'ticket', s.ticket_number, 'startedAt', s.started_at, 'expiresAt', s.expires_at,
    'endedAt', s.ended_at, 'endReason', s.end_reason, 'pageViews', s.page_views, 'writes', s.writes,
    'staff', s.staff_label, 'level', s.staff_level,
    'inbox', coalesce(a.allow_inbox, false),
    'inboxContacts', coalesce(a.allow_inbox, false) and coalesce(a.inbox_show_contacts, false),
    'inboxViews', s.inbox_views)
  from workspaces w left join workspace_support_access a on a.workspace_id = w.id
  where w.id = s.workspace_id
$$;

-- Console brand page: also shows the inbox switches.
create or replace function app.view_as_brand_history(p_user uuid, p_ws uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app
as $$
declare
  st admin_users := app.staff_require(p_user, array['owner', 'developer', 'sales', 'support']);
  a workspace_support_access;
begin
  if not app.staff_can_see(st, p_ws) then return '[]'; end if;
  select * into a from workspace_support_access where workspace_id = p_ws;
  return jsonb_build_object(
    'allowChanges', coalesce(a.allow_changes, false),
    'allowInbox', coalesce(a.allow_inbox, false),
    'inboxShowContacts', coalesce(a.allow_inbox, false) and coalesce(a.inbox_show_contacts, false),
    'sessions', coalesce((select jsonb_agg(app.view_as_session_json(s) order by s.started_at desc)
                            from (select * from staff_view_sessions where workspace_id = p_ws
                                   order by started_at desc limit 20) s), '[]'));
end $$;

-- Logs one inbox view (p_contact null = the chat list) for the caller's active session on p_ws.
-- Returns false (and logs nothing) when there is no active session or the brand has not allowed
-- the inbox. The same conversation again within a minute is counted but not logged twice.
create or replace function app.view_as_note_inbox(p_user uuid, p_ws uuid, p_contact uuid)
returns boolean
language plpgsql volatile security definer set search_path = public, app
as $$
declare
  s staff_view_sessions;
  v_action text := case when p_contact is null then 'support_view.inbox' else 'support_view.conversation' end;
  v_meta jsonb;
begin
  if p_user is null or p_user is distinct from app.current_user_id() then return false; end if;
  select * into s from staff_view_sessions
   where staff_user_id = p_user and workspace_id = p_ws and ended_at is null and expires_at > now() for update;
  if s.id is null then return false; end if;
  if not coalesce((select allow_inbox from workspace_support_access where workspace_id = p_ws), false) then
    return false;
  end if;
  update staff_view_sessions
     set inbox_views = inbox_views + 1, last_inbox_contact = p_contact, last_inbox_at = now()
   where id = s.id;
  if s.last_inbox_at is not null and s.last_inbox_at > now() - interval '1 minute'
     and s.last_inbox_contact is not distinct from p_contact then
    return true;
  end if;
  v_meta := case when p_contact is null then '{}'::jsonb else jsonb_build_object('contact_id', p_contact) end;
  perform app.staff_log(s.admin_user_id, case when p_contact is null then 'brand.view_as_inbox' else 'brand.view_as_conversation' end,
                        'staff_view_session', s.id::text, p_ws, s.reason, v_meta);
  perform app.view_as_brand_log(s, v_action, v_meta);
  return true;
end $$;

-- ------------------------------------------------------------------------------------------------
-- 3. The current view-as mode for this user on this brand (SECURITY INVOKER: RLS applies)
-- ------------------------------------------------------------------------------------------------
create or replace function app.view_as_mode()
returns text
language sql stable
set search_path = public, app
as $$
  select case when s.mode = 'write'
                   and coalesce((select a.allow_changes from workspace_support_access a where a.workspace_id = s.workspace_id), false)
              then 'write' else 'read' end
    from staff_view_sessions s
   where s.staff_user_id = app.current_user_id() and s.workspace_id = app.current_workspace_id()
     and s.ended_at is null and s.expires_at > now()
   limit 1
$$;

-- ------------------------------------------------------------------------------------------------
-- 2 + 4. The statement guard, with the inbox and sending tables and the invite exemption
-- ------------------------------------------------------------------------------------------------
-- Inbox actions: support can read the inbox (when the brand allows it) but never act in it.
create or replace function app.view_as_inbox_tables()
returns text[]
language sql immutable
as $$ select array['conversation_notes', 'conversation_states']::text[] $$;

-- Talking to customers directly (on top of messages etc. in app.view_as_blocked_tables()).
create or replace function app.view_as_send_tables()
returns text[]
language sql immutable
as $$ select array['calls', 'call_permissions']::text[] $$;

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
    if tg_table_name = any (app.view_as_inbox_tables()) then
      raise exception 'view_as_blocked' using errcode = 'NV002',
        hint = 'Nudgely support can read the inbox but not act in it.';
    end if;
    if tg_table_name = any (app.view_as_send_tables()) then
      raise exception 'view_as_no_send' using errcode = 'NV003',
        hint = 'Nudgely support cannot start sending to customers while viewing a brand.';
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
    -- 109: accepting a real invitation to this brand once the session is over is allowed: the
    -- claim of an open invitation for the caller's own email, then the membership row (the
    -- invitation was claimed in this same transaction, so accepted_at = now()), and the audit rows
    -- their audit triggers write.
    if tg_table_name in ('invitations', 'workspace_members', 'audit_logs') and exists (
         select 1 from invitations i join users u on u.id = v_uid
          where i.workspace_id = v_ws and lower(i.email::text) = lower(u.email::text) and i.revoked_at is null
            and ((i.accepted_at is null and i.expires_at > now()) or i.accepted_at = now())) then
      return null;
    end if;
    raise exception 'view_as_ended' using errcode = 'NV001', hint = 'The view-as session has ended.';
  end if;
  return null;
end $$;

-- Row guard: in any view-as session, nothing may switch on sending to customers.
--   journeys              status -> active, or auto_activate ("switch on when Meta approves") on
--   voice_agent_settings  the agent's outbound calls go from off to on, or a new call purpose is on
create or replace function app.view_as_voice_outbound_on(p_settings jsonb)
returns boolean
language sql immutable
as $$
  select coalesce(p_settings->>'enabled', 'false') = 'true'
     and exists (select 1 from jsonb_each(case when jsonb_typeof(p_settings->'purposes') = 'object'
                                               then p_settings->'purposes' else '{}'::jsonb end) p(k, v)
                  where jsonb_typeof(p.v) = 'object' and coalesce(p.v->>'enabled', 'false') = 'true')
$$;

create or replace function app.view_as_send_guard()
returns trigger
language plpgsql
set search_path = public, app
as $$
declare
  v_start boolean := false;
begin
  if current_user <> 'app_user' or app.current_user_id() is null then return new; end if;
  if tg_table_name = 'journeys' then
    if tg_op = 'INSERT' then
      v_start := new.status::text = 'active' or coalesce(new.auto_activate, false);
    else
      v_start := (new.status::text = 'active' and old.status::text is distinct from 'active')
              or (coalesce(new.auto_activate, false) and not coalesce(old.auto_activate, false));
    end if;
  elsif tg_table_name = 'voice_agent_settings' then
    if app.view_as_voice_outbound_on(new.settings) then
      if tg_op = 'INSERT' or not app.view_as_voice_outbound_on(old.settings) then
        v_start := true;
      else
        v_start := exists (
          select 1 from jsonb_each(new.settings->'purposes') p(k, v)
           where jsonb_typeof(p.v) = 'object' and coalesce(p.v->>'enabled', 'false') = 'true'
             and coalesce(old.settings->'purposes'->p.k->>'enabled', 'false') <> 'true');
      end if;
    end if;
  end if;
  if v_start and exists (select 1 from staff_view_sessions s
                          where s.staff_user_id = app.current_user_id() and s.workspace_id = new.workspace_id
                            and s.ended_at is null and s.expires_at > now()) then
    raise exception 'view_as_no_send' using errcode = 'NV003',
      hint = 'Nudgely support cannot start sending to customers while viewing a brand.';
  end if;
  return new;
end $$;

drop trigger if exists view_as_send_guard on journeys;
create trigger view_as_send_guard before insert or update on journeys
  for each row execute function app.view_as_send_guard();
drop trigger if exists view_as_send_guard on voice_agent_settings;
create trigger view_as_send_guard before insert or update on voice_agent_settings
  for each row execute function app.view_as_send_guard();

-- ------------------------------------------------------------------------------------------------
-- Ownership and grants
-- ------------------------------------------------------------------------------------------------
alter function app.view_as_note_inbox(uuid, uuid, uuid) owner to app_staff;
revoke all on function app.view_as_note_inbox(uuid, uuid, uuid) from public;
grant execute on function app.view_as_note_inbox(uuid, uuid, uuid) to app_user;
grant execute on function app.view_as_mode(), app.view_as_inbox_tables(), app.view_as_send_tables(),
  app.view_as_voice_outbound_on(jsonb), app.view_as_send_guard()
  to app_user, app_admin, app_ingress, app_staff;

commit;
