-- 079: Hardening: shared rate limits and a service health summary.
--
-- Shared rate limits. One fixed-window counter per bucket, kept in Postgres so
-- every web, ingress and worker process (and a restart) sees the same count. Buckets are
-- sha256 hashes chosen by the caller (for example "signin:ip:<ip>"), so no raw IP address or
-- email is stored. Only app.rate_limit_hit() touches the table.
begin;

create table if not exists rate_limit_hits (
  bucket        bytea not null check (octet_length(bucket) = 32),
  window_start  timestamptz not null,
  hits          integer not null default 0,
  primary key (bucket, window_start)
);
create index if not exists rate_limit_hits_window_idx on rate_limit_hits (window_start);
alter table rate_limit_hits enable row level security;
alter table rate_limit_hits force row level security;
revoke all on rate_limit_hits from public;
drop policy if exists definer_all on rate_limit_hits;
create policy definer_all on rate_limit_hits for all to app_definer using (true) with check (true);
grant select, insert, update, delete on rate_limit_hits to app_definer;

-- Counts one hit (or p_cost) and says whether it is within p_limit for the current window of
-- p_window_s seconds. Over the limit the hit is still counted, so hammering keeps it closed.
create or replace function app.rate_limit_hit(p_bucket bytea, p_limit int, p_window_s int, p_cost int default 1)
returns table (allowed boolean, remaining int, reset_s int)
language plpgsql security definer set search_path = public, app, pg_temp
as $$
declare
  v_start timestamptz;
  v_hits int;
begin
  if p_bucket is null or octet_length(p_bucket) <> 32 then raise exception 'bucket must be a sha256 hash'; end if;
  if p_limit < 1 or p_window_s < 1 or p_window_s > 86400 or p_cost < 1 or p_cost > 1000 then
    raise exception 'bad rate limit arguments';
  end if;
  v_start := to_timestamp(floor(extract(epoch from now()) / p_window_s) * p_window_s);
  insert into rate_limit_hits (bucket, window_start, hits) values (p_bucket, v_start, p_cost)
  on conflict (bucket, window_start) do update set hits = rate_limit_hits.hits + excluded.hits
  returning hits into v_hits;
  -- Now and then, drop windows older than a day (cheap: indexed range).
  if random() < 0.01 then
    delete from rate_limit_hits where window_start < now() - interval '1 day';
  end if;
  allowed := v_hits <= p_limit;
  remaining := greatest(p_limit - v_hits, 0);
  reset_s := greatest(ceil(extract(epoch from (v_start + make_interval(secs => p_window_s) - now())))::int, 1);
  return next;
end $$;
alter function app.rate_limit_hit(bytea, int, int, int) owner to app_definer;
revoke all on function app.rate_limit_hit(bytea, int, int, int) from public;
grant execute on function app.rate_limit_hit(bytea, int, int, int) to app_user, app_ingress, app_auth;

-- Service health for uptime monitors (GET /api/health/ready on the web app). Counts and ages
-- only: no brand names, phone numbers or message text, so the token-protected detail view is
-- safe to show to a monitoring service. "problems" lists what is wrong in plain words.
create or replace function app.service_health()
returns jsonb
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
declare
  v_tick int; v_inbound int; v_inbound_failed int; v_queued int; v_hooks int; v_ret_age int; v_ret_err boolean;
  v_problems text[] := '{}';
begin
  select extract(epoch from now() - max(claimed_at))::int into v_tick from job_schedule_claims
   where claimed_at > now() - interval '2 days';
  select count(*) into v_inbound from inbound_events
   where status in ('received', 'processing') and received_at > now() - interval '2 days'
     and received_at < now() - interval '10 minutes';
  select count(*) into v_inbound_failed from inbound_events
   where status = 'failed' and received_at > now() - interval '1 hour';
  select count(*) into v_queued from messages
   where status in ('queued', 'sending') and created_at > now() - interval '3 days'
     and created_at < now() - interval '30 minutes' and (scheduled_at is null or scheduled_at < now() - interval '30 minutes');
  select count(*) into v_hooks from webhook_deliveries
   where status in ('failed', 'dead') and created_at > now() - interval '1 hour';
  select extract(epoch from now() - max(started_at))::int, bool_or(error is not null) filter (where started_at = (select max(started_at) from retention_runs))
    into v_ret_age, v_ret_err from retention_runs;

  if v_tick is null or v_tick > 300 then v_problems := v_problems || 'worker has not run a schedule in over 5 minutes'::text; end if;
  if v_inbound > 50 then v_problems := v_problems || format('%s webhooks waiting over 10 minutes', v_inbound)::text; end if;
  if v_inbound_failed > 20 then v_problems := v_problems || format('%s webhooks failed in the last hour', v_inbound_failed)::text; end if;
  if v_queued > 200 then v_problems := v_problems || format('%s messages stuck in the queue over 30 minutes', v_queued)::text; end if;
  if v_ret_err then v_problems := v_problems || 'the last data clean-up failed'::text; end if;
  if v_ret_age is not null and v_ret_age > 2 * 86400 then v_problems := v_problems || 'data clean-up has not run for 2 days'::text; end if;

  return jsonb_build_object(
    'status', case when cardinality(v_problems) = 0 then 'ok' else 'degraded' end,
    'problems', to_jsonb(v_problems),
    'worker_last_tick_s', v_tick,
    'webhooks_waiting', v_inbound,
    'webhooks_failed_1h', v_inbound_failed,
    'messages_stuck', v_queued,
    'outbound_webhooks_failed_1h', v_hooks,
    'retention_last_run_s', v_ret_age);
end $$;
-- app_staff already reads these tables for the console's System health page (041, 078).
alter function app.service_health() owner to app_staff;
revoke all on function app.service_health() from public;
grant execute on function app.service_health() to app_user;

commit;
