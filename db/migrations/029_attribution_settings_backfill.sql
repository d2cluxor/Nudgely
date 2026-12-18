-- 029_attribution_settings_backfill.sql — changing attribution settings recomputes recent orders
-- (doc 14 §6: "each change increments settings_version, writes audit_logs, and triggers a
-- 90-day backfill recompute"). The order queue also returns orders of the last 90 days whose
-- conversion was computed before the workspace's settings last changed; the existing
-- attribution sweep then works through them.
begin;

do $$ begin
  alter table attribution_settings add constraint attribution_settings_max_message_age_check
    check (max_message_age_seconds between 86400 and 1209600);
exception when duplicate_object then null; end $$;

-- The queue function runs as app_definer, which sees only the columns it needs.
grant select (cancelled_at, is_test) on orders to app_definer;
grant select (workspace_id, updated_at) on attribution_settings to app_definer;
drop policy if exists definer_read on attribution_settings;
create policy definer_read on attribution_settings for select to app_definer using (true);

create or replace function app.orders_needing_attribution(p_limit int default 500)
returns table (out_workspace_id uuid, out_order_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select o.workspace_id, o.id
    from orders o
    join workspaces w on w.id = o.workspace_id and w.closed_at is null
    left join conversions c on c.workspace_id = o.workspace_id and c.order_id = o.id
    left join attribution_settings s on s.workspace_id = o.workspace_id
   where ((o.placed_at > now() - interval '2 days' or o.updated_at > now() - interval '2 days')
          and (c.order_id is null
               or c.computed_at < o.updated_at
               or (c.computed_at < o.placed_at + interval '15 minutes' and now() >= o.placed_at + interval '15 minutes')))
      -- cancelled and test orders keep no conversion row, so they would come back forever
      or (o.placed_at > now() - interval '90 days' and s.updated_at is not null
          and o.cancelled_at is null and not o.is_test
          and (c.order_id is null or c.computed_at < s.updated_at))
   order by o.placed_at desc
   limit least(greatest(p_limit, 1), 5000)
$$;
alter function app.orders_needing_attribution(int) owner to app_definer;
revoke all on function app.orders_needing_attribution(int) from public;
grant execute on function app.orders_needing_attribution(int) to app_user;

commit;
