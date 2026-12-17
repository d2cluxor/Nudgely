-- 022_journey_runtime.sql — the journey runner (doc 08 §5–§16) without Trigger.dev:
--   * journey_enrollments.next_run_at: when the worker should look at an enrollment again
--     (a delay ending, a wait timing out, a send deferred by quiet hours)
--   * orders.tags: local order tags written by commerce_action (pushing them to Shopify needs
--     the OAuth app and comes later)
--   * cross-workspace "who has journey work" listing for the worker sweep (ids only)
begin;

alter table journey_enrollments add column if not exists next_run_at timestamptz;
create index if not exists journey_enrollments_due_idx on journey_enrollments (next_run_at)
  where status in ('active', 'waiting') and next_run_at is not null;
create index if not exists journey_wait_tokens_enr_idx on journey_wait_tokens (workspace_id, enrollment_id)
  where completed_at is null;

alter table orders add column if not exists tags text[] not null default '{}';

-- Journeys installed from a playbook keep a short note of what was changed on install
-- (e.g. a step that is not available yet), shown on the journey page.
alter table journeys add column if not exists install_notes text[] not null default '{}';

-- ---------------------------------------------------------------------------
-- Workspaces with journey work: domain events not yet dispatched, or enrollments due.
-- ---------------------------------------------------------------------------
drop policy if exists definer_read on journey_enrollments;
create policy definer_read on journey_enrollments for select to app_definer using (true);
grant select (workspace_id, status, next_run_at) on journey_enrollments to app_definer;
grant select (workspace_id, dispatched_at, occurred_at) on domain_events to app_definer;

create or replace function app.workspaces_with_journey_work(p_limit int default 200)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select w from (
    select distinct d.workspace_id as w from domain_events d
     where d.dispatched_at is null and d.occurred_at > now() - interval '7 days'
    union
    select distinct e.workspace_id from journey_enrollments e
     where e.status in ('active', 'waiting') and e.next_run_at is not null and e.next_run_at <= now()
  ) x
  limit least(greatest(p_limit, 1), 1000)
$$;
alter function app.workspaces_with_journey_work(int) owner to app_definer;
revoke all on function app.workspaces_with_journey_work(int) from public;
grant execute on function app.workspaces_with_journey_work(int) to app_user;

commit;
