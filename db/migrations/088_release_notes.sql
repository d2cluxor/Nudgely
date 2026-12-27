-- 088: Release notes in the platform console, with a notice to brands (E9).
--
-- Staff (owner and developer levels) write release notes in the console: a title, date, category,
-- short summary, a body in simple markdown, an optional docs link, and an audience (every brand,
-- or only brands on some plans). A note is a draft until it is published, now or at a set time;
-- every save, publish and unpublish keeps a copy of the note (history) and is written to the
-- console audit log. Sales and support staff can read notes but not change them.
--
-- Brands see published notes for them in a "What's new" page. Each user's read and dismissed
-- state is kept per note. "Action needed" notes show a banner until that user dismisses it.
--
-- On publish, staff choose how to tell brands: in-app only (the default), plus an email to brand
-- owners and admins, plus a web push to their devices. The worker sends these in the background:
-- one delivery row per note, user and channel (unique, so a note is never emailed twice to the
-- same person), at most once (a row being sent that is interrupted ends as failed, not resent).
-- Users can turn product-update emails off (a link in every email, or on the What's new page).
--
-- Every table here is a platform table (no workspace_id): RLS is enabled and forced, and only
-- app_staff can touch rows (policy staff_all). Brand users, the worker and the public changelog
-- read and write only through the SECURITY DEFINER functions below, owned by app_staff; brand
-- functions take the user from app.user_id and check membership of the brand themselves.

begin;

create table if not exists release_notes (
  id                uuid primary key default app.uuid_v7(),
  title             text not null check (length(title) between 3 and 140),
  note_date         date not null default (now() at time zone 'Asia/Kolkata')::date,
  category          text not null check (category in ('new', 'improved', 'fixed', 'action_needed')),
  summary           text not null check (length(summary) between 3 and 300),
  body              text not null default '' check (length(body) <= 20000),
  docs_url          text check (docs_url is null or (docs_url ~ '^https://\S+$' and length(docs_url) <= 500)),
  audience          text not null default 'all' check (audience in ('all', 'plans')),
  audience_plans    text[] not null default '{}',
  is_public         boolean not null default false,
  status            text not null default 'draft' check (status in ('draft', 'scheduled', 'published', 'unpublished')),
  publish_at        timestamptz,
  published_at      timestamptz,
  notify_email      boolean not null default false,
  notify_push       boolean not null default false,
  notice_done_at    timestamptz,
  version           int not null default 1,
  created_by        uuid not null references admin_users(id),
  updated_by        uuid references admin_users(id),
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  check (audience <> 'plans' or cardinality(audience_plans) between 1 and 20),
  -- The public changelog only ever shows notes meant for everyone.
  check (not is_public or audience = 'all'),
  check (status <> 'scheduled' or publish_at is not null),
  check (status <> 'published' or published_at is not null)
);
create index if not exists release_notes_feed_idx on release_notes (status, published_at desc);

-- A copy of the note after every save, publish and unpublish.
create table if not exists release_note_versions (
  id          uuid primary key default app.uuid_v7(),
  note_id     uuid not null references release_notes(id) on delete cascade,
  version     int not null,
  action      text not null check (action in ('created', 'edited', 'published', 'scheduled', 'unpublished', 'auto_published')),
  snapshot    jsonb not null,
  by_staff    uuid references admin_users(id),
  at          timestamptz not null default now(),
  unique (note_id, version, action)
);
create index if not exists release_note_versions_idx on release_note_versions (note_id, at);

-- Per user (not per brand: one person in three brands reads a note once).
create table if not exists release_note_user_state (
  note_id       uuid not null references release_notes(id) on delete cascade,
  user_id       uuid not null references users(id) on delete cascade,
  read_at       timestamptz,
  dismissed_at  timestamptz,
  primary key (note_id, user_id)
);
create index if not exists release_note_user_state_user_idx on release_note_user_state (user_id);

-- Email and push notices. brand_id is the brand the notice links to (a platform table, so not
-- a tenant workspace_id). Email: one per note and person. Push: one per note, person and brand
-- (devices are registered per brand).
create table if not exists release_note_deliveries (
  id          uuid primary key default app.uuid_v7(),
  note_id     uuid not null references release_notes(id) on delete cascade,
  user_id     uuid not null references users(id) on delete cascade,
  brand_id    uuid not null references workspaces(id) on delete cascade,
  channel     text not null check (channel in ('email', 'push')),
  status      text not null default 'pending' check (status in ('pending', 'sending', 'sent', 'skipped', 'failed')),
  reason      text check (reason is null or length(reason) <= 80),
  token       text unique check (token is null or token ~ '^[A-Za-z0-9_-]{32,64}$'),
  claimed_at  timestamptz,
  sent_at     timestamptz,
  created_at  timestamptz not null default now()
);
create unique index if not exists release_note_deliveries_email_uq on release_note_deliveries (note_id, user_id) where channel = 'email';
create unique index if not exists release_note_deliveries_push_uq on release_note_deliveries (note_id, user_id, brand_id) where channel = 'push';
create index if not exists release_note_deliveries_work_idx on release_note_deliveries (note_id, channel, status);

-- People who turned product-update emails off.
create table if not exists release_note_email_optouts (
  user_id  uuid primary key references users(id) on delete cascade,
  via      text not null check (via in ('email_link', 'settings')),
  at       timestamptz not null default now()
);

do $$
declare t text;
begin
  foreach t in array array['release_notes', 'release_note_versions', 'release_note_user_state',
                           'release_note_deliveries', 'release_note_email_optouts']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('drop policy if exists staff_all on %I', t);
    execute format('create policy staff_all on %I for all to app_staff using (true) with check (true)', t);
  end loop;
end $$;
grant select, insert, update, delete on release_notes to app_staff;
grant select, insert on release_note_versions to app_staff;
grant select, insert, update on release_note_user_state, release_note_deliveries to app_staff;
grant select, insert, delete on release_note_email_optouts to app_staff;

-- ---------------------------------------------------------------------------------------------
-- Shared helpers
-- ---------------------------------------------------------------------------------------------

-- The brand's plan code: its live subscription's plan, else 'trial'.
create or replace function app.rn_brand_plan(p_workspace uuid)
returns text
language sql stable security definer set search_path = public, app, pg_temp
as $$
  select coalesce((select p.code from subscriptions s join plans p on p.id = s.plan_id
                    where s.workspace_id = p_workspace and s.status in ('trialing', 'active', 'past_due', 'paused')
                    order by s.created_at desc limit 1), 'trial')
$$;

-- Is the (published) note meant for this brand?
create or replace function app.rn_for_brand(n release_notes, p_workspace uuid)
returns boolean
language sql stable security definer set search_path = public, app, pg_temp
as $$
  select n.status = 'published'
     and (n.audience = 'all' or app.rn_brand_plan(p_workspace) = any (n.audience_plans))
$$;

create or replace function app.rn_snapshot(n release_notes)
returns jsonb
language sql stable security definer set search_path = public, app, pg_temp
as $$
  select jsonb_build_object('title', n.title, 'noteDate', n.note_date, 'category', n.category, 'summary', n.summary,
    'body', n.body, 'docsUrl', n.docs_url, 'audience', n.audience, 'audiencePlans', to_jsonb(n.audience_plans),
    'isPublic', n.is_public, 'status', n.status, 'publishAt', n.publish_at, 'publishedAt', n.published_at,
    'notifyEmail', n.notify_email, 'notifyPush', n.notify_push)
$$;

create or replace function app.rn_json(n release_notes)
returns jsonb
language sql stable security definer set search_path = public, app, pg_temp
as $$
  select app.rn_snapshot(n) || jsonb_build_object('id', n.id, 'version', n.version,
    'createdAt', n.created_at, 'updatedAt', n.updated_at, 'noticeDoneAt', n.notice_done_at,
    'createdBy', (select u.email from admin_users a join users u on u.id = a.user_id where a.id = n.created_by),
    'updatedBy', (select u.email from admin_users a join users u on u.id = a.user_id where a.id = n.updated_by))
$$;

-- ---------------------------------------------------------------------------------------------
-- Console (staff)
-- ---------------------------------------------------------------------------------------------

-- Save a note (create when p_id is null). Text is checked again by the table constraints.
create or replace function app.rn_save(p_user uuid, p_id uuid, p jsonb)
returns uuid
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer']); v uuid := p_id; n release_notes;
        v_plans text[] := coalesce((select array_agg(distinct x order by x) from jsonb_array_elements_text(coalesce(p->'audiencePlans', '[]')) x
                                     where x in (select code from plans)), '{}');
begin
  if v is null then
    insert into release_notes (title, note_date, category, summary, body, docs_url, audience, audience_plans, is_public,
                               created_by, updated_by)
    values (p->>'title', coalesce((p->>'noteDate')::date, (now() at time zone 'Asia/Kolkata')::date), p->>'category',
            p->>'summary', coalesce(p->>'body', ''), nullif(p->>'docsUrl', ''), coalesce(p->>'audience', 'all'),
            case when p->>'audience' = 'plans' then v_plans else '{}' end, coalesce((p->>'isPublic')::boolean, false),
            s.id, s.id)
    returning * into n;
    insert into release_note_versions (note_id, version, action, snapshot, by_staff) values (n.id, 1, 'created', app.rn_snapshot(n), s.id);
    perform app.staff_log(s.id, 'release_note.created', 'release_note', n.id::text, null, n.title,
                          jsonb_build_object('category', n.category));
    return n.id;
  end if;
  select * into n from release_notes where id = v for update;
  if n.id is null then raise exception 'not found' using errcode = 'P0002'; end if;
  update release_notes set
    title = p->>'title', note_date = coalesce((p->>'noteDate')::date, n.note_date), category = p->>'category',
    summary = p->>'summary', body = coalesce(p->>'body', ''), docs_url = nullif(p->>'docsUrl', ''),
    audience = coalesce(p->>'audience', 'all'), audience_plans = case when p->>'audience' = 'plans' then v_plans else '{}' end,
    is_public = coalesce((p->>'isPublic')::boolean, false), version = n.version + 1, updated_by = s.id, updated_at = now()
   where id = v returning * into n;
  insert into release_note_versions (note_id, version, action, snapshot, by_staff) values (v, n.version, 'edited', app.rn_snapshot(n), s.id);
  perform app.staff_log(s.id, 'release_note.edited', 'release_note', v::text, null, n.title,
                        jsonb_build_object('version', n.version, 'status', n.status));
  return v;
end $$;

-- Publish now (p_at null or in the past) or schedule. Chooses the notice channels. Publishing
-- again after unpublishing does not resend anything already sent (delivery rows are unique).
create or replace function app.rn_publish(p_user uuid, p_id uuid, p_at timestamptz, p_email boolean, p_push boolean)
returns text
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer']); n release_notes;
        v_now boolean := p_at is null or p_at <= now() + interval '1 minute';
begin
  select * into n from release_notes where id = p_id for update;
  if n.id is null then raise exception 'not found' using errcode = 'P0002'; end if;
  if p_at is not null and p_at > now() + interval '366 days' then raise exception 'too far' using errcode = '22023'; end if;
  update release_notes set
    status = case when v_now then 'published' else 'scheduled' end,
    publish_at = case when v_now then null else p_at end,
    published_at = case when v_now then coalesce(n.published_at, now()) else n.published_at end,
    notify_email = coalesce(p_email, false), notify_push = coalesce(p_push, false),
    notice_done_at = case when coalesce(p_email, false) or coalesce(p_push, false) then null else coalesce(n.notice_done_at, now()) end,
    version = n.version + 1, updated_by = s.id, updated_at = now()
   where id = p_id returning * into n;
  insert into release_note_versions (note_id, version, action, snapshot, by_staff)
  values (p_id, n.version, case when v_now then 'published' else 'scheduled' end, app.rn_snapshot(n), s.id);
  perform app.staff_log(s.id, case when v_now then 'release_note.published' else 'release_note.scheduled' end,
                        'release_note', p_id::text, null, n.title,
                        jsonb_build_object('email', n.notify_email, 'push', n.notify_push, 'publishAt', n.publish_at,
                                           'audience', n.audience, 'plans', to_jsonb(n.audience_plans)));
  return n.status;
end $$;

-- Take a note down (published or scheduled). Notices not yet sent are dropped.
create or replace function app.rn_unpublish(p_user uuid, p_id uuid)
returns boolean
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer']); n release_notes;
begin
  select * into n from release_notes where id = p_id for update;
  if n.id is null then raise exception 'not found' using errcode = 'P0002'; end if;
  if n.status not in ('published', 'scheduled') then return false; end if;
  update release_notes set status = case when n.published_at is null then 'draft' else 'unpublished' end,
         publish_at = null, notice_done_at = coalesce(notice_done_at, now()),
         version = n.version + 1, updated_by = s.id, updated_at = now()
   where id = p_id returning * into n;
  update release_note_deliveries set status = 'skipped', reason = 'unpublished' where note_id = p_id and status = 'pending';
  insert into release_note_versions (note_id, version, action, snapshot, by_staff) values (p_id, n.version, 'unpublished', app.rn_snapshot(n), s.id);
  perform app.staff_log(s.id, 'release_note.unpublished', 'release_note', p_id::text, null, n.title);
  return true;
end $$;

-- Delete a draft that was never published.
create or replace function app.rn_delete(p_user uuid, p_id uuid)
returns boolean
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer']); n release_notes;
begin
  select * into n from release_notes where id = p_id for update;
  if n.id is null or n.status <> 'draft' or n.published_at is not null then return false; end if;
  delete from release_notes where id = p_id;
  perform app.staff_log(s.id, 'release_note.deleted', 'release_note', p_id::text, null, n.title);
  return true;
end $$;

-- Counts for one note: who it reaches, who read it, and the notices.
create or replace function app.rn_stats(n release_notes)
returns jsonb
language sql stable security definer set search_path = public, app, pg_temp
as $$
  select jsonb_build_object(
    'brands', (select count(*) from workspaces w where w.status <> 'closed'
                  and (n.audience = 'all' or app.rn_brand_plan(w.id) = any (n.audience_plans))),
    'read', (select count(*) from release_note_user_state x where x.note_id = n.id and x.read_at is not null),
    'dismissed', (select count(*) from release_note_user_state x where x.note_id = n.id and x.dismissed_at is not null),
    'email', (select jsonb_build_object(
                'pending', count(*) filter (where status in ('pending', 'sending')), 'sent', count(*) filter (where status = 'sent'),
                'skipped', count(*) filter (where status = 'skipped'), 'failed', count(*) filter (where status = 'failed'))
                from release_note_deliveries d where d.note_id = n.id and d.channel = 'email'),
    'push', (select jsonb_build_object(
                'pending', count(*) filter (where status in ('pending', 'sending')), 'sent', count(*) filter (where status = 'sent'),
                'skipped', count(*) filter (where status = 'skipped'), 'failed', count(*) filter (where status = 'failed'))
                from release_note_deliveries d where d.note_id = n.id and d.channel = 'push'))
$$;

-- The list (p_id null) or one note with its history and counts. Every staff level can read.
create or replace function app.rn_console(p_user uuid, p_id uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer', 'sales', 'support']); n release_notes;
begin
  if p_id is not null then
    select * into n from release_notes where id = p_id;
    if n.id is null then return null; end if;
    return app.rn_json(n) || jsonb_build_object('stats', app.rn_stats(n),
      'history', coalesce((select jsonb_agg(jsonb_build_object('version', v.version, 'action', v.action, 'at', v.at,
                   'snapshot', v.snapshot,
                   'by', (select u.email from admin_users a join users u on u.id = a.user_id where a.id = v.by_staff))
                   order by v.at desc, v.version desc)
                 from release_note_versions v where v.note_id = n.id), '[]'));
  end if;
  return coalesce((select jsonb_agg(app.rn_json(x) || jsonb_build_object('stats', app.rn_stats(x))
                                    order by coalesce(x.published_at, x.publish_at, x.created_at) desc)
                     from (select * from release_notes order by created_at desc limit 300) x), '[]');
end $$;

-- ---------------------------------------------------------------------------------------------
-- Brand side (the signed-in user from app.user_id; membership of the brand is checked here)
-- ---------------------------------------------------------------------------------------------

create or replace function app.rn_member_check(p_workspace uuid)
returns uuid
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
declare v_user uuid := app.current_user_id();
begin
  if v_user is null or not exists (
       select 1 from workspace_members m join workspaces w on w.id = m.workspace_id
        where m.workspace_id = p_workspace and m.user_id = v_user and m.status = 'active' and w.status <> 'closed') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  return v_user;
end $$;

-- Published notes for this brand, newest first, with this user's read/dismissed state.
create or replace function app.rn_feed(p_workspace uuid, p_limit int)
returns jsonb
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
declare v_user uuid := app.rn_member_check(p_workspace);
begin
  return jsonb_build_object(
    'emailOff', exists (select 1 from release_note_email_optouts o where o.user_id = v_user),
    'items', coalesce((select jsonb_agg(x.j order by x.published_at desc) from (
      select jsonb_build_object('id', n.id, 'title', n.title, 'noteDate', n.note_date, 'category', n.category,
               'summary', n.summary, 'body', n.body, 'docsUrl', n.docs_url, 'publishedAt', n.published_at,
               'read', st.read_at is not null, 'dismissed', st.dismissed_at is not null) as j, n.published_at
        from release_notes n
        left join release_note_user_state st on st.note_id = n.id and st.user_id = v_user
       where app.rn_for_brand(n, p_workspace)
       order by n.published_at desc
       limit least(greatest(coalesce(p_limit, 50), 1), 100)) x), '[]'));
end $$;

-- For the dashboard layout: unread count and the action-needed banners not yet dismissed.
create or replace function app.rn_member_summary(p_workspace uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
declare v_user uuid := app.rn_member_check(p_workspace);
begin
  return jsonb_build_object(
    'unread', (select count(*) from (select 1 from release_notes n
                 left join release_note_user_state st on st.note_id = n.id and st.user_id = v_user
                where n.status = 'published' and n.published_at > now() - interval '180 days'
                  and st.read_at is null and app.rn_for_brand(n, p_workspace) limit 100) x),
    'banners', coalesce((select jsonb_agg(jsonb_build_object('id', n.id, 'title', n.title, 'summary', n.summary)
                                          order by n.published_at desc)
                 from (select n.* from release_notes n
                        left join release_note_user_state st on st.note_id = n.id and st.user_id = v_user
                       where n.status = 'published' and n.category = 'action_needed' and st.dismissed_at is null
                         and app.rn_for_brand(n, p_workspace)
                       order by n.published_at desc limit 3) n), '[]'));
end $$;

-- Mark notes read (p_ids null = every note this brand can see). Returns how many changed.
create or replace function app.rn_mark_read(p_workspace uuid, p_ids uuid[])
returns int
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare v_user uuid := app.rn_member_check(p_workspace); v int;
begin
  insert into release_note_user_state (note_id, user_id, read_at)
  select n.id, v_user, now() from release_notes n
   where app.rn_for_brand(n, p_workspace) and (p_ids is null or n.id = any (p_ids))
  on conflict (note_id, user_id) do update set read_at = now() where release_note_user_state.read_at is null;
  get diagnostics v = row_count;
  return v;
end $$;

-- Hide an action-needed banner for this user (also marks the note read).
create or replace function app.rn_dismiss(p_workspace uuid, p_id uuid)
returns boolean
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare v_user uuid := app.rn_member_check(p_workspace);
begin
  if not exists (select 1 from release_notes n where n.id = p_id and app.rn_for_brand(n, p_workspace)) then return false; end if;
  insert into release_note_user_state (note_id, user_id, read_at, dismissed_at) values (p_id, v_user, now(), now())
  on conflict (note_id, user_id) do update set dismissed_at = coalesce(release_note_user_state.dismissed_at, now()),
                                               read_at = coalesce(release_note_user_state.read_at, now());
  return true;
end $$;

-- Product-update emails on or off for the signed-in user (all brands).
create or replace function app.rn_set_email(p_workspace uuid, p_on boolean)
returns boolean
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare v_user uuid := app.rn_member_check(p_workspace);
begin
  if p_on then delete from release_note_email_optouts where user_id = v_user;
  else insert into release_note_email_optouts (user_id, via) values (v_user, 'settings') on conflict (user_id) do nothing;
  end if;
  return p_on;
end $$;

-- ---------------------------------------------------------------------------------------------
-- Public (no sign-in): the changelog and the unsubscribe link
-- ---------------------------------------------------------------------------------------------

create or replace function app.rn_public(p_limit int)
returns jsonb
language sql stable security definer set search_path = public, app, pg_temp
as $$
  select coalesce(jsonb_agg(x.j order by x.published_at desc), '[]') from (
    select jsonb_build_object('id', n.id, 'title', n.title, 'noteDate', n.note_date, 'category', n.category,
             'summary', n.summary, 'body', n.body, 'docsUrl', n.docs_url, 'publishedAt', n.published_at) as j, n.published_at
      from release_notes n
     where n.status = 'published' and n.is_public and n.audience = 'all'
     order by n.published_at desc limit least(greatest(coalesce(p_limit, 50), 1), 200)) x
$$;

create or replace function app.rn_unsubscribe(p_token text)
returns boolean
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare v_user uuid;
begin
  if p_token is null or p_token !~ '^[A-Za-z0-9_-]{32,64}$' then return false; end if;
  select user_id into v_user from release_note_deliveries where token = p_token and channel = 'email';
  if v_user is null then return false; end if;
  insert into release_note_email_optouts (user_id, via) values (v_user, 'email_link') on conflict (user_id) do nothing;
  return true;
end $$;

-- ---------------------------------------------------------------------------------------------
-- Worker (no signed-in user): scheduled publishing and the notices
-- ---------------------------------------------------------------------------------------------

create or replace function app.rn_worker_check()
returns void
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
begin
  if app.current_user_id() is not null then raise exception 'not allowed' using errcode = '42501'; end if;
end $$;

-- Publish scheduled notes that are due, end interrupted sends, and return notes with notices to send.
create or replace function app.rn_due(p_limit int)
returns setof uuid
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare n release_notes;
begin
  perform app.rn_worker_check();
  for n in select * from release_notes where status = 'scheduled' and publish_at <= now() for update skip locked loop
    update release_notes set status = 'published', published_at = coalesce(published_at, now()), publish_at = null,
           version = version + 1, updated_at = now()
     where id = n.id returning * into n;
    insert into release_note_versions (note_id, version, action, snapshot, by_staff)
    values (n.id, n.version, 'auto_published', app.rn_snapshot(n), null);
    perform app.staff_log(coalesce(n.updated_by, n.created_by), 'release_note.published', 'release_note', n.id::text, null, n.title,
                          jsonb_build_object('scheduled', true, 'email', n.notify_email, 'push', n.notify_push));
  end loop;
  update release_note_deliveries set status = 'failed', reason = 'interrupted'
   where status = 'sending' and claimed_at < now() - interval '15 minutes';
  return query select id from release_notes
                where status = 'published' and notice_done_at is null and (notify_email or notify_push)
                order by published_at limit least(greatest(coalesce(p_limit, 50), 1), 500);
end $$;

-- The note as the notice needs it (null unless published).
create or replace function app.rn_notice_note(p_note uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
begin
  perform app.rn_worker_check();
  return (select jsonb_build_object('id', n.id, 'title', n.title, 'summary', n.summary, 'category', n.category,
                                    'docsUrl', n.docs_url, 'email', n.notify_email, 'push', n.notify_push)
            from release_notes n where n.id = p_note and n.status = 'published');
end $$;

-- Create the delivery rows for a note (idempotent). Owners and admins of brands the note is for,
-- active and not disabled; email only to verified addresses, and not to people who turned it off.
create or replace function app.rn_queue(p_note uuid)
returns int
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare n release_notes; v int := 0; c int;
begin
  perform app.rn_worker_check();
  select * into n from release_notes where id = p_note;
  if n.id is null or n.status <> 'published' then return 0; end if;
  if n.notify_email then
    insert into release_note_deliveries (note_id, user_id, brand_id, channel, status, reason, token)
    select distinct on (m.user_id) n.id, m.user_id, m.workspace_id, 'email',
           case when o.user_id is not null then 'skipped' when not u.email_verified then 'skipped' else 'pending' end,
           case when o.user_id is not null then 'opted_out' when not u.email_verified then 'email_not_verified' end,
           translate(encode(gen_random_bytes(24), 'base64'), '+/=', '-_')
      from workspace_members m
      join workspaces w on w.id = m.workspace_id and w.status <> 'closed'
      join users u on u.id = m.user_id and u.disabled_at is null
      left join release_note_email_optouts o on o.user_id = m.user_id
     where m.status = 'active' and m.role in ('owner', 'admin') and app.rn_for_brand(n, w.id)
     order by m.user_id, (m.role = 'owner') desc, w.created_at
    on conflict do nothing;
    get diagnostics c = row_count; v := v + c;
  end if;
  if n.notify_push then
    insert into release_note_deliveries (note_id, user_id, brand_id, channel)
    select n.id, m.user_id, m.workspace_id, 'push'
      from workspace_members m
      join workspaces w on w.id = m.workspace_id and w.status <> 'closed'
      join users u on u.id = m.user_id and u.disabled_at is null
     where m.status = 'active' and m.role in ('owner', 'admin') and app.rn_for_brand(n, w.id)
    on conflict do nothing;
    get diagnostics c = row_count; v := v + c;
  end if;
  return v;
end $$;

-- Claim up to p_limit pending notices of one channel. Each row is sent at most once.
create or replace function app.rn_claim(p_note uuid, p_channel text, p_limit int)
returns jsonb
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare v jsonb; n release_notes;
begin
  perform app.rn_worker_check();
  select * into n from release_notes where id = p_note;
  if n.id is null or n.status <> 'published' then return '[]'; end if;
  with c as (
    select d.id from release_note_deliveries d
     where d.note_id = p_note and d.channel = p_channel and d.status = 'pending'
     order by d.created_at, d.id limit least(greatest(coalesce(p_limit, 50), 1), 500)
     for update skip locked
  ), u as (
    update release_note_deliveries d set status = 'sending', claimed_at = now() from c where d.id = c.id
    returning d.*
  )
  select coalesce(jsonb_agg(jsonb_build_object('id', u.id, 'userId', u.user_id, 'brandId', u.brand_id,
           'email', us.email, 'name', us.name, 'brandName', w.name, 'brandSlug', w.slug, 'token', u.token)), '[]')
    into v
    from u join users us on us.id = u.user_id join workspaces w on w.id = u.brand_id;
  return v;
end $$;

-- Record results: [{id, status: sent|skipped|failed, reason}].
create or replace function app.rn_record(p_results jsonb)
returns int
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare v int;
begin
  perform app.rn_worker_check();
  update release_note_deliveries d
     set status = r.status, reason = left(nullif(r.reason, ''), 80),
         sent_at = case when r.status = 'sent' then now() end
    from jsonb_to_recordset(coalesce(p_results, '[]')) as r(id uuid, status text, reason text)
   where d.id = r.id and d.status = 'sending' and r.status in ('sent', 'skipped', 'failed');
  get diagnostics v = row_count;
  return v;
end $$;

-- Close the notice when nothing is left to send. Returns the number still waiting.
create or replace function app.rn_finish(p_note uuid)
returns int
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare v int;
begin
  perform app.rn_worker_check();
  select count(*) into v from release_note_deliveries where note_id = p_note and status in ('pending', 'sending');
  if v = 0 then update release_notes set notice_done_at = now() where id = p_note and notice_done_at is null; end if;
  return v;
end $$;

do $$
declare f text;
begin
  foreach f in array array[
    'app.rn_brand_plan(uuid)', 'app.rn_for_brand(release_notes, uuid)', 'app.rn_snapshot(release_notes)',
    'app.rn_json(release_notes)', 'app.rn_save(uuid, uuid, jsonb)',
    'app.rn_publish(uuid, uuid, timestamptz, boolean, boolean)', 'app.rn_unpublish(uuid, uuid)',
    'app.rn_delete(uuid, uuid)', 'app.rn_stats(release_notes)', 'app.rn_console(uuid, uuid)',
    'app.rn_member_check(uuid)', 'app.rn_feed(uuid, int)', 'app.rn_member_summary(uuid)',
    'app.rn_mark_read(uuid, uuid[])', 'app.rn_dismiss(uuid, uuid)', 'app.rn_set_email(uuid, boolean)',
    'app.rn_public(int)', 'app.rn_unsubscribe(text)', 'app.rn_worker_check()', 'app.rn_due(int)',
    'app.rn_notice_note(uuid)', 'app.rn_queue(uuid)', 'app.rn_claim(uuid, text, int)', 'app.rn_record(jsonb)', 'app.rn_finish(uuid)']
  loop
    execute format('alter function %s owner to app_staff', f);
    execute format('revoke all on function %s from public', f);
  end loop;
end $$;
grant execute on function
  app.rn_save(uuid, uuid, jsonb), app.rn_publish(uuid, uuid, timestamptz, boolean, boolean),
  app.rn_unpublish(uuid, uuid), app.rn_delete(uuid, uuid), app.rn_console(uuid, uuid),
  app.rn_feed(uuid, int), app.rn_member_summary(uuid), app.rn_mark_read(uuid, uuid[]), app.rn_dismiss(uuid, uuid),
  app.rn_set_email(uuid, boolean), app.rn_public(int), app.rn_unsubscribe(text),
  app.rn_due(int), app.rn_notice_note(uuid), app.rn_queue(uuid), app.rn_claim(uuid, text, int), app.rn_record(jsonb), app.rn_finish(uuid)
to app_user;
-- Helpers called from inside the functions above (which run as app_staff).
grant execute on function
  app.rn_brand_plan(uuid), app.rn_for_brand(release_notes, uuid), app.rn_snapshot(release_notes),
  app.rn_json(release_notes), app.rn_stats(release_notes), app.rn_member_check(uuid), app.rn_worker_check()
to app_staff;

commit;
