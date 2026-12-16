-- 005_automation.sql — campaigns, journeys (versioned), enrollments, step runs, playbooks (global)

begin;

create table if not exists campaigns (
  id                    uuid primary key default app.uuid_v7(),
  workspace_id          uuid not null references workspaces(id) on delete cascade,
  name                  text not null,
  channel               channel_type not null,
  channel_account_id    uuid not null,
  template_id           uuid,
  segment_id            uuid,
  kind                  text not null default 'one_time' check (kind in ('one_time', 'recurring', 'api_triggered')),
  purpose               consent_purpose not null default 'marketing',
  status                text not null default 'draft'
                          check (status in ('draft', 'scheduled', 'running', 'paused', 'completed', 'cancelled', 'failed')),
  scheduled_at          timestamptz,
  recurrence_rule       text,                 -- RFC 5545 RRULE for recurring
  timezone              text not null default 'Asia/Kolkata',
  send_rate_per_minute  int check (send_rate_per_minute is null or send_rate_per_minute > 0),
  quiet_hours           jsonb,
  variable_bindings     jsonb not null default '{}',
  utm                   jsonb not null default '{}',
  estimated_audience    int,
  estimated_cost        numeric(14,2),
  created_by            uuid references users(id),
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, channel_account_id) references channel_accounts (workspace_id, id),
  foreign key (workspace_id, template_id) references templates (workspace_id, id) on delete set null (template_id),
  foreign key (workspace_id, segment_id) references segments (workspace_id, id) on delete set null (segment_id)
);
create index if not exists campaigns_ws_status_idx on campaigns (workspace_id, status, scheduled_at);

create table if not exists campaign_runs (
  id                uuid primary key default app.uuid_v7(),
  workspace_id      uuid not null,
  campaign_id       uuid not null,
  run_number        int not null,
  status            text not null default 'pending'
                      check (status in ('pending', 'snapshotting', 'sending', 'completed', 'cancelled', 'failed')),
  audience_count    int not null default 0,
  queued_count      int not null default 0,
  sent_count        int not null default 0,
  failed_count      int not null default 0,
  suppressed_count  int not null default 0,
  trigger_run_id    text,                     -- Trigger.dev run id for tracing
  started_at        timestamptz,
  finished_at       timestamptz,
  created_at        timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, campaign_id, run_number),
  foreign key (workspace_id, campaign_id) references campaigns (workspace_id, id) on delete cascade
);

create table if not exists journeys (
  id                  uuid primary key default app.uuid_v7(),
  workspace_id        uuid not null references workspaces(id) on delete cascade,
  name                text not null,
  status              text not null default 'draft' check (status in ('draft', 'active', 'paused', 'archived')),
  trigger_type        text not null,          -- checkout.abandoned, order.created, fulfillment.updated ...
  trigger_filter      jsonb not null default '{}',
  playbook_key        text,                   -- set when cloned from playbooks
  active_version_id   uuid,
  reentry_policy      jsonb not null default '{"mode":"once_per_trigger_ref"}',
  quiet_hours         jsonb,
  created_by          uuid references users(id),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (workspace_id, id)
);
create index if not exists journeys_ws_trigger_idx on journeys (workspace_id, trigger_type) where status = 'active';

create table if not exists journey_versions (
  id            uuid primary key default app.uuid_v7(),
  workspace_id  uuid not null,                -- D8 rule 2: child table carries workspace_id
  journey_id    uuid not null,
  version       int not null check (version > 0),
  definition    jsonb not null,               -- journey/v1 graph: nodes + edges
  checksum      text not null,
  published_at  timestamptz,
  published_by  uuid references users(id),
  created_at    timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, journey_id, version),
  foreign key (workspace_id, journey_id) references journeys (workspace_id, id) on delete cascade
);

do $$ begin
  alter table journeys add constraint journeys_active_version_fk
    foreign key (workspace_id, active_version_id) references journey_versions (workspace_id, id)
    on delete set null (active_version_id) deferrable initially deferred;
exception when duplicate_object then null; end $$;

create table if not exists journey_enrollments (
  id                  uuid primary key default app.uuid_v7(),
  workspace_id        uuid not null,
  journey_id          uuid not null,
  journey_version_id  uuid not null,         -- pinned: running enrollments finish on their version
  contact_id          uuid not null,
  trigger_ref_type    text,                   -- checkout / order / fulfillment / product_view
  trigger_ref_id      uuid,
  dedupe_key          text not null,          -- e.g. 'checkout:<id>' — blocks double enrollment
  status              text not null default 'active'
                        check (status in ('active', 'waiting', 'completed', 'exited', 'failed', 'cancelled')),
  current_node_id     text,
  context             jsonb not null default '{}',
  entered_at          timestamptz not null default now(),
  exited_at           timestamptz,
  exit_reason         text,                   -- goal_met, consent_withdrawn, manual, journey_paused ...
  trigger_run_id      text,
  unique (workspace_id, id),
  unique (workspace_id, journey_id, dedupe_key),
  foreign key (workspace_id, journey_id) references journeys (workspace_id, id) on delete cascade,
  foreign key (workspace_id, journey_version_id) references journey_versions (workspace_id, id),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade
);
create index if not exists journey_enrollments_contact_idx on journey_enrollments (workspace_id, contact_id, status);
create index if not exists journey_enrollments_active_idx on journey_enrollments (workspace_id, journey_id, status)
  where status in ('active', 'waiting');

create table if not exists journey_step_runs (
  id                  uuid primary key default app.uuid_v7(),
  workspace_id        uuid not null,
  enrollment_id       uuid not null,
  node_id             text not null,
  node_type           text not null,
  attempt             int not null default 1,
  status              text not null default 'scheduled'
                        check (status in ('scheduled', 'running', 'waiting', 'succeeded', 'failed', 'skipped')),
  scheduled_for       timestamptz,
  started_at          timestamptz,
  finished_at         timestamptz,
  message_id          uuid,
  message_created_at  timestamptz,
  output              jsonb,
  error               text,
  unique (workspace_id, id),
  unique (workspace_id, enrollment_id, node_id, attempt),
  foreign key (workspace_id, enrollment_id) references journey_enrollments (workspace_id, id) on delete cascade,
  foreign key (workspace_id, message_id, message_created_at) references messages (workspace_id, id, created_at)
    on delete set null (message_id, message_created_at)
);
create index if not exists journey_step_runs_enr_idx on journey_step_runs (workspace_id, enrollment_id);

-- playbooks: GLOBAL catalogue of prebuilt journey definitions (seeded). Not tenant data.
create table if not exists playbooks (
  key                  text primary key check (key ~ '^[a-z0-9_]+$'),
  name                 text not null,
  description          text not null,
  category             text not null,      -- cart_recovery, cod, lifecycle, transactional
  phase                text not null default 'P1',
  trigger_type         text not null,
  default_definition   jsonb not null,
  required_templates   jsonb not null default '[]',
  version              int not null default 1,
  is_active            boolean not null default true,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);

-- messages -> automation FKs (on partitioned parent; cascade to partitions)
do $$ begin
  alter table messages add constraint messages_campaign_fk
    foreign key (workspace_id, campaign_id) references campaigns (workspace_id, id) on delete set null (campaign_id);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table messages add constraint messages_campaign_run_fk
    foreign key (workspace_id, campaign_run_id) references campaign_runs (workspace_id, id) on delete set null (campaign_run_id);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table messages add constraint messages_journey_fk
    foreign key (workspace_id, journey_id) references journeys (workspace_id, id) on delete set null (journey_id);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table messages add constraint messages_enrollment_fk
    foreign key (workspace_id, journey_enrollment_id) references journey_enrollments (workspace_id, id)
    on delete set null (journey_enrollment_id);
exception when duplicate_object then null; end $$;

create or replace trigger campaigns_updated_at before update on campaigns for each row execute function app.set_updated_at();
create or replace trigger journeys_updated_at before update on journeys for each row execute function app.set_updated_at();
create or replace trigger playbooks_updated_at before update on playbooks for each row execute function app.set_updated_at();

commit;
