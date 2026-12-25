-- 054: Click-to-WhatsApp ads (BUILD-PLAN B2). A chat that starts from a Meta ad carries a
-- `referral` (ad id, headline, click id `ctwa_clid`). We keep it as an ad click, and when that
-- customer buys or opts in within 7 days we send the event to Meta's Conversions API for
-- business messaging (dataset linked to the WABA), so the brand sees ad revenue and Meta can
-- optimise for buyers. Sending is off until an owner or admin turns it on per number.
begin;

alter table channel_accounts
  add column if not exists ads_conversions_enabled boolean not null default false,
  add column if not exists ads_dataset_id text check (ads_dataset_id is null or ads_dataset_id ~ '^[0-9]{5,30}$'),
  add column if not exists ads_last_error text;

create table if not exists ad_clicks (
  id                  uuid primary key default app.uuid_v7(),
  workspace_id        uuid not null,
  contact_id          uuid,
  channel_account_id  uuid not null,
  inbound_message_id  uuid not null,
  ad_id               text not null check (char_length(ad_id) between 1 and 64),
  source_type         text not null default 'ad' check (char_length(source_type) <= 32),
  source_url          text check (source_url is null or char_length(source_url) <= 500),
  headline            text check (headline is null or char_length(headline) <= 300),
  body                text check (body is null or char_length(body) <= 1000),
  media_type          text check (media_type is null or media_type in ('image', 'video')),
  media_url           text check (media_url is null or char_length(media_url) <= 1000),
  -- Meta's per-click id; personal data (removed on erasure). Missing for WhatsApp Status ads.
  ctwa_clid           text check (ctwa_clid is null or char_length(ctwa_clid) <= 512),
  clicked_at          timestamptz not null,
  created_at          timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, inbound_message_id),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id),
  foreign key (workspace_id, channel_account_id) references channel_accounts (workspace_id, id) on delete cascade,
  foreign key (workspace_id, inbound_message_id) references inbound_messages (workspace_id, id) on delete cascade
);
create index if not exists ad_clicks_contact_idx on ad_clicks (workspace_id, contact_id, clicked_at desc);
create index if not exists ad_clicks_ad_idx on ad_clicks (workspace_id, ad_id, clicked_at desc);
create index if not exists ad_clicks_recent_idx on ad_clicks (clicked_at desc);
select app.apply_tenant_rls('ad_clicks', 'select, insert, update, delete');

-- Events for Meta, one per (event, order or consent). Meta does not de-duplicate, we do.
create table if not exists ad_conversions (
  id                  uuid primary key default app.uuid_v7(),
  workspace_id        uuid not null,
  ad_click_id         uuid not null,
  channel_account_id  uuid not null,
  event_name          text not null check (event_name in ('Purchase', 'LeadSubmitted')),
  source_type         text not null check (source_type in ('order', 'consent')),
  source_id           uuid not null,
  value               numeric(14,2),
  currency            char(3),
  event_time          timestamptz not null,
  status              text not null default 'pending' check (status in ('pending', 'sent', 'failed', 'skipped')),
  attempts            int not null default 0,
  last_error          text check (last_error is null or char_length(last_error) <= 300),
  sent_at             timestamptz,
  created_at          timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, event_name, source_id),
  foreign key (workspace_id, ad_click_id) references ad_clicks (workspace_id, id) on delete cascade,
  foreign key (workspace_id, channel_account_id) references channel_accounts (workspace_id, id) on delete cascade
);
create index if not exists ad_conversions_pending_idx on ad_conversions (workspace_id, channel_account_id) where status = 'pending';
create index if not exists ad_conversions_click_idx on ad_conversions (workspace_id, ad_click_id);
select app.apply_tenant_rls('ad_conversions', 'select, insert, update');

-- Worker: workspaces with recent ad clicks or events still to send on a number that sends them.
drop policy if exists definer_read on ad_clicks;
create policy definer_read on ad_clicks for select to app_definer using (clicked_at > now() - interval '8 days');
grant select (workspace_id, channel_account_id, clicked_at) on ad_clicks to app_definer;
drop policy if exists definer_read on ad_conversions;
create policy definer_read on ad_conversions for select to app_definer using (status = 'pending');
grant select (workspace_id, channel_account_id, status) on ad_conversions to app_definer;
grant select (id, workspace_id, status, ads_conversions_enabled) on channel_accounts to app_definer;

create or replace function app.ad_conversions_due(p_limit int)
returns table (workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select distinct a.workspace_id from channel_accounts a
   where a.ads_conversions_enabled and a.status <> 'disconnected'
     and (exists (select 1 from ad_clicks c where c.channel_account_id = a.id and c.clicked_at > now() - interval '8 days')
          or exists (select 1 from ad_conversions v where v.channel_account_id = a.id and v.status = 'pending'))
   limit least(greatest(p_limit, 1), 1000)
$$;
alter function app.ad_conversions_due(int) owner to app_definer;
revoke all on function app.ad_conversions_due(int) from public;
grant execute on function app.ad_conversions_due(int) to app_user;

commit;
