-- 041: Platform console. The people who run Nudgely (not the brands) get their own dashboard.
--
-- Staff levels (admin_users.level):
--   owner     — the app's owner: everything, including staff, brand assignments and suspension
--   developer — every brand, system health; can open any brand to debug
--   sales     — only the brands assigned to them; can open those brands to help
--   support   — every brand, read only
--
-- All console reads and writes go through SECURITY DEFINER functions owned by a new NOLOGIN role,
-- app_staff. No login role is a member of app_staff, so its wide read policies are reachable only
-- through these functions, and every function checks the caller's level (and, for sales, the
-- assignment) first. Writes are recorded in platform_audit_logs; opening a brand is also recorded
-- in that brand's own audit log as a platform_admin action.

begin;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'app_staff') then
    create role app_staff nologin noinherit nobypassrls;
  end if;
end $$;
grant usage on schema public, app to app_staff;

-- Levels ----------------------------------------------------------------------------------------
alter table admin_users drop constraint if exists admin_users_level_check;
update admin_users set level = case level when 'superadmin' then 'owner' when 'billing' then 'owner'
                                          when 'ops' then 'developer' else level end;
alter table admin_users add constraint admin_users_level_check
  check (level in ('owner', 'developer', 'sales', 'support'));
-- No second factor exists yet; the flag stays for when it does.
alter table admin_users alter column mfa_required set default false;
alter table admin_users add column if not exists added_by uuid references admin_users(id);

-- Brands a sales person looks after.
create table if not exists staff_brand_assignments (
  admin_user_id uuid not null references admin_users(id) on delete cascade,
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  assigned_by   uuid references admin_users(id),
  created_at    timestamptz not null default now(),
  primary key (admin_user_id, workspace_id)
);
create index if not exists staff_brand_assignments_ws_idx on staff_brand_assignments (workspace_id);
alter table staff_brand_assignments enable row level security;
alter table staff_brand_assignments force row level security;

-- A membership created from the console: shown as "Nudgely team" on the brand's Team page.
alter table workspace_members add column if not exists platform_staff boolean not null default false;

-- app_staff policies (read wide, write narrow) --------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['workspaces', 'workspace_members', 'users', 'contacts', 'orders', 'messages',
                           'channel_accounts', 'stores', 'subscriptions', 'plans', 'admin_users',
                           'staff_brand_assignments', 'platform_audit_logs', 'inbound_events_unrouted',
                           'webhook_deliveries', 'payment_gateways', 'journeys', 'campaigns',
                           'job_schedule_claims', 'ai_tasks']
  loop
    execute format('drop policy if exists staff_read on %I', t);
    execute format('create policy staff_read on %I for select to app_staff using (true)', t);
    execute format('grant select on %I to app_staff', t);
  end loop;
end $$;

drop policy if exists staff_write on admin_users;
create policy staff_write on admin_users for all to app_staff using (true) with check (true);
grant insert, update on admin_users to app_staff;

drop policy if exists staff_write on staff_brand_assignments;
create policy staff_write on staff_brand_assignments for all to app_staff using (true) with check (true);
grant insert, delete on staff_brand_assignments to app_staff;

drop policy if exists staff_ins on platform_audit_logs;
create policy staff_ins on platform_audit_logs for insert to app_staff with check (admin_user_id is not null);
grant insert on platform_audit_logs to app_staff;

drop policy if exists staff_write on workspace_members;
create policy staff_write on workspace_members for all to app_staff using (true) with check (true);
grant insert, update, delete on workspace_members to app_staff;

drop policy if exists staff_status on workspaces;
create policy staff_status on workspaces for update to app_staff using (true) with check (true);
grant update (status) on workspaces to app_staff;

-- The audit trigger on workspace_members writes the brand's own audit log.
drop policy if exists staff_ins on audit_logs;
create policy staff_ins on audit_logs for insert to app_staff with check (true);
grant insert on audit_logs to app_staff;

-- Helpers ---------------------------------------------------------------------------------------
create or replace function app.staff_row(p_user uuid)
returns admin_users
language sql stable security definer set search_path = public, app
as $$
  select a.* from admin_users a where a.user_id = p_user and a.disabled_at is null
$$;

create or replace function app.staff_can_see(p_staff admin_users, p_ws uuid)
returns boolean
language sql stable security definer set search_path = public, app
as $$
  select p_staff.id is not null and (
    p_staff.level in ('owner', 'developer', 'support')
    or (p_staff.level = 'sales'
        and exists (select 1 from staff_brand_assignments s where s.admin_user_id = p_staff.id and s.workspace_id = p_ws)))
$$;

create or replace function app.staff_require(p_user uuid, p_levels text[])
returns admin_users
language plpgsql stable security definer set search_path = public, app
as $$
declare s admin_users;
begin
  s := app.staff_row(p_user);
  if s.id is null or not (s.level = any (p_levels)) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  return s;
end $$;

create or replace function app.staff_log(p_staff uuid, p_action text, p_target_type text, p_target text,
                                         p_ws uuid, p_reason text, p_meta jsonb default '{}')
returns void
language sql volatile security definer set search_path = public, app
as $$
  insert into platform_audit_logs (admin_user_id, action, target_type, target_id, workspace_id, reason, metadata)
  values (p_staff, p_action, p_target_type, p_target, p_ws, coalesce(nullif(trim(p_reason), ''), p_action), p_meta)
$$;

-- Who am I ---------------------------------------------------------------------------------------
create or replace function app.staff_me(p_user uuid)
returns jsonb
language sql stable security definer set search_path = public, app
as $$
  select jsonb_build_object('id', a.id, 'level', a.level, 'email', u.email, 'name', u.name,
                            'assigned', (select count(*) from staff_brand_assignments s where s.admin_user_id = a.id))
    from admin_users a join users u on u.id = a.user_id
   where a.user_id = p_user and a.disabled_at is null
$$;

-- The first owner. The web app only calls this for an address in PLATFORM_OWNER_EMAILS; the
-- function itself refuses once any active owner exists, so later owners are added by an owner.
create or replace function app.staff_claim_owner(p_user uuid, p_require_verified boolean)
returns boolean
language plpgsql volatile security definer set search_path = public, app
as $$
declare v_id uuid;
begin
  perform pg_advisory_xact_lock(hashtext('nudgely.staff_claim_owner'));
  if exists (select 1 from admin_users where level = 'owner' and disabled_at is null) then return false; end if;
  if not exists (select 1 from users where id = p_user and disabled_at is null
                   and (email_verified or not p_require_verified)) then return false; end if;
  insert into admin_users (user_id, level) values (p_user, 'owner')
  on conflict (user_id) do update set level = 'owner', disabled_at = null
  returning id into v_id;
  perform app.staff_log(v_id, 'staff.claim_owner', 'admin_user', v_id::text, null, 'First owner from PLATFORM_OWNER_EMAILS');
  return true;
end $$;

-- Overview ---------------------------------------------------------------------------------------
-- Totals over the brands the caller can see (all of them, or a sales person's own).
create or replace function app.staff_overview(p_user uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app
as $$
declare
  s admin_users := app.staff_require(p_user, array['owner', 'developer', 'sales', 'support']);
  v jsonb;
begin
  with ws as (
    select w.* from workspaces w
     where w.closed_at is null
       and (s.level <> 'sales' or exists (select 1 from staff_brand_assignments a where a.admin_user_id = s.id and a.workspace_id = w.id))
  )
  select jsonb_build_object(
    'brands',      (select count(*) from ws),
    'trialing',    (select count(*) from ws where status = 'trialing'),
    'paying',      (select count(*) from ws where status = 'active'),
    'past_due',    (select count(*) from ws where status = 'past_due'),
    'suspended',   (select count(*) from ws where status = 'suspended'),
    'new_7d',      (select count(*) from ws where created_at > now() - interval '7 days'),
    'new_30d',     (select count(*) from ws where created_at > now() - interval '30 days'),
    'trials_ending_7d', (select count(*) from ws where status = 'trialing' and trial_ends_at between now() and now() + interval '7 days'),
    'whatsapp_live', (select count(distinct c.workspace_id) from channel_accounts c join ws on ws.id = c.workspace_id
                       where c.channel = 'whatsapp' and c.status = 'active' and c.provider <> 'sandbox'),
    'stores_live',   (select count(distinct st.workspace_id) from stores st join ws on ws.id = st.workspace_id where st.status = 'active'),
    'users',       (select count(distinct m.user_id) from workspace_members m join ws on ws.id = m.workspace_id
                     where m.status = 'active' and not m.platform_staff),
    'messages_30d', (select count(*) from messages m join ws on ws.id = m.workspace_id
                      where m.created_at > now() - interval '30 days' and m.status in ('sent', 'delivered', 'read')),
    'orders_30d',  (select count(*) from orders o join ws on ws.id = o.workspace_id
                     where o.created_at > now() - interval '30 days' and not o.is_test),
    'mrr_inr',     case when s.level = 'owner' then
                     (select coalesce(sum(p.price_inr_monthly), 0) from subscriptions sub join plans p on p.id = sub.plan_id
                        join ws on ws.id = sub.workspace_id where sub.status = 'active' and sub.cancelled_at is null)
                   end,
    'signups',     (select coalesce(jsonb_agg(jsonb_build_object('day', d::date, 'n',
                       (select count(*) from ws where ws.created_at >= d and ws.created_at < d + interval '1 day')) order by d), '[]')
                      from generate_series(date_trunc('day', now()) - interval '29 days', date_trunc('day', now()), interval '1 day') d),
    'staff',       case when s.level = 'owner' then
                     (select jsonb_object_agg(level, n) from (select level, count(*) n from admin_users where disabled_at is null group by level) x)
                   end
  ) into v;
  return v;
end $$;

-- Brands -----------------------------------------------------------------------------------------
-- p_filter: all | trialing | active | past_due | suspended | unassigned | trial_ending
create or replace function app.staff_brands(p_user uuid, p_search text, p_filter text, p_limit int, p_offset int)
returns jsonb
language plpgsql stable security definer set search_path = public, app
as $$
declare
  s admin_users := app.staff_require(p_user, array['owner', 'developer', 'sales', 'support']);
  v_q text := nullif(trim(coalesce(p_search, '')), '');
  v jsonb;
begin
  with ws as (
    select w.* from workspaces w
     where w.closed_at is null
       and (s.level <> 'sales' or exists (select 1 from staff_brand_assignments a where a.admin_user_id = s.id and a.workspace_id = w.id))
       and (v_q is null or w.name ilike '%' || v_q || '%' or w.slug::text ilike '%' || v_q || '%'
            or exists (select 1 from workspace_members m join users u on u.id = m.user_id
                        where m.workspace_id = w.id and m.role = 'owner' and u.email::text ilike '%' || v_q || '%'))
       and case coalesce(p_filter, 'all')
             when 'all' then true
             when 'unassigned' then not exists (select 1 from staff_brand_assignments a where a.workspace_id = w.id)
             when 'trial_ending' then w.status = 'trialing' and w.trial_ends_at < now() + interval '7 days'
             else w.status::text = p_filter end
  ), page as (
    select * from ws order by created_at desc
     limit least(greatest(coalesce(p_limit, 50), 1), 200) offset greatest(coalesce(p_offset, 0), 0)
  )
  select jsonb_build_object(
    'total', (select count(*) from ws),
    'rows', coalesce((select jsonb_agg(jsonb_build_object(
      'id', p.id, 'name', p.name, 'slug', p.slug, 'status', p.status, 'created_at', p.created_at,
      'trial_ends_at', p.trial_ends_at,
      'plan', (select pl.name from subscriptions sub join plans pl on pl.id = sub.plan_id
                where sub.workspace_id = p.id order by sub.created_at desc limit 1),
      'owner_email', (select u.email from workspace_members m join users u on u.id = m.user_id
                       where m.workspace_id = p.id and m.role = 'owner' and m.status = 'active' order by m.created_at limit 1),
      'members', (select count(*) from workspace_members m where m.workspace_id = p.id and m.status = 'active' and not m.platform_staff),
      'contacts', (select count(*) from contacts c where c.workspace_id = p.id),
      'orders_30d', (select count(*) from orders o where o.workspace_id = p.id and o.created_at > now() - interval '30 days' and not o.is_test),
      'messages_30d', (select count(*) from messages m where m.workspace_id = p.id and m.created_at > now() - interval '30 days'
                         and m.status in ('sent', 'delivered', 'read')),
      'whatsapp', (select c.status from channel_accounts c where c.workspace_id = p.id and c.channel = 'whatsapp'
                    order by (c.status = 'active') desc, (c.provider <> 'sandbox') desc limit 1),
      'whatsapp_sandbox', not exists (select 1 from channel_accounts c where c.workspace_id = p.id and c.channel = 'whatsapp' and c.provider <> 'sandbox'),
      'store', (select st.shop_domain from stores st where st.workspace_id = p.id and st.status = 'active' limit 1),
      'assigned', coalesce((select jsonb_agg(coalesce(u.name, u.email::text) order by u.email)
                             from staff_brand_assignments a join admin_users au on au.id = a.admin_user_id join users u on u.id = au.user_id
                            where a.workspace_id = p.id), '[]'),
      'joined', exists (select 1 from workspace_members m where m.workspace_id = p.id and m.user_id = p_user and m.status = 'active')
    ) order by p.created_at desc) from page p), '[]')
  ) into v;
  return v;
end $$;

create or replace function app.staff_brand(p_user uuid, p_ws uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app
as $$
declare
  s admin_users := app.staff_require(p_user, array['owner', 'developer', 'sales', 'support']);
  v jsonb;
begin
  if not app.staff_can_see(s, p_ws) then return null; end if;
  select jsonb_build_object(
    'id', w.id, 'name', w.name, 'slug', w.slug, 'status', w.status, 'created_at', w.created_at,
    'trial_ends_at', w.trial_ends_at, 'legal_name', w.legal_name, 'gstin', w.gstin, 'timezone', w.timezone,
    'plan', (select jsonb_build_object('name', pl.name, 'status', sub.status, 'price_inr', pl.price_inr_monthly,
                                       'period_end', sub.current_period_end)
               from subscriptions sub join plans pl on pl.id = sub.plan_id where sub.workspace_id = w.id
              order by sub.created_at desc limit 1),
    'members', coalesce((select jsonb_agg(jsonb_build_object('email', u.email, 'name', u.name, 'role', m.role,
                                                             'platform_staff', m.platform_staff, 'since', m.created_at,
                                                             'verified', u.email_verified)
                                           order by (m.role = 'owner') desc, m.created_at)
                          from workspace_members m join users u on u.id = m.user_id
                         where m.workspace_id = w.id and m.status = 'active'), '[]'),
    'channels', coalesce((select jsonb_agg(jsonb_build_object('name', coalesce(c.display_name, c.phone_e164, c.provider),
                                                              'phone', c.phone_e164, 'provider', c.provider, 'status', c.status,
                                                              'quality', c.quality_rating, 'tier', c.messaging_limit_tier))
                           from channel_accounts c where c.workspace_id = w.id and c.channel = 'whatsapp'), '[]'),
    'stores', coalesce((select jsonb_agg(jsonb_build_object('domain', st.shop_domain, 'status', st.status,
                                                            'synced', st.last_synced_at))
                         from stores st where st.workspace_id = w.id), '[]'),
    'gateway', (select jsonb_build_object('mode', g.mode, 'status', g.status) from payment_gateways g
                 where g.workspace_id = w.id and g.status <> 'disconnected' limit 1),
    'counts', jsonb_build_object(
      'contacts', (select count(*) from contacts c where c.workspace_id = w.id),
      'orders_30d', (select count(*) from orders o where o.workspace_id = w.id and o.created_at > now() - interval '30 days' and not o.is_test),
      'revenue_30d', (select coalesce(sum(o.total), 0) from orders o where o.workspace_id = w.id and o.created_at > now() - interval '30 days' and not o.is_test and o.cancelled_at is null),
      'journeys_on', (select count(*) from journeys j where j.workspace_id = w.id and j.status = 'active'),
      'campaigns_30d', (select count(*) from campaigns c where c.workspace_id = w.id and c.created_at > now() - interval '30 days'),
      'sent_30d', (select count(*) from messages m where m.workspace_id = w.id and m.created_at > now() - interval '30 days' and m.status in ('sent', 'delivered', 'read')),
      'read_30d', (select count(*) from messages m where m.workspace_id = w.id and m.created_at > now() - interval '30 days' and m.status = 'read'),
      'failed_30d', (select count(*) from messages m where m.workspace_id = w.id and m.created_at > now() - interval '30 days' and m.status = 'failed')),
    'assigned', coalesce((select jsonb_agg(jsonb_build_object('id', au.id, 'email', u.email, 'name', u.name) order by u.email)
                           from staff_brand_assignments a join admin_users au on au.id = a.admin_user_id join users u on u.id = au.user_id
                          where a.workspace_id = w.id), '[]'),
    'joined', exists (select 1 from workspace_members m where m.workspace_id = w.id and m.user_id = p_user and m.status = 'active'),
    'history', coalesce((select jsonb_agg(x order by x->>'at' desc) from (
                  select jsonb_build_object('at', l.occurred_at, 'action', l.action, 'reason', l.reason, 'by', u.email) x
                    from platform_audit_logs l left join admin_users au on au.id = l.admin_user_id left join users u on u.id = au.user_id
                   where l.workspace_id = w.id order by l.occurred_at desc limit 20) h), '[]')
  ) into v
  from workspaces w where w.id = p_ws and w.closed_at is null;
  return v;
end $$;

-- Opening a brand: the staff member joins it as an admin (marked as Nudgely team). Owner and
-- developer can open any brand; sales only an assigned one; support cannot.
create or replace function app.staff_join_brand(p_user uuid, p_ws uuid, p_reason text)
returns text
language plpgsql volatile security definer set search_path = public, app
as $$
declare
  s admin_users := app.staff_require(p_user, array['owner', 'developer', 'sales']);
  v_slug text;
begin
  if length(trim(coalesce(p_reason, ''))) < 8 then
    raise exception 'reason required' using errcode = '22023';
  end if;
  if not app.staff_can_see(s, p_ws) then raise exception 'not allowed' using errcode = '42501'; end if;
  select slug into v_slug from workspaces where id = p_ws and closed_at is null;
  if v_slug is null then raise exception 'not allowed' using errcode = '42501'; end if;
  -- The brand's own audit log shows who from Nudgely joined and why.
  perform set_config('app.actor_type', 'platform_admin', true);
  perform set_config('app.user_id', p_user::text, true);
  if exists (select 1 from workspace_members where workspace_id = p_ws and user_id = p_user) then
    update workspace_members set status = 'active'
     where workspace_id = p_ws and user_id = p_user and status <> 'active';
  else
    insert into workspace_members (workspace_id, user_id, role, platform_staff)
    values (p_ws, p_user, 'admin', true);
  end if;
  perform app.staff_log(s.id, 'brand.open', 'workspace', p_ws::text, p_ws, p_reason);
  return v_slug;
end $$;

create or replace function app.staff_leave_brand(p_user uuid, p_ws uuid)
returns void
language plpgsql volatile security definer set search_path = public, app
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer', 'sales', 'support']);
begin
  perform set_config('app.actor_type', 'platform_admin', true);
  perform set_config('app.user_id', p_user::text, true);
  delete from workspace_members where workspace_id = p_ws and user_id = p_user and platform_staff;
  if found then perform app.staff_log(s.id, 'brand.leave', 'workspace', p_ws::text, p_ws, 'Left the brand'); end if;
end $$;

-- Suspend stops every message the brand sends; reactivate puts it back to paying or trial.
create or replace function app.staff_set_brand_status(p_user uuid, p_ws uuid, p_suspend boolean, p_reason text)
returns text
language plpgsql volatile security definer set search_path = public, app
as $$
declare
  s admin_users := app.staff_require(p_user, array['owner']);
  v_status workspace_status;
begin
  if length(trim(coalesce(p_reason, ''))) < 8 then
    raise exception 'reason required' using errcode = '22023';
  end if;
  if p_suspend then
    v_status := 'suspended';
  else
    select case when exists (select 1 from subscriptions sub where sub.workspace_id = p_ws and sub.status = 'active')
                then 'active' else 'trialing' end::workspace_status into v_status;
  end if;
  update workspaces set status = v_status where id = p_ws and closed_at is null;
  if not found then raise exception 'not allowed' using errcode = '42501'; end if;
  perform app.staff_log(s.id, case when p_suspend then 'brand.suspend' else 'brand.reactivate' end,
                        'workspace', p_ws::text, p_ws, p_reason);
  return v_status::text;
end $$;

-- Staff ------------------------------------------------------------------------------------------
create or replace function app.staff_list(p_user uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer']);
begin
  return coalesce((select jsonb_agg(jsonb_build_object(
      'id', a.id, 'email', u.email, 'name', u.name, 'level', a.level, 'since', a.created_at,
      'me', a.user_id = p_user,
      'brands', coalesce((select jsonb_agg(jsonb_build_object('id', w.id, 'name', w.name) order by w.name)
                            from staff_brand_assignments x join workspaces w on w.id = x.workspace_id
                           where x.admin_user_id = a.id), '[]'))
      order by array_position(array['owner', 'developer', 'sales', 'support'], a.level), u.email)
    from admin_users a join users u on u.id = a.user_id
   where a.disabled_at is null), '[]');
end $$;

-- Add or change a staff member. They must have signed up first (same sign-up page as brands).
create or replace function app.staff_upsert(p_actor uuid, p_email text, p_level text)
returns jsonb
language plpgsql volatile security definer set search_path = public, app
as $$
declare
  s admin_users := app.staff_require(p_actor, array['owner']);
  v_user uuid;
  v_id uuid;
begin
  if p_level not in ('owner', 'developer', 'sales', 'support') then
    raise exception 'bad level' using errcode = '22023';
  end if;
  select id into v_user from users where email = lower(trim(p_email))::citext and disabled_at is null;
  if v_user is null then return jsonb_build_object('error', 'no_user'); end if;
  if v_user = p_actor and p_level <> 'owner' then return jsonb_build_object('error', 'self'); end if;
  insert into admin_users (user_id, level, added_by) values (v_user, p_level, s.id)
  on conflict (user_id) do update set level = excluded.level, disabled_at = null
  returning id into v_id;
  if p_level <> 'sales' then delete from staff_brand_assignments where admin_user_id = v_id; end if;
  perform app.staff_log(s.id, 'staff.set', 'admin_user', v_id::text, null, 'Set level ' || p_level,
                        jsonb_build_object('email', lower(trim(p_email)), 'level', p_level));
  return jsonb_build_object('id', v_id);
end $$;

create or replace function app.staff_remove(p_actor uuid, p_staff uuid)
returns boolean
language plpgsql volatile security definer set search_path = public, app
as $$
declare
  s admin_users := app.staff_require(p_actor, array['owner']);
  t admin_users;
begin
  select * into t from admin_users where id = p_staff and disabled_at is null;
  if t.id is null or t.user_id = p_actor then return false; end if;
  update admin_users set disabled_at = now() where id = t.id;
  delete from staff_brand_assignments where admin_user_id = t.id;
  -- Memberships they opened from the console end too.
  perform set_config('app.actor_type', 'platform_admin', true);
  perform set_config('app.user_id', p_actor::text, true);
  delete from workspace_members where user_id = t.user_id and platform_staff;
  perform app.staff_log(s.id, 'staff.remove', 'admin_user', t.id::text, null, 'Removed from staff');
  return true;
end $$;

create or replace function app.staff_assign(p_actor uuid, p_staff uuid, p_ws uuid, p_assign boolean)
returns boolean
language plpgsql volatile security definer set search_path = public, app
as $$
declare s admin_users := app.staff_require(p_actor, array['owner']);
begin
  if not exists (select 1 from admin_users where id = p_staff and level = 'sales' and disabled_at is null)
     or not exists (select 1 from workspaces where id = p_ws and closed_at is null) then
    return false;
  end if;
  if p_assign then
    insert into staff_brand_assignments (admin_user_id, workspace_id, assigned_by) values (p_staff, p_ws, s.id)
    on conflict do nothing;
  else
    delete from staff_brand_assignments where admin_user_id = p_staff and workspace_id = p_ws;
  end if;
  perform app.staff_log(s.id, case when p_assign then 'brand.assign' else 'brand.unassign' end,
                        'admin_user', p_staff::text, p_ws, case when p_assign then 'Assigned' else 'Unassigned' end);
  return true;
end $$;

-- System health (developer, owner) ---------------------------------------------------------------
create or replace function app.staff_health(p_user uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer']);
begin
  return jsonb_build_object(
    'schedules', coalesce((select jsonb_agg(jsonb_build_object('task', task, 'last', last) order by task)
                            from (select task, max(claimed_at) last from job_schedule_claims
                                   where claimed_at > now() - interval '2 days' group by task) x), '[]'),
    'unrouted_24h', (select count(*) from inbound_events_unrouted where received_at > now() - interval '24 hours'),
    'unrouted_recent', coalesce((select jsonb_agg(jsonb_build_object('at', received_at, 'provider', provider, 'reason', reason,
                                                                      'topic', topic, 'signature_valid', signature_valid))
                                  from (select * from inbound_events_unrouted order by received_at desc limit 10) u), '[]'),
    'webhooks_failing', (select count(*) from webhook_deliveries where status in ('failed', 'dead') and created_at > now() - interval '24 hours'),
    'messages_failed_24h', (select count(*) from messages where status = 'failed' and created_at > now() - interval '24 hours'),
    'messages_sent_24h', (select count(*) from messages where status in ('sent', 'delivered', 'read') and created_at > now() - interval '24 hours'),
    'messages_queued', (select count(*) from messages where status in ('queued', 'sending') and created_at > now() - interval '3 days'),
    'top_errors', coalesce((select jsonb_agg(jsonb_build_object('code', code, 'n', n) order by n desc)
                             from (select coalesce(error_code, 'unknown') code, count(*) n from messages
                                    where status = 'failed' and created_at > now() - interval '24 hours'
                                    group by 1 order by 2 desc limit 8) e), '[]'),
    'channels_broken', coalesce((select jsonb_agg(jsonb_build_object('brand', w.name, 'workspace_id', w.id, 'phone', c.phone_e164, 'status', c.status))
                                  from channel_accounts c join workspaces w on w.id = c.workspace_id
                                 where c.status = 'error' and w.closed_at is null), '[]'),
    'stores_broken', coalesce((select jsonb_agg(jsonb_build_object('brand', w.name, 'workspace_id', w.id, 'domain', st.shop_domain))
                                from stores st join workspaces w on w.id = st.workspace_id
                               where st.status = 'error' and w.closed_at is null), '[]'),
    'gateways_broken', (select count(*) from payment_gateways where status = 'error'),
    'ai_failed_24h', (select count(*) from ai_tasks where status = 'failed' and created_at > now() - interval '24 hours'),
    'db_size', pg_size_pretty(pg_database_size(current_database()))
  );
end $$;

create or replace function app.staff_audit(p_user uuid, p_limit int)
returns jsonb
language plpgsql stable security definer set search_path = public, app
as $$
declare s admin_users := app.staff_require(p_user, array['owner']);
begin
  return coalesce((select jsonb_agg(x order by x->>'at' desc) from (
      select jsonb_build_object('at', l.occurred_at, 'action', l.action, 'reason', l.reason, 'by', u.email,
                                'brand', w.name, 'workspace_id', l.workspace_id, 'meta', l.metadata) x
        from platform_audit_logs l
        left join admin_users au on au.id = l.admin_user_id left join users u on u.id = au.user_id
        left join workspaces w on w.id = l.workspace_id
       order by l.occurred_at desc limit least(greatest(coalesce(p_limit, 100), 1), 500)) a), '[]');
end $$;

-- Is this brand allowed to send? Used by the worker right before each provider call.
create or replace function app.workspace_can_send(p_ws uuid)
returns boolean
language sql stable security definer set search_path = public, app
as $$
  select coalesce((select status not in ('suspended', 'closed') and closed_at is null from workspaces where id = p_ws), false)
$$;

-- Ownership and grants ---------------------------------------------------------------------------
do $$
declare f text;
begin
  foreach f in array array[
    'app.staff_row(uuid)', 'app.staff_can_see(admin_users, uuid)', 'app.staff_require(uuid, text[])',
    'app.staff_log(uuid, text, text, text, uuid, text, jsonb)', 'app.staff_me(uuid)',
    'app.staff_claim_owner(uuid, boolean)', 'app.staff_overview(uuid)',
    'app.staff_brands(uuid, text, text, int, int)', 'app.staff_brand(uuid, uuid)',
    'app.staff_join_brand(uuid, uuid, text)', 'app.staff_leave_brand(uuid, uuid)',
    'app.staff_set_brand_status(uuid, uuid, boolean, text)', 'app.staff_list(uuid)',
    'app.staff_upsert(uuid, text, text)', 'app.staff_remove(uuid, uuid)',
    'app.staff_assign(uuid, uuid, uuid, boolean)', 'app.staff_health(uuid)', 'app.staff_audit(uuid, int)',
    'app.workspace_can_send(uuid)']
  loop
    execute format('alter function %s owner to app_staff', f);
    execute format('revoke all on function %s from public', f);
  end loop;
end $$;

grant execute on function
  app.staff_me(uuid), app.staff_claim_owner(uuid, boolean), app.staff_overview(uuid),
  app.staff_brands(uuid, text, text, int, int), app.staff_brand(uuid, uuid),
  app.staff_join_brand(uuid, uuid, text), app.staff_leave_brand(uuid, uuid),
  app.staff_set_brand_status(uuid, uuid, boolean, text), app.staff_list(uuid),
  app.staff_upsert(uuid, text, text), app.staff_remove(uuid, uuid),
  app.staff_assign(uuid, uuid, uuid, boolean), app.staff_health(uuid), app.staff_audit(uuid, int),
  app.workspace_can_send(uuid)
to app_user;
-- Internal helpers are called only from the functions above (same owner).
grant execute on function app.staff_row(uuid), app.staff_can_see(admin_users, uuid),
  app.staff_require(uuid, text[]), app.staff_log(uuid, text, text, text, uuid, text, jsonb) to app_staff;
-- Used by table defaults, checks and triggers that run as app_staff inside these functions.
grant execute on function app.current_user_id(), app.set_updated_at(), app.uuid_v7(), app.skip_reasons() to app_staff;

commit;
