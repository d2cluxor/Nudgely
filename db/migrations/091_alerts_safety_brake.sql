-- 091: Health alerts to brand owners and admins, and the campaign safety brake (F3).
--
-- Merchants of rival apps complain most about messages that silently stopped (token expired,
-- number paused, quality drop) with nobody told. Here:
--
-- * health_alert_settings: per brand, which channels alerts go to (in-app always; email, push,
--   WhatsApp to the owner's own number with an approved utility template), kinds that only show
--   in the app, thresholds, and the safety brake thresholds. Changes are in the audit log.
-- * health_check_state: per brand, when the worker last checked and whether a webhook asked for
--   a check now (Meta account / quality / template updates), plus the highest WhatsApp limit
--   tier seen per number (to notice a lowered limit). Not audited (the worker writes it often).
-- * health_alerts: one row per problem. At most one OPEN alert per brand, kind and object (a
--   number, a template, a campaign); it resolves when the condition clears. History stays.
-- * health_alert_deliveries: the email, push and WhatsApp notices for an alert event (opened,
--   daily reminder, resolved). Unique per alert, event, reminder number, channel and person, so
--   nothing is sent twice; each row is sent at most once (a send that is interrupted ends failed).
-- * campaigns.brake: set when the safety brake paused the campaign (reason, numbers, time). A
--   trigger refuses the ordinary "resume" for such a campaign: only the brake resume (owners and
--   admins, after confirming) can restart it, and it records who resumed it and when;
--   campaigns.brake_resumed_at makes the brake count only attempts made after the resume.
--
-- The worker finds brands to check through app.health_checks_due (SECURITY DEFINER, app_definer)
-- and does all reading and writing inside the brand (RLS as usual). The platform console reads
-- open alerts across brands through app.ha_console (app_staff), so support can reach out.

begin;

-- Settings ---------------------------------------------------------------------------------------
create table if not exists health_alert_settings (
  workspace_id       uuid primary key references workspaces(id) on delete cascade,
  -- email, push, whatsapp, muted kinds, thresholds, brake (cleaned by the app; unknown keys ignored)
  settings           jsonb not null default '{}' check (jsonb_typeof(settings) = 'object'),
  alert_phone        text check (alert_phone is null or alert_phone ~ '^\+[1-9][0-9]{7,14}$'),
  alert_template_id  uuid,
  updated_by         uuid references users(id),
  updated_at         timestamptz not null default now(),
  foreign key (workspace_id, alert_template_id) references templates (workspace_id, id)
    on delete set null (alert_template_id)
);
select app.apply_tenant_rls('health_alert_settings', 'select, insert, update');
drop trigger if exists audit_changes on health_alert_settings;
create trigger audit_changes after insert or update or delete on health_alert_settings
  for each row execute function app.audit_row_change();

create table if not exists health_check_state (
  workspace_id        uuid primary key references workspaces(id) on delete cascade,
  check_requested_at  timestamptz,
  last_checked_at     timestamptz,
  -- {"<account id>": {"tier": "TIER_1K"}}: the highest messaging tier seen (or accepted).
  watch               jsonb not null default '{}' check (jsonb_typeof(watch) = 'object'),
  last_error          text check (last_error is null or length(last_error) <= 200)
);
select app.apply_tenant_rls('health_check_state', 'select, insert, update');

-- Alerts -----------------------------------------------------------------------------------------
create table if not exists health_alerts (
  id                uuid primary key default app.uuid_v7(),
  workspace_id      uuid not null references workspaces(id) on delete cascade,
  kind              text not null check (kind in ('sending_stopped', 'failure_spike', 'connection_broken',
                      'number_quality', 'number_restricted', 'limit_reduced', 'template_blocked',
                      'webhooks_silent', 'safety_brake')),
  object_key        text not null check (object_key ~ '^[a-z_]+(:[0-9a-f-]{36})?$'),
  severity          text not null check (severity in ('warning', 'danger')),
  status            text not null default 'open' check (status in ('open', 'resolved')),
  details           jsonb not null default '{}' check (jsonb_typeof(details) = 'object'),
  opened_at         timestamptz not null default now(),
  last_seen_at      timestamptz not null default now(),
  last_notified_at  timestamptz not null default now(),
  reminders         int not null default 0 check (reminders >= 0),
  acknowledged_at   timestamptz,
  acknowledged_by   uuid references users(id),
  resolved_at       timestamptz,
  unique (workspace_id, id),
  check ((status = 'resolved') = (resolved_at is not null))
);
create unique index if not exists health_alerts_open_uq on health_alerts (workspace_id, kind, object_key)
  where status = 'open';
create index if not exists health_alerts_ws_idx on health_alerts (workspace_id, opened_at desc);
create index if not exists health_alerts_open_idx on health_alerts (workspace_id) where status = 'open';
select app.apply_tenant_rls('health_alerts', 'select, insert, update');

create table if not exists health_alert_deliveries (
  id            uuid primary key default app.uuid_v7(),
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  alert_id      uuid not null,
  event         text not null check (event in ('opened', 'reminder', 'resolved')),
  seq           int not null default 0 check (seq >= 0),
  channel       text not null check (channel in ('email', 'push', 'whatsapp')),
  user_id       uuid references users(id) on delete cascade,
  status        text not null default 'pending' check (status in ('pending', 'sending', 'sent', 'skipped', 'failed')),
  reason        text check (reason is null or length(reason) <= 120),
  claimed_at    timestamptz,
  sent_at       timestamptz,
  created_at    timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, alert_id) references health_alerts (workspace_id, id) on delete cascade,
  -- WhatsApp goes to the brand's alert phone, not to a person's account.
  check ((channel = 'whatsapp') = (user_id is null))
);
create unique index if not exists health_alert_deliveries_uq on health_alert_deliveries
  (alert_id, event, seq, channel, coalesce(user_id, '00000000-0000-0000-0000-000000000000'::uuid));
create index if not exists health_alert_deliveries_work_idx on health_alert_deliveries (workspace_id, status)
  where status in ('pending', 'sending');
select app.apply_tenant_rls('health_alert_deliveries', 'select, insert, update');

-- Safety brake on campaigns ----------------------------------------------------------------------
alter table campaigns add column if not exists brake jsonb
  check (brake is null or (jsonb_typeof(brake) = 'object' and brake ? 'reason' and brake ? 'trippedAt'));
alter table campaigns add column if not exists brake_resumed_at timestamptz;

-- A campaign the brake paused restarts only through the brake resume, which marks the brake
-- resumed (resumedAt) in the same update. The ordinary resume is refused with a clear message.
create or replace function app.campaign_brake_guard()
returns trigger
language plpgsql
as $$
begin
  if old.status = 'paused' and new.status = 'running' and new.brake is not null
     and not (new.brake ? 'resumedAt') then
    raise exception 'This campaign was paused by the safety brake. An owner or admin must resume it from the campaign page.'
      using errcode = 'P0001', hint = 'brake_resume_required';
  end if;
  return new;
end $$;
drop trigger if exists campaign_brake_guard on campaigns;
create trigger campaign_brake_guard before update of status on campaigns
  for each row execute function app.campaign_brake_guard();

-- The brake reads the latest attempts of a run, and opt-outs since the run started.
create index if not exists messages_run_recent_idx on messages (campaign_run_id, updated_at desc)
  where campaign_run_id is not null and status in ('sent', 'delivered', 'read', 'failed');
create index if not exists consent_events_withdraw_idx on consent_events (workspace_id, occurred_at)
  where action = 'withdraw';

-- Worker: which brands to check ------------------------------------------------------------------
drop policy if exists definer_read on health_check_state;
create policy definer_read on health_check_state for select to app_definer using (true);
grant select (workspace_id, check_requested_at, last_checked_at) on health_check_state to app_definer;
drop policy if exists definer_read on health_alert_deliveries;
create policy definer_read on health_alert_deliveries for select to app_definer using (true);
grant select (workspace_id, status) on health_alert_deliveries to app_definer;

-- Live brands whose check is due: asked for by a webhook, never checked, older than 5 minutes,
-- or with notices waiting to be sent. Asked-for checks first.
create or replace function app.health_checks_due(p_limit int default 200)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select w.id from workspaces w
    left join health_check_state s on s.workspace_id = w.id
   where w.status in ('trialing', 'active', 'past_due')
     and (s.check_requested_at is not null
          or s.last_checked_at is null
          or s.last_checked_at < now() - interval '5 minutes'
          or exists (select 1 from health_alert_deliveries d where d.workspace_id = w.id and d.status = 'pending'))
   order by s.check_requested_at nulls last, s.last_checked_at nulls first, w.id
   limit least(greatest(p_limit, 1), 2000)
$$;
alter function app.health_checks_due(int) owner to app_definer;
revoke all on function app.health_checks_due(int) from public;
grant execute on function app.health_checks_due(int) to app_user;

-- Console (staff): brands with open alerts -------------------------------------------------------
drop policy if exists staff_read on health_alerts;
create policy staff_read on health_alerts for select to app_staff using (true);
grant select on health_alerts to app_staff;
drop policy if exists staff_read on health_check_state;
create policy staff_read on health_check_state for select to app_staff using (true);
grant select on health_check_state to app_staff;

-- Read-only for every staff level (sales see only their own brands). Most serious first.
create or replace function app.ha_console(p_user uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer', 'sales', 'support']);
begin
  return coalesce((
    select jsonb_agg(b order by (b->>'danger')::int desc, (b->>'oldest') asc)
      from (
        select jsonb_build_object(
                 'workspaceId', w.id, 'name', w.name, 'slug', w.slug, 'status', w.status,
                 'owner', (select u.email from workspace_members m join users u on u.id = m.user_id
                            where m.workspace_id = w.id and m.role = 'owner' and m.status = 'active'
                            order by m.created_at limit 1),
                 'danger', count(*) filter (where a.severity = 'danger'),
                 'open', count(*),
                 'oldest', min(a.opened_at),
                 'lastCheckedAt', (select c.last_checked_at from health_check_state c where c.workspace_id = w.id),
                 'alerts', jsonb_agg(jsonb_build_object('id', a.id, 'kind', a.kind, 'severity', a.severity,
                             'openedAt', a.opened_at, 'lastSeenAt', a.last_seen_at, 'reminders', a.reminders,
                             'acknowledged', a.acknowledged_at is not null, 'details', a.details)
                           order by a.severity = 'danger' desc, a.opened_at)) as b
          from health_alerts a join workspaces w on w.id = a.workspace_id
         where a.status = 'open' and w.status <> 'closed' and app.staff_can_see(s, w.id)
         group by w.id, w.name, w.slug, w.status
         limit 500) x), '[]');
end $$;
alter function app.ha_console(uuid) owner to app_staff;
revoke all on function app.ha_console(uuid) from public;
grant execute on function app.ha_console(uuid) to app_user;

commit;
