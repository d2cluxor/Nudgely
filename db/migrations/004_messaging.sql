-- 004_messaging.sql — channel accounts, encrypted credentials, templates, messages (partitioned),
-- message_events (partitioned), message_charges, inbound_messages.

begin;

do $$ begin
  create type whatsapp_billing_mode as enum ('merchant_direct_meta', 'platform_wallet');
exception when duplicate_object then null; end $$;

do $$ begin
  create type message_status as enum ('queued', 'sending', 'sent', 'delivered', 'read', 'failed',
                                      'cancelled', 'suppressed');
exception when duplicate_object then null; end $$;

do $$ begin
  create type message_event_type as enum ('queued', 'sent', 'delivered', 'read', 'failed', 'clicked',
                                          'opened', 'bounced', 'complained', 'unsubscribed');
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------------------
-- provider_credentials: envelope-encrypted secrets (doc 00 §2). Plaintext never stored.
-- ciphertext = AES-256-GCM(data_key, secret, aad = workspace_id||purpose); data key wrapped by KMS.
-- ---------------------------------------------------------------------------
create table if not exists provider_credentials (
  id                  uuid primary key default app.uuid_v7(),
  workspace_id        uuid not null references workspaces(id) on delete cascade,
  provider            text not null,      -- meta_cloud, shopify, ses, resend, sms_<vendor>, webhook_signing
  purpose             text not null,      -- system_user_token, offline_access_token, api_key, signing_secret
  ciphertext          bytea not null,
  nonce               bytea not null check (length(nonce) = 12),
  auth_tag            bytea not null check (length(auth_tag) = 16),
  wrapped_data_key    bytea not null,
  kms_key_arn         text not null,
  key_version         int not null default 1,
  fingerprint         text,               -- last 4 chars / sha256 prefix for UI display only
  expires_at          timestamptz,
  rotated_at          timestamptz,
  revoked_at          timestamptz,
  created_at          timestamptz not null default now(),
  unique (workspace_id, id)
);

do $$ begin
  alter table stores add constraint stores_credential_fk
    foreign key (workspace_id, credential_id) references provider_credentials (workspace_id, id)
    on delete set null (credential_id);
exception when duplicate_object then null; end $$;

create table if not exists channel_accounts (
  id                     uuid primary key default app.uuid_v7(),
  workspace_id           uuid not null references workspaces(id) on delete cascade,
  channel                channel_type not null,
  provider               text not null,           -- meta_cloud | bsp_<name> | ses | resend | sms_<vendor>
  display_name           text not null,
  status                 text not null default 'pending'
                           check (status in ('pending', 'active', 'restricted', 'disconnected', 'error')),
  credential_id          uuid,
  whatsapp_billing_mode  whatsapp_billing_mode,    -- doc 00 §3; default merchant_direct_meta at launch
  -- WhatsApp
  waba_id                text,
  phone_number_id        text,
  phone_e164             text,
  business_portfolio_id  text,
  quality_rating         text,                     -- GREEN/YELLOW/RED (or NA) as reported by Meta (checked 2 Jan 2027: phone number API reference)
  messaging_limit_tier   text,                     -- e.g. TIER_250, TIER_2K ... (checked 2 Jan 2027: phone_number_quality_update webhook ref)
  throughput_mps         int,                      -- per-number send cap used by the rate limiter
  -- Email
  email_domain           citext,
  from_address           citext,
  domain_verification    jsonb,                    -- SPF/DKIM/DMARC status
  -- SMS (P2)
  sms_sender_header      text,
  dlt_entity_id          text,
  config                 jsonb not null default '{}',
  connected_at           timestamptz,
  last_health_check_at   timestamptz,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  unique (workspace_id, id),
  check (channel <> 'whatsapp' or whatsapp_billing_mode is not null),
  check (channel <> 'whatsapp' or whatsapp_billing_mode <> 'platform_wallet' or provider like 'bsp_%'),
  foreign key (workspace_id, credential_id) references provider_credentials (workspace_id, id)
    on delete set null (credential_id)
);
-- ingress routing: a Meta phone_number_id belongs to exactly one live channel account
create unique index if not exists channel_accounts_phone_number_uq
  on channel_accounts (phone_number_id) where phone_number_id is not null and status <> 'disconnected';
create index if not exists channel_accounts_ws_idx on channel_accounts (workspace_id, channel);

create table if not exists templates (
  id                    uuid primary key default app.uuid_v7(),
  workspace_id          uuid not null,
  channel_account_id    uuid not null,
  channel               channel_type not null,
  name                  text not null check (name ~ '^[a-z0-9_]{1,512}$'),
  language              text not null default 'en',
  category              text not null check (category in ('marketing', 'utility', 'authentication',
                                                          'email_marketing', 'email_transactional', 'sms')),
  status                text not null default 'draft'
                          check (status in ('draft', 'submitted', 'approved', 'rejected', 'paused', 'disabled')),
  current_version_id    uuid,
  external_template_id  text,
  rejection_reason      text,
  quality_score         text,
  playbook_key          text,                      -- set when created from a playbook
  last_synced_at        timestamptz,
  created_by            uuid references users(id),
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, channel_account_id, name, language),
  foreign key (workspace_id, channel_account_id) references channel_accounts (workspace_id, id) on delete cascade
);

create table if not exists template_versions (
  id                   uuid primary key default app.uuid_v7(),
  workspace_id         uuid not null,
  template_id          uuid not null,
  version              int not null check (version > 0),
  components           jsonb not null default '[]',   -- WA header/body/footer/buttons
  variable_bindings    jsonb not null default '{}',   -- {{1}} -> contact.first_name etc.
  email_subject        text,
  email_html           text,
  email_text           text,
  sms_dlt_template_id  text,
  status               text not null default 'draft',
  submitted_at         timestamptz,
  decided_at           timestamptz,
  created_by           uuid references users(id),
  created_at           timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, template_id, version),
  foreign key (workspace_id, template_id) references templates (workspace_id, id) on delete cascade
);

do $$ begin
  alter table templates add constraint templates_current_version_fk
    foreign key (workspace_id, current_version_id) references template_versions (workspace_id, id)
    on delete set null (current_version_id) deferrable initially deferred;
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------------------
-- messages: outbound messages, monthly partitions on created_at.
-- Composite key includes the partition key, so references carry message_created_at.
-- FKs to campaigns/journeys are added in 005.
-- ---------------------------------------------------------------------------
create table if not exists messages (
  id                      uuid not null default app.uuid_v7(),
  workspace_id            uuid not null references workspaces(id) on delete cascade,
  created_at              timestamptz not null default now(),
  channel                 channel_type not null,
  channel_account_id      uuid not null,
  contact_id              uuid,
  to_address              text,                  -- nulled on erasure
  purpose                 consent_purpose not null,
  template_id             uuid,
  template_version_id     uuid,
  campaign_id             uuid,
  campaign_run_id         uuid,
  journey_id              uuid,
  journey_enrollment_id   uuid,
  idempotency_key         text not null,         -- e.g. 'jsr:<step_run_id>' / 'cr:<run>:<contact>'
  status                  message_status not null default 'queued',
  provider_message_id     text,                  -- e.g. Meta wamid / SES message id
  rendered                jsonb,                 -- resolved variables (no secrets)
  pricing_category        text,                  -- marketing / utility / service as charged
  error_code              text,
  error_message           text,
  scheduled_at            timestamptz,
  sent_at                 timestamptz,
  delivered_at            timestamptz,
  read_at                 timestamptz,
  failed_at               timestamptz,
  first_clicked_at        timestamptz,
  updated_at              timestamptz not null default now(),
  primary key (workspace_id, id, created_at),
  foreign key (workspace_id, channel_account_id) references channel_accounts (workspace_id, id),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id),
  foreign key (workspace_id, template_id) references templates (workspace_id, id) on delete set null (template_id),
  foreign key (workspace_id, template_version_id) references template_versions (workspace_id, id)
    on delete set null (template_version_id)
) partition by range (created_at);
create index if not exists messages_provider_id_idx on messages (provider_message_id) where provider_message_id is not null;
create index if not exists messages_ws_contact_idx on messages (workspace_id, contact_id, created_at desc);
create index if not exists messages_ws_campaign_idx on messages (workspace_id, campaign_id, status) where campaign_id is not null;
create index if not exists messages_ws_journey_idx on messages (workspace_id, journey_id, created_at desc) where journey_id is not null;
create index if not exists messages_ws_idem_idx on messages (workspace_id, idempotency_key);

create table if not exists message_events (
  id                   uuid not null default app.uuid_v7(),
  workspace_id         uuid not null references workspaces(id) on delete cascade,
  occurred_at          timestamptz not null,
  message_id           uuid not null,
  message_created_at   timestamptz not null,
  event_type           message_event_type not null,
  provider_status      text,
  error_code           text,
  payload              jsonb not null default '{}',
  inbound_event_id     uuid,
  created_at           timestamptz not null default now(),
  primary key (workspace_id, id, occurred_at),
  foreign key (workspace_id, message_id, message_created_at)
    references messages (workspace_id, id, created_at) on delete cascade
) partition by range (occurred_at);
create index if not exists message_events_msg_idx on message_events (workspace_id, message_id, occurred_at);

do $$ begin perform app.ensure_monthly_partitions('messages',       date '2026-12-01', 4); end $$;
do $$ begin perform app.ensure_monthly_partitions('message_events', date '2026-12-01', 4); end $$;
create table if not exists messages_default       partition of messages default;
create table if not exists message_events_default partition of message_events default;

-- message_charges: one cost line per message per source (estimate -> provider_reported -> reconciled)
-- message_id + message_created_at are a soft reference to messages (see note below).
create table if not exists message_charges (
  id                  uuid primary key default app.uuid_v7(),
  workspace_id        uuid not null,
  message_id          uuid not null,
  message_created_at  timestamptz not null,
  channel             channel_type not null,
  billing_mode        text not null check (billing_mode in ('merchant_direct_meta', 'platform_wallet',
                                                           'platform_included', 'platform_metered')),
  pricing_category    text,
  country_code        char(2) not null default 'IN',
  unit_cost           numeric(12,4) not null check (unit_cost >= 0),
  platform_fee        numeric(12,4) not null default 0 check (platform_fee >= 0),
  amount              numeric(12,4) generated always as (unit_cost + platform_fee) stored,
  currency            char(3) not null default 'INR',
  source              text not null check (source in ('estimate', 'provider_reported', 'reconciled')),
  occurred_at         timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, message_id, source)
  -- Deliberately NO FK to messages: charges are financial records kept ~8 years
  -- [EXT-VERIFY — not in public docs as of 2 Jan 2027: Companies Act s.128(5) text on MCA/India Code
  -- was not reachable], messages partitions are dropped after 13 months. Integrity is checked
  -- at insert by the billing worker and by a nightly orphan check (doc 05 §7, ADR-017).
);
create index if not exists message_charges_ws_time_idx on message_charges (workspace_id, occurred_at desc);

create table if not exists inbound_messages (
  id                    uuid primary key default app.uuid_v7(),
  workspace_id          uuid not null,
  channel_account_id    uuid not null,
  contact_id            uuid,
  from_address          text,                 -- nulled on erasure
  provider_message_id   text not null,
  message_type          text not null,        -- text, button, interactive, image, ...
  body                  text,
  payload               jsonb not null default '{}',
  context_provider_message_id text,           -- the outbound message being replied to
  intent                text not null default 'other'
                          check (intent in ('stop', 'start', 'button_reply', 'quick_reply', 'free_text', 'other')),
  received_at           timestamptz not null,
  inbound_event_id      uuid,
  processed_at          timestamptz,
  created_at            timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, channel_account_id, provider_message_id),
  foreign key (workspace_id, channel_account_id) references channel_accounts (workspace_id, id),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id)
);
create index if not exists inbound_messages_contact_idx on inbound_messages (workspace_id, contact_id, received_at desc);

create or replace trigger channel_accounts_updated_at before update on channel_accounts for each row execute function app.set_updated_at();
create or replace trigger templates_updated_at before update on templates for each row execute function app.set_updated_at();
create or replace trigger messages_updated_at before update on messages for each row execute function app.set_updated_at();

commit;
