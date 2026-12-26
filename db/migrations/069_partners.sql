-- 069: Agency and partner program (doc 01 §11.3, build plan C3).
--
-- An agency (a row in partners, kind 'agency') has its own members. Brands link to an agency by
-- entering its code (or the agency creates the brand), and choose what agency staff may do inside
-- (partner_access). Agency staff open a linked brand as partner seats: real memberships with the
-- granted role, marked partner_seat, which do not count against the brand's seat limit.
--
-- Commission: a share of each paid subscription invoice (subtotal, before tax) of a linked brand,
-- during the 12 months after that brand FIRST linked to the agency (partner_link_history, so
-- unlinking and relinking does not restart the clock). Tier and share mirror packages/core
-- partners.ts. Payouts are marked paid by Nudgely staff; the money moves outside the app.
--
-- Everything goes through SECURITY DEFINER functions owned by a new NOLOGIN role, app_partner,
-- that check the caller (app.user_id must equal p_user) and the caller's place: agency member,
-- agency owner, or brand owner/admin. Console functions are owned by app_staff like 041.

begin;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'app_partner') then
    create role app_partner nologin noinherit nobypassrls;
  end if;
end $$;
grant usage on schema public, app to app_partner;

-- Tables -----------------------------------------------------------------------------------------
alter table partners add column if not exists code citext;
alter table partners add column if not exists tier text not null default 'registered';
alter table partners add column if not exists rev_share_override numeric(5,2);
alter table partners add column if not exists website text;
alter table partners add column if not exists white_label boolean not null default false;
alter table partners add column if not exists brand_color text;
alter table partners add column if not exists created_by uuid references users(id) on delete set null;
alter table partners add column if not exists paying_clients int not null default 0;
alter table partners drop constraint if exists partners_tier_check;
alter table partners add constraint partners_tier_check check (tier in ('registered', 'silver', 'gold'));
alter table partners drop constraint if exists partners_override_check;
alter table partners add constraint partners_override_check check (rev_share_override between 0 and 50);
alter table partners drop constraint if exists partners_code_check;
alter table partners add constraint partners_code_check check (code ~ '^[A-Z0-9][A-Z0-9-]{2,18}[A-Z0-9]$');
alter table partners drop constraint if exists partners_color_check;
alter table partners add constraint partners_color_check check (brand_color ~ '^#[0-9a-f]{6}$');
create unique index if not exists partners_code_key on partners (code) where code is not null;

create table if not exists partner_members (
  partner_id uuid not null references partners(id) on delete cascade,
  user_id    uuid not null references users(id) on delete cascade,
  role       text not null default 'member' check (role in ('owner', 'member')),
  created_at timestamptz not null default now(),
  primary key (partner_id, user_id)
);
-- One agency per person keeps "my agency" unambiguous.
create unique index if not exists partner_members_user_key on partner_members (user_id);

alter table workspaces add column if not exists partner_access text not null default 'none';
alter table workspaces drop constraint if exists workspaces_partner_access_check;
alter table workspaces add constraint workspaces_partner_access_check
  check (partner_access in ('none', 'analyst', 'marketer', 'admin'));
alter table workspaces add column if not exists partner_linked_at timestamptz;

alter table workspace_members add column if not exists partner_seat boolean not null default false;

create table if not exists partner_link_history (
  partner_id      uuid not null references partners(id) on delete cascade,
  workspace_id    uuid not null references workspaces(id) on delete cascade,
  first_linked_at timestamptz not null default now(),
  primary key (partner_id, workspace_id)
);

create table if not exists partner_commissions (
  id            uuid primary key default app.uuid_v7(),
  partner_id    uuid not null references partners(id) on delete cascade,
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  invoice_id    uuid not null unique,
  base_amount   numeric(14,2) not null,
  rate_percent  numeric(5,2) not null,
  amount        numeric(14,2) not null,
  status        text not null default 'pending' check (status in ('pending', 'paid', 'void')),
  invoice_paid_at timestamptz not null,
  paid_at       timestamptz,
  paid_reference text,
  created_at    timestamptz not null default now()
);
-- Tenant hygiene (010): (workspace_id, id) key and a composite FK to the invoice.
create unique index if not exists partner_commissions_ws_id_key on partner_commissions (workspace_id, id);
alter table partner_commissions drop constraint if exists partner_commissions_invoice_id_fkey;
alter table partner_commissions drop constraint if exists partner_commissions_invoice_fk;
alter table partner_commissions add constraint partner_commissions_invoice_fk
  foreign key (workspace_id, invoice_id) references invoices (workspace_id, id) on delete cascade;
create index if not exists partner_commissions_partner_idx on partner_commissions (partner_id, status, invoice_paid_at desc);

alter table partner_members enable row level security;
alter table partner_members force row level security;
alter table partner_link_history enable row level security;
alter table partner_link_history force row level security;
alter table partner_commissions enable row level security;
alter table partner_commissions force row level security;

-- Brand users may read their own agency's white-label look (sidebar), nothing else new.
grant select (white_label, brand_color) on partners to app_user;

-- app_partner policies ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['partners', 'partner_members', 'partner_link_history', 'partner_commissions',
                           'workspaces', 'workspace_members', 'users', 'subscriptions', 'plans',
                           'invoices', 'messages']
  loop
    execute format('drop policy if exists partner_read on %I', t);
    execute format('create policy partner_read on %I for select to app_partner using (true)', t);
    execute format('grant select on %I to app_partner', t);
  end loop;
  foreach t in array array['partners', 'partner_members', 'partner_link_history', 'partner_commissions',
                           'workspace_members']
  loop
    execute format('drop policy if exists partner_write on %I', t);
    execute format('create policy partner_write on %I for all to app_partner using (true) with check (true)', t);
  end loop;
end $$;
grant insert, update on partners to app_partner;
grant insert, delete on partner_members to app_partner;
grant insert on partner_link_history to app_partner;
grant insert on partner_commissions to app_partner;
grant insert, update, delete on workspace_members to app_partner;

drop policy if exists partner_link on workspaces;
create policy partner_link on workspaces for update to app_partner using (true) with check (true);
grant update (partner_id, partner_access, partner_linked_at) on workspaces to app_partner;

drop policy if exists partner_ins on audit_logs;
create policy partner_ins on audit_logs for insert to app_partner with check (true);
grant insert on audit_logs to app_partner;

-- Console: staff read the new tables and manage shares and payouts.
do $$
declare t text;
begin
  foreach t in array array['partner_members', 'partner_link_history', 'partner_commissions', 'invoices']
  loop
    execute format('drop policy if exists staff_read on %I', t);
    execute format('create policy staff_read on %I for select to app_staff using (true)', t);
    execute format('grant select on %I to app_staff', t);
  end loop;
end $$;
drop policy if exists staff_read on partners;
create policy staff_read on partners for select to app_staff using (true);
drop policy if exists staff_write on partners;
create policy staff_write on partners for update to app_staff using (true) with check (true);
grant select on partners to app_staff;
grant update (status, rev_share_override, rev_share_percent, tier) on partners to app_staff;
drop policy if exists staff_write on partner_commissions;
create policy staff_write on partner_commissions for update to app_staff using (true) with check (true);
grant update (status, paid_at, paid_reference) on partner_commissions to app_staff;

-- Helpers ----------------------------------------------------------------------------------------
create or replace function app.partner_tier_rate(p_tier text)
returns numeric
language sql immutable
as $$ select case p_tier when 'gold' then 25 when 'silver' then 20 else 15 end::numeric $$;

create or replace function app.partner_tier_for(p_paying int)
returns text
language sql immutable
as $$ select case when p_paying >= 15 then 'gold' when p_paying >= 5 then 'silver' else 'registered' end $$;

-- The caller must be the user the session says it is.
create or replace function app.partner_caller(p_user uuid)
returns void
language plpgsql stable
as $$
begin
  if p_user is null or p_user is distinct from app.current_user_id() then
    raise exception 'not allowed' using errcode = '42501';
  end if;
end $$;

create or replace function app.partner_membership(p_user uuid)
returns partner_members
language sql stable security definer set search_path = public, app
as $$
  select m.* from partner_members m join partners p on p.id = m.partner_id
   where m.user_id = p_user and p.status <> 'closed'
$$;

create or replace function app.partner_require(p_user uuid, p_owner boolean)
returns partner_members
language plpgsql stable security definer set search_path = public, app
as $$
declare m partner_members;
begin
  perform app.partner_caller(p_user);
  m := app.partner_membership(p_user);
  if m.partner_id is null or (p_owner and m.role <> 'owner') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  return m;
end $$;

-- Brand owner, or an admin who is not an agency seat (agency staff cannot widen their own access).
create or replace function app.brand_admin_require(p_user uuid, p_ws uuid)
returns workspace_members
language plpgsql stable security definer set search_path = public, app
as $$
declare wm workspace_members;
begin
  perform app.partner_caller(p_user);
  select * into wm from workspace_members
   where workspace_id = p_ws and user_id = p_user and status = 'active';
  if wm.id is null or not (wm.role = 'owner' or (wm.role = 'admin' and not wm.partner_seat and not wm.platform_staff)) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  return wm;
end $$;

create or replace function app.partner_audit(p_ws uuid, p_user uuid, p_action text, p_after jsonb)
returns void
language sql volatile security definer set search_path = public, app
as $$
  insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
  values (p_ws, 'user', p_user, (select email::text from users where id = p_user), p_action, 'workspace', p_ws, p_after)
$$;

-- Removes agency seats from a brand (an agency person who owns the brand stays, unmarked).
create or replace function app.partner_drop_seats(p_ws uuid, p_user uuid default null)
returns void
language plpgsql volatile security definer set search_path = public, app
as $$
begin
  perform set_config('app.actor_type', 'user', true);
  delete from workspace_members
   where workspace_id = p_ws and partner_seat and role <> 'owner' and (p_user is null or user_id = p_user);
  update workspace_members set partner_seat = false
   where workspace_id = p_ws and partner_seat and role = 'owner' and (p_user is null or user_id = p_user);
end $$;

-- Agency side ------------------------------------------------------------------------------------
create or replace function app.partner_me(p_user uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app
as $$
declare m partner_members; v jsonb;
begin
  perform app.partner_caller(p_user);
  m := app.partner_membership(p_user);
  if m.partner_id is null then return null; end if;
  select jsonb_build_object(
    'id', p.id, 'name', p.name, 'code', p.code, 'tier', p.tier, 'status', p.status,
    'rate_override', p.rev_share_override,
    'rate', coalesce(p.rev_share_override, app.partner_tier_rate(p.tier)),
    'paying_clients', p.paying_clients, 'website', p.website, 'contact_email', p.contact_email,
    'white_label', p.white_label, 'brand_color', p.brand_color, 'role', m.role, 'created_at', p.created_at,
    'members', coalesce((select jsonb_agg(jsonb_build_object('user_id', u.id, 'email', u.email, 'name', u.name,
                                                             'role', pm.role, 'since', pm.created_at)
                                          order by pm.role desc, pm.created_at)
                           from partner_members pm join users u on u.id = pm.user_id
                          where pm.partner_id = p.id), '[]'::jsonb))
    into v from partners p where p.id = m.partner_id;
  return v;
end $$;

create or replace function app.partner_create(p_user uuid, p_name text, p_code text, p_website text, p_email text)
returns jsonb
language plpgsql volatile security definer set search_path = public, app
as $$
declare v_id uuid;
begin
  perform app.partner_caller(p_user);
  if (app.partner_membership(p_user)).partner_id is not null then
    return jsonb_build_object('error', 'in_agency');
  end if;
  if exists (select 1 from partners where code = upper(p_code) or slug = lower(p_code)) then
    return jsonb_build_object('error', 'code_taken');
  end if;
  insert into partners (name, slug, code, kind, rev_share_percent, contact_email, website, created_by, tier)
  values (p_name, lower(p_code), upper(p_code), 'agency', app.partner_tier_rate('registered'),
          nullif(p_email, ''), nullif(p_website, ''), p_user, 'registered')
  returning id into v_id;
  insert into partner_members (partner_id, user_id, role) values (v_id, p_user, 'owner');
  return jsonb_build_object('id', v_id);
end $$;

create or replace function app.partner_update(p_user uuid, p_name text, p_website text, p_email text,
                                              p_white_label boolean, p_color text)
returns void
language plpgsql volatile security definer set search_path = public, app
as $$
declare m partner_members := app.partner_require(p_user, true);
begin
  update partners set name = p_name, website = nullif(p_website, ''), contact_email = nullif(p_email, ''),
                      white_label = p_white_label, brand_color = nullif(p_color, '')
   where id = m.partner_id;
end $$;

create or replace function app.partner_add_member(p_user uuid, p_email text)
returns jsonb
language plpgsql volatile security definer set search_path = public, app
as $$
declare m partner_members := app.partner_require(p_user, true); v_target uuid;
begin
  select id into v_target from users where email = p_email;
  if v_target is null then return jsonb_build_object('error', 'no_user'); end if;
  if exists (select 1 from partner_members where user_id = v_target) then
    return jsonb_build_object('error', 'in_agency');
  end if;
  insert into partner_members (partner_id, user_id, role) values (m.partner_id, v_target, 'member');
  return jsonb_build_object('user_id', v_target);
end $$;

create or replace function app.partner_remove_member(p_user uuid, p_member uuid)
returns boolean
language plpgsql volatile security definer set search_path = public, app
as $$
declare m partner_members := app.partner_require(p_user, true); w record;
begin
  if p_member = p_user then return false; end if;
  delete from partner_members where partner_id = m.partner_id and user_id = p_member;
  if not found then return false; end if;
  -- Their seats in client brands go with them.
  for w in select id from workspaces where partner_id = m.partner_id loop
    perform app.partner_drop_seats(w.id, p_member);
  end loop;
  return true;
end $$;

create or replace function app.partner_clients(p_user uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app
as $$
declare m partner_members := app.partner_require(p_user, false);
begin
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', w.id, 'name', w.name, 'slug', w.slug, 'status', w.status,
      'access', w.partner_access, 'linked_at', w.partner_linked_at,
      'plan', (select pl.name from subscriptions s join plans pl on pl.id = s.plan_id
                where s.workspace_id = w.id and s.status in ('trialing', 'active', 'past_due', 'paused')
                order by s.created_at desc limit 1),
      'members', (select count(*) from workspace_members x
                   where x.workspace_id = w.id and x.status = 'active' and not x.platform_staff and not x.partner_seat),
      'messages_30d', (select count(*) from messages g
                        where g.workspace_id = w.id and g.sent_at > now() - interval '30 days'),
      'my_role', (select x.role from workspace_members x
                   where x.workspace_id = w.id and x.user_id = p_user and x.status = 'active'),
      'earned', coalesce((select sum(c.amount) from partner_commissions c
                           where c.workspace_id = w.id and c.partner_id = m.partner_id and c.status <> 'void'), 0))
      order by w.name)
    from workspaces w where w.partner_id = m.partner_id and w.closed_at is null), '[]'::jsonb);
end $$;

create or replace function app.partner_open_brand(p_user uuid, p_ws uuid)
returns text
language plpgsql volatile security definer set search_path = public, app
as $$
declare m partner_members := app.partner_require(p_user, false); w workspaces; wm workspace_members;
begin
  select * into w from workspaces where id = p_ws and partner_id = m.partner_id and closed_at is null;
  if w.id is null or (select status from partners where id = m.partner_id) <> 'active' then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select * into wm from workspace_members where workspace_id = p_ws and user_id = p_user;
  -- Someone the brand invited directly keeps that membership as it is.
  if wm.id is not null and not wm.partner_seat and wm.status = 'active' then return w.slug; end if;
  if w.partner_access = 'none' then raise exception 'not allowed' using errcode = '42501'; end if;
  perform set_config('app.actor_type', 'user', true);
  if wm.id is null then
    insert into workspace_members (workspace_id, user_id, role, partner_seat)
    values (p_ws, p_user, w.partner_access::workspace_role, true);
  else
    update workspace_members set role = w.partner_access::workspace_role, status = 'active', partner_seat = true
     where id = wm.id;
  end if;
  return w.slug;
end $$;

create or replace function app.partner_leave_brand(p_user uuid, p_ws uuid)
returns void
language plpgsql volatile security definer set search_path = public, app
as $$
declare m partner_members := app.partner_require(p_user, false);
begin
  if exists (select 1 from workspaces where id = p_ws and partner_id = m.partner_id) then
    perform app.partner_drop_seats(p_ws, p_user);
  end if;
end $$;

create or replace function app.partner_earnings(p_user uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app
as $$
declare m partner_members := app.partner_require(p_user, false);
begin
  return jsonb_build_object(
    'pending', coalesce((select sum(amount) from partner_commissions where partner_id = m.partner_id and status = 'pending'), 0),
    'paid', coalesce((select sum(amount) from partner_commissions where partner_id = m.partner_id and status = 'paid'), 0),
    'rows', coalesce((select jsonb_agg(x.r order by x.paid_on desc) from (
        select jsonb_build_object('brand', w.name, 'invoice', i.invoice_number, 'base', c.base_amount,
                                  'rate', c.rate_percent, 'amount', c.amount, 'status', c.status,
                                  'invoice_paid_at', c.invoice_paid_at, 'paid_at', c.paid_at,
                                  'reference', c.paid_reference) as r, c.invoice_paid_at as paid_on
          from partner_commissions c join workspaces w on w.id = c.workspace_id join invoices i on i.id = c.invoice_id
         where c.partner_id = m.partner_id order by c.invoice_paid_at desc limit 200) x), '[]'::jsonb));
end $$;

-- Public lookup for the referral page and the brand's "enter a code" form.
create or replace function app.partner_by_code(p_code text)
returns jsonb
language sql stable security definer set search_path = public, app
as $$
  select jsonb_build_object('name', name, 'code', code) from partners
   where code = upper(p_code) and status = 'active' and kind = 'agency'
$$;

-- Brand side -------------------------------------------------------------------------------------
create or replace function app.brand_partner(p_user uuid, p_ws uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app
as $$
declare wm workspace_members := app.brand_admin_require(p_user, p_ws);
begin
  return (select jsonb_build_object(
            'name', p.name, 'code', p.code, 'website', p.website, 'contact_email', p.contact_email,
            'access', w.partner_access, 'linked_at', w.partner_linked_at,
            'seats', coalesce((select jsonb_agg(jsonb_build_object('email', u.email, 'role', x.role) order by u.email)
                                 from workspace_members x join users u on u.id = x.user_id
                                where x.workspace_id = w.id and x.partner_seat and x.status = 'active'), '[]'::jsonb))
            from workspaces w join partners p on p.id = w.partner_id where w.id = p_ws);
end $$;

create or replace function app.brand_link_partner(p_user uuid, p_ws uuid, p_code text, p_access text)
returns jsonb
language plpgsql volatile security definer set search_path = public, app
as $$
declare wm workspace_members := app.brand_admin_require(p_user, p_ws); p partners;
begin
  if p_access not in ('none', 'analyst', 'marketer', 'admin') then
    raise exception 'bad access' using errcode = '22023';
  end if;
  if (select partner_id from workspaces where id = p_ws) is not null then
    return jsonb_build_object('error', 'already_linked');
  end if;
  select * into p from partners where code = upper(p_code) and status = 'active' and kind = 'agency';
  if p.id is null then return jsonb_build_object('error', 'not_found'); end if;
  update workspaces set partner_id = p.id, partner_access = p_access, partner_linked_at = now() where id = p_ws;
  insert into partner_link_history (partner_id, workspace_id) values (p.id, p_ws) on conflict do nothing;
  -- The agency person who created the brand becomes its agency seat (not counted as a seat).
  if exists (select 1 from partner_members where partner_id = p.id and user_id = p_user) then
    perform set_config('app.actor_type', 'user', true);
    update workspace_members set partner_seat = true where id = wm.id;
  end if;
  perform app.partner_audit(p_ws, p_user, 'partner.link', jsonb_build_object('partner', p.name, 'access', p_access));
  return jsonb_build_object('name', p.name);
end $$;

create or replace function app.brand_set_partner_access(p_user uuid, p_ws uuid, p_access text)
returns void
language plpgsql volatile security definer set search_path = public, app
as $$
declare wm workspace_members := app.brand_admin_require(p_user, p_ws);
begin
  if p_access not in ('none', 'analyst', 'marketer', 'admin') then
    raise exception 'bad access' using errcode = '22023';
  end if;
  update workspaces set partner_access = p_access where id = p_ws and partner_id is not null;
  if not found then return; end if;
  if p_access = 'none' then
    perform app.partner_drop_seats(p_ws);
  else
    perform set_config('app.actor_type', 'user', true);
    update workspace_members set role = p_access::workspace_role
     where workspace_id = p_ws and partner_seat and role <> 'owner';
  end if;
  perform app.partner_audit(p_ws, p_user, 'partner.access', jsonb_build_object('access', p_access));
end $$;

create or replace function app.brand_unlink_partner(p_user uuid, p_ws uuid)
returns void
language plpgsql volatile security definer set search_path = public, app
as $$
declare wm workspace_members := app.brand_admin_require(p_user, p_ws); v_name text;
begin
  select p.name into v_name from workspaces w join partners p on p.id = w.partner_id where w.id = p_ws;
  if v_name is null then return; end if;
  perform app.partner_drop_seats(p_ws);
  update workspaces set partner_id = null, partner_access = 'none', partner_linked_at = null where id = p_ws;
  perform app.partner_audit(p_ws, p_user, 'partner.unlink', jsonb_build_object('partner', v_name));
end $$;

-- Commission (worker) ----------------------------------------------------------------------------
-- Recounts paying brands and tiers, then adds a commission row for each new paid subscription
-- invoice of a linked brand inside its 12-month window. Safe to run any time (one row per invoice).
create or replace function app.partner_commissions_refresh()
returns int
language plpgsql volatile security definer set search_path = public, app
as $$
declare v_count int;
begin
  update partners p set paying_clients = x.n, tier = app.partner_tier_for(x.n),
                        rev_share_percent = coalesce(p.rev_share_override, app.partner_tier_rate(app.partner_tier_for(x.n)))
    from (select p2.id, (select count(*)::int from workspaces w where w.partner_id = p2.id and w.status = 'active'
                          and w.closed_at is null) as n
            from partners p2 where p2.kind = 'agency') x
   where p.id = x.id and (p.paying_clients <> x.n or p.tier <> app.partner_tier_for(x.n)
                          or p.rev_share_percent is distinct from coalesce(p.rev_share_override, app.partner_tier_rate(app.partner_tier_for(x.n))));

  insert into partner_commissions (partner_id, workspace_id, invoice_id, base_amount, rate_percent, amount, invoice_paid_at)
  select p.id, w.id, i.id, i.subtotal, r.rate, floor(i.subtotal * r.rate) / 100, i.paid_at
    from invoices i
    join workspaces w on w.id = i.workspace_id
    join partners p on p.id = w.partner_id and p.status = 'active'
    join partner_link_history h on h.partner_id = p.id and h.workspace_id = w.id
    cross join lateral (select coalesce(p.rev_share_override, app.partner_tier_rate(p.tier)) as rate) r
   where i.status = 'paid' and i.paid_at is not null and i.subtotal > 0
     and coalesce(i.purpose, 'plan') = 'plan'
     and i.paid_at >= h.first_linked_at and i.paid_at < h.first_linked_at + interval '12 months'
     and not exists (select 1 from partner_commissions c where c.invoice_id = i.id)
  on conflict (invoice_id) do nothing;
  get diagnostics v_count = row_count;
  return v_count;
end $$;

-- Console (staff) --------------------------------------------------------------------------------
create or replace function app.staff_partners(p_user uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer', 'sales', 'support']);
begin
  return coalesce((select jsonb_agg(jsonb_build_object(
      'id', p.id, 'name', p.name, 'code', p.code, 'status', p.status, 'tier', p.tier,
      'rate', coalesce(p.rev_share_override, app.partner_tier_rate(p.tier)), 'rate_override', p.rev_share_override,
      'contact_email', p.contact_email, 'website', p.website, 'created_at', p.created_at,
      'members', (select count(*) from partner_members m where m.partner_id = p.id),
      'clients', (select count(*) from workspaces w where w.partner_id = p.id and w.closed_at is null),
      'paying', p.paying_clients,
      'pending', coalesce((select sum(amount) from partner_commissions c where c.partner_id = p.id and c.status = 'pending'), 0),
      'paid', coalesce((select sum(amount) from partner_commissions c where c.partner_id = p.id and c.status = 'paid'), 0))
    order by p.created_at desc)
    from partners p where p.kind = 'agency'), '[]'::jsonb);
end $$;

create or replace function app.staff_partner_set(p_user uuid, p_partner uuid, p_status text, p_override numeric, p_reason text)
returns void
language plpgsql volatile security definer set search_path = public, app
as $$
declare s admin_users := app.staff_require(p_user, array['owner']);
begin
  if length(trim(coalesce(p_reason, ''))) < 8 then
    raise exception 'reason required' using errcode = '22023';
  end if;
  if p_status not in ('active', 'suspended') then raise exception 'bad status' using errcode = '22023'; end if;
  update partners set status = p_status, rev_share_override = p_override,
                      rev_share_percent = coalesce(p_override, app.partner_tier_rate(tier))
   where id = p_partner and kind = 'agency';
  perform app.staff_log(s.id, 'partner.update', 'partner', p_partner::text, null, p_reason,
                        jsonb_build_object('status', p_status, 'rate_override', p_override));
end $$;

create or replace function app.staff_partner_mark_paid(p_user uuid, p_partner uuid, p_reference text)
returns jsonb
language plpgsql volatile security definer set search_path = public, app
as $$
declare s admin_users := app.staff_require(p_user, array['owner']); v_n int; v_sum numeric;
begin
  if length(trim(coalesce(p_reference, ''))) < 3 then
    raise exception 'reason required' using errcode = '22023';
  end if;
  with u as (
    update partner_commissions set status = 'paid', paid_at = now(), paid_reference = trim(p_reference)
     where partner_id = p_partner and status = 'pending' returning amount)
  select count(*), coalesce(sum(amount), 0) into v_n, v_sum from u;
  if v_n > 0 then
    perform app.staff_log(s.id, 'partner.payout', 'partner', p_partner::text, null, p_reference,
                          jsonb_build_object('rows', v_n, 'amount', v_sum));
  end if;
  return jsonb_build_object('rows', v_n, 'amount', v_sum);
end $$;

-- Agencies are a global table (like plans): tenant tables may point at them without workspace_id.
create or replace function app.tenant_hygiene_report()
returns table (table_name text, problem text)
language sql
stable
as $$
  with t as (
    select c.oid, c.relname, c.relkind, c.relispartition, c.relrowsecurity, c.relforcerowsecurity,
           exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'workspace_id'
                     and not a.attisdropped) as has_ws,
           exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'workspace_id'
                     and a.attnotnull and not a.attisdropped) as ws_not_null,
           exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'id'
                     and not a.attisdropped) as has_id
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind in ('r', 'p')
  )
  select relname::text, 'workspace_id is nullable' from t
   where has_ws and not ws_not_null and relname <> 'platform_audit_logs'
  union all
  select relname::text, 'RLS not enabled' from t where not relrowsecurity
  union all
  select relname::text, 'RLS not forced' from t
   where ws_not_null and not relforcerowsecurity
  union all
  select relname::text, 'no tenant_isolation policy' from t
   where ws_not_null and not relispartition
     and not exists (select 1 from pg_policy p where p.polrelid = t.oid and p.polname = 'tenant_isolation')
  union all
  select relname::text, 'missing unique index leading (workspace_id, id)' from t
   where ws_not_null and has_id and not relispartition
     and not exists (
       select 1 from pg_index i
        where i.indrelid = t.oid and i.indisunique
          and (select array_agg(a.attname::text order by k.ord)
                 from unnest(i.indkey) with ordinality k(attnum, ord)
                 join pg_attribute a on a.attrelid = t.oid and a.attnum = k.attnum
                where k.ord <= 2) = array['workspace_id', 'id'])
  union all
  -- every FK from a tenant table must include workspace_id (composite FK rule D8.3),
  -- except FKs pointing at global tables (workspaces, users, plans, admin_users, partners)
  select (select relname from pg_class where oid = f.conrelid)::text,
         'FK ' || f.conname || ' does not include workspace_id'
    from pg_constraint f
    join t on t.oid = f.conrelid and t.ws_not_null and not t.relispartition
   where f.contype = 'f'
     and f.confrelid not in ('workspaces'::regclass, 'users'::regclass, 'plans'::regclass, 'admin_users'::regclass,
                             'partners'::regclass)
     and not exists (select 1 from unnest(f.conkey) k(attnum)
                       join pg_attribute a on a.attrelid = f.conrelid and a.attnum = k.attnum
                      where a.attname = 'workspace_id')
$$;

-- Ownership and grants ---------------------------------------------------------------------------
do $$
declare f text;
begin
  foreach f in array array[
    'app.partner_membership(uuid)', 'app.partner_require(uuid, boolean)',
    'app.brand_admin_require(uuid, uuid)', 'app.partner_audit(uuid, uuid, text, jsonb)',
    'app.partner_drop_seats(uuid, uuid)', 'app.partner_me(uuid)',
    'app.partner_create(uuid, text, text, text, text)',
    'app.partner_update(uuid, text, text, text, boolean, text)',
    'app.partner_add_member(uuid, text)', 'app.partner_remove_member(uuid, uuid)',
    'app.partner_clients(uuid)', 'app.partner_open_brand(uuid, uuid)', 'app.partner_leave_brand(uuid, uuid)',
    'app.partner_earnings(uuid)', 'app.partner_by_code(text)', 'app.brand_partner(uuid, uuid)',
    'app.brand_link_partner(uuid, uuid, text, text)', 'app.brand_set_partner_access(uuid, uuid, text)',
    'app.brand_unlink_partner(uuid, uuid)', 'app.partner_commissions_refresh()']
  loop
    execute format('alter function %s owner to app_partner', f);
    execute format('revoke all on function %s from public', f);
  end loop;
  foreach f in array array['app.staff_partners(uuid)', 'app.staff_partner_set(uuid, uuid, text, numeric, text)',
                           'app.staff_partner_mark_paid(uuid, uuid, text)']
  loop
    execute format('alter function %s owner to app_staff', f);
    execute format('revoke all on function %s from public', f);
  end loop;
end $$;

grant execute on function
  app.partner_me(uuid), app.partner_create(uuid, text, text, text, text),
  app.partner_update(uuid, text, text, text, boolean, text), app.partner_add_member(uuid, text),
  app.partner_remove_member(uuid, uuid), app.partner_clients(uuid), app.partner_open_brand(uuid, uuid),
  app.partner_leave_brand(uuid, uuid), app.partner_earnings(uuid), app.partner_by_code(text),
  app.brand_partner(uuid, uuid), app.brand_link_partner(uuid, uuid, text, text),
  app.brand_set_partner_access(uuid, uuid, text), app.brand_unlink_partner(uuid, uuid),
  app.partner_commissions_refresh(),
  app.staff_partners(uuid), app.staff_partner_set(uuid, uuid, text, numeric, text),
  app.staff_partner_mark_paid(uuid, uuid, text)
to app_user;
grant execute on function app.partner_membership(uuid), app.partner_require(uuid, boolean),
  app.brand_admin_require(uuid, uuid), app.partner_audit(uuid, uuid, text, jsonb),
  app.partner_drop_seats(uuid, uuid) to app_partner;
grant execute on function app.partner_caller(uuid), app.partner_tier_rate(text), app.partner_tier_for(int)
  to app_partner, app_staff, app_user;
grant execute on function app.current_user_id(), app.set_updated_at(), app.uuid_v7(), app.audit_row_change(),
  app.forbid_workspace_change(), app.skip_reasons() to app_partner;

commit;
