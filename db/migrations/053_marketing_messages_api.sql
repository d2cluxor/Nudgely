-- 053: Meta's Marketing Messages API (BUILD-PLAN B1). Marketing templates go to
-- /<phone>/marketing_messages; new WhatsApp accounts cannot send marketing on the plain Cloud API
-- from 13 April 2027, and nobody can from 13 October 2027.
begin;

alter table channel_accounts
  add column if not exists marketing_route text not null default 'mm_api'
    check (marketing_route in ('mm_api', 'cloud_api')),
  add column if not exists mm_status text not null default 'unknown'
    check (mm_status in ('unknown', 'not_eligible', 'eligible', 'requested', 'onboarded')),
  add column if not exists mm_checked_at timestamptz,
  add column if not exists mm_requested_at timestamptz;

-- Which Meta endpoint took each template: what we called, corrected by the status webhook
-- (pricing category marketing_lite = Marketing Messages API).
alter table messages
  add column if not exists send_route text check (send_route is null or send_route in ('mm_api', 'cloud_api'));

-- Marketing templates can stop being delivered after a time (12 hours to 30 days); Meta applies
-- it on the Marketing Messages API only.
alter table templates
  add column if not exists message_ttl_seconds int
    check (message_ttl_seconds is null or message_ttl_seconds between 43200 and 2592000);

commit;
