-- 018: background jobs for segments and RFM (doc 04 §7 `segment-compute`, doc 03 F-08, FR-SEG-004).
--
-- Workers run as app_user. To find work across tenants they call SECURITY DEFINER sweeps that
-- return ids only (same pattern as 009's backstops, ADR-004); each task then opens its own
-- withWorkspace() transaction for the workspace id it was given.

-- The sweeps read across tenants as app_definer (no BYPASSRLS), so it gets read-only policies,
-- as 009 does for the other backstops. Nothing else can assume app_definer (nologin, no members).
drop policy if exists definer_read on segments;
create policy definer_read on segments for select to app_definer using (true);
drop policy if exists definer_read on orders;
create policy definer_read on orders for select to app_definer using (true);
grant select (id, workspace_id, kind, archived_at, last_computed_at, refresh_minutes) on segments to app_definer;
grant select (workspace_id) on orders to app_definer;

-- Dynamic segments whose refresh interval has passed.
create or replace function app.due_segments(p_limit int default 200)
returns table (out_workspace_id uuid, out_segment_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select s.workspace_id, s.id from segments s
    join workspaces w on w.id = s.workspace_id
   where s.kind = 'dynamic' and s.archived_at is null and w.closed_at is null
     and (s.last_computed_at is null or s.last_computed_at < now() - make_interval(mins => s.refresh_minutes))
   order by s.last_computed_at nulls first
   limit least(greatest(p_limit, 1), 2000)
$$;

-- Open workspaces that have at least one order, paged by id, for the nightly RFM run.
create or replace function app.workspaces_with_orders(p_after uuid default null, p_limit int default 200)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select w.id from workspaces w
   where w.closed_at is null
     and (p_after is null or w.id > p_after)
     and exists (select 1 from orders o where o.workspace_id = w.id)
   order by w.id
   limit least(greatest(p_limit, 1), 2000)
$$;

-- Scheduled slots claimed by a worker: with several worker instances only the first to claim a
-- (task, slot) runs it, and after downtime the most recent missed slot is still run once.
-- Global (no tenant data); only reachable through app.claim_schedule_slot().
create table if not exists job_schedule_claims (
  task        text not null check (task ~ '^[a-z0-9-]{1,64}$'),
  slot        timestamptz not null,
  claimed_at  timestamptz not null default now(),
  primary key (task, slot)
);
alter table job_schedule_claims enable row level security;
alter table job_schedule_claims force row level security;
drop policy if exists definer_rw on job_schedule_claims;
create policy definer_rw on job_schedule_claims for all to app_definer using (true) with check (true);
grant select, insert, delete on job_schedule_claims to app_definer;

create or replace function app.claim_schedule_slot(p_task text, p_slot timestamptz)
returns boolean
language plpgsql volatile security definer set search_path = public, app
as $$
declare
  n int;
begin
  insert into job_schedule_claims (task, slot) values (p_task, p_slot) on conflict do nothing;
  get diagnostics n = row_count;
  if n = 1 then
    delete from job_schedule_claims where task = p_task and slot < now() - interval '30 days';
  end if;
  return n = 1;
end
$$;

alter function app.claim_schedule_slot(text, timestamptz) owner to app_definer;
revoke all on function app.claim_schedule_slot(text, timestamptz) from public;
grant execute on function app.claim_schedule_slot(text, timestamptz) to app_user;

alter function app.due_segments(int) owner to app_definer;
alter function app.workspaces_with_orders(uuid, int) owner to app_definer;
revoke all on function app.due_segments(int) from public;
revoke all on function app.workspaces_with_orders(uuid, int) from public;
grant execute on function app.due_segments(int), app.workspaces_with_orders(uuid, int) to app_user;

-- One row per RFM run: what the RFM page shows (cohort counts and revenue share, low-confidence
-- notice). Per-contact scores live on contacts.rfm_*; this keeps only aggregates, no PII.
create table if not exists rfm_snapshots (
  id            uuid primary key default app.uuid_v7(),
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  computed_at   timestamptz not null default now(),
  window_days   int not null check (window_days between 30 and 3650),
  customers     int not null check (customers >= 0),          -- contacts with an order in the window
  revenue       numeric(16,2) not null default 0,              -- in the window, cancelled orders excluded
  cohorts       jsonb not null default '{}',                    -- {cohort: {contacts, revenue}}
  duration_ms   int,
  trigger       text not null check (trigger in ('schedule', 'manual')),
  unique (workspace_id, id)
);
create index if not exists rfm_snapshots_ws_idx on rfm_snapshots (workspace_id, computed_at desc);
select app.apply_tenant_rls('rfm_snapshots', 'select, insert, delete');
