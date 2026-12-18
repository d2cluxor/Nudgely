-- 032_erasure_sweep.sql — the worker finds erasure requests ready to run (doc 10 §18.3): Shopify
-- customer redact requests (approved on arrival) and approved requests that did not finish.
-- Also adds 'approved' to the request states (FR-ERA-002: received → approved → completed/rejected;
-- in_progress is the running step) and remembers who asked.
begin;

alter table erasure_requests drop constraint if exists erasure_requests_status_check;
alter table erasure_requests add constraint erasure_requests_status_check
  check (status in ('received', 'verifying', 'approved', 'in_progress', 'completed', 'rejected'));
alter table erasure_requests add column if not exists requested_by uuid references users(id);

drop policy if exists definer_read on erasure_requests;
create policy definer_read on erasure_requests for select to app_definer using (true);
grant select (workspace_id, status, origin) on erasure_requests to app_definer;

create or replace function app.workspaces_with_pending_erasures(p_limit int default 200)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select distinct r.workspace_id from erasure_requests r
   where r.status in ('approved', 'in_progress')
      or (r.status = 'received' and r.origin = 'shopify_customers_redact')
   limit least(greatest(p_limit, 1), 1000)
$$;
alter function app.workspaces_with_pending_erasures(int) owner to app_definer;
revoke all on function app.workspaces_with_pending_erasures(int) from public;
grant execute on function app.workspaces_with_pending_erasures(int) to app_user;

commit;
