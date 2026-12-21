-- 039_ai_assistant.sql — AI replies on WhatsApp with a knowledge base and per-customer memory.
--   * ai_settings: one row per workspace (off until an owner or admin turns it on)
--   * ai_knowledge: FAQs, policies and documents the assistant answers from
--   * contact_memories: short facts about one customer the assistant (or an agent) saved
--   * ai_chat_state: per chat, paused (handed to the team) until a time
--   * ai_tasks: one per customer message the assistant should consider; the worker answers the
--     latest pending one per chat (earlier ones are merged into it), so a burst gets one reply.
--     Token counts are kept for cost reporting; no message text is stored here.

create table if not exists ai_settings (
  workspace_id          uuid primary key references workspaces(id) on delete cascade,
  enabled               boolean not null default false,
  assistant_name        text not null default 'Assistant' check (length(assistant_name) between 1 and 40),
  tone                  text not null default 'friendly' check (tone in ('friendly', 'professional', 'playful')),
  instructions          text not null default '' check (length(instructions) <= 4000),
  handoff_message       text not null default '' check (length(handoff_message) <= 500),
  include_products      boolean not null default true,
  daily_cap             int not null default 500 check (daily_cap between 1 and 100000),
  per_contact_daily_cap int not null default 20 check (per_contact_daily_cap between 1 and 200),
  updated_by            uuid references users(id),
  updated_at            timestamptz not null default now()
);
select app.apply_tenant_rls('ai_settings', 'select, insert, update');

create table if not exists ai_knowledge (
  id           uuid primary key default app.uuid_v7(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  kind         text not null check (kind in ('faq', 'policy', 'doc')),
  title        text not null check (length(title) between 1 and 200),
  content      text not null check (length(content) between 1 and 20000),
  enabled      boolean not null default true,
  search       tsvector generated always as (to_tsvector('simple', title || ' ' || content)) stored,
  created_by   uuid references users(id),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (workspace_id, id)
);
create index if not exists ai_knowledge_ws_idx on ai_knowledge (workspace_id, kind, title);
create index if not exists ai_knowledge_search_idx on ai_knowledge using gin (search);
select app.apply_tenant_rls('ai_knowledge', 'select, insert, update, delete');

create table if not exists contact_memories (
  id           uuid primary key default app.uuid_v7(),
  workspace_id uuid not null,
  contact_id   uuid not null,
  fact         text not null check (length(fact) between 1 and 300),
  source       text not null check (source in ('ai', 'agent')),
  created_by   uuid references users(id),
  created_at   timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, contact_id, fact),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade
);
create index if not exists contact_memories_contact_idx on contact_memories (workspace_id, contact_id, created_at);
select app.apply_tenant_rls('contact_memories', 'select, insert, delete');

create table if not exists ai_chat_state (
  workspace_id   uuid not null,
  contact_id     uuid not null,
  paused_until   timestamptz,
  handoff_reason text check (handoff_reason is null or length(handoff_reason) <= 200),
  handoff_at     timestamptz,
  updated_at     timestamptz not null default now(),
  primary key (workspace_id, contact_id),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade
);
select app.apply_tenant_rls('ai_chat_state', 'select, insert, update, delete');

create table if not exists ai_tasks (
  id                 uuid primary key default app.uuid_v7(),
  workspace_id       uuid not null,
  contact_id         uuid not null,
  channel_account_id uuid not null,
  inbound_message_id uuid not null,
  status             text not null default 'pending'
                       check (status in ('pending', 'processing', 'replied', 'handoff', 'skipped', 'failed', 'merged')),
  reason             text check (reason is null or length(reason) <= 200),
  reply_message_id   uuid,
  model              text,
  input_tokens       int,
  output_tokens      int,
  cached_tokens      int,
  run_after          timestamptz not null default now(),
  created_at         timestamptz not null default now(),
  finished_at        timestamptz,
  unique (workspace_id, id),
  unique (workspace_id, inbound_message_id),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade
);
create index if not exists ai_tasks_pending_idx on ai_tasks (workspace_id, run_after) where status = 'pending';
create index if not exists ai_tasks_ws_time_idx on ai_tasks (workspace_id, created_at desc);
select app.apply_tenant_rls('ai_tasks', 'select, insert, update');

-- Worker discovery, ids only (ADR-004 pattern).
drop policy if exists definer_read on ai_tasks;
create policy definer_read on ai_tasks for select to app_definer using (status = 'pending');
grant select (workspace_id, status, run_after) on ai_tasks to app_definer;

create or replace function app.workspaces_with_ai_work(p_limit int default 200)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select distinct t.workspace_id from ai_tasks t
   where t.status = 'pending' and t.run_after <= now()
   limit least(greatest(p_limit, 1), 1000)
$$;
alter function app.workspaces_with_ai_work(int) owner to app_definer;
revoke all on function app.workspaces_with_ai_work(int) from public;
grant execute on function app.workspaces_with_ai_work(int) to app_user;
