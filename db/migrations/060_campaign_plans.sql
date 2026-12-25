-- 060: B7 campaign plans — A/B tests, recurring schedules and drip follow-ups.
begin;

-- A/B test: version B is a second approved template. A test group (a share of the
-- sendable audience) is split evenly between A and B; after ab_wait_hours the version
-- with the better ab_metric goes to everyone else (a second run). 100 splits everyone.
alter table campaigns add column if not exists variant_template_id uuid;
alter table campaigns add column if not exists ab_test_percent int;
alter table campaigns add column if not exists ab_metric text;
alter table campaigns add column if not exists ab_wait_hours int;
alter table campaigns add column if not exists ab_winner text;
alter table campaigns add column if not exists ab_decided_at timestamptz;
alter table campaigns add column if not exists ab_results jsonb;
-- Recurring: send each person only once over all runs.
alter table campaigns add column if not exists recur_once_per_contact boolean not null default false;
-- Drip: follow-up steps on the first campaign; each step becomes a child campaign when due.
alter table campaigns add column if not exists drip_steps jsonb not null default '[]';
alter table campaigns add column if not exists parent_campaign_id uuid;
alter table campaigns add column if not exists drip_step int;

do $$ begin
  alter table campaigns add constraint campaigns_variant_template_fk
    foreign key (workspace_id, variant_template_id) references templates (workspace_id, id) on delete set null (variant_template_id);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table campaigns add constraint campaigns_parent_fk
    foreign key (workspace_id, parent_campaign_id) references campaigns (workspace_id, id) on delete set null (parent_campaign_id);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table campaigns add constraint campaigns_ab_chk check (
    (ab_test_percent is null or ab_test_percent in (10, 20, 30, 50, 100))
    and (ab_metric is null or ab_metric in ('read', 'clicked', 'ordered'))
    and (ab_wait_hours is null or ab_wait_hours between 1 and 72)
    and (ab_winner is null or ab_winner in ('a', 'b'))
    and (ab_test_percent is null or variant_template_id is null or variant_template_id is distinct from template_id));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table campaigns add constraint campaigns_drip_chk check (
    jsonb_typeof(drip_steps) = 'array' and jsonb_array_length(drip_steps) <= 3
    and (drip_step is null or drip_step between 1 and 3)
    and ((parent_campaign_id is null) = (drip_step is null)));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table campaigns add constraint campaigns_recurring_chk check (kind <> 'recurring' or recurrence_rule is not null);
exception when duplicate_object then null; end $$;
-- One child per drip step.
create unique index if not exists campaigns_drip_step_uidx on campaigns (workspace_id, parent_campaign_id, drip_step)
  where parent_campaign_id is not null;

-- Worker discovery reads only these columns.
grant select (kind, ab_test_percent, ab_winner, ab_wait_hours, drip_steps, parent_campaign_id, drip_step) on campaigns to app_definer;
grant select (run_number, started_at, finished_at) on campaign_runs to app_definer;

-- A/B tests whose test run has finished sending and whose wait is over.
create or replace function app.campaigns_awaiting_ab_winner(p_limit int default 100)
returns table (out_workspace_id uuid, out_campaign_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select c.workspace_id, c.id
    from campaigns c
    join workspaces w on w.id = c.workspace_id
    join campaign_runs r on r.workspace_id = c.workspace_id and r.campaign_id = c.id and r.run_number = 1
   where c.status = 'running' and c.ab_test_percent between 1 and 99 and c.ab_winner is null
     and r.status = 'completed' and r.started_at + make_interval(hours => coalesce(c.ab_wait_hours, 4)) <= now()
     and w.closed_at is null
   order by r.started_at
   limit least(greatest(p_limit, 1), 1000)
$$;

-- Drip steps that are due: the first run started long enough ago and the step has no child yet.
create or replace function app.due_drip_steps(p_limit int default 100)
returns table (out_workspace_id uuid, out_campaign_id uuid, out_step int)
language sql stable security definer set search_path = public, app
as $$
  select c.workspace_id, c.id, s.n::int
    from campaigns c
    join workspaces w on w.id = c.workspace_id
    join campaign_runs r on r.workspace_id = c.workspace_id and r.campaign_id = c.id and r.run_number = 1
    cross join lateral jsonb_array_elements(c.drip_steps) with ordinality as s(step, n)
   where c.status in ('running', 'completed') and jsonb_array_length(c.drip_steps) > 0
     and r.status = 'completed' and w.closed_at is null
     and r.started_at + make_interval(days => (s.step->>'delayDays')::int) <= now()
     and not exists (select 1 from campaigns k where k.workspace_id = c.workspace_id and k.parent_campaign_id = c.id and k.drip_step = s.n)
   order by r.started_at
   limit least(greatest(p_limit, 1), 1000)
$$;

alter function app.campaigns_awaiting_ab_winner(int) owner to app_definer;
alter function app.due_drip_steps(int) owner to app_definer;
revoke all on function app.campaigns_awaiting_ab_winner(int) from public;
revoke all on function app.due_drip_steps(int) from public;
grant execute on function app.campaigns_awaiting_ab_winner(int), app.due_drip_steps(int) to app_user;

commit;
