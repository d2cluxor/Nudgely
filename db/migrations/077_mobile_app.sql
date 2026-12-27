-- 077: Phone app (BUILD-PLAN C10). A signed-in web user shows a one-time pairing code (QR); the
-- phone trades it for a device token. Only hashes of codes and tokens are stored. Sessions belong
-- to a user, not a brand: the phone can switch between the user's brands. Native push tokens
-- (Expo) live in push_subscriptions next to browser subscriptions, so the same rules decide who
-- gets which notification.
begin;

create table if not exists mobile_pairings (
  id          uuid primary key default app.uuid_v7(),
  user_id     uuid not null references users(id) on delete cascade,
  code_hash   bytea not null unique,
  expires_at  timestamptz not null,
  used_at     timestamptz,
  created_at  timestamptz not null default now()
);
create index if not exists mobile_pairings_user_idx on mobile_pairings (user_id, created_at desc);

create table if not exists mobile_sessions (
  id            uuid primary key default app.uuid_v7(),
  user_id       uuid not null references users(id) on delete cascade,
  token_hash    bytea not null unique,
  device        text not null check (char_length(device) between 1 and 60),
  platform      text not null check (platform in ('ios', 'android', 'web')),
  app_version   text check (app_version is null or char_length(app_version) <= 20),
  created_at    timestamptz not null default now(),
  last_seen_at  timestamptz not null default now(),
  -- Sliding idle expiry (30 days), never past created_at + 90 days.
  expires_at    timestamptz not null
);
create index if not exists mobile_sessions_user_idx on mobile_sessions (user_id, created_at desc);

-- The member's own rows only (withUser sets app.user_id).
alter table mobile_pairings enable row level security;
alter table mobile_pairings force row level security;
drop policy if exists own_rows on mobile_pairings;
create policy own_rows on mobile_pairings for all to app_user
  using (user_id = app.current_user_id()) with check (user_id = app.current_user_id());
grant select, insert on mobile_pairings to app_user;

alter table mobile_sessions enable row level security;
alter table mobile_sessions force row level security;
drop policy if exists own_rows on mobile_sessions;
create policy own_rows on mobile_sessions for all to app_user
  using (user_id = app.current_user_id()) with check (user_id = app.current_user_id());
grant select, delete on mobile_sessions to app_user;

-- Password reset or change and "sign out everywhere" (Better Auth, app_auth) sign phones out too.
drop policy if exists auth_signout on mobile_sessions;
create policy auth_signout on mobile_sessions for all to app_auth using (true) with check (true);
grant select, delete on mobile_sessions to app_auth;

-- Failed pairing attempts, for limits shared by every server process (no personal data: the
-- address is stored as a hash).
create table if not exists mobile_pair_failures (
  at       timestamptz not null default now(),
  ip_hash  bytea not null
);
create index if not exists mobile_pair_failures_idx on mobile_pair_failures (at);
alter table mobile_pair_failures enable row level security;
alter table mobile_pair_failures force row level security;
drop policy if exists definer_all on mobile_pair_failures;
create policy definer_all on mobile_pair_failures for all to app_definer using (true) with check (true);
grant select, insert, delete on mobile_pair_failures to app_definer;

-- Pairing and token checks happen before we know the user: two narrow definer functions.
drop policy if exists definer_all on mobile_pairings;
create policy definer_all on mobile_pairings for all to app_definer using (true) with check (true);
grant select, update, delete on mobile_pairings to app_definer;
drop policy if exists definer_all on mobile_sessions;
create policy definer_all on mobile_sessions for all to app_definer using (true) with check (true);
grant select, insert, update, delete on mobile_sessions to app_definer;

-- Trades an unused, unexpired pairing code for a new session. Keeps the newest 10 phones.
drop function if exists app.redeem_mobile_pairing(bytea, bytea, text, text, text);
create or replace function app.redeem_mobile_pairing(
  p_code_hash bytea, p_token_hash bytea, p_device text, p_platform text, p_app_version text, p_ip_hash bytea
)
returns table (session_id uuid, user_id uuid, expires_at timestamptz, limited boolean)
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare
  v_user uuid;
  v_session uuid;
  v_expires timestamptz := now() + interval '30 days';
begin
  -- At most 10 wrong codes per address per 10 minutes, and 300 per minute in all.
  if (select count(*) from mobile_pair_failures f where f.ip_hash = p_ip_hash and f.at > now() - interval '10 minutes') >= 10
     or (select count(*) from mobile_pair_failures f where f.at > now() - interval '1 minute') >= 300 then
    return query select null::uuid, null::uuid, null::timestamptz, true;
    return;
  end if;
  update mobile_pairings p set used_at = now()
   where p.code_hash = p_code_hash and p.used_at is null and p.expires_at > now()
  returning p.user_id into v_user;
  if v_user is null then
    insert into mobile_pair_failures (ip_hash) values (p_ip_hash);
    delete from mobile_pair_failures f where f.at < now() - interval '1 hour';
    return;
  end if;
  insert into mobile_sessions (user_id, token_hash, device, platform, app_version, expires_at)
  values (v_user, p_token_hash, p_device, p_platform, p_app_version, v_expires)
  returning id into v_session;
  -- Signing out = deleting the row, which also removes the phone's push registrations.
  delete from mobile_sessions s
   where s.user_id = v_user and (s.expires_at <= now() or s.id not in
     (select s2.id from mobile_sessions s2 where s2.user_id = v_user order by s2.created_at desc limit 10));
  delete from mobile_pairings p where p.user_id = v_user and p.expires_at < now() - interval '1 day';
  return query select v_session, v_user, v_expires, false;
end
$$;
alter function app.redeem_mobile_pairing(bytea, bytea, text, text, text, bytea) owner to app_definer;
revoke all on function app.redeem_mobile_pairing(bytea, bytea, text, text, text, bytea) from public;
grant execute on function app.redeem_mobile_pairing(bytea, bytea, text, text, text, bytea) to app_user;

-- Token → session; slides the idle expiry (at most once a minute per phone).
create or replace function app.authenticate_mobile(p_token_hash bytea)
returns table (session_id uuid, user_id uuid, device text, expires_at timestamptz)
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
begin
  return query
  update mobile_sessions s
     set last_seen_at = now(),
         expires_at = least(now() + interval '30 days', s.created_at + interval '90 days')
   where s.token_hash = p_token_hash and s.expires_at > now()
     and s.last_seen_at < now() - interval '1 minute'
  returning s.id, s.user_id, s.device, s.expires_at;
  if not found then
    return query
    select s.id, s.user_id, s.device, s.expires_at from mobile_sessions s
     where s.token_hash = p_token_hash and s.expires_at > now();
  end if;
end
$$;
alter function app.authenticate_mobile(bytea) owner to app_definer;
revoke all on function app.authenticate_mobile(bytea) from public;
grant execute on function app.authenticate_mobile(bytea) to app_user;

-- Native push tokens next to browser subscriptions.
alter table push_subscriptions add column if not exists kind text not null default 'web';
alter table push_subscriptions add column if not exists mobile_session_id uuid references mobile_sessions(id) on delete cascade;
alter table push_subscriptions drop constraint if exists push_subscriptions_kind_check;
alter table push_subscriptions add constraint push_subscriptions_kind_check check (kind in ('web', 'expo'));
alter table push_subscriptions drop constraint if exists push_subscriptions_p256dh_check;
alter table push_subscriptions add constraint push_subscriptions_p256dh_check
  check ((kind = 'expo' and p256dh = '') or (kind = 'web' and p256dh ~ '^[A-Za-z0-9_-]{80,100}$'));
alter table push_subscriptions drop constraint if exists push_subscriptions_auth_check;
alter table push_subscriptions add constraint push_subscriptions_auth_check
  check ((kind = 'expo' and auth = '') or (kind = 'web' and auth ~ '^[A-Za-z0-9_-]{16,32}$'));
alter table push_subscriptions drop constraint if exists push_subscriptions_expo_session_check;
alter table push_subscriptions add constraint push_subscriptions_expo_session_check
  check (kind = 'web' or mobile_session_id is not null);

-- A phone's push token belongs to the session that registered it last: drop it from any other
-- session (another person signed in on the same phone earlier).
drop policy if exists definer_release on push_subscriptions;
create policy definer_release on push_subscriptions for all to app_definer using (true) with check (true);
grant select, delete on push_subscriptions to app_definer;
create or replace function app.release_expo_token(p_token text, p_keep_session uuid)
returns void
language sql volatile security definer set search_path = public, app, pg_temp
as $$
  delete from push_subscriptions where kind = 'expo' and endpoint = p_token
     and mobile_session_id is distinct from p_keep_session
$$;
alter function app.release_expo_token(text, uuid) owner to app_definer;
revoke all on function app.release_expo_token(text, uuid) from public;
grant execute on function app.release_expo_token(text, uuid) to app_user;

-- Phone sessions are global (per person, like users): push rows may point at them.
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
  -- except FKs pointing at global tables (workspaces, users, plans, admin_users, partners, mobile_sessions)
  select (select relname from pg_class where oid = f.conrelid)::text,
         'FK ' || f.conname || ' does not include workspace_id'
    from pg_constraint f
    join t on t.oid = f.conrelid and t.ws_not_null and not t.relispartition
   where f.contype = 'f'
     and f.confrelid not in ('workspaces'::regclass, 'users'::regclass, 'plans'::regclass, 'admin_users'::regclass,
                             'partners'::regclass, 'mobile_sessions'::regclass)
     and not exists (select 1 from unnest(f.conkey) k(attnum)
                       join pg_attribute a on a.attrelid = f.conrelid and a.attnum = k.attnum
                      where a.attname = 'workspace_id')
$$;

commit;
