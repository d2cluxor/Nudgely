-- 058: Public REST API (BUILD-PLAN B5). api_keys and idempotency_keys exist since 007; this adds
-- per-minute request counters (rate limits per plan, no Redis needed) and key usage, kept apart
-- from api_keys so a request does not write an audit row.
begin;

create table if not exists api_rate_counters (
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  window_start  timestamptz not null,
  hits          int not null default 0 check (hits >= 0),
  primary key (workspace_id, window_start)
);
select app.apply_tenant_rls('api_rate_counters', 'select, insert, update, delete');

create table if not exists api_key_usage (
  workspace_id   uuid not null,
  api_key_id     uuid not null,
  last_used_at   timestamptz not null default now(),
  last_used_ip   inet,
  requests_total bigint not null default 0,
  primary key (workspace_id, api_key_id),
  foreign key (workspace_id, api_key_id) references api_keys (workspace_id, id) on delete cascade
);
select app.apply_tenant_rls('api_key_usage', 'select, insert, update, delete');

-- Requests per minute for a workspace: its current plan's limits.api_rpm (trial 60).
create or replace function app.workspace_api_rpm(p_ws uuid)
returns int
language sql stable security definer set search_path = public, app
as $$
  select coalesce(
    (select (p.limits->>'api_rpm')::int from subscriptions s join plans p on p.id = s.plan_id
      where s.workspace_id = p_ws and s.status in ('trialing', 'active', 'past_due', 'paused')
      order by s.created_at desc limit 1),
    60)
$$;
alter function app.workspace_api_rpm(uuid) owner to app_staff;
revoke all on function app.workspace_api_rpm(uuid) from public;
grant execute on function app.workspace_api_rpm(uuid) to app_user;

commit;
