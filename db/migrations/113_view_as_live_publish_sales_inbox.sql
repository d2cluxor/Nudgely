-- 113: "View as brand" owner decisions (builds on 103 and 109).
--
-- 1. Make-changes mode never changes what customers of a LIVE journey receive. On top of the 109
--    row guard (turning a journey on), app.view_as_send_guard now also refuses a new
--    active_version_id on a journey that is active before and after the update: publishing a new
--    version onto a live journey, or applying a playbook update to one. SQLSTATE NV003, like the
--    rest of the send guard. Drafts and paused journeys stay editable (and publishable: a paused
--    journey's new version reaches nobody until the brand turns it on, which is refused too).
-- 2. Reading the brand inbox during a session (when the brand allows it) is limited to staff
--    levels owner, developer and support. Sales staff never open brand chats:
--    app.view_as_note_inbox returns false for them (nothing counted, nothing logged), and the
--    session JSON carries 'staffInbox' so the page and the console can say why. The level checked
--    is the staff member's level now (admin_users), not the one copied onto the session at start.
--
-- Does not redefine app.view_as_blocked_tables().

begin;

-- Which staff levels may read brand chats in a view-as session.
create or replace function app.view_as_staff_reads_chats(p_level text)
returns boolean
language sql immutable
as $$ select coalesce(p_level in ('owner', 'developer', 'support'), false) $$;

-- The staff member's current level may read chats (false once removed or disabled).
create or replace function app.view_as_session_reads_chats(s staff_view_sessions)
returns boolean
language sql stable security definer set search_path = public, app
as $$
  select coalesce((select app.view_as_staff_reads_chats(au.level) from admin_users au
                    where au.id = s.admin_user_id and au.disabled_at is null), false)
$$;

-- Session JSON (console, banner, membership stand-in): adds 'staffInbox'.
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
    'inboxViews', s.inbox_views,
    'staffInbox', app.view_as_session_reads_chats(s))
  from workspaces w left join workspace_support_access a on a.workspace_id = w.id
  where w.id = s.workspace_id
$$;

-- 109's function plus the staff-level check (before anything is counted or logged).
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
  -- 113: sales staff can't open brand chats.
  if not app.view_as_session_reads_chats(s) then return false; end if;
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

-- 109's row guard plus: a live journey's active version may not change during a session.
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
              or (coalesce(new.auto_activate, false) and not coalesce(old.auto_activate, false))
              -- 113: publishing a new version / applying a playbook update onto a live journey.
              or (new.status::text = 'active' and old.status::text = 'active'
                  and new.active_version_id is distinct from old.active_version_id);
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

-- ------------------------------------------------------------------------------------------------
-- Ownership and grants
-- ------------------------------------------------------------------------------------------------
alter function app.view_as_session_reads_chats(staff_view_sessions) owner to app_staff;
revoke all on function app.view_as_session_reads_chats(staff_view_sessions) from public;
grant execute on function app.view_as_session_reads_chats(staff_view_sessions) to app_staff;
alter function app.view_as_session_json(staff_view_sessions) owner to app_staff;
revoke all on function app.view_as_session_json(staff_view_sessions) from public;
grant execute on function app.view_as_session_json(staff_view_sessions) to app_staff;
alter function app.view_as_note_inbox(uuid, uuid, uuid) owner to app_staff;
revoke all on function app.view_as_note_inbox(uuid, uuid, uuid) from public;
grant execute on function app.view_as_note_inbox(uuid, uuid, uuid) to app_user;
grant execute on function app.view_as_staff_reads_chats(text), app.view_as_send_guard()
  to app_user, app_admin, app_ingress, app_staff;

commit;
