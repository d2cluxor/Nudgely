-- 090: Smart retries (F2).
--
-- 1. Automatic resend after Meta's per-person marketing limit (131049, 131066): a WhatsApp
--    campaign message that failed with one of these codes gets ONE retry 24, 48 or 72 hours
--    later. The brand setting (messaging_policies.marketing_limit_retry_hours, default 48 h, 0 =
--    off) is copied to each new WhatsApp campaign (campaigns.auto_retry_hours) by a trigger; the
--    campaign can change it. Campaigns that existed before this migration keep it off (null).
--    The retry is re-checked when it is due: campaign not cancelled, consent, opt-outs, the
--    frequency cap, sending hours, the template still approved and the offer not over
--    (template validity, a limited-time offer's countdown, or campaigns.offer_ends_at).
-- 2. Fallback channels for campaigns: "if WhatsApp fails, send SMS" (an approved DLT template)
--    and/or "send email" (a marketing email). Once per contact and campaign (unique row in
--    campaign_fallbacks), after WhatsApp failed or could not be tried.
-- 3. Retry in the inbox: a team member retries a failed message; a new message is made and the
--    failed one kept.
--
-- message_retries holds one row per retried message (unique on the original message), so a
-- message is never retried twice, whatever the worker does. A retry is claimed ('sending')
-- before the provider call; one left 'sending' (worker restarted mid-call) is closed as failed
-- with outcome_unknown, never sent again.

begin;

-- ---------------------------------------------------------------------------
-- Settings
-- ---------------------------------------------------------------------------
alter table messaging_policies add column if not exists marketing_limit_retry_hours smallint not null default 48;
alter table messaging_policies drop constraint if exists messaging_policies_retry_hours_chk;
alter table messaging_policies add constraint messaging_policies_retry_hours_chk
  check (marketing_limit_retry_hours in (0, 24, 48, 72));

alter table campaigns add column if not exists auto_retry_hours smallint;
alter table campaigns add column if not exists offer_ends_at timestamptz;
alter table campaigns add column if not exists fallback_sms_template_id uuid;
alter table campaigns add column if not exists fallback_email_template_id uuid;
alter table campaigns drop constraint if exists campaigns_auto_retry_chk;
alter table campaigns add constraint campaigns_auto_retry_chk
  check (auto_retry_hours is null or auto_retry_hours in (0, 24, 48, 72));
alter table campaigns drop constraint if exists campaigns_fallback_sms_fk;
alter table campaigns add constraint campaigns_fallback_sms_fk foreign key (workspace_id, fallback_sms_template_id)
  references sms_templates (workspace_id, id) on delete set null (fallback_sms_template_id);
alter table campaigns drop constraint if exists campaigns_fallback_email_fk;
alter table campaigns add constraint campaigns_fallback_email_fk foreign key (workspace_id, fallback_email_template_id)
  references email_templates (workspace_id, id) on delete set null (fallback_email_template_id);

-- New WhatsApp campaigns take the brand's setting (48 hours unless changed).
create or replace function app.campaign_retry_default() returns trigger
language plpgsql set search_path = public, app
as $$
begin
  if new.auto_retry_hours is null and new.channel = 'whatsapp' then
    new.auto_retry_hours := coalesce(
      (select p.marketing_limit_retry_hours from messaging_policies p where p.workspace_id = new.workspace_id), 48);
  end if;
  return new;
end
$$;
drop trigger if exists campaigns_retry_default on campaigns;
create trigger campaigns_retry_default before insert on campaigns
  for each row execute function app.campaign_retry_default();

-- ---------------------------------------------------------------------------
-- Retries (automatic and from the inbox)
-- ---------------------------------------------------------------------------
create table if not exists message_retries (
  id                   uuid primary key default app.uuid_v7(),
  workspace_id         uuid not null references workspaces(id) on delete cascade,
  kind                 text not null check (kind in ('auto_limit', 'inbox')),
  original_message_id  uuid not null,
  original_created_at  timestamptz not null,
  campaign_id          uuid,
  contact_id           uuid,
  status               text not null default 'scheduled'
                         check (status in ('scheduled', 'sending', 'sent', 'failed', 'skipped')),
  due_at               timestamptz not null default now(),
  deadline             timestamptz,
  retry_message_id     uuid,
  retry_created_at     timestamptz,
  skip_reason          text check (skip_reason is null or length(skip_reason) <= 60),
  requested_by         uuid references users(id) on delete set null,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  unique (workspace_id, id),
  -- At most one retry per message, ever.
  unique (workspace_id, original_message_id),
  check ((status = 'skipped') = (skip_reason is not null) or status = 'failed'),
  check ((retry_message_id is null) = (retry_created_at is null)),
  foreign key (workspace_id, original_message_id, original_created_at)
    references messages (workspace_id, id, created_at) on delete cascade,
  foreign key (workspace_id, retry_message_id, retry_created_at)
    references messages (workspace_id, id, created_at) on delete set null (retry_message_id, retry_created_at),
  foreign key (workspace_id, campaign_id) references campaigns (workspace_id, id) on delete set null (campaign_id),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id)
);
create index if not exists message_retries_due_idx on message_retries (workspace_id, due_at) where status in ('scheduled', 'sending');
create index if not exists message_retries_retry_msg_idx on message_retries (workspace_id, retry_message_id) where retry_message_id is not null;
create index if not exists message_retries_campaign_idx on message_retries (workspace_id, campaign_id) where campaign_id is not null;
select app.apply_tenant_rls('message_retries', 'select, insert, update');
drop trigger if exists message_retries_updated_at on message_retries;
create trigger message_retries_updated_at before update on message_retries
  for each row execute function app.set_updated_at();

-- ---------------------------------------------------------------------------
-- Campaign fallbacks (SMS / email after WhatsApp failed or could not be tried)
-- ---------------------------------------------------------------------------
create table if not exists campaign_fallbacks (
  id                  uuid primary key default app.uuid_v7(),
  workspace_id        uuid not null references workspaces(id) on delete cascade,
  campaign_id         uuid not null,
  contact_id          uuid not null,
  source_message_id   uuid,
  source_created_at   timestamptz,
  channel             text check (channel is null or channel in ('sms', 'email')),
  status              text not null default 'pending'
                        check (status in ('pending', 'sending', 'queued', 'sent', 'failed', 'skipped')),
  skip_reason         text check (skip_reason is null or length(skip_reason) <= 60),
  message_id          uuid,
  message_created_at  timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (workspace_id, id),
  -- Once per contact and campaign.
  unique (workspace_id, campaign_id, contact_id),
  check ((status = 'skipped') = (skip_reason is not null) or status = 'failed'),
  check ((message_id is null) = (message_created_at is null)),
  foreign key (workspace_id, campaign_id) references campaigns (workspace_id, id) on delete cascade,
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade,
  foreign key (workspace_id, source_message_id, source_created_at)
    references messages (workspace_id, id, created_at) on delete set null (source_message_id, source_created_at),
  foreign key (workspace_id, message_id, message_created_at)
    references messages (workspace_id, id, created_at) on delete set null (message_id, message_created_at)
);
create index if not exists campaign_fallbacks_open_idx on campaign_fallbacks (workspace_id, created_at) where status in ('pending', 'sending');
create index if not exists campaign_fallbacks_message_idx on campaign_fallbacks (workspace_id, message_id) where message_id is not null;
select app.apply_tenant_rls('campaign_fallbacks', 'select, insert, update');
drop trigger if exists campaign_fallbacks_updated_at on campaign_fallbacks;
create trigger campaign_fallbacks_updated_at before update on campaign_fallbacks
  for each row execute function app.set_updated_at();

-- ---------------------------------------------------------------------------
-- Worker sweep: workspaces with retries due, fallbacks to send, or recent WhatsApp campaigns
-- with automatic resend or a fallback (whose failures may need a retry or a fallback).
-- ---------------------------------------------------------------------------
drop policy if exists definer_read on message_retries;
create policy definer_read on message_retries for select to app_definer using (true);
grant select (workspace_id, status, due_at, updated_at) on message_retries to app_definer;
drop policy if exists definer_read on campaign_fallbacks;
create policy definer_read on campaign_fallbacks for select to app_definer using (true);
grant select (workspace_id, status, updated_at) on campaign_fallbacks to app_definer;
grant select (channel, auto_retry_hours, fallback_sms_template_id, fallback_email_template_id) on campaigns to app_definer;
grant select (started_at) on campaign_runs to app_definer;

create or replace function app.workspaces_with_smart_retry_work(p_limit int default 200)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select distinct w from (
    select r.workspace_id as w from message_retries r
     where (r.status = 'scheduled' and r.due_at <= now())
        or (r.status = 'sending' and r.updated_at < now() - interval '10 minutes')
    union all
    select f.workspace_id from campaign_fallbacks f
     where f.status = 'pending' or (f.status = 'sending' and f.updated_at < now() - interval '10 minutes')
    union all
    select c.workspace_id from campaigns c
     where c.channel = 'whatsapp' and c.status in ('running', 'completed', 'paused')
       and (coalesce(c.auto_retry_hours, 0) > 0 or c.fallback_sms_template_id is not null or c.fallback_email_template_id is not null)
       and exists (select 1 from campaign_runs cr where cr.campaign_id = c.id and cr.started_at > now() - interval '5 days')
  ) x
  join workspaces ws on ws.id = x.w and ws.closed_at is null
  limit least(greatest(p_limit, 1), 1000)
$$;
alter function app.workspaces_with_smart_retry_work(int) owner to app_definer;
revoke all on function app.workspaces_with_smart_retry_work(int) from public;
grant execute on function app.workspaces_with_smart_retry_work(int) to app_user;

commit;
