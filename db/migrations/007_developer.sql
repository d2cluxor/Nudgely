-- 007_developer.sql — API keys (scoped, hashed), idempotency keys, outbound webhooks + DLQ

begin;

-- Allowed API scopes (single source of truth; the API layer imports the same list).
create or replace function app.api_scopes()
returns text[]
language sql
immutable
as $$
  select array[
    'contacts:read', 'contacts:write', 'consents:read', 'consents:write',
    'orders:read', 'products:read',
    'messages:read', 'messages:send', 'templates:read', 'templates:write',
    'campaigns:read', 'campaigns:write', 'journeys:read', 'journeys:write',
    'segments:read', 'segments:write', 'events:write', 'analytics:read',
    'webhooks:read', 'webhooks:write'
  ]::text[]
$$;

create table if not exists api_keys (
  id             uuid primary key default app.uuid_v7(),
  workspace_id   uuid not null references workspaces(id) on delete cascade,
  name           text not null,
  environment    text not null default 'live' check (environment in ('live', 'test')),
  key_prefix     text not null unique check (key_prefix ~ '^pk_(live|test)_[a-z0-9]{8}$'),
  key_hash       bytea not null check (length(key_hash) = 32),   -- HMAC-SHA256(server pepper, full key)
  scopes         text[] not null check (cardinality(scopes) > 0 and scopes <@ app.api_scopes()),
  created_by     uuid references users(id),
  last_used_at   timestamptz,
  last_used_ip   inet,
  expires_at     timestamptz,
  revoked_at     timestamptz,
  created_at     timestamptz not null default now(),
  unique (workspace_id, id)
);
create index if not exists api_keys_ws_idx on api_keys (workspace_id) where revoked_at is null;

-- API key lookup happens BEFORE the workspace is known, so it runs as a narrow
-- SECURITY DEFINER function owned by app_definer (ownership + grants set in 009):
-- input = prefix + HMAC computed by the API; output = key id, workspace and scopes,
-- only when the hash matches and the key is live. Never returns the hash.
create or replace function app.authenticate_api_key(p_prefix text, p_hash bytea)
returns table (api_key_id uuid, workspace_id uuid, scopes text[], environment text)
language sql
stable
security definer
set search_path = public, app
as $$
  select k.id, k.workspace_id, k.scopes, k.environment
    from api_keys k
   where k.key_prefix = p_prefix
     and k.key_hash = p_hash
     and k.revoked_at is null
     and (k.expires_at is null or k.expires_at > now())
$$;

-- idempotency_keys (NEW): Idempotency-Key header on POST/PATCH API calls + internal send dedupe
create table if not exists idempotency_keys (
  id               uuid primary key default app.uuid_v7(),
  workspace_id     uuid not null references workspaces(id) on delete cascade,
  scope            text not null check (scope in ('api', 'send', 'journey', 'wallet')),
  key              text not null check (length(key) between 8 and 255),
  request_hash     bytea,                      -- sha256 of method+path+body; mismatch -> 422
  state            text not null default 'in_progress' check (state in ('in_progress', 'completed')),
  response_status  int,
  response_body    jsonb,
  resource_type    text,
  resource_id      uuid,
  locked_until     timestamptz,
  created_at       timestamptz not null default now(),
  expires_at       timestamptz not null default now() + interval '24 hours',
  unique (workspace_id, id),
  unique (workspace_id, scope, key)
);
create index if not exists idempotency_keys_expiry_idx on idempotency_keys (expires_at);

create table if not exists webhook_endpoints (
  id                          uuid primary key default app.uuid_v7(),
  workspace_id                uuid not null references workspaces(id) on delete cascade,
  url                         text not null check (url ~ '^https://'),
  description                 text,
  event_types                 text[] not null check (cardinality(event_types) > 0),
  api_version                 text not null default '2027-01-01',
  signing_credential_id       uuid not null,       -- current secret (encrypted in provider_credentials)
  previous_credential_id      uuid,                -- old secret still signed during rotation
  previous_secret_expires_at  timestamptz,
  status                      text not null default 'active'
                                check (status in ('active', 'paused_auto', 'paused_manual', 'disabled')),
  consecutive_failures        int not null default 0,
  failing_since               timestamptz,
  paused_at                   timestamptz,
  paused_reason               text,
  owner_notified_at           timestamptz,
  max_in_flight               int not null default 5 check (max_in_flight between 1 and 50),
  created_by                  uuid references users(id),
  created_at                  timestamptz not null default now(),
  updated_at                  timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, signing_credential_id) references provider_credentials (workspace_id, id),
  foreign key (workspace_id, previous_credential_id) references provider_credentials (workspace_id, id)
    on delete set null (previous_credential_id)
);

create table if not exists webhook_deliveries (
  id                       uuid primary key default app.uuid_v7(),
  workspace_id             uuid not null,
  endpoint_id              uuid not null,
  event_id                 uuid not null,          -- domain_events.id (stable across retries/replays)
  event_type               text not null,
  payload                  jsonb not null,         -- envelope as sent (re-signed per attempt)
  status                   text not null default 'pending'
                             check (status in ('pending', 'in_flight', 'succeeded', 'retrying',
                                               'dead_lettered', 'cancelled')),
  attempt_count            int not null default 0,
  max_attempts             int not null default 12,
  next_attempt_at          timestamptz not null default now(),
  last_attempt_at          timestamptz,
  last_response_status     int,
  last_response_excerpt    text check (last_response_excerpt is null or length(last_response_excerpt) <= 2048),
  last_error               text,
  last_duration_ms         int,
  attempt_log              jsonb not null default '[]',   -- last 20 attempts {at,status,ms,error}
  replay_of_delivery_id    uuid,
  succeeded_at             timestamptz,
  created_at               timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, endpoint_id) references webhook_endpoints (workspace_id, id) on delete cascade,
  foreign key (workspace_id, replay_of_delivery_id) references webhook_deliveries (workspace_id, id)
    on delete set null (replay_of_delivery_id),
  check (attempt_count <= max_attempts)
);
-- exactly one original delivery per endpoint x event (replays are separate rows)
create unique index if not exists webhook_deliveries_once_uq
  on webhook_deliveries (workspace_id, endpoint_id, event_id) where replay_of_delivery_id is null;
create index if not exists webhook_deliveries_due_idx on webhook_deliveries (next_attempt_at)
  where status in ('pending', 'retrying');
create index if not exists webhook_deliveries_ws_idx on webhook_deliveries (workspace_id, endpoint_id, created_at desc);

create table if not exists webhook_dead_letters (
  id                   uuid primary key default app.uuid_v7(),
  workspace_id         uuid not null,
  delivery_id          uuid not null,
  endpoint_id          uuid not null,
  event_id             uuid not null,
  event_type           text not null,
  payload              jsonb not null,
  attempt_count        int not null,
  final_status         int,
  final_error          text,
  dead_lettered_at     timestamptz not null default now(),
  replayed_at          timestamptz,
  replay_delivery_id   uuid,
  replayed_by          uuid references users(id),
  expires_at           timestamptz not null default now() + interval '30 days',
  unique (workspace_id, id),
  unique (workspace_id, delivery_id),
  foreign key (workspace_id, delivery_id) references webhook_deliveries (workspace_id, id) on delete cascade,
  foreign key (workspace_id, endpoint_id) references webhook_endpoints (workspace_id, id) on delete cascade,
  foreign key (workspace_id, replay_delivery_id) references webhook_deliveries (workspace_id, id)
    on delete set null (replay_delivery_id)
);
create index if not exists webhook_dead_letters_ws_idx on webhook_dead_letters (workspace_id, endpoint_id, dead_lettered_at desc)
  where replayed_at is null;

create or replace trigger webhook_endpoints_updated_at before update on webhook_endpoints
  for each row execute function app.set_updated_at();

commit;
