-- 020_links_attribution_replies.sql — tracked links, click processing, attribution sweeps,
-- inbound reply listing (doc 14 §4–5, doc 07 §4, FR-INB-*).
-- Idempotent: the validation script applies every migration twice.

begin;

-- ---------------------------------------------------------------------------
-- 1. Campaign link destination (filled into a tracked-link button, one short link per message)
-- ---------------------------------------------------------------------------
alter table campaigns add column if not exists link_url text;
alter table campaigns drop constraint if exists campaigns_link_url_check;
alter table campaigns add constraint campaigns_link_url_check
  check (link_url is null or (link_url ~ '^https://[^/\s]+\.[^/\s]+' and length(link_url) <= 2000));

-- How a conversion was matched (doc 14 §5.5). Only two methods exist in P1.
alter table conversions add column if not exists match_method text;
alter table conversions drop constraint if exists conversions_match_method_check;
alter table conversions add constraint conversions_match_method_check
  check (match_method is null or match_method in ('click_token', 'identity_window'));

create index if not exists attribution_touches_ws_campaign_idx
  on attribution_touches (workspace_id, campaign_id, touch_type) where campaign_id is not null;
create index if not exists short_links_ws_message_idx on short_links (workspace_id, message_id);
create index if not exists inbound_messages_ws_time_idx on inbound_messages (workspace_id, received_at desc);

-- ---------------------------------------------------------------------------
-- 2. Raw clicks. The redirect only appends a row (one insert, no tenant context needed);
--    the worker turns non-bot clicks into message_events + attribution_touches.
-- ---------------------------------------------------------------------------
create table if not exists link_clicks (
  id             uuid primary key default app.uuid_v7(),
  workspace_id   uuid not null references workspaces(id) on delete cascade,
  short_link_id  uuid not null,
  occurred_at    timestamptz not null default now(),
  bot_suspected  boolean not null,
  processed_at   timestamptz,
  unique (workspace_id, id),
  foreign key (workspace_id, short_link_id) references short_links (workspace_id, id) on delete cascade
);
create index if not exists link_clicks_pending_idx on link_clicks (workspace_id, occurred_at) where processed_at is null;
select app.apply_tenant_rls('link_clicks', 'select, insert, update, delete');

drop policy if exists definer_ins on link_clicks;
create policy definer_ins on link_clicks for insert to app_definer with check (true);
drop policy if exists definer_read on link_clicks;
create policy definer_read on link_clicks for select to app_definer using (true);
grant insert (workspace_id, short_link_id, bot_suspected) on link_clicks to app_definer;
grant select (workspace_id, processed_at) on link_clicks to app_definer;

-- Follow a short link: returns the destination (null if unknown/expired) and records the raw
-- click. Bots are recorded (so rules can be re-run) but do not bump the visible counters.
create or replace function app.follow_short_link(p_code text, p_bot boolean)
returns text
language plpgsql
volatile
security definer
set search_path = public, app
as $$
declare
  l record;
begin
  if p_code is null or p_code !~ '^[A-Za-z0-9]{10}$' then
    return null;
  end if;
  select s.id, s.workspace_id, s.destination_url into l
    from short_links s
   where s.code = p_code and (s.expires_at is null or s.expires_at > now());
  if not found then
    return null;
  end if;
  insert into link_clicks (workspace_id, short_link_id, bot_suspected) values (l.workspace_id, l.id, p_bot);
  if not p_bot then
    update short_links
       set click_count = click_count + 1,
           first_clicked_at = coalesce(first_clicked_at, now()),
           last_clicked_at = now()
     where id = l.id;
  end if;
  return l.destination_url;
end
$$;

-- Workspaces with clicks waiting to be processed.
create or replace function app.workspaces_with_pending_clicks(p_limit int default 200)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select distinct k.workspace_id from link_clicks k where k.processed_at is null
   limit least(greatest(p_limit, 1), 1000)
$$;

-- ---------------------------------------------------------------------------
-- 3. Orders to (re)attribute: new or changed in the last 2 days, never computed, changed since,
--    or computed in the first 15 minutes (late click events, doc 14 §5.5 timing (b)).
-- ---------------------------------------------------------------------------
drop policy if exists definer_read on conversions;
create policy definer_read on conversions for select to app_definer using (true);
grant select (id, workspace_id, placed_at, updated_at) on orders to app_definer;
grant select (workspace_id, order_id, computed_at) on conversions to app_definer;

create or replace function app.orders_needing_attribution(p_limit int default 500)
returns table (out_workspace_id uuid, out_order_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select o.workspace_id, o.id
    from orders o
    join workspaces w on w.id = o.workspace_id and w.closed_at is null
    left join conversions c on c.workspace_id = o.workspace_id and c.order_id = o.id
   where (o.placed_at > now() - interval '2 days' or o.updated_at > now() - interval '2 days')
     and (c.order_id is null
          or c.computed_at < o.updated_at
          or (c.computed_at < o.placed_at + interval '15 minutes' and now() >= o.placed_at + interval '15 minutes'))
   order by o.placed_at
   limit least(greatest(p_limit, 1), 5000)
$$;

alter function app.follow_short_link(text, boolean) owner to app_definer;
alter function app.workspaces_with_pending_clicks(int) owner to app_definer;
alter function app.orders_needing_attribution(int) owner to app_definer;
revoke all on function app.follow_short_link(text, boolean) from public;
revoke all on function app.workspaces_with_pending_clicks(int) from public;
revoke all on function app.orders_needing_attribution(int) from public;
grant execute on function app.follow_short_link(text, boolean) to app_ingress, app_user;
grant execute on function app.workspaces_with_pending_clicks(int), app.orders_needing_attribution(int) to app_user;

commit;
