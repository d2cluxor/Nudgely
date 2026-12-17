-- 023_auto_replies.sql — confirmation replies after opt-out / opt-in keywords (FR-INB-003,
-- doc 07 §4):
--   * messaging_policies.auto_replies: on/off and the editable texts ({} = defaults)
--   * queued confirmation replies are messages rows with idempotency_key 'auto:<inbound id>';
--     the journey worker sends them, so the "who has journey work" listing includes them
--     (ids only; the definer can read just these four columns of queued auto replies)
begin;

alter table messaging_policies add column if not exists auto_replies jsonb not null default '{}';

create index if not exists messages_auto_reply_queued_idx on messages (workspace_id, created_at)
  where status = 'queued' and idempotency_key like 'auto:%';

drop policy if exists definer_read on messages;
create policy definer_read on messages for select to app_definer
  using (status = 'queued' and idempotency_key like 'auto:%');
grant select (workspace_id, status, idempotency_key, created_at) on messages to app_definer;
-- The planner checks messages' CHECK constraints (partition exclusion), one of which calls this.
grant execute on function app.skip_reasons() to app_definer;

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
    union
    select distinct m.workspace_id from messages m
     where m.status = 'queued' and m.idempotency_key like 'auto:%' and m.created_at > now() - interval '1 day'
  ) x
  limit least(greatest(p_limit, 1), 1000)
$$;
alter function app.workspaces_with_journey_work(int) owner to app_definer;
revoke all on function app.workspaces_with_journey_work(int) from public;
grant execute on function app.workspaces_with_journey_work(int) to app_user;

commit;
