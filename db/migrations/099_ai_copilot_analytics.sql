-- 099: AI copilot in the inbox (A1), conversation analytics (A2) and the pre-send campaign score
-- with an AI template check (A4).
--   * ai_settings gains the copilot's and the analytics job's daily limits.
--   * ai_copilot_calls: one row per copilot click (draft, summarise, translate, improve, template
--     check), counted against the brand's daily limit. Token counts only, no message text.
--   * ai_agent_prefs: each agent's own language and whether incoming messages auto-translate.
--   * message_translations: translations of what customers wrote, in an agent's language
--     (erased with the contact).
--   * insight_topics: topics the brand added to the built-in list.
--   * conversation_insight_queue / conversation_labels: conversations waiting to be tagged, and
--     the tags (handled by, topic, sentiment, resolved, unanswered question).
--   * template_prechecks: the AI check of one template version (reused until the text changes).
--   * campaign_prechecks: the latest pre-send score of a campaign, and the score at approval.
begin;

alter table ai_settings
  add column if not exists copilot_enabled boolean not null default true,
  add column if not exists copilot_daily_cap int not null default 300,
  add column if not exists insights_enabled boolean not null default true,
  add column if not exists insights_daily_cap int not null default 300;
do $$ begin
  alter table ai_settings add constraint ai_settings_copilot_cap_chk check (copilot_daily_cap between 1 and 10000);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table ai_settings add constraint ai_settings_insights_cap_chk check (insights_daily_cap between 0 and 5000);
exception when duplicate_object then null; end $$;

create table if not exists ai_copilot_calls (
  id            uuid primary key default app.uuid_v7(),
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  user_id       uuid references users(id) on delete set null,
  contact_id    uuid,
  action        text not null check (action in ('draft', 'summarise', 'translate_in', 'translate_out', 'improve', 'template_check')),
  model         text not null default 'reserved' check (char_length(model) <= 100),
  input_tokens  int not null default 0,
  output_tokens int not null default 0,
  -- null while reserved (the call is in progress); see reserveCopilotCall in packages/db/src/ai-copilot.ts
  ok            boolean,
  created_at    timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id)
);
create index if not exists ai_copilot_calls_ws_time_idx on ai_copilot_calls (workspace_id, created_at desc);
select app.apply_tenant_rls('ai_copilot_calls', 'select, insert, update, delete');

create table if not exists ai_agent_prefs (
  workspace_id   uuid not null references workspaces(id) on delete cascade,
  user_id        uuid not null references users(id) on delete cascade,
  language       text not null default 'en'
                   check (language in ('en', 'hi', 'hinglish', 'ta', 'te', 'mr', 'bn', 'gu', 'kn')),
  auto_translate boolean not null default false,
  updated_at     timestamptz not null default now(),
  primary key (workspace_id, user_id)
);
select app.apply_tenant_rls('ai_agent_prefs', 'select, insert, update, delete');

create table if not exists message_translations (
  workspace_id       uuid not null,
  inbound_message_id uuid not null,
  contact_id         uuid not null,
  language           text not null
                       check (language in ('en', 'hi', 'hinglish', 'ta', 'te', 'mr', 'bn', 'gu', 'kn')),
  body               text not null check (char_length(body) between 1 and 8000),
  model              text not null check (char_length(model) <= 100),
  created_at         timestamptz not null default now(),
  primary key (workspace_id, inbound_message_id, language),
  foreign key (workspace_id, inbound_message_id) references inbound_messages (workspace_id, id) on delete cascade,
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade
);
create index if not exists message_translations_contact_idx on message_translations (workspace_id, contact_id, language);
select app.apply_tenant_rls('message_translations', 'select, insert, update, delete');

create table if not exists insight_topics (
  workspace_id uuid not null references workspaces(id) on delete cascade,
  key          text not null check (key ~ '^[a-z0-9][a-z0-9_]{0,39}$'),
  label        text not null check (char_length(label) between 1 and 40),
  created_by   uuid references users(id) on delete set null,
  created_at   timestamptz not null default now(),
  primary key (workspace_id, key)
);
select app.apply_tenant_rls('insight_topics', 'select, insert, delete');

create table if not exists conversation_insight_queue (
  workspace_id uuid not null,
  contact_id   uuid not null,
  reason       text not null check (reason in ('closed', 'nightly')),
  queued_at    timestamptz not null default now(),
  attempts     int not null default 0,
  primary key (workspace_id, contact_id),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade
);
create index if not exists conversation_insight_queue_time_idx on conversation_insight_queue (queued_at);
select app.apply_tenant_rls('conversation_insight_queue', 'select, insert, update, delete');

create table if not exists conversation_labels (
  id                  uuid primary key default app.uuid_v7(),
  workspace_id        uuid not null,
  contact_id          uuid not null,
  started_at          timestamptz not null,
  ended_at            timestamptz not null,
  handled_by          text not null check (handled_by in ('ai', 'handover', 'agent', 'none')),
  topic               text not null check (char_length(topic) <= 40),
  sentiment           text not null check (sentiment in ('positive', 'neutral', 'negative')),
  resolved            boolean not null,
  handover_reason     text check (handover_reason is null or char_length(handover_reason) <= 200),
  unanswered_question text check (unanswered_question is null or char_length(unanswered_question) <= 200),
  agent_user_id       uuid references users(id) on delete set null,
  customer_turns      int not null default 0,
  ai_turns            int not null default 0,
  agent_turns         int not null default 0,
  first_reply_seconds int,
  model               text not null check (char_length(model) <= 100),
  version             int not null default 1,
  kb_added_at         timestamptz,
  created_at          timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, contact_id, started_at),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade
);
create index if not exists conversation_labels_ws_time_idx on conversation_labels (workspace_id, ended_at desc);
create index if not exists conversation_labels_contact_idx on conversation_labels (workspace_id, contact_id, ended_at desc);
select app.apply_tenant_rls('conversation_labels', 'select, insert, update, delete');

create table if not exists template_prechecks (
  workspace_id        uuid not null,
  template_version_id uuid not null,
  result              jsonb not null,
  model               text not null check (char_length(model) <= 100),
  checked_by          uuid references users(id) on delete set null,
  created_at          timestamptz not null default now(),
  primary key (workspace_id, template_version_id),
  foreign key (workspace_id, template_version_id) references template_versions (workspace_id, id) on delete cascade
);
select app.apply_tenant_rls('template_prechecks', 'select, insert, update, delete');

create table if not exists campaign_prechecks (
  workspace_id    uuid not null,
  campaign_id     uuid not null,
  score           int not null check (score between 0 and 100),
  blocked         boolean not null,
  items           jsonb not null default '[]',
  ai_checked      boolean not null default false,
  computed_at     timestamptz not null default now(),
  approval_score  int check (approval_score is null or approval_score between 0 and 100),
  approval_items  jsonb,
  approval_at     timestamptz,
  approval_by     uuid references users(id) on delete set null,
  primary key (workspace_id, campaign_id),
  foreign key (workspace_id, campaign_id) references campaigns (workspace_id, id) on delete cascade
);
select app.apply_tenant_rls('campaign_prechecks', 'select, insert, update, delete');

-- Worker helpers (definer: the sweeps run before a workspace is chosen).
create or replace function app.workspaces_with_insight_work(p_limit int default 200)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select distinct q.workspace_id from conversation_insight_queue q
   where q.attempts < 3
   limit least(greatest(p_limit, 1), 1000)
$$;
alter function app.workspaces_with_insight_work(int) owner to app_definer;
revoke all on function app.workspaces_with_insight_work(int) from public;
grant execute on function app.workspaces_with_insight_work(int) to app_user;

-- Workspaces with conversation analytics on and customer messages since p_since.
create or replace function app.workspaces_with_recent_chats(p_since timestamptz, p_limit int default 1000)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select w.id from workspaces w
   where w.closed_at is null
     and exists (select 1 from inbound_messages i where i.workspace_id = w.id and i.received_at >= p_since)
     and coalesce((select s.insights_enabled from ai_settings s where s.workspace_id = w.id), true)
   order by w.id
   limit least(greatest(p_limit, 1), 5000)
$$;
alter function app.workspaces_with_recent_chats(timestamptz, int) owner to app_definer;
revoke all on function app.workspaces_with_recent_chats(timestamptz, int) from public;
grant execute on function app.workspaces_with_recent_chats(timestamptz, int) to app_user;

commit;
