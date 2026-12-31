-- 104: Promote a winning message (Phase H1). A marketer turns a finished campaign (or its A/B
-- winner) into a paid Meta ad: a Click-to-WhatsApp ad on Facebook/Instagram, or an ad in WhatsApp
-- Status (Meta shows Status ads only together with Instagram Stories). Nothing is spent until an
-- owner or admin approves it in Nudgely and types the most it can spend; the brand's daily cap
-- (all running promotions together) is checked again at launch.
--
-- What it adds
--   ad_accounts            the brand's Meta ad account and Facebook Page, with the token in the
--                          credential vault (its own, or the WhatsApp Embedded Signup token)
--   ad_promotions          one promotion: source campaign, copy, image, budget (INR a day), dates,
--                          targeting, optional custom audience, approval and the Meta ids
--   ad_promotion_stats     spend, impressions, clicks and conversations per day (daily sync)
--   workspace_settings.ads_daily_cap_inr   the brand's cap on the daily budget of all running ads
--   app.ad_promotions_to_sync(limit)       worker: promotions whose numbers are due a refresh
--
-- Conversations started and orders come from ad_clicks (migration 054): a chat that started from
-- the ad carries the ad id. Custom audiences only use contacts with WhatsApp marketing consent,
-- SHA-256 hashed before they leave Nudgely, and are deleted from Meta when the promotion ends.
begin;

alter table workspace_settings add column if not exists ads_daily_cap_inr integer not null default 2000;
alter table workspace_settings drop constraint if exists workspace_settings_ads_daily_cap_check;
alter table workspace_settings add constraint workspace_settings_ads_daily_cap_check
  check (ads_daily_cap_inr between 100 and 500000);

-- ------------------------------------------------------------------------------------------------
-- The brand's Meta ad account (one connected at a time)
-- ------------------------------------------------------------------------------------------------
create table if not exists ad_accounts (
  id                  uuid primary key default app.uuid_v7(),
  workspace_id        uuid not null references workspaces(id) on delete cascade,
  provider            text not null default 'meta' check (provider in ('meta', 'sandbox')),
  -- 'pending': token saved, ad account and Page not chosen yet
  status              text not null default 'pending' check (status in ('pending', 'connected', 'error', 'disconnected')),
  credential_id       uuid,
  -- true when the token is the WhatsApp number's own (Embedded Signup); then it is not revoked here
  credential_shared   boolean not null default false,
  meta_ad_account_id  text check (meta_ad_account_id is null or meta_ad_account_id ~ '^[0-9]{5,30}$'),
  ad_account_name     text check (ad_account_name is null or char_length(ad_account_name) <= 200),
  currency            char(3),
  page_id             text check (page_id is null or page_id ~ '^[0-9]{5,30}$'),
  page_name           text check (page_name is null or char_length(page_name) <= 200),
  last_error          text check (last_error is null or char_length(last_error) <= 300),
  connected_by        uuid references users(id) on delete set null,
  connected_at        timestamptz,
  disconnected_at     timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, credential_id) references provider_credentials (workspace_id, id) on delete set null (credential_id),
  check (status <> 'connected' or (meta_ad_account_id is not null and page_id is not null))
);
create unique index if not exists ad_accounts_one_live_uq on ad_accounts (workspace_id) where status <> 'disconnected';
select app.apply_tenant_rls('ad_accounts', 'select, insert, update');

-- ------------------------------------------------------------------------------------------------
-- Promotions
-- ------------------------------------------------------------------------------------------------
create table if not exists ad_promotions (
  id                   uuid primary key default app.uuid_v7(),
  workspace_id         uuid not null references workspaces(id) on delete cascade,
  ad_account_id        uuid not null,
  source_campaign_id   uuid,
  source_variant       text check (source_variant is null or source_variant in ('a', 'b')),
  -- what the source campaign achieved when the promotion was made (shown to the approver)
  source_stats         jsonb not null default '{}',
  placement            text not null check (placement in ('ctwa', 'status')),
  name                 text not null check (char_length(name) between 1 and 120),
  primary_text         text not null check (char_length(primary_text) between 1 and 2000),
  headline             text check (headline is null or char_length(headline) <= 100),
  welcome_text         text not null check (char_length(welcome_text) between 1 and 300),
  media_file_id        uuid,
  channel_account_id   uuid not null,
  daily_budget_inr     integer not null check (daily_budget_inr between 100 and 500000),
  start_at             timestamptz not null,
  end_at               timestamptz not null,
  targeting            jsonb not null default '{}',
  use_custom_audience  boolean not null default false,
  launch_as            text not null default 'PAUSED' check (launch_as in ('PAUSED', 'ACTIVE')),
  status               text not null default 'draft'
                         check (status in ('draft', 'pending_approval', 'launching', 'live', 'paused', 'completed', 'failed', 'cancelled')),
  -- Meta's own view of the ad (effective_status), e.g. PENDING_REVIEW, ACTIVE, DISAPPROVED
  meta_status          text check (meta_status is null or char_length(meta_status) <= 40),
  meta_feedback        text check (meta_feedback is null or char_length(meta_feedback) <= 500),
  estimate_lower       bigint,
  estimate_upper       bigint,
  estimated_at         timestamptz,
  requested_by         uuid references users(id) on delete set null,
  requested_at         timestamptz,
  approved_by          uuid references users(id) on delete set null,
  approved_at          timestamptz,
  approved_max_inr     integer,
  rejected_note        text check (rejected_note is null or char_length(rejected_note) <= 500),
  meta_campaign_id     text check (meta_campaign_id is null or meta_campaign_id ~ '^[0-9]{5,30}$'),
  meta_adset_id        text check (meta_adset_id is null or meta_adset_id ~ '^[0-9]{5,30}$'),
  meta_image_hash      text check (meta_image_hash is null or char_length(meta_image_hash) <= 100),
  meta_creative_id     text check (meta_creative_id is null or meta_creative_id ~ '^[0-9]{5,30}$'),
  meta_ad_id           text check (meta_ad_id is null or meta_ad_id ~ '^[0-9]{5,30}$'),
  meta_audience_id     text check (meta_audience_id is null or meta_audience_id ~ '^[0-9]{5,30}$'),
  audience_uploaded    integer,
  audience_deleted_at  timestamptz,
  last_error           text check (last_error is null or char_length(last_error) <= 300),
  launched_at          timestamptz,
  last_synced_at       timestamptz,
  created_by           uuid references users(id) on delete set null,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, ad_account_id) references ad_accounts (workspace_id, id) on delete cascade,
  foreign key (workspace_id, source_campaign_id) references campaigns (workspace_id, id) on delete set null (source_campaign_id),
  foreign key (workspace_id, media_file_id) references media_files (workspace_id, id) on delete set null (media_file_id),
  foreign key (workspace_id, channel_account_id) references channel_accounts (workspace_id, id) on delete cascade,
  check (end_at > start_at),
  check (status <> 'pending_approval' or requested_at is not null),
  check (status not in ('launching', 'live', 'paused', 'completed') or (approved_at is not null and approved_max_inr is not null))
);
create index if not exists ad_promotions_list_idx on ad_promotions (workspace_id, created_at desc);
create index if not exists ad_promotions_campaign_idx on ad_promotions (workspace_id, source_campaign_id);
create index if not exists ad_promotions_ad_idx on ad_promotions (workspace_id, meta_ad_id) where meta_ad_id is not null;
create index if not exists ad_promotions_sync_idx on ad_promotions (last_synced_at) where status in ('live', 'paused', 'launching');
select app.apply_tenant_rls('ad_promotions', 'select, insert, update');

create table if not exists ad_promotion_stats (
  workspace_id    uuid not null references workspaces(id) on delete cascade,
  promotion_id    uuid not null,
  day             date not null,
  spend_inr       numeric(14,2) not null default 0,
  impressions     bigint not null default 0,
  reach           bigint not null default 0,
  clicks          bigint not null default 0,
  conversations   bigint not null default 0,
  updated_at      timestamptz not null default now(),
  primary key (workspace_id, promotion_id, day),
  foreign key (workspace_id, promotion_id) references ad_promotions (workspace_id, id) on delete cascade
);
select app.apply_tenant_rls('ad_promotion_stats', 'select, insert, update');

do $$
declare t text;
begin
  foreach t in array array['ad_accounts', 'ad_promotions'] loop
    execute format('drop trigger if exists %I on %I', t || '_updated_at', t);
    execute format('create trigger %I before update on %I for each row execute function app.set_updated_at()', t || '_updated_at', t);
  end loop;
end
$$;

-- Staff viewing a brand (migration 103) may edit a draft, but never connect an ad account, ask for
-- or give approval, or launch spend.
create or replace function app.view_as_ads_guard()
returns trigger
language plpgsql
set search_path = public, app
as $$
begin
  if current_user <> 'app_user' or app.current_user_id() is null then return new; end if;
  if (tg_table_name = 'ad_accounts')
     or (tg_op = 'INSERT' and new.status <> 'draft')
     or (tg_op = 'UPDATE' and new.status is distinct from old.status and new.status not in ('draft', 'paused', 'cancelled')) then
    if exists (select 1 from staff_view_sessions s
                where s.staff_user_id = app.current_user_id() and s.workspace_id = new.workspace_id
                  and s.ended_at is null and s.expires_at > now()) then
      raise exception 'view_as_blocked' using errcode = 'NV002',
        hint = 'Nudgely support cannot connect ad accounts or launch ads while viewing a brand.';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists view_as_ads_guard on ad_accounts;
create trigger view_as_ads_guard before insert or update on ad_accounts
  for each row execute function app.view_as_ads_guard();
drop trigger if exists view_as_ads_guard on ad_promotions;
create trigger view_as_ads_guard before insert or update on ad_promotions
  for each row execute function app.view_as_ads_guard();
grant execute on function app.view_as_ads_guard() to app_user, app_admin, app_ingress, app_staff;

-- ------------------------------------------------------------------------------------------------
-- Worker: promotions to refresh (daily, and every few hours while launching or in Meta's review)
-- ------------------------------------------------------------------------------------------------
drop policy if exists definer_read on ad_promotions;
create policy definer_read on ad_promotions for select to app_definer
  using (status in ('launching', 'live', 'paused') or (status = 'completed' and meta_audience_id is not null and audience_deleted_at is null));
grant select (id, workspace_id, status, meta_status, meta_ad_id, meta_audience_id, audience_deleted_at, end_at, last_synced_at)
  on ad_promotions to app_definer;

create or replace function app.ad_promotions_to_sync(p_limit int)
returns table (workspace_id uuid, promotion_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select p.workspace_id, p.id from ad_promotions p
   where p.meta_ad_id is not null
     and ((p.status = 'completed' and p.meta_audience_id is not null and p.audience_deleted_at is null
           and (p.last_synced_at is null or p.last_synced_at < now() - interval '6 hours'))
      or (p.status in ('launching', 'live', 'paused') and (p.last_synced_at is null
          or p.last_synced_at < now() - interval '20 hours'
          or (p.end_at < now() and p.last_synced_at < p.end_at + interval '1 day')
          or (coalesce(p.meta_status, '') in ('PENDING_REVIEW', 'IN_PROCESS', 'PREAPPROVED', '') and p.last_synced_at < now() - interval '3 hours'))))
   order by p.last_synced_at nulls first
   limit least(greatest(p_limit, 1), 1000)
$$;
alter function app.ad_promotions_to_sync(int) owner to app_definer;
revoke all on function app.ad_promotions_to_sync(int) from public;
grant execute on function app.ad_promotions_to_sync(int) to app_user;

commit;
