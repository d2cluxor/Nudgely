-- 082: Campaign approval step (E3) and more public API scopes (E4).
--
-- Campaign approval. A brand can require an owner or admin to approve campaigns before they
-- go out (optionally only above a number of recipients). A marketer's "Send now" or
-- "Schedule" then puts the campaign in 'pending_approval'; approving sends or schedules it as
-- asked, rejecting returns it to draft with the note in status_reason. Every request and
-- decision is in audit_logs. The request remembers who asked (a member, or an API key).
--
-- Public API scopes. campaigns:send (schedule and cancel campaigns) and journeys:publish
-- (turn journeys on and off) are split from the write scopes, so a key can draft without
-- being able to send. app.api_scopes() is the list the api_keys check uses.
begin;

-- Campaign status: add 'pending_approval'.
alter table campaigns drop constraint if exists campaigns_status_check;
alter table campaigns add constraint campaigns_status_check
  check (status in ('draft', 'pending_approval', 'scheduled', 'running', 'paused', 'completed', 'cancelled', 'failed'));

alter table campaigns add column if not exists approval_requested_by uuid references users(id) on delete set null;
alter table campaigns add column if not exists approval_requested_key uuid;
alter table campaigns add column if not exists approval_requested_at timestamptz;
alter table campaigns drop constraint if exists campaigns_approval_key_fk;
alter table campaigns add constraint campaigns_approval_key_fk
  foreign key (workspace_id, approval_requested_key) references api_keys (workspace_id, id) on delete set null (approval_requested_key);
alter table campaigns drop constraint if exists campaigns_approval_chk;
alter table campaigns add constraint campaigns_approval_chk
  check (status <> 'pending_approval' or approval_requested_at is not null);
create index if not exists campaigns_pending_approval_idx on campaigns (workspace_id, approval_requested_at)
  where status = 'pending_approval';

-- Brand setting (Settings → Sending rules, owner/admin only).
alter table workspace_settings add column if not exists campaign_approval_required boolean not null default false;
alter table workspace_settings add column if not exists campaign_approval_min_recipients integer;
alter table workspace_settings drop constraint if exists workspace_settings_campaign_approval_min_check;
alter table workspace_settings add constraint workspace_settings_campaign_approval_min_check
  check (campaign_approval_min_recipients is null or campaign_approval_min_recipients between 1 and 10000000);

-- API scopes (mirrored by API_SCOPES in packages/core/src/api-scopes.ts; checked by a test).
create or replace function app.api_scopes()
returns text[]
language sql
immutable
as $$
  select array[
    'contacts:read', 'contacts:write', 'consents:read', 'consents:write',
    'orders:read', 'products:read',
    'messages:read', 'messages:send', 'templates:read', 'templates:write',
    'campaigns:read', 'campaigns:write', 'campaigns:send', 'journeys:read', 'journeys:write', 'journeys:publish',
    'segments:read', 'segments:write', 'events:write', 'analytics:read',
    'webhooks:read', 'webhooks:write'
  ]::text[]
$$;
grant execute on function app.api_scopes() to app_user, app_admin, app_ingress, app_definer;

commit;
