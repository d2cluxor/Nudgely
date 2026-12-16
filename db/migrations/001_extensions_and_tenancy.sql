-- 001_extensions_and_tenancy.sql
-- PLATFORM (placeholder name) — planning artefact, not deployed anywhere.
-- Target: Supabase Postgres 16. Run as the migration owner (in Supabase: `postgres`).
-- Conventions (see docs/05-database-design.md §Migration conventions):
--   * every tenant table: workspace_id uuid NOT NULL, UNIQUE (workspace_id, id), composite FKs
--   * RLS ENABLE + FORCE is applied centrally in 009_rls_policies.sql
--   * append-only guards + audit triggers are in 010_audit_and_guards.sql

begin;

-- ---------------------------------------------------------------------------
-- Extensions
-- ---------------------------------------------------------------------------
create extension if not exists pgcrypto;   -- gen_random_uuid(), hmac(), digest()
create extension if not exists citext;     -- case-insensitive emails / slugs
create extension if not exists pg_trgm;    -- contact search (name/email/phone fragments)

-- ---------------------------------------------------------------------------
-- Application roles (idempotent). NOLOGIN: real login users are granted these.
--   app_ingress : webhook ingress Vercel project. INSERT into inbound_events only.
--   app_user    : Next.js app, public API, Trigger.dev workers (always with GUC set).
--   app_admin   : internal admin console (read-across-tenants only with a reason GUC).
-- ---------------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'app_ingress') then
    create role app_ingress nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'app_user') then
    create role app_user nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'app_admin') then
    create role app_admin nologin noinherit;
  end if;
  -- app_definer: owns the few SECURITY DEFINER lookup functions that must run before a
  -- workspace is known (API-key auth, ingress routing, link redirect, backlog sweeps).
  -- Nobody is ever granted membership; it has narrow per-table policies in 009.
  if not exists (select 1 from pg_roles where rolname = 'app_definer') then
    create role app_definer nologin noinherit;
  end if;
end
$$;

-- None of the app roles may bypass RLS.
alter role app_ingress nobypassrls;
alter role app_user    nobypassrls;
alter role app_admin   nobypassrls;
alter role app_definer nobypassrls;

create schema if not exists app;
revoke all on schema app from public;
grant usage on schema app to app_ingress, app_user, app_admin, app_definer;
grant usage on schema public to app_ingress, app_user, app_admin, app_definer;

-- ---------------------------------------------------------------------------
-- Tenant context helpers. The request handler / job runner does, inside the txn:
--   select set_config('app.workspace_id', '<uuid>', true);   -- SET LOCAL semantics
--   select set_config('app.user_id', '<uuid>', true);
-- Transaction-scoped settings are safe with Supavisor/pgBouncer transaction pooling.
-- ---------------------------------------------------------------------------
create or replace function app.current_workspace_id()
returns uuid
language sql
stable
parallel safe
as $$
  select nullif(current_setting('app.workspace_id', true), '')::uuid
$$;

create or replace function app.current_user_id()
returns uuid
language sql
stable
parallel safe
as $$
  select nullif(current_setting('app.user_id', true), '')::uuid
$$;

-- Admin console: cross-tenant READ only when a non-empty reason/ticket is set
-- for the transaction (the admin app also writes an audit row for every such read).
create or replace function app.admin_access_enabled()
returns boolean
language sql
stable
as $$
  select coalesce(length(current_setting('app.admin_reason', true)), 0) >= 8
$$;

-- Time-ordered UUID (v7 layout) for better index locality on hot tables.
create or replace function app.uuid_v7()
returns uuid
language sql
volatile
as $$
  select encode(
           set_bit(
             set_bit(
               overlay(uuid_send(gen_random_uuid())
                       placing substring(int8send(floor(extract(epoch from clock_timestamp()) * 1000)::bigint) from 3)
                       from 1 for 6),
               52, 1),
             53, 1),
           'hex')::uuid
$$;

create or replace function app.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  return new;
end
$$;

-- Monthly partition helper for messages / message_events / inbound_events / domain_events.
-- Creates partitions [month_start, month_start + 1 month) for `months_ahead` months
-- starting at the month of `from_date`. Idempotent. Run monthly by a Trigger.dev cron
-- (as the migration owner) with months_ahead = 3.
create or replace function app.ensure_monthly_partitions(parent regclass, from_date date, months_ahead int)
returns void
language plpgsql
as $$
declare
  m date;
  part_name text;
  parent_name text := (select relname from pg_class where oid = parent);
begin
  for i in 0..months_ahead - 1 loop
    m := (date_trunc('month', from_date) + make_interval(months => i))::date;
    part_name := format('%s_p%s', parent_name, to_char(m, 'YYYYMM'));
    if not exists (select 1 from pg_class where relname = part_name) then
      execute format('create table %I partition of %s for values from (%L) to (%L)',
                     part_name, parent, m, (m + interval '1 month')::date);
      -- partitions inherit nothing about RLS: enable + force on each, grant nothing.
      execute format('alter table %I enable row level security', part_name);
      execute format('alter table %I force row level security', part_name);
    end if;
  end loop;
end
$$;

-- ---------------------------------------------------------------------------
-- Enums (identity / tenancy)
-- ---------------------------------------------------------------------------
do $$ begin
  create type workspace_role as enum ('owner', 'admin', 'marketer', 'analyst', 'support', 'developer');
exception when duplicate_object then null; end $$;

do $$ begin
  create type workspace_status as enum ('trialing', 'active', 'past_due', 'suspended', 'closed');
exception when duplicate_object then null; end $$;

do $$ begin
  create type billing_channel as enum ('direct', 'shopify');
exception when duplicate_object then null; end $$;

do $$ begin
  create type actor_type as enum ('user', 'api_key', 'system', 'platform_admin', 'ingress', 'contact');
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------------------
-- users (NEW, global). Mirror of the Better Auth user record; Better Auth's own
-- session/account/verification tables live in schema `auth_ba` (generated by its CLI).
-- ---------------------------------------------------------------------------
create table if not exists users (
  id              uuid primary key default app.uuid_v7(),
  email           citext not null unique,
  name            text,
  image_url       text,
  email_verified  boolean not null default false,
  locale          text not null default 'en-IN',
  mfa_enabled     boolean not null default false,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  disabled_at     timestamptz
);

-- ---------------------------------------------------------------------------
-- workspaces (tenant root)
-- ---------------------------------------------------------------------------
create table if not exists workspaces (
  id                 uuid primary key default app.uuid_v7(),
  name               text not null check (length(name) between 1 and 120),
  slug               citext not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  status             workspace_status not null default 'trialing',
  billing_channel    billing_channel not null default 'direct',
  timezone           text not null default 'Asia/Kolkata',
  locale             text not null default 'en-IN',
  country_code       char(2) not null default 'IN',
  currency           char(3) not null default 'INR',
  data_region        text not null default 'ap-south-1',
  trial_ends_at      timestamptz,
  gstin              text,
  legal_name         text,
  created_by         uuid references users(id),
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  closed_at          timestamptz
);

-- ---------------------------------------------------------------------------
-- roles (global, enum-backed catalogue of permissions per role)
-- ---------------------------------------------------------------------------
create table if not exists roles (
  role         workspace_role primary key,
  label        text not null,
  description  text not null,
  permissions  text[] not null default '{}',
  sort_order   int not null default 0
);

create table if not exists workspace_members (
  id            uuid primary key default app.uuid_v7(),
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  user_id       uuid not null references users(id) on delete cascade,
  role          workspace_role not null,
  status        text not null default 'active' check (status in ('active', 'suspended')),
  invited_by    uuid references users(id),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, user_id)
);
create index if not exists workspace_members_user_idx on workspace_members (user_id);

create table if not exists invitations (
  id            uuid primary key default app.uuid_v7(),
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  email         citext not null,
  role          workspace_role not null check (role <> 'owner'),
  token_hash    bytea not null unique,   -- sha256 of the emailed token; raw token never stored
  invited_by    uuid references users(id),
  expires_at    timestamptz not null default now() + interval '7 days',
  accepted_at   timestamptz,
  revoked_at    timestamptz,
  created_at    timestamptz not null default now(),
  unique (workspace_id, id)
);
create unique index if not exists invitations_open_uq
  on invitations (workspace_id, email) where accepted_at is null and revoked_at is null;

-- ---------------------------------------------------------------------------
-- Platform staff (global)
-- ---------------------------------------------------------------------------
create table if not exists admin_users (
  id            uuid primary key default app.uuid_v7(),
  user_id       uuid not null unique references users(id),
  level         text not null check (level in ('support', 'ops', 'billing', 'superadmin')),
  mfa_required  boolean not null default true,
  created_at    timestamptz not null default now(),
  disabled_at   timestamptz
);

create table if not exists feature_flags (
  key                 text primary key check (key ~ '^[a-z0-9_.]+$'),
  description         text not null,
  enabled_globally    boolean not null default false,
  rollout_percent     int not null default 0 check (rollout_percent between 0 and 100),
  workspace_allowlist uuid[] not null default '{}',
  workspace_denylist  uuid[] not null default '{}',
  updated_by          uuid references users(id),
  updated_at          timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- audit_logs (tenant, append-only; guards in 010)
-- ---------------------------------------------------------------------------
create table if not exists audit_logs (
  id            uuid primary key default app.uuid_v7(),
  workspace_id  uuid not null references workspaces(id) on delete restrict,
  occurred_at   timestamptz not null default now(),
  actor_type    actor_type not null,
  actor_id      uuid,
  actor_label   text,
  action        text not null,                 -- e.g. 'api_key.created', 'consent.withdrawn'
  target_type   text,
  target_id     uuid,
  request_id    text,
  ip            inet,
  user_agent    text,
  before        jsonb,
  after         jsonb,
  metadata      jsonb not null default '{}',
  unique (workspace_id, id)
);
create index if not exists audit_logs_ws_time_idx on audit_logs (workspace_id, occurred_at desc);
create index if not exists audit_logs_target_idx on audit_logs (workspace_id, target_type, target_id);

-- platform_audit_logs (NEW, global, append-only): staff actions not tied to one workspace
create table if not exists platform_audit_logs (
  id            uuid primary key default app.uuid_v7(),
  occurred_at   timestamptz not null default now(),
  admin_user_id uuid references admin_users(id),
  action        text not null,
  target_type   text,
  target_id     text,
  workspace_id  uuid,                -- optional; no FK so closed workspaces keep history
  reason        text not null,
  ip            inet,
  metadata      jsonb not null default '{}'
);
create index if not exists platform_audit_logs_time_idx on platform_audit_logs (occurred_at desc);

create or replace trigger users_updated_at before update on users
  for each row execute function app.set_updated_at();
create or replace trigger workspaces_updated_at before update on workspaces
  for each row execute function app.set_updated_at();
create or replace trigger workspace_members_updated_at before update on workspace_members
  for each row execute function app.set_updated_at();

commit;
