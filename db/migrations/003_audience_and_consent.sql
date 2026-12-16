-- 003_audience_and_consent.sql — contacts, identities, consent ledger, suppression, segments, erasure

begin;

do $$ begin
  create type channel_type as enum ('whatsapp', 'email', 'sms', 'rcs', 'instagram', 'web_push', 'voice');
exception when duplicate_object then null; end $$;

-- doc 00 §6.1: exactly three purposes
do $$ begin
  create type consent_purpose as enum ('marketing', 'transactional', 'service');
exception when duplicate_object then null; end $$;

do $$ begin
  create type consent_status as enum ('granted', 'withdrawn');
exception when duplicate_object then null; end $$;

do $$ begin
  create type consent_action as enum ('grant', 'withdraw', 'reconfirm');
exception when duplicate_object then null; end $$;

do $$ begin
  create type identity_type as enum ('phone', 'email', 'shopify_customer_id', 'woo_customer_id',
                                     'external_id', 'instagram_id');
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------------------
create table if not exists contacts (
  id                 uuid primary key default app.uuid_v7(),
  workspace_id       uuid not null references workspaces(id) on delete cascade,
  first_name         text,
  last_name          text,
  phone_e164         text check (phone_e164 is null or phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  email              citext,
  locale             text,
  timezone           text,
  country_code       char(2),
  city               text,
  tags               text[] not null default '{}',
  attributes         jsonb not null default '{}',
  source             text,                      -- shopify, import, api, widget ...
  total_orders       int not null default 0,
  total_spent        numeric(14,2) not null default 0,
  first_order_at     timestamptz,
  last_order_at      timestamptz,
  rfm_recency        smallint check (rfm_recency between 1 and 5),
  rfm_frequency      smallint check (rfm_frequency between 1 and 5),
  rfm_monetary       smallint check (rfm_monetary between 1 and 5),
  rfm_segment        text,
  last_seen_at       timestamptz,
  pseudonymised_at   timestamptz,               -- set by erasure job; PII columns nulled
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  deleted_at         timestamptz,
  unique (workspace_id, id)
);
create unique index if not exists contacts_ws_phone_uq on contacts (workspace_id, phone_e164)
  where phone_e164 is not null and deleted_at is null;
create index if not exists contacts_ws_email_idx on contacts (workspace_id, email) where email is not null;
create index if not exists contacts_ws_created_idx on contacts (workspace_id, created_at desc);
create index if not exists contacts_ws_rfm_idx on contacts (workspace_id, rfm_segment);
create index if not exists contacts_tags_gin on contacts using gin (tags);
create index if not exists contacts_attrs_gin on contacts using gin (attributes jsonb_path_ops);
create index if not exists contacts_name_trgm on contacts
  using gin ((coalesce(first_name, '') || ' ' || coalesce(last_name, '')) gin_trgm_ops);

create table if not exists contact_identities (
  id            uuid primary key default app.uuid_v7(),
  workspace_id  uuid not null,
  contact_id    uuid not null,
  type          identity_type not null,
  value         text,                 -- nulled on erasure
  value_hmac    bytea not null,       -- HMAC-SHA256(workspace key, normalised value)
  store_id      uuid,
  verified_at   timestamptz,
  created_at    timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, type, value_hmac),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade,
  foreign key (workspace_id, store_id) references stores (workspace_id, id) on delete set null (store_id)
);
create index if not exists contact_identities_contact_idx on contact_identities (workspace_id, contact_id);

-- consents: CURRENT state per contact x channel x purpose. Maintained ONLY by the
-- consent_events trigger below (app code never writes consents directly).
create table if not exists consents (
  id               uuid primary key default app.uuid_v7(),
  workspace_id     uuid not null,
  contact_id       uuid not null,
  channel          channel_type not null,
  purpose          consent_purpose not null,
  status           consent_status not null,
  notice_version   text not null,
  source           text not null,      -- checkout_checkbox, optin_widget, keyword_reply, api, import, order_derived, admin
  actor_type       actor_type not null,
  actor_id         uuid,
  captured_at      timestamptz not null,
  withdrawn_at     timestamptz,
  last_event_id    uuid not null,
  updated_at       timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, contact_id, channel, purpose),
  check ((status = 'withdrawn') = (withdrawn_at is not null)),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade
);
create index if not exists consents_lookup_idx on consents (workspace_id, channel, purpose, status);

-- consent_events: append-only history (guards in 010)
create table if not exists consent_events (
  id               uuid primary key default app.uuid_v7(),
  workspace_id     uuid not null,
  contact_id       uuid not null,
  channel          channel_type not null,
  purpose          consent_purpose not null,
  action           consent_action not null,
  notice_version   text not null,
  source           text not null,
  actor_type       actor_type not null,
  actor_id         uuid,
  occurred_at      timestamptz not null default now(),
  evidence         jsonb not null default '{}',   -- ip, user_agent, keyword, message id, checkout id, notice text hash
  created_at       timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade
);
create index if not exists consent_events_contact_idx on consent_events (workspace_id, contact_id, occurred_at desc);

-- Projection trigger: every consent_event upserts the current consents row.
-- Out-of-order events (older occurred_at) do not overwrite a newer state.
-- SECURITY DEFINER so app_user needs only SELECT on consents. The owner is still
-- subject to FORCE RLS, so the row must match app.current_workspace_id().
create or replace function app.apply_consent_event()
returns trigger
language plpgsql
security definer
set search_path = public, app
as $$
begin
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
  return new;
end
$$;

create or replace trigger consent_events_apply after insert on consent_events
  for each row execute function app.apply_consent_event();

create table if not exists suppression_list (
  id              uuid primary key default app.uuid_v7(),
  workspace_id    uuid not null references workspaces(id) on delete cascade,
  channel         channel_type not null,
  address_hmac    bytea not null,            -- HMAC of normalised phone/email; survives erasure
  address         text,                      -- nulled on erasure
  reason          text not null check (reason in ('opt_out_keyword', 'hard_bounce', 'complaint', 'manual',
                                                  'erasure', 'invalid_number', 'provider_block')),
  source          text,
  created_at      timestamptz not null default now(),
  expires_at      timestamptz,
  unique (workspace_id, id),
  unique (workspace_id, channel, address_hmac)
);

do $$ begin
  create type segment_kind as enum ('dynamic', 'static', 'rfm');
exception when duplicate_object then null; end $$;

create table if not exists segments (
  id                uuid primary key default app.uuid_v7(),
  workspace_id      uuid not null references workspaces(id) on delete cascade,
  name              text not null,
  description       text,
  kind              segment_kind not null,
  definition        jsonb not null default '{}',   -- rule tree (AND/OR of predicates)
  member_count      int not null default 0,
  last_computed_at  timestamptz,
  refresh_minutes   int not null default 60 check (refresh_minutes >= 15),
  created_by        uuid references users(id),
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  archived_at       timestamptz,
  unique (workspace_id, id),
  unique (workspace_id, name)
);

create table if not exists segment_members (
  workspace_id  uuid not null,
  segment_id    uuid not null,
  contact_id    uuid not null,
  added_at      timestamptz not null default now(),
  primary key (workspace_id, segment_id, contact_id),
  foreign key (workspace_id, segment_id) references segments (workspace_id, id) on delete cascade,
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade
);
create index if not exists segment_members_contact_idx on segment_members (workspace_id, contact_id);

create table if not exists erasure_requests (
  id                    uuid primary key default app.uuid_v7(),
  workspace_id          uuid not null references workspaces(id) on delete cascade,
  contact_id            uuid,
  subject_hmac          bytea not null,
  origin                text not null check (origin in ('merchant_request', 'contact_request',
                                                       'shopify_customers_redact', 'shopify_shop_redact')),
  external_request_id   text,
  status                text not null default 'received'
                          check (status in ('received', 'verifying', 'in_progress', 'completed', 'rejected')),
  requested_at          timestamptz not null default now(),
  due_at                timestamptz not null,
  completed_at          timestamptz,
  rejection_reason      text,
  steps                 jsonb not null default '[]',   -- per-table progress log
  processed_by          uuid references users(id),
  unique (workspace_id, id),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id)
);
create index if not exists erasure_requests_open_idx on erasure_requests (workspace_id, status, due_at)
  where status <> 'completed';

-- back-fill FKs from commerce tables to contacts
do $$ begin
  alter table orders add constraint orders_contact_fk
    foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table checkouts add constraint checkouts_contact_fk
    foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id);
exception when duplicate_object then null; end $$;

create or replace trigger contacts_updated_at before update on contacts for each row execute function app.set_updated_at();
create or replace trigger segments_updated_at before update on segments for each row execute function app.set_updated_at();

commit;
