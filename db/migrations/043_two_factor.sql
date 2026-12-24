-- 043: two-step sign-in (authenticator app codes) for staff and brand users.
--
-- Better Auth's two-factor plugin keeps the TOTP secret and backup codes (both encrypted by
-- Better Auth with its secret) in auth_two_factors, and a flag on users. The platform console
-- also asks for a fresh code per session: auth_sessions.mfa_verified_at records when this
-- session last proved it, however the user signed in (password, Google or a trusted device).

begin;

alter table users add column if not exists two_factor_enabled boolean not null default false;

create table if not exists auth_two_factors (
  id                         uuid primary key default gen_random_uuid(),
  user_id                    uuid not null references users(id) on delete cascade,
  secret                     text not null,
  backup_codes               text not null,
  verified                   boolean not null default true,
  failed_verification_count  integer not null default 0,
  locked_until               timestamptz,
  created_at                 timestamptz not null default now(),
  updated_at                 timestamptz not null default now()
);
create index if not exists auth_two_factors_user_idx on auth_two_factors (user_id);
create index if not exists auth_two_factors_secret_idx on auth_two_factors (secret);

alter table auth_two_factors enable row level security;
alter table auth_two_factors force row level security;
revoke all on auth_two_factors from public;
drop policy if exists auth_only on auth_two_factors;
create policy auth_only on auth_two_factors for all to app_auth using (true) with check (true);
grant select, insert, update, delete on auth_two_factors to app_auth;

alter table auth_sessions add column if not exists mfa_verified_at timestamptz;
-- Wrong codes on the console check; the session is signed out after five.
alter table auth_sessions add column if not exists mfa_failures integer not null default 0;

commit;
