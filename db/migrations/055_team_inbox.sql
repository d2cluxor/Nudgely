-- 055: Team inbox (BUILD-PLAN B3). Who owns each chat, closed chats, internal notes the customer
-- never sees, saved replies, who is taking chats now, round-robin auto-assignment and a target
-- time for the first reply.
begin;

-- One row per chat (contact) once someone assigns, closes or auto-assigns it. A chat is closed
-- while closed_at is later than the customer's last message, so a new message reopens it.
create table if not exists conversation_states (
  workspace_id      uuid not null,
  contact_id        uuid not null,
  assigned_user_id  uuid references users(id) on delete set null,
  assigned_at       timestamptz,
  assigned_by       uuid references users(id) on delete set null,
  closed_at         timestamptz,
  closed_by         uuid references users(id) on delete set null,
  updated_at        timestamptz not null default now(),
  primary key (workspace_id, contact_id),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade
);
create index if not exists conversation_states_assignee_idx on conversation_states (workspace_id, assigned_user_id);
select app.apply_tenant_rls('conversation_states', 'select, insert, update, delete');

create table if not exists conversation_notes (
  id           uuid primary key default app.uuid_v7(),
  workspace_id uuid not null,
  contact_id   uuid not null,
  author_id    uuid references users(id) on delete set null,
  body         text not null check (char_length(body) between 1 and 2000),
  created_at   timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade
);
create index if not exists conversation_notes_contact_idx on conversation_notes (workspace_id, contact_id, created_at);
select app.apply_tenant_rls('conversation_notes', 'select, insert, delete');

create table if not exists saved_replies (
  id           uuid primary key default app.uuid_v7(),
  workspace_id uuid not null,
  shortcut     text not null check (shortcut ~ '^[a-z0-9][a-z0-9_-]{0,29}$'),
  title        text not null check (char_length(title) between 1 and 80),
  body         text not null check (char_length(body) between 1 and 1024),
  created_by   uuid references users(id) on delete set null,
  use_count    int not null default 0,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, shortcut)
);
select app.apply_tenant_rls('saved_replies', 'select, insert, update, delete');

-- Who takes new chats now (round-robin picks the available one assigned longest ago).
create table if not exists inbox_agents (
  workspace_id      uuid not null,
  user_id           uuid not null references users(id) on delete cascade,
  available         boolean not null default true,
  last_assigned_at  timestamptz,
  updated_at        timestamptz not null default now(),
  primary key (workspace_id, user_id)
);
select app.apply_tenant_rls('inbox_agents', 'select, insert, update, delete');

alter table workspace_settings
  add column if not exists inbox_auto_assign boolean not null default false,
  add column if not exists inbox_first_reply_minutes int not null default 15
    check (inbox_first_reply_minutes between 1 and 1440);

commit;
