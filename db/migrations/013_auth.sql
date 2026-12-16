-- 013_auth.sql — identity tables for Better Auth (doc 00 §2, doc 10 §5; sprint item S1-1).
-- Better Auth's `user` model maps onto the existing public.users table (field mapping lives in
-- apps/web/src/lib/auth.ts). Its session/account/verification models get three global tables here.
-- New tables (not in doc 00 §9; to be added to doc 05 §3): auth_sessions, auth_accounts, auth_verifications.
-- New role: app_auth — used only by the Better Auth handler. NOBYPASSRLS; sees users + auth_* only,
-- never a tenant table.
-- Also: app.find_invitation() so a signed-in user can accept an invitation before they are a member.

begin;
set local lock_timeout = '3s';
set local statement_timeout = '15min';

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'app_auth') then
    create role app_auth nologin noinherit;
  end if;
end
$$;
alter role app_auth nobypassrls;
grant usage on schema public to app_auth;
-- users.id defaults to app.uuid_v7(); app_auth needs the schema and that function, nothing else in app.
grant usage on schema app to app_auth;
grant execute on function app.uuid_v7() to app_auth;

-- ---------------------------------------------------------------------------
-- Better Auth tables (global; not tenant-scoped, so no workspace_id)
-- ---------------------------------------------------------------------------
create table if not exists auth_sessions (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references users(id) on delete cascade,
  token        text not null unique,
  expires_at   timestamptz not null,
  ip_address   text,
  user_agent   text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index if not exists auth_sessions_user_idx on auth_sessions (user_id);

create table if not exists auth_accounts (
  id                        uuid primary key default gen_random_uuid(),
  user_id                   uuid not null references users(id) on delete cascade,
  account_id                text not null,          -- provider's user id (or user id for 'credential')
  provider_id               text not null,          -- 'credential' | 'google'
  access_token              text,                   -- encrypted by Better Auth (encryptOAuthTokens)
  refresh_token             text,
  id_token                  text,
  access_token_expires_at   timestamptz,
  refresh_token_expires_at  timestamptz,
  scope                     text,
  password                  text,                   -- scrypt hash for provider 'credential'
  created_at                timestamptz not null default now(),
  updated_at                timestamptz not null default now(),
  unique (provider_id, account_id)
);
create index if not exists auth_accounts_user_idx on auth_accounts (user_id);

create table if not exists auth_verifications (
  id          uuid primary key default gen_random_uuid(),
  identifier  text not null,
  value       text not null,
  expires_at  timestamptz not null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists auth_verifications_identifier_idx on auth_verifications (identifier);

do $$
declare t text;
begin
  foreach t in array array['auth_sessions', 'auth_accounts', 'auth_verifications'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('revoke all on %I from public', t);
    execute format('drop policy if exists auth_only on %I', t);
    execute format('create policy auth_only on %I for all to app_auth using (true) with check (true)', t);
    execute format('grant select, insert, update, delete on %I to app_auth', t);
  end loop;
end
$$;

-- Better Auth looks users up by email at sign-in and creates them at sign-up.
drop policy if exists auth_rw on users;
create policy auth_rw on users for all to app_auth using (true) with check (true);
grant select, insert, update on users to app_auth;

-- ---------------------------------------------------------------------------
-- Invitation lookup before membership exists (token hash → invitation). Returns nothing for
-- expired, revoked or accepted invitations. Acceptance itself runs as app_user with the
-- workspace GUC set (RLS-checked insert into workspace_members).
-- ---------------------------------------------------------------------------
drop policy if exists definer_read on invitations;
create policy definer_read on invitations for select to app_definer using (true);
grant select on invitations to app_definer;

create or replace function app.find_invitation(p_token_hash bytea)
returns table (invitation_id uuid, workspace_id uuid, workspace_name text, workspace_slug text,
               email text, role workspace_role)
language sql stable security definer set search_path = public, app
as $$
  select i.id, i.workspace_id, w.name, w.slug::text, i.email::text, i.role
    from invitations i
    join workspaces w on w.id = i.workspace_id
   where i.token_hash = p_token_hash
     and i.accepted_at is null and i.revoked_at is null and i.expires_at > now()
     and w.closed_at is null
$$;
alter function app.find_invitation(bytea) owner to app_definer;
revoke all on function app.find_invitation(bytea) from public;
grant execute on function app.find_invitation(bytea) to app_user;

commit;
