-- 105: AI voice agent on WhatsApp calls (H2).
--
-- Builds on WhatsApp calling (075). The agent answers customer calls when nobody on the team picks
-- up, outside team hours, or always (the brand's choice), and calls customers for set purposes only
-- (COD confirmation, address check, delivery failed, abandoned cart with call opt-in and marketing
-- consent). Audio runs through a realtime voice pipeline (speech-to-text, Claude, text-to-speech);
-- the database keeps the settings, one row per AI conversation, and the outcome on the call.
--
-- * voice_agent_settings: one row per brand (jsonb, validated in core/voice-agent.ts).
-- * voice_sessions: one row per AI conversation, live or a browser test call (mode 'test', no
--   call row): purpose, language, transcript (digits that look like phone/card numbers removed),
--   state of a pending yes/no question, outcome, summary, billed seconds and the wallet charge.
--   Outbound calls are queued here first (status 'queued') and dialled by the worker.
-- * calls: handled_by ('team' or 'ai'), the AI outcome, summary and transcript on the call record.
-- * Recording is off unless the brand turns it on; Meta then plays its announcement and the agent
--   says "this call is handled by an AI assistant and may be recorded" first.
-- * Worker functions: brands with AI call work now (every few seconds), and brands with the agent
--   on (planning outbound calls every few minutes).

begin;

create table if not exists voice_agent_settings (
  workspace_id  uuid primary key references workspaces(id) on delete cascade,
  settings      jsonb not null check (jsonb_typeof(settings) = 'object'),
  updated_by    uuid references users(id) on delete set null,
  updated_at    timestamptz not null default now()
);
select app.apply_tenant_rls('voice_agent_settings', 'select, insert, update');

create table if not exists voice_sessions (
  id                   uuid primary key default app.uuid_v7(),
  workspace_id         uuid not null references workspaces(id) on delete cascade,
  call_id              uuid,
  contact_id           uuid,
  order_id             uuid,
  checkout_id          uuid,
  direction            text not null check (direction in ('inbound', 'outbound')),
  purpose              text not null check (purpose in ('inbound', 'cod_confirmation', 'address_check', 'delivery_failed', 'abandoned_cart')),
  mode                 text not null default 'live' check (mode in ('live', 'test')),
  status               text not null check (status in ('queued', 'dialing', 'live', 'ended', 'failed', 'skipped', 'cancelled')),
  language             text not null default 'hinglish' check (char_length(language) <= 20),
  pipeline             text not null default 'sandbox' check (char_length(pipeline) <= 40),
  external_session_id  text check (external_session_id is null or char_length(external_session_id) <= 200),
  dedupe_key           text check (dedupe_key is null or char_length(dedupe_key) <= 200),
  scheduled_for        timestamptz not null default now(),
  attempt              int not null default 1 check (attempt between 1 and 5),
  issue                text check (issue is null or char_length(issue) <= 200),
  state                jsonb not null default '{}' check (jsonb_typeof(state) = 'object'),
  transcript           jsonb not null default '[]' check (jsonb_typeof(transcript) = 'array' and jsonb_array_length(transcript) <= 400),
  turns                int not null default 0 check (turns >= 0),
  end_requested        boolean not null default false,
  outcome              text check (outcome is null or outcome in ('confirmed', 'cancelled', 'address_updated', 'reattempt_requested', 'handover',
                                                                   'resolved', 'no_answer', 'declined', 'failed', 'ended_early')),
  outcome_detail       jsonb check (outcome_detail is null or jsonb_typeof(outcome_detail) = 'object'),
  summary              text check (summary is null or char_length(summary) <= 1000),
  handover_reason      text check (handover_reason is null or char_length(handover_reason) <= 200),
  skip_reason          text check (skip_reason is null or char_length(skip_reason) <= 200),
  recording            boolean not null default false,
  answered_at          timestamptz,
  ended_at             timestamptz,
  billed_seconds       int check (billed_seconds is null or billed_seconds >= 0),
  charge_inr           numeric(12,4) check (charge_inr is null or charge_inr >= 0),
  finalized_at         timestamptz,
  model                text check (model is null or char_length(model) <= 100),
  input_tokens         int not null default 0,
  output_tokens        int not null default 0,
  cached_tokens        int not null default 0,
  created_by           uuid references users(id) on delete set null,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, dedupe_key),
  foreign key (workspace_id, call_id) references calls (workspace_id, id) on delete set null (call_id),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id),
  foreign key (workspace_id, order_id) references orders (workspace_id, id) on delete set null (order_id),
  foreign key (workspace_id, checkout_id) references checkouts (workspace_id, id) on delete set null (checkout_id)
);
create index if not exists voice_sessions_ws_time_idx on voice_sessions (workspace_id, created_at desc);
create index if not exists voice_sessions_ws_contact_idx on voice_sessions (workspace_id, contact_id, created_at desc);
create index if not exists voice_sessions_ws_call_idx on voice_sessions (workspace_id, call_id);
create index if not exists voice_sessions_work_idx on voice_sessions (workspace_id, status, scheduled_for)
  where status in ('queued', 'dialing', 'live') or (status in ('ended', 'failed') and finalized_at is null);
select app.apply_tenant_rls('voice_sessions', 'select, insert, update');

alter table calls add column if not exists handled_by text not null default 'team' check (handled_by in ('team', 'ai'));
alter table calls add column if not exists voice_session_id uuid;
alter table calls add column if not exists ai_outcome text check (ai_outcome is null or char_length(ai_outcome) <= 40);
alter table calls add column if not exists ai_summary text check (ai_summary is null or char_length(ai_summary) <= 1000);
alter table calls add column if not exists transcript jsonb check (transcript is null or jsonb_typeof(transcript) = 'array');
do $$ begin
  alter table calls add constraint calls_voice_session_fk foreign key (workspace_id, voice_session_id)
    references voice_sessions (workspace_id, id) on delete set null (voice_session_id);
exception when duplicate_object then null; end $$;

-- Worker sweeps (SECURITY DEFINER, like 075): brands with AI call work right now, and brands with
-- the agent on (to plan outbound calls).
grant select (workspace_id, settings) on voice_agent_settings to app_definer;
grant select (workspace_id, status, scheduled_for, finalized_at, end_requested, mode) on voice_sessions to app_definer;
grant select (workspace_id, status, direction, agent_id) on calls to app_definer;
-- RLS is forced on these tables, so the definer needs its own read policies (as in 052/059).
-- calls had none, which also left 075's app.workspaces_with_live_calls() seeing no rows.
drop policy if exists definer_read on voice_agent_settings;
create policy definer_read on voice_agent_settings for select to app_definer using (true);
drop policy if exists definer_read on voice_sessions;
create policy definer_read on voice_sessions for select to app_definer
  using (mode = 'live' and (status in ('queued', 'dialing', 'live') or (status in ('ended', 'failed') and finalized_at is null)));
drop policy if exists definer_read on calls;
create policy definer_read on calls for select to app_definer using (status in ('ringing', 'answered'));

create or replace function app.workspaces_with_voice_work(p_limit int default 500)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select s.workspace_id from voice_agent_settings s
   where (s.settings->>'enabled')::boolean is true
     and (exists (select 1 from calls k where k.workspace_id = s.workspace_id and k.direction = 'inbound'
                     and k.status = 'ringing' and k.agent_id is null)
          or exists (select 1 from voice_sessions v where v.workspace_id = s.workspace_id and v.mode = 'live'
                        and ((v.status = 'queued' and v.scheduled_for <= now()) or v.status in ('dialing', 'live')
                             or (v.status in ('ended', 'failed') and v.finalized_at is null))))
  union
  select v.workspace_id from voice_sessions v
   where v.mode = 'live' and v.status in ('dialing', 'live', 'ended', 'failed') and v.finalized_at is null
  limit least(greatest(p_limit, 1), 5000)
$$;
alter function app.workspaces_with_voice_work(int) owner to app_definer;
revoke all on function app.workspaces_with_voice_work(int) from public;
grant execute on function app.workspaces_with_voice_work(int) to app_user;

create or replace function app.workspaces_with_voice_agent(p_limit int default 500)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select s.workspace_id from voice_agent_settings s
   where (s.settings->>'enabled')::boolean is true
   order by s.workspace_id
   limit least(greatest(p_limit, 1), 5000)
$$;
alter function app.workspaces_with_voice_agent(int) owner to app_definer;
revoke all on function app.workspaces_with_voice_agent(int) from public;
grant execute on function app.workspaces_with_voice_agent(int) to app_user;

commit;
