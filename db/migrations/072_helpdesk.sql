-- 072: helpdesks — Gorgias and Freshdesk (BUILD-PLAN C5, last part).
--
-- * app_integrations gains 'gorgias' and 'freshdesk'. Their tickets reach us on the same
--   /webhooks/apps/<key> address (a Freshdesk automation or a Gorgias HTTP integration the brand
--   sets up with the JSON body we give them, plus our token in a header). For tickets made from
--   the inbox we also keep the helpdesk subdomain (config) and the API key, encrypted in the
--   credential vault (credential_id).
-- * helpdesk_tickets: tickets we know about, per contact (made from a chat, or seen in a webhook).
-- * New journey triggers: ticket_created and ticket_resolved.

begin;

alter table app_integrations drop constraint if exists app_integrations_app_check;
alter table app_integrations add constraint app_integrations_app_check
  check (app in ('shiprocket', 'gokwik', 'shopflo', 'judgeme', 'gorgias', 'freshdesk'));
alter table app_integration_events drop constraint if exists app_integration_events_app_check;
alter table app_integration_events add constraint app_integration_events_app_check
  check (app in ('shiprocket', 'gokwik', 'shopflo', 'judgeme', 'gorgias', 'freshdesk'));

alter table app_integrations add column if not exists config jsonb not null default '{}'::jsonb
  check (jsonb_typeof(config) = 'object' and pg_column_size(config) < 2048);
alter table app_integrations add column if not exists credential_id uuid;
alter table app_integrations drop constraint if exists app_integrations_credential_fk;
alter table app_integrations add constraint app_integrations_credential_fk
  foreign key (workspace_id, credential_id) references provider_credentials (workspace_id, id) on delete set null (credential_id);

create table if not exists helpdesk_tickets (
  id             uuid primary key default app.uuid_v7(),
  workspace_id   uuid not null references workspaces(id) on delete cascade,
  app            text not null check (app in ('gorgias', 'freshdesk')),
  external_id    text not null check (length(external_id) between 1 and 40),
  contact_id     uuid,
  subject        text check (subject is null or length(subject) <= 200),
  status         text check (status is null or status in ('open', 'pending', 'resolved', 'closed', 'other')),
  url            text check (url is null or (url ~ '^https://' and length(url) <= 500)),
  source         text not null check (source in ('inbox', 'webhook')),
  created_by     uuid references users(id) on delete set null,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  resolved_at    timestamptz,
  unique (workspace_id, id),
  unique (workspace_id, app, external_id),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id)
);
create index if not exists helpdesk_tickets_contact_idx on helpdesk_tickets (workspace_id, contact_id, created_at desc);
select app.apply_tenant_rls('helpdesk_tickets', 'select, insert, update, delete');

create or replace function app.journey_trigger_types()
returns text[] language sql immutable as $$
  select array['checkout_abandoned', 'order_created', 'order_cod_created', 'order_cod_confirmed', 'order_paid', 'order_cancelled',
               'fulfillment_created', 'fulfillment_status_changed', 'customer_created', 'marketing_consent_granted',
               'product_viewed', 'cart_updated', 'segment_entered', 'api_event', 'date_attribute',
               'back_in_stock', 'price_drop', 'birthday',
               'loyalty_points_earned', 'loyalty_points_expiring', 'loyalty_coupon_issued',
               'loyalty_tier_changed', 'loyalty_referral_reward',
               'delivery_failed', 'review_created',
               'ticket_created', 'ticket_resolved']::text[]
$$;

commit;
