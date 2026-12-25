-- 049: setup progress in the platform console (BUILD-PLAN A6 follow-up).
-- Developers and sales see where each brand is in the guided setup, filter brands that are
-- stuck, and open the brand's wizard to help. The six facts are the same ones the wizard uses
-- (packages/db/src/onboarding.ts), read here across workspaces by the console's definer role.
begin;

drop policy if exists staff_read on consent_notices;
create policy staff_read on consent_notices for select to app_staff using (true);
grant select on consent_notices to app_staff;

-- One brand's setup facts (internal: called only from the console functions below).
create or replace function app.staff_setup_facts(p_ws uuid)
returns jsonb
language sql stable security definer set search_path = public, app
as $$
  with f as (
    select
      exists (select 1 from stores s where s.workspace_id = p_ws and s.status = 'active') as store,
      exists (select 1 from channel_accounts c where c.workspace_id = p_ws and c.channel = 'whatsapp' and c.status = 'active') as whatsapp,
      exists (select 1 from consent_notices n where n.workspace_id = p_ws and n.channel = 'whatsapp' and n.purpose = 'marketing'
                and n.language = 'en' and n.published_at is not null and n.retired_at is null) as notice,
      exists (select 1 from journeys j where j.workspace_id = p_ws and j.status <> 'archived') as journey,
      exists (select 1 from journeys j where j.workspace_id = p_ws and j.status = 'active') as live,
      (select min(coalesce(m.delivered_at, m.read_at)) from messages m
        where m.workspace_id = p_ws and (m.delivered_at is not null or m.read_at is not null)) as first_delivered_at,
      exists (select 1 from stores s where s.workspace_id = p_ws and s.status = 'active' and s.external_shop_id like 'test:%') as test_store,
      not exists (select 1 from channel_accounts c where c.workspace_id = p_ws and c.channel = 'whatsapp'
                    and c.status = 'active' and c.provider <> 'sandbox') as test_number,
      exists (select 1 from journeys j where j.workspace_id = p_ws and j.status = 'draft' and j.auto_activate) as waiting_meta,
      (select floor(extract(epoch from now() - w.created_at) / 86400)::int from workspaces w where w.id = p_ws) as age_days
  )
  select jsonb_build_object(
    'store', store, 'whatsapp', whatsapp, 'notice', notice, 'journey', journey, 'live', live,
    'delivered', first_delivered_at is not null, 'first_delivered_at', first_delivered_at,
    'test_store', store and test_store, 'test_number', whatsapp and test_number, 'waiting_meta', waiting_meta,
    'age_days', age_days,
    'stuck', not (store and whatsapp and notice and journey and live and first_delivered_at is not null) and age_days >= 3,
    'done', store::int + whatsapp::int + notice::int + journey::int + live::int + (first_delivered_at is not null)::int)
  from f
$$;

-- p_filter: all | trialing | active | past_due | suspended | unassigned | trial_ending | setting_up | stuck
-- (stuck = setup not finished three days after sign-up)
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
             when 'setting_up' then (app.staff_setup_facts(w.id) ->> 'done')::int < 6
             when 'stuck' then (app.staff_setup_facts(w.id) ->> 'stuck')::boolean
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
      'joined', exists (select 1 from workspace_members m where m.workspace_id = p.id and m.user_id = p_user and m.status = 'active'),
      'setup', app.staff_setup_facts(p.id)
    ) order by p.created_at desc) from page p), '[]')
  ) into v;
  return v;
end $$;

-- One brand's setup, for the brand page.
create or replace function app.staff_brand_setup(p_user uuid, p_ws uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app
as $$
declare
  s admin_users := app.staff_require(p_user, array['owner', 'developer', 'sales', 'support']);
begin
  if not app.staff_can_see(s, p_ws) then return null; end if;
  return app.staff_setup_facts(p_ws);
end $$;

alter function app.staff_setup_facts(uuid) owner to app_staff;
alter function app.staff_brands(uuid, text, text, int, int) owner to app_staff;
alter function app.staff_brand_setup(uuid, uuid) owner to app_staff;
revoke all on function app.staff_setup_facts(uuid) from public;
revoke all on function app.staff_brand_setup(uuid, uuid) from public;
grant execute on function app.staff_setup_facts(uuid) to app_staff;
grant execute on function app.staff_brand_setup(uuid, uuid) to app_user;

commit;
