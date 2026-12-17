-- 024_marketing_granted_event.sql — "subscribed to marketing" for the welcome journey
-- (doc 03 F-11D rule 1, doc 08 trigger marketing_consent_granted):
--   the consent projection trigger also writes a domain event when a contact's marketing
--   consent on a channel becomes granted (it was unknown or withdrawn before), whatever the
--   source (Shopify signup or checkout box, START keyword, a member, a CSV import). The
--   journey decides which sources it welcomes; CSV imports are left out by default.
begin;

create or replace function app.apply_consent_event()
returns trigger
language plpgsql
security definer
set search_path = public, app
as $$
declare
  was_granted boolean;
  applied int;
begin
  select status = 'granted' into was_granted from consents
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

  if applied > 0 and new.purpose = 'marketing' and new.action <> 'withdraw' and not coalesce(was_granted, false) then
    insert into domain_events (workspace_id, event_type, aggregate_type, aggregate_id, contact_id, payload)
    values (new.workspace_id, 'consent.marketing_granted', 'contact', new.contact_id, new.contact_id,
            jsonb_build_object('channel', new.channel::text, 'source', new.source, 'consent_event_id', new.id));
  end if;
  return new;
end
$$;

commit;
