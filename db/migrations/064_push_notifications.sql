-- B10 Phone-friendly inbox: Web Push notifications for the team.
--
-- * push_subscriptions: one row per device (browser) a member turned notifications on for, per
--   brand. The endpoint is the push service URL the browser gave us; p256dh/auth are the
--   browser's keys for encrypting the message (RFC 8291). A member only sees their own rows.
-- * push_prefs: which chats ping that member (their own, unassigned, all) and whether the
--   message text shows on the lock screen. No row = defaults.
-- * push_events: the queue the worker drains. Written in the same transaction as the customer
--   message (or the assignment), only when the brand has at least one device. When the AI
--   assistant may answer first, `ai_pending` delays it a little and the push is dropped if the
--   assistant answered without handing over.
-- * push_marks: when each member last got a push about each chat (stay quiet for 30 s).

create table if not exists push_subscriptions (
  id               uuid primary key default app.uuid_v7(),
  workspace_id     uuid not null,
  user_id          uuid not null,
  endpoint         text not null check (char_length(endpoint) between 10 and 1000),
  p256dh           text not null check (p256dh ~ '^[A-Za-z0-9_-]{80,100}$'),
  auth             text not null check (auth ~ '^[A-Za-z0-9_-]{16,32}$'),
  device           text not null default 'This browser' check (char_length(device) <= 60),
  created_at       timestamptz not null default now(),
  last_success_at  timestamptz,
  last_error       text check (last_error is null or char_length(last_error) <= 80),
  failures         int not null default 0,
  unique (workspace_id, id),
  constraint push_subscriptions_owner_endpoint_key unique (workspace_id, user_id, endpoint),
  foreign key (workspace_id, user_id) references workspace_members (workspace_id, user_id) on delete cascade
);
create index if not exists push_subscriptions_user_idx on push_subscriptions (workspace_id, user_id);
select app.apply_tenant_rls('push_subscriptions', 'select, insert, update, delete');
drop policy if exists own_rows_only on push_subscriptions;
create policy own_rows_only on push_subscriptions as restrictive for all to app_user
  using (app.current_user_id() is null or user_id = app.current_user_id())
  with check (app.current_user_id() is null or user_id = app.current_user_id());

create table if not exists push_prefs (
  workspace_id         uuid not null,
  user_id              uuid not null,
  mine                 boolean not null default true,
  unassigned           boolean not null default true,
  all_chats            boolean not null default false,
  only_when_available  boolean not null default true,
  show_preview         boolean not null default false,
  updated_at           timestamptz not null default now(),
  primary key (workspace_id, user_id),
  foreign key (workspace_id, user_id) references workspace_members (workspace_id, user_id) on delete cascade
);
select app.apply_tenant_rls('push_prefs', 'select, insert, update, delete');
drop policy if exists own_rows_only on push_prefs;
create policy own_rows_only on push_prefs as restrictive for all to app_user
  using (app.current_user_id() is null or user_id = app.current_user_id())
  with check (app.current_user_id() is null or user_id = app.current_user_id());

create table if not exists push_events (
  id                  uuid primary key default app.uuid_v7(),
  workspace_id        uuid not null,
  kind                text not null check (kind in ('message', 'assigned')),
  contact_id          uuid not null,
  inbound_message_id  uuid,
  -- For 'assigned': who gets it and who did it.
  target_user_id      uuid references users(id) on delete cascade,
  actor_user_id       uuid references users(id) on delete set null,
  ai_pending          boolean not null default false,
  run_after           timestamptz not null default now(),
  done_at             timestamptz,
  outcome             text check (outcome is null or char_length(outcome) <= 40),
  created_at          timestamptz not null default now(),
  unique (workspace_id, id),
  check ((kind = 'assigned') = (target_user_id is not null)),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade
);
create index if not exists push_events_due_idx on push_events (workspace_id, run_after) where done_at is null;
create index if not exists push_events_done_idx on push_events (done_at) where done_at is not null;
select app.apply_tenant_rls('push_events', 'select, insert, update, delete');

create table if not exists push_marks (
  workspace_id  uuid not null,
  user_id       uuid not null references users(id) on delete cascade,
  contact_id    uuid not null,
  last_at       timestamptz not null default now(),
  primary key (workspace_id, user_id, contact_id),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade
);
select app.apply_tenant_rls('push_marks', 'select, insert, update, delete');

-- Cross-tenant discovery for the worker sweep: ids only.
create or replace function app.workspaces_with_push_work(p_limit int default 200)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select distinct e.workspace_id from push_events e
   where e.done_at is null and e.run_after <= now()
   limit least(greatest(p_limit, 1), 1000)
$$;

drop policy if exists definer_read on push_events;
create policy definer_read on push_events for select to app_definer using (true);
grant select (workspace_id, done_at, run_after) on push_events to app_definer;

alter function app.workspaces_with_push_work(int) owner to app_definer;
revoke all on function app.workspaces_with_push_work(int) from public;
grant execute on function app.workspaces_with_push_work(int) to app_user;
