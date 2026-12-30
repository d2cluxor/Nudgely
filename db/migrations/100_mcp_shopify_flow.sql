-- 100: MCP server (A3) and Shopify Flow, thank-you opt-in and admin order action (A5).
--
-- 1. campaigns.requires_human_approval: set on drafts made through the MCP server (/mcp). Such a
--    draft can only be sent after an owner or admin approves it in Nudgely, even when the brand
--    has approval switched off and even if an API key later tries POST /v1/campaigns/{id}/schedule.
--    A member scheduling it in the app is that human decision. Checked in scheduleCampaignIn.
-- 2. shopify_flow_action_runs: one row per Flow action run (Flow's action_run_id), so a retry by
--    Flow never sends or tags twice and gets the first answer back.
-- 3. shopify_flow_triggers: an outbox of Flow trigger events ("customer opted in", "message
--    failed", "conversation handed to agent"), sent to Shopify with flowTriggerReceive by the
--    worker (shopify-flow-triggers). shopify_flow_cursors keeps how far each source was read.
begin;

-- ---------------------------------------------------------------------------
-- 1. MCP drafts need a person to approve them
-- ---------------------------------------------------------------------------
alter table campaigns add column if not exists requires_human_approval boolean not null default false;

-- ---------------------------------------------------------------------------
-- 2. Flow action runs (idempotency)
-- ---------------------------------------------------------------------------
create table if not exists shopify_flow_action_runs (
  id             uuid primary key default app.uuid_v7(),
  workspace_id   uuid not null references workspaces(id) on delete cascade,
  store_id       uuid,
  action_run_id  text not null check (length(action_run_id) between 1 and 200),
  handle         text not null check (handle in ('nudgely-send-whatsapp-template', 'nudgely-add-contact-tag', 'nudgely-start-journey')),
  contact_id     uuid,
  outcome        text not null check (outcome in ('done', 'skipped', 'failed')),
  detail         jsonb not null default '{}',
  created_at     timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, action_run_id),
  foreign key (workspace_id, store_id) references stores (workspace_id, id) on delete set null (store_id),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id)
);
create index if not exists shopify_flow_action_runs_created_idx on shopify_flow_action_runs (workspace_id, created_at desc);
select app.apply_tenant_rls('shopify_flow_action_runs', 'select, insert');

-- ---------------------------------------------------------------------------
-- 3. Flow triggers: outbox and read cursors
-- ---------------------------------------------------------------------------
create table if not exists shopify_flow_triggers (
  id              uuid primary key default app.uuid_v7(),
  workspace_id    uuid not null references workspaces(id) on delete cascade,
  handle          text not null check (handle in ('nudgely-customer-opted-in', 'nudgely-message-failed', 'nudgely-conversation-handed-to-agent')),
  dedupe_key      text not null check (length(dedupe_key) between 1 and 200),
  contact_id      uuid,
  payload         jsonb not null check (octet_length(payload::text) < 50000),
  status          text not null default 'pending' check (status in ('pending', 'sent', 'failed')),
  attempts        smallint not null default 0,
  next_attempt_at timestamptz not null default now(),
  last_error      text check (last_error is null or length(last_error) <= 300),
  created_at      timestamptz not null default now(),
  sent_at         timestamptz,
  unique (workspace_id, id),
  unique (workspace_id, dedupe_key),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id)
);
create index if not exists shopify_flow_triggers_due_idx on shopify_flow_triggers (workspace_id, next_attempt_at) where status = 'pending';
select app.apply_tenant_rls('shopify_flow_triggers', 'select, insert, update, delete');

create table if not exists shopify_flow_cursors (
  workspace_id  uuid primary key references workspaces(id) on delete cascade,
  opted_in_at   timestamptz,
  failed_at     timestamptz,
  handoff_at    timestamptz,
  updated_at    timestamptz not null default now()
);
select app.apply_tenant_rls('shopify_flow_cursors', 'select, insert, update');

-- Sources the worker reads (per brand, by time).
create index if not exists consent_events_grant_created_idx on consent_events (workspace_id, created_at)
  where action = 'grant';
create index if not exists messages_whatsapp_failed_idx on messages (workspace_id, failed_at)
  where channel = 'whatsapp' and status = 'failed';

-- Worker: brands with a live Shopify store (the trigger sweep visits each; most minutes it finds
-- nothing new and costs a few index reads).
create or replace function app.shopify_flow_workspaces(p_limit int default 500)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app, pg_temp
as $$
  select distinct s.workspace_id from stores s join workspaces w on w.id = s.workspace_id
   where s.platform = 'shopify' and s.uninstalled_at is null and s.external_shop_id not like 'test:%'
     and s.credential_id is not null and s.status in ('active', 'error') and w.closed_at is null
   limit greatest(1, least(p_limit, 5000))
$$;
alter function app.shopify_flow_workspaces(int) owner to app_definer;
revoke all on function app.shopify_flow_workspaces(int) from public;
grant execute on function app.shopify_flow_workspaces(int) to app_user;

commit;
