-- 002_commerce.sql — stores, catalogue, orders, checkouts, fulfilments + event pipeline
-- (inbound_events raw ingress, inbound_event_keys dedupe, domain_events outbox).

begin;

do $$ begin
  create type commerce_platform as enum ('shopify', 'woocommerce');
exception when duplicate_object then null; end $$;

do $$ begin
  create type payment_method_kind as enum ('prepaid', 'cod', 'unknown');
exception when duplicate_object then null; end $$;

do $$ begin
  create type cod_status as enum ('not_applicable', 'pending_confirmation', 'confirmed', 'cancelled',
                                  'converted_to_prepaid', 'unconfirmed_timeout');
exception when duplicate_object then null; end $$;

do $$ begin
  create type inbound_provider as enum ('meta_whatsapp', 'shopify', 'woocommerce', 'ses', 'resend',
                                        'sms_aggregator', 'razorpay', 'shopify_billing', 'storefront_pixel');
exception when duplicate_object then null; end $$;

do $$ begin
  create type inbound_status as enum ('received', 'processing', 'processed', 'failed', 'ignored');
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------------------
create table if not exists stores (
  id                   uuid primary key default app.uuid_v7(),
  workspace_id         uuid not null references workspaces(id) on delete cascade,
  platform             commerce_platform not null,
  external_shop_id     text not null,          -- Shopify shop GID / Woo site id
  shop_domain          citext not null,        -- e.g. brand.myshopify.com
  display_name         text,
  currency             char(3) not null default 'INR',
  timezone             text,
  status               text not null default 'connecting'
                         check (status in ('connecting', 'active', 'error', 'uninstalled')),
  scopes               text[] not null default '{}',
  credential_id        uuid,                   -- FK to provider_credentials added in 004
  installed_at         timestamptz,
  uninstalled_at       timestamptz,
  last_synced_at       timestamptz,
  sync_state           jsonb not null default '{}',   -- backfill cursors per resource
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  unique (workspace_id, id)
);
-- one live connection per shop across ALL workspaces (ingress routing relies on it)
create unique index if not exists stores_live_shop_uq
  on stores (platform, shop_domain) where uninstalled_at is null;
create index if not exists stores_ws_idx on stores (workspace_id);

create table if not exists products (
  id             uuid primary key default app.uuid_v7(),
  workspace_id   uuid not null,
  store_id       uuid not null,
  external_id    text not null,
  title          text not null,
  handle         text,
  product_type   text,
  vendor         text,
  status         text not null default 'active',
  url            text,
  image_url      text,
  tags           text[] not null default '{}',
  price_min      numeric(14,2),
  price_max      numeric(14,2),
  currency       char(3) not null default 'INR',
  raw            jsonb,
  synced_at      timestamptz,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, store_id, external_id),
  foreign key (workspace_id, store_id) references stores (workspace_id, id) on delete cascade
);

-- product_variants (NEW): needed for cart/browse templates (variant image, price, stock)
create table if not exists product_variants (
  id                  uuid primary key default app.uuid_v7(),
  workspace_id        uuid not null,
  product_id          uuid not null,
  external_id         text not null,
  sku                 text,
  title               text,
  price               numeric(14,2),
  compare_at_price    numeric(14,2),
  inventory_quantity  int,
  image_url           text,
  updated_at          timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, product_id, external_id),
  foreign key (workspace_id, product_id) references products (workspace_id, id) on delete cascade
);

create table if not exists orders (
  id                   uuid primary key default app.uuid_v7(),
  workspace_id         uuid not null,
  store_id             uuid not null,
  external_id          text not null,
  order_number         text,
  contact_id           uuid,                       -- FK added in 003
  email                citext,
  phone_e164           text check (phone_e164 is null or phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  currency             char(3) not null default 'INR',
  subtotal             numeric(14,2),
  discount_total       numeric(14,2) not null default 0,
  tax_total            numeric(14,2) not null default 0,
  shipping_total       numeric(14,2) not null default 0,
  total                numeric(14,2) not null,
  payment_method       payment_method_kind not null default 'unknown',
  payment_gateway      text,
  financial_status     text,
  fulfillment_status   text,
  cod_status           cod_status not null default 'not_applicable',
  checkout_external_id text,
  source_name          text,
  landing_site         text,
  referring_site       text,
  utm                  jsonb not null default '{}',
  placed_at            timestamptz not null,
  cancelled_at         timestamptz,
  external_updated_at  timestamptz,            -- last-writer-wins guard for out-of-order webhooks
  raw                  jsonb,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, store_id, external_id),
  foreign key (workspace_id, store_id) references stores (workspace_id, id) on delete cascade
);
create index if not exists orders_ws_placed_idx on orders (workspace_id, placed_at desc);
create index if not exists orders_ws_contact_idx on orders (workspace_id, contact_id, placed_at desc);
create index if not exists orders_ws_cod_idx on orders (workspace_id, cod_status)
  where cod_status in ('pending_confirmation', 'unconfirmed_timeout');

create table if not exists order_items (
  id                uuid primary key default app.uuid_v7(),
  workspace_id      uuid not null,
  order_id          uuid not null,
  product_id        uuid,
  variant_id        uuid,
  external_line_id  text,
  title             text not null,
  sku               text,
  quantity          int not null check (quantity > 0),
  unit_price        numeric(14,2) not null,
  discount_total    numeric(14,2) not null default 0,
  unique (workspace_id, id),
  foreign key (workspace_id, order_id) references orders (workspace_id, id) on delete cascade,
  foreign key (workspace_id, product_id) references products (workspace_id, id) on delete set null (product_id),
  foreign key (workspace_id, variant_id) references product_variants (workspace_id, id) on delete set null (variant_id)
);
create index if not exists order_items_order_idx on order_items (workspace_id, order_id);
create index if not exists order_items_product_idx on order_items (workspace_id, product_id);

create table if not exists checkouts (
  id                   uuid primary key default app.uuid_v7(),
  workspace_id         uuid not null,
  store_id             uuid not null,
  external_id          text not null,
  token                text,
  contact_id           uuid,                    -- FK added in 003
  email                citext,
  phone_e164           text,
  currency             char(3) not null default 'INR',
  total                numeric(14,2),
  line_items           jsonb not null default '[]',
  recovery_url         text,
  status               text not null default 'open'
                         check (status in ('open', 'abandoned', 'recovered', 'completed', 'expired')),
  abandoned_at         timestamptz,
  completed_at         timestamptz,
  completed_order_id   uuid,
  external_updated_at  timestamptz,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, store_id, external_id),
  foreign key (workspace_id, store_id) references stores (workspace_id, id) on delete cascade,
  foreign key (workspace_id, completed_order_id) references orders (workspace_id, id) on delete set null (completed_order_id)
);
create index if not exists checkouts_ws_status_idx on checkouts (workspace_id, status, abandoned_at);
create index if not exists checkouts_ws_contact_idx on checkouts (workspace_id, contact_id);

create table if not exists fulfillments (
  id                     uuid primary key default app.uuid_v7(),
  workspace_id           uuid not null,
  order_id               uuid not null,
  external_id            text not null,
  status                 text not null,
  shipment_status        text,           -- in_transit, out_for_delivery, delivered, failure ...
  tracking_company       text,
  tracking_number        text,
  tracking_url           text,
  estimated_delivery_at  timestamptz,
  delivered_at           timestamptz,
  external_updated_at    timestamptz,
  raw                    jsonb,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, order_id, external_id),
  foreign key (workspace_id, order_id) references orders (workspace_id, id) on delete cascade
);

-- ---------------------------------------------------------------------------
-- Event pipeline
-- ---------------------------------------------------------------------------
-- inbound_events: raw provider webhooks. Monthly partitions on received_at.
-- Written by app_ingress (insert only); read/updated by the normalizer (app_user).
create table if not exists inbound_events (
  id                   uuid not null default app.uuid_v7(),
  workspace_id         uuid not null references workspaces(id) on delete cascade,
  received_at          timestamptz not null default now(),
  provider             inbound_provider not null,
  external_account_id  text not null,         -- shop domain / phone_number_id / SES config set
  topic                text not null,         -- e.g. 'orders/create', 'messages', 'statuses'
  dedupe_key           text not null,         -- provider delivery id or sha256(body)
  signature_valid      boolean not null,
  headers              jsonb not null default '{}',
  payload              jsonb not null,
  status               inbound_status not null default 'received',
  attempts             int not null default 0,
  processed_at         timestamptz,
  last_error           text,
  primary key (workspace_id, id, received_at)   -- PK doubles as the composite unique
) partition by range (received_at);
create index if not exists inbound_events_pending_idx on inbound_events (status, received_at)
  where status in ('received', 'failed');
create index if not exists inbound_events_ws_topic_idx on inbound_events (workspace_id, provider, topic, received_at desc);

-- inbound_event_keys (NEW): cross-partition dedupe of provider deliveries (30-day retention)
create table if not exists inbound_event_keys (
  workspace_id   uuid not null references workspaces(id) on delete cascade,
  provider       inbound_provider not null,
  dedupe_key     text not null,
  event_id       uuid not null,
  first_seen_at  timestamptz not null default now(),
  primary key (workspace_id, provider, dedupe_key)
);
create index if not exists inbound_event_keys_age_idx on inbound_event_keys (first_seen_at);

-- inbound_events_unrouted (NEW, global): webhooks whose account we cannot map to a workspace
-- (e.g. app uninstalled, unknown phone_number_id). 7-day retention. No tenant data access.
create table if not exists inbound_events_unrouted (
  id                   uuid primary key default app.uuid_v7(),
  received_at          timestamptz not null default now(),
  provider             inbound_provider not null,
  external_account_id  text,
  topic                text,
  signature_valid      boolean not null,
  reason               text not null,
  payload              jsonb not null
);

-- domain_events (NEW): transactional outbox of normalised business events
-- (order.created, checkout.abandoned, message.delivered, consent.withdrawn ...).
-- Consumed by journeys, attribution, outbound webhooks. Monthly partitions.
create table if not exists domain_events (
  id               uuid not null default app.uuid_v7(),
  workspace_id     uuid not null references workspaces(id) on delete cascade,
  occurred_at      timestamptz not null default now(),
  event_type       text not null check (event_type ~ '^[a-z_]+\.[a-z_.]+$'),
  aggregate_type   text not null,
  aggregate_id     uuid,
  contact_id       uuid,
  payload          jsonb not null,
  source_event_id  uuid,                 -- inbound_events.id when derived from a webhook
  dispatched_at    timestamptz,          -- set when fan-out to Trigger.dev succeeded
  primary key (workspace_id, id, occurred_at)
) partition by range (occurred_at);
create index if not exists domain_events_undispatched_idx on domain_events (occurred_at)
  where dispatched_at is null;
create index if not exists domain_events_ws_type_idx on domain_events (workspace_id, event_type, occurred_at desc);

-- initial partitions (cron keeps 3 months ahead) + default partition as a safety net
do $$ begin perform app.ensure_monthly_partitions('inbound_events', date '2026-12-01', 4); end $$;
do $$ begin perform app.ensure_monthly_partitions('domain_events',  date '2026-12-01', 4); end $$;
create table if not exists inbound_events_default partition of inbound_events default;
create table if not exists domain_events_default  partition of domain_events  default;

-- updated_at triggers
create or replace trigger stores_updated_at before update on stores for each row execute function app.set_updated_at();
create or replace trigger products_updated_at before update on products for each row execute function app.set_updated_at();
create or replace trigger product_variants_updated_at before update on product_variants for each row execute function app.set_updated_at();
create or replace trigger orders_updated_at before update on orders for each row execute function app.set_updated_at();
create or replace trigger checkouts_updated_at before update on checkouts for each row execute function app.set_updated_at();
create or replace trigger fulfillments_updated_at before update on fulfillments for each row execute function app.set_updated_at();

commit;
