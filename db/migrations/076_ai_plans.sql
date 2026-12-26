-- C9: AI marketing agent. A plan is a draft the agent wrote from a marketer's goal; applying it
-- creates ordinary drafts (segment, templates, campaign or journey). Nothing here sends anything.
begin;

create table if not exists ai_plans (
  id               uuid primary key default app.uuid_v7(),
  workspace_id     uuid not null references workspaces(id) on delete cascade,
  kind             text not null check (kind in ('campaign', 'journey')),
  goal             text not null check (char_length(goal) between 3 and 600),
  status           text not null default 'draft' check (status in ('draft', 'applying', 'applied', 'discarded')),
  plan             jsonb not null check (jsonb_typeof(plan) = 'object'),
  issues           jsonb not null default '[]' check (jsonb_typeof(issues) = 'array'),
  turns            jsonb not null default '[]' check (jsonb_typeof(turns) = 'array'),
  audience_count   int check (audience_count is null or audience_count >= 0),
  model            text not null check (char_length(model) <= 100),
  input_tokens     int not null default 0,
  output_tokens    int not null default 0,
  calls            int not null default 1 check (calls >= 0),
  applied          jsonb check (applied is null or jsonb_typeof(applied) = 'object'),
  created_by       uuid references users(id) on delete set null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  applied_at       timestamptz,
  unique (workspace_id, id)
);
create index if not exists ai_plans_ws_time_idx on ai_plans (workspace_id, created_at desc);
select app.apply_tenant_rls('ai_plans', 'select, insert, update');

-- Each call to the planner (first draft, automatic fix, refine) is counted for the daily limit.
create table if not exists ai_plan_calls (
  id            uuid primary key default app.uuid_v7(),
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  plan_id       uuid,
  user_id       uuid references users(id) on delete set null,
  model         text not null check (char_length(model) <= 100),
  input_tokens  int not null default 0,
  output_tokens int not null default 0,
  -- null while reserved (the call is in progress); see reserveCalls in packages/db/src/ai-plans.ts
  ok            boolean default true,
  created_at    timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, plan_id) references ai_plans (workspace_id, id) on delete set null (plan_id)
);
create index if not exists ai_plan_calls_ws_time_idx on ai_plan_calls (workspace_id, created_at desc);
select app.apply_tenant_rls('ai_plan_calls', 'select, insert, update, delete');

commit;
