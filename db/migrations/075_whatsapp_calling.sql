-- 075: WhatsApp calling in the inbox (BUILD-PLAN C8).
--
-- * Customers call the brand's WhatsApp number; agents answer in the browser (WebRTC straight to
--   Meta; we only relay the SDP offer/answer). Agents call customers who allowed calls (Meta's
--   call permission: 7 days, or always).
-- * calls: one row per call (Meta call id), with the SDP kept only while the call is being set up.
-- * call_permissions: the latest known permission per contact (from replies and Meta's lookup).
-- * channel_accounts.calling_*: the settings pushed to Meta (on/off, call button, hours, callback).
-- * New journey trigger call_missed; push kind 'call' for agents' phones.
-- * No recording in this release.

begin;

alter table channel_accounts add column if not exists calling_status text not null default 'off' check (calling_status in ('off', 'on', 'failed'));
alter table channel_accounts add column if not exists calling_settings jsonb check (calling_settings is null or jsonb_typeof(calling_settings) = 'object');
alter table channel_accounts add column if not exists calling_error text check (calling_error is null or char_length(calling_error) <= 300);
alter table channel_accounts add column if not exists calling_synced_at timestamptz;

create table if not exists calls (
  id                 uuid primary key default app.uuid_v7(),
  workspace_id       uuid not null references workspaces(id) on delete cascade,
  channel_account_id uuid not null,
  contact_id         uuid,
  external_call_id   text not null check (char_length(external_call_id) <= 200),
  direction          text not null check (direction in ('inbound', 'outbound')),
  status             text not null check (status in ('ringing', 'answered', 'completed', 'missed', 'rejected', 'failed', 'cancelled')),
  -- SDP only while setting up; cleared when the call ends.
  offer_sdp          text check (offer_sdp is null or char_length(offer_sdp) <= 16000),
  answer_sdp         text check (answer_sdp is null or char_length(answer_sdp) <= 16000),
  agent_id           uuid references users(id) on delete set null,
  ringing_at         timestamptz not null default now(),
  answered_at        timestamptz,
  ended_at           timestamptz,
  duration_seconds   int check (duration_seconds is null or duration_seconds >= 0),
  cost_inr           numeric(10,4) check (cost_inr is null or cost_inr >= 0),
  end_reason         text check (end_reason is null or char_length(end_reason) <= 200),
  error_code         int,
  cta_payload        text check (cta_payload is null or char_length(cta_payload) <= 512),
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, external_call_id),
  foreign key (workspace_id, channel_account_id) references channel_accounts (workspace_id, id) on delete cascade,
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id)
);
create index if not exists calls_ws_time_idx on calls (workspace_id, ringing_at desc);
create index if not exists calls_ws_contact_idx on calls (workspace_id, contact_id, ringing_at desc);
create index if not exists calls_ws_live_idx on calls (workspace_id, status) where status in ('ringing', 'answered');
select app.apply_tenant_rls('calls', 'select, insert, update');

create table if not exists call_permissions (
  workspace_id  uuid not null,
  contact_id    uuid not null,
  status        text not null check (status in ('no_permission', 'temporary', 'permanent')),
  expires_at    timestamptz,
  source        text not null check (source in ('reply', 'lookup', 'call')),
  updated_at    timestamptz not null default now(),
  primary key (workspace_id, contact_id),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade
);
select app.apply_tenant_rls('call_permissions', 'select, insert, update, delete');

alter table push_events drop constraint if exists push_events_kind_check;
alter table push_events add constraint push_events_kind_check check (kind in ('message', 'assigned', 'call'));

create or replace function app.journey_trigger_types()
returns text[] language sql immutable as $$
  select array['checkout_abandoned', 'order_created', 'order_cod_created', 'order_cod_confirmed', 'order_paid', 'order_cancelled',
               'fulfillment_created', 'fulfillment_status_changed', 'customer_created', 'marketing_consent_granted',
               'product_viewed', 'cart_updated', 'segment_entered', 'api_event', 'date_attribute',
               'back_in_stock', 'price_drop', 'birthday',
               'loyalty_points_earned', 'loyalty_points_expiring', 'loyalty_coupon_issued',
               'loyalty_tier_changed', 'loyalty_referral_reward',
               'delivery_failed', 'review_created',
               'ticket_created', 'ticket_resolved',
               'churn_risk_high', 'order_due',
               'cod_high_risk', 'address_check_needed',
               'call_missed']::text[]
$$;

-- Worker sweep: brands with calls still ringing or live, so unanswered ones become missed even
-- when nobody has the inbox open.
grant select (workspace_id, status) on calls to app_definer;
create or replace function app.workspaces_with_live_calls(p_limit int default 500)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select distinct k.workspace_id from calls k
   where k.status in ('ringing', 'answered')
   limit least(greatest(p_limit, 1), 5000)
$$;
alter function app.workspaces_with_live_calls(int) owner to app_definer;
revoke all on function app.workspaces_with_live_calls(int) from public;
grant execute on function app.workspaces_with_live_calls(int) to app_user;

commit;
