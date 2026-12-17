-- 025_outbound_webhooks.sql — outbound webhooks (doc 06 §6) run by our own worker:
--   * webhook_endpoints.include_pii (doc 06 §6.2, default off) and last_success_at (health)
--   * domain_events.webhooks_at: when the event was fanned out to the workspace's endpoints
--   * domain events for the public catalogue that had no producer yet:
--       consent.granted / consent.withdrawn      (consent projection trigger)
--       cod_confirmation.state_changed, order.cod_confirmed / order.cod_cancelled /
--       order.cod_unconfirmed                    (cod_confirmations trigger)
--     (inbound.* events are written by inbound processing in the app)
--   * app.workspaces_with_webhook_work(): ids only, for the worker's minute sweep
begin;

alter table webhook_endpoints add column if not exists include_pii boolean not null default false;
alter table webhook_endpoints add column if not exists last_success_at timestamptz;
alter table domain_events add column if not exists webhooks_at timestamptz;
create index if not exists domain_events_webhooks_pending_idx on domain_events (workspace_id, occurred_at)
  where webhooks_at is null;

-- ---------------------------------------------------------------------------
-- Consent projection: also write consent.granted / consent.withdrawn when the state changes.
-- ---------------------------------------------------------------------------
create or replace function app.apply_consent_event()
returns trigger
language plpgsql
security definer
set search_path = public, app
as $$
declare
  prev consent_status;
  applied int;
  payload jsonb;
begin
  select status into prev from consents
   where workspace_id = new.workspace_id and contact_id = new.contact_id
     and channel = new.channel and purpose = new.purpose;

  insert into consents as c (workspace_id, contact_id, channel, purpose, status, notice_version, source,
                             actor_type, actor_id, captured_at, withdrawn_at, last_event_id)
  values (new.workspace_id, new.contact_id, new.channel, new.purpose,
          case when new.action = 'withdraw' then 'withdrawn'::consent_status else 'granted'::consent_status end,
          new.notice_version, new.source, new.actor_type, new.actor_id, new.occurred_at,
          case when new.action = 'withdraw' then new.occurred_at end, new.id)
  on conflict (workspace_id, contact_id, channel, purpose) do update
    set status         = excluded.status,
        notice_version = excluded.notice_version,
        source         = excluded.source,
        actor_type     = excluded.actor_type,
        actor_id       = excluded.actor_id,
        captured_at    = case when excluded.status = 'granted' then excluded.captured_at else c.captured_at end,
        withdrawn_at   = excluded.withdrawn_at,
        last_event_id  = excluded.last_event_id,
        updated_at     = now()
    where c.captured_at <= new.occurred_at and coalesce(c.withdrawn_at, '-infinity') <= new.occurred_at;
  get diagnostics applied = row_count;
  if applied = 0 then
    return new;
  end if;

  payload := jsonb_build_object('channel', new.channel::text, 'purpose', new.purpose::text, 'source', new.source,
                                'notice_version', new.notice_version, 'consent_event_id', new.id,
                                'occurred_at', new.occurred_at);
  if new.action = 'withdraw' and prev is distinct from 'withdrawn' then
    insert into domain_events (workspace_id, event_type, aggregate_type, aggregate_id, contact_id, payload)
    values (new.workspace_id, 'consent.withdrawn', 'contact', new.contact_id, new.contact_id, payload);
  elsif new.action <> 'withdraw' and prev is distinct from 'granted' then
    insert into domain_events (workspace_id, event_type, aggregate_type, aggregate_id, contact_id, payload)
    values (new.workspace_id, 'consent.granted', 'contact', new.contact_id, new.contact_id, payload);
    -- 024: the welcome journey's trigger
    if new.purpose = 'marketing' then
      insert into domain_events (workspace_id, event_type, aggregate_type, aggregate_id, contact_id, payload)
      values (new.workspace_id, 'consent.marketing_granted', 'contact', new.contact_id, new.contact_id,
              jsonb_build_object('channel', new.channel::text, 'source', new.source, 'consent_event_id', new.id));
    end if;
  end if;
  return new;
end
$$;

-- ---------------------------------------------------------------------------
-- COD confirmation state changes -> domain events (journeys, support by hand, timeouts).
-- ---------------------------------------------------------------------------
create or replace function app.emit_cod_confirmation_event()
returns trigger
language plpgsql
security definer
set search_path = public, app
as $$
declare
  payload jsonb;
  outcome text;
begin
  if tg_op = 'UPDATE' and new.state = old.state then
    return new;
  end if;
  payload := jsonb_build_object('state', new.state::text, 'previous_state',
                                case when tg_op = 'UPDATE' then old.state::text end,
                                'actor', new.actor, 'state_changed_at', new.state_changed_at, 'order_id', new.order_id);
  insert into domain_events (workspace_id, event_type, aggregate_type, aggregate_id, contact_id, payload)
  values (new.workspace_id, 'cod_confirmation.state_changed', 'order', new.order_id, new.contact_id, payload);
  outcome := case new.state::text
               when 'confirmed' then 'order.cod_confirmed'
               when 'manually_confirmed' then 'order.cod_confirmed'
               when 'cancel_requested' then 'order.cod_cancelled'
               when 'unconfirmed' then 'order.cod_unconfirmed'
             end;
  if outcome is not null then
    insert into domain_events (workspace_id, event_type, aggregate_type, aggregate_id, contact_id, payload)
    values (new.workspace_id, outcome, 'order', new.order_id, new.contact_id, payload);
  end if;
  return new;
end
$$;

drop trigger if exists cod_confirmations_emit on cod_confirmations;
create trigger cod_confirmations_emit after insert or update of state on cod_confirmations
  for each row execute function app.emit_cod_confirmation_event();

-- ---------------------------------------------------------------------------
-- Workspaces with webhook work: events to fan out to an active endpoint, or deliveries due.
-- ---------------------------------------------------------------------------
drop policy if exists definer_read on webhook_endpoints;
create policy definer_read on webhook_endpoints for select to app_definer using (true);
grant select (id, workspace_id, status, created_at) on webhook_endpoints to app_definer;
grant select (workspace_id, webhooks_at, occurred_at) on domain_events to app_definer;

create or replace function app.workspaces_with_webhook_work(p_limit int default 200)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select w from (
    select distinct e.workspace_id as w from webhook_endpoints e
     where e.status = 'active'
       and exists (select 1 from domain_events d
                    where d.workspace_id = e.workspace_id and d.webhooks_at is null
                      and d.occurred_at >= e.created_at and d.occurred_at > now() - interval '7 days')
    union
    select distinct d.workspace_id from webhook_deliveries d
      join webhook_endpoints e on e.id = d.endpoint_id and e.status = 'active'
     where d.status in ('pending', 'retrying') and d.next_attempt_at <= now()
    union
    -- leases left behind by a crashed worker
    select distinct d.workspace_id from webhook_deliveries d
     where d.status = 'in_flight' and d.last_attempt_at < now() - interval '2 minutes'
  ) x
  limit least(greatest(p_limit, 1), 1000)
$$;
alter function app.workspaces_with_webhook_work(int) owner to app_definer;
revoke all on function app.workspaces_with_webhook_work(int) from public;
grant execute on function app.workspaces_with_webhook_work(int) to app_user;

-- The generic audit trigger (010) logged every row update, including the worker's health
-- counters after each delivery attempt. Audit only settings changes (status included, so an
-- automatic pause or a 410 disable still shows up).
drop trigger if exists audit_changes on webhook_endpoints;
create trigger audit_changes
  after insert or delete or update of url, description, event_types, include_pii, status,
                                       signing_credential_id, previous_credential_id, max_in_flight
  on webhook_endpoints
  for each row execute function app.audit_row_change();

commit;
