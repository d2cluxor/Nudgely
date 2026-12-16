-- 019: broadcast campaigns (doc 03 F-09, FR-CMP-001..008).

-- Drafts before WhatsApp is connected (same reason as 016 for templates): the account is
-- chosen when the campaign is scheduled, and the database insists on it from then on.
alter table campaigns alter column channel_account_id drop not null;
do $$ begin
  alter table campaigns add constraint campaigns_scheduled_needs_account
    check (status = 'draft' or channel_account_id is not null);
exception when duplicate_object then null; end $$;

alter table campaigns add column if not exists quiet_hours_override boolean not null default false;
alter table campaigns add column if not exists override_confirmed_by uuid references users(id);
alter table campaigns add column if not exists confirmed_audience int check (confirmed_audience is null or confirmed_audience >= 0);
alter table campaigns add column if not exists status_reason text check (status_reason is null or length(status_reason) <= 300);
create index if not exists campaigns_ws_updated_idx on campaigns (workspace_id, updated_at desc);

-- Worker discovery, ids only (ADR-004 pattern; see 009 and 018).
drop policy if exists definer_read on campaigns;
create policy definer_read on campaigns for select to app_definer using (true);
drop policy if exists definer_read on campaign_runs;
create policy definer_read on campaign_runs for select to app_definer using (true);
grant select (id, workspace_id, status, scheduled_at) on campaigns to app_definer;
grant select (id, workspace_id, campaign_id, status) on campaign_runs to app_definer;

-- Scheduled campaigns whose time has come.
create or replace function app.due_campaigns(p_limit int default 100)
returns table (out_workspace_id uuid, out_campaign_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select c.workspace_id, c.id from campaigns c join workspaces w on w.id = c.workspace_id
   where c.status = 'scheduled' and c.scheduled_at <= now() and w.closed_at is null
   order by c.scheduled_at
   limit least(greatest(p_limit, 1), 1000)
$$;

-- Runs still sending while their campaign is running (resumed after a worker restart).
create or replace function app.active_campaign_runs(p_limit int default 100)
returns table (out_workspace_id uuid, out_run_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select r.workspace_id, r.id from campaign_runs r
    join campaigns c on c.workspace_id = r.workspace_id and c.id = r.campaign_id
   where r.status = 'sending' and c.status = 'running'
   order by r.id
   limit least(greatest(p_limit, 1), 1000)
$$;

alter function app.due_campaigns(int) owner to app_definer;
alter function app.active_campaign_runs(int) owner to app_definer;
revoke all on function app.due_campaigns(int) from public;
revoke all on function app.active_campaign_runs(int) from public;
grant execute on function app.due_campaigns(int), app.active_campaign_runs(int) to app_user;

-- Per-run progress counts read by campaign pages and the batch sender.
create index if not exists messages_ws_run_status_idx on messages (workspace_id, campaign_run_id, status)
  where campaign_run_id is not null;
