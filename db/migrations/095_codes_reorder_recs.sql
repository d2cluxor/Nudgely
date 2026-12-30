-- 095: Unique discount codes (G2), replenishment reminders (G3), product recommendations (G4).
--
-- G2. A brand makes a "code pool" for an offer: one Shopify discount (discountCodeBasicCreate)
--     with many single-use codes added in batches of 100 (discountRedeemCodeBulkAdd, an async
--     job we poll). The codes live in discount_codes. At send time a contact gets one code; the
--     same contact and pool always get the same code (unique partial index), so a retried or
--     duplicated send never burns a second code. Codes are marked redeemed when an order arrives
--     with that code (orders webhook discount_codes[]). The pool is topped up when it runs low.
--     The test store (and a local run without Shopify keys) makes codes locally.
-- G3. Replenishment: an interval per product or variant (the brand's own, or learned from the
--     median gap between repeat purchases), one reminder per order line, raised as the domain
--     event product.reorder_due N days before the predicted run-out and skipped if they reordered.
-- G4. Recommendations: product_pairs, rebuilt nightly from orders (co-occurrence scored by lift).
--     Browsed products come from storefront.product_viewed domain events; bestsellers per
--     product type are computed when needed.
begin;

-- ---------------------------------------------------------------------------
-- G2. Code pools
-- ---------------------------------------------------------------------------
create table if not exists discount_pools (
  id                   uuid primary key default app.uuid_v7(),
  workspace_id         uuid not null references workspaces(id) on delete cascade,
  store_id             uuid,
  name                 text not null check (length(name) between 1 and 80),
  title                text not null check (length(title) between 1 and 255),
  prefix               text not null check (prefix ~ '^[A-Z0-9]{2,6}$'),
  value_type           text not null check (value_type in ('percentage', 'fixed_amount')),
  value                numeric(12,2) not null check (value > 0),
  min_subtotal         numeric(12,2) check (min_subtotal is null or min_subtotal > 0),
  applies_to           text not null default 'all' check (applies_to in ('all', 'collections')),
  collection_ids       text[] not null default '{}' check (cardinality(collection_ids) <= 50),
  once_per_customer    boolean not null default true,
  starts_at            timestamptz not null default now(),
  ends_at              timestamptz,
  target_size          int not null default 500 check (target_size between 100 and 20000),
  low_water            int not null default 100 check (low_water between 10 and 5000),
  status               text not null default 'creating'
                         check (status in ('creating', 'active', 'paused', 'ended', 'error')),
  sandbox              boolean not null default false,
  external_discount_id text check (external_discount_id is null or length(external_discount_id) <= 200),
  last_error           text check (last_error is null or length(last_error) <= 300),
  next_sync_at         timestamptz default now(),
  created_by           uuid references users(id) on delete set null,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  unique (workspace_id, id),
  check ((value_type = 'percentage' and value <= 100) or value_type = 'fixed_amount'),
  check (ends_at is null or ends_at > starts_at),
  check (applies_to = 'all' or cardinality(collection_ids) > 0),
  foreign key (workspace_id, store_id) references stores (workspace_id, id) on delete set null (store_id)
);
create index if not exists discount_pools_ws_idx on discount_pools (workspace_id, created_at desc);
select app.apply_tenant_rls('discount_pools', 'select, insert, update');

create table if not exists discount_codes (
  id                  uuid primary key default app.uuid_v7(),
  workspace_id        uuid not null,
  pool_id             uuid not null,
  code                text not null check (code ~ '^[A-Z0-9-]{6,40}$'),
  -- pending: sent to Shopify, job not finished; available: usable; failed: Shopify refused it.
  status              text not null default 'pending' check (status in ('pending', 'available', 'failed')),
  batch_id            uuid,
  contact_id          uuid,
  assigned_at         timestamptz,
  source_type         text check (source_type is null or source_type in ('campaign', 'journey', 'api', 'preview', 'other')),
  source_id           uuid,
  redeemed_order_id   uuid,
  redeemed_at         timestamptz,
  redeemed_total      numeric(14,2),
  created_at          timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, pool_id, code),
  check ((contact_id is null) = (assigned_at is null)),
  foreign key (workspace_id, pool_id) references discount_pools (workspace_id, id) on delete cascade,
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id),
  foreign key (workspace_id, redeemed_order_id) references orders (workspace_id, id) on delete set null (redeemed_order_id)
);
-- Idempotent assignment: one code per contact per pool.
create unique index if not exists discount_codes_contact_uq on discount_codes (workspace_id, pool_id, contact_id) where contact_id is not null;
-- Claiming the next free code (FOR UPDATE SKIP LOCKED).
create index if not exists discount_codes_free_idx on discount_codes (workspace_id, pool_id, id) where contact_id is null and status = 'available';
-- Redemption lookup by code (orders carry the code text, not the pool).
create index if not exists discount_codes_code_idx on discount_codes (workspace_id, code);
select app.apply_tenant_rls('discount_codes', 'select, insert, update');

create table if not exists discount_pool_batches (
  id               uuid primary key default app.uuid_v7(),
  workspace_id     uuid not null,
  pool_id          uuid not null,
  external_job_id  text check (external_job_id is null or length(external_job_id) <= 200),
  size             int not null check (size between 1 and 250),
  status           text not null default 'running' check (status in ('running', 'done', 'failed')),
  imported         int not null default 0,
  failed           int not null default 0,
  error            text check (error is null or length(error) <= 300),
  created_at       timestamptz not null default now(),
  finished_at      timestamptz,
  unique (workspace_id, id),
  foreign key (workspace_id, pool_id) references discount_pools (workspace_id, id) on delete cascade
);
create index if not exists discount_pool_batches_running_idx on discount_pool_batches (workspace_id, pool_id) where status = 'running';
select app.apply_tenant_rls('discount_pool_batches', 'select, insert, update');

do $$ begin
  alter table discount_codes add constraint discount_codes_batch_fk foreign key (workspace_id, batch_id)
    references discount_pool_batches (workspace_id, id) on delete set null (batch_id);
exception when duplicate_object then null; end $$;

-- A campaign may give each recipient a code from a pool.
alter table campaigns add column if not exists discount_pool_id uuid;
alter table campaigns drop constraint if exists campaigns_discount_pool_fk;
alter table campaigns add constraint campaigns_discount_pool_fk foreign key (workspace_id, discount_pool_id)
  references discount_pools (workspace_id, id) on delete set null (discount_pool_id);

-- The worker's sweep: pools that need Shopify work (create, top up, poll a job).
drop policy if exists definer_read on discount_pools;
create policy definer_read on discount_pools for select to app_definer using (true);
grant select (workspace_id, status, next_sync_at) on discount_pools to app_definer;

create or replace function app.discount_pools_due(p_limit int default 200)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select distinct p.workspace_id from discount_pools p
   where p.status in ('creating', 'active', 'ended') and p.next_sync_at is not null and p.next_sync_at <= now()
   limit least(greatest(p_limit, 1), 1000)
$$;
alter function app.discount_pools_due(int) owner to app_definer;
revoke all on function app.discount_pools_due(int) from public;
grant execute on function app.discount_pools_due(int) to app_user;

-- ---------------------------------------------------------------------------
-- G3. Replenishment
-- ---------------------------------------------------------------------------
create table if not exists replenishment_settings (
  workspace_id           uuid primary key references workspaces(id) on delete cascade,
  enabled                boolean not null default true,
  -- Used when a product has neither its own interval nor enough repeat purchases.
  default_interval_days  int check (default_interval_days is null or default_interval_days between 3 and 365),
  -- Per product type ("Shampoo": 45).
  type_intervals         jsonb not null default '{}' check (jsonb_typeof(type_intervals) = 'object' and pg_column_size(type_intervals) < 8192),
  lead_days              int not null default 5 check (lead_days between 0 and 30),
  min_pairs              int not null default 5 check (min_pairs between 2 and 100),
  discount_pool_id       uuid,
  updated_by             uuid references users(id) on delete set null,
  updated_at             timestamptz not null default now(),
  foreign key (workspace_id, discount_pool_id) references discount_pools (workspace_id, id) on delete set null (discount_pool_id)
);
select app.apply_tenant_rls('replenishment_settings', 'select, insert, update');

create table if not exists product_replenishment (
  id              uuid primary key default app.uuid_v7(),
  workspace_id    uuid not null,
  product_id      uuid not null,
  -- null: the whole product (all variants).
  variant_id      uuid,
  interval_days   int check (interval_days is null or interval_days between 3 and 365),
  learned_days    int check (learned_days is null or learned_days between 1 and 730),
  learned_pairs   int not null default 0,
  learned_at      timestamptz,
  updated_at      timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, product_id) references products (workspace_id, id) on delete cascade,
  foreign key (workspace_id, variant_id) references product_variants (workspace_id, id) on delete cascade
);
create unique index if not exists product_replenishment_uq
  on product_replenishment (workspace_id, product_id, coalesce(variant_id, '00000000-0000-0000-0000-000000000000'::uuid));
select app.apply_tenant_rls('product_replenishment', 'select, insert, update, delete');

-- One reminder per order line. order_items rows are rewritten on every order update, so the
-- line is keyed by the order and Shopify's line id (or the variant/product).
create table if not exists replenishment_reminders (
  id              uuid primary key default app.uuid_v7(),
  workspace_id    uuid not null,
  order_id        uuid not null,
  line_key        text not null check (length(line_key) between 1 and 100),
  contact_id      uuid not null,
  product_id      uuid not null,
  variant_id      uuid,
  quantity        int not null check (quantity between 1 and 1000),
  interval_days   int not null check (interval_days between 1 and 730),
  interval_source text not null check (interval_source in ('product', 'learned', 'type', 'default')),
  run_out_on      date not null,
  remind_on       date not null,
  status          text not null default 'scheduled' check (status in ('scheduled', 'raised', 'skipped')),
  skip_reason     text check (skip_reason is null or length(skip_reason) <= 60),
  raised_at       timestamptz,
  created_at      timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, order_id, line_key),
  foreign key (workspace_id, order_id) references orders (workspace_id, id) on delete cascade,
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade,
  foreign key (workspace_id, product_id) references products (workspace_id, id) on delete cascade,
  foreign key (workspace_id, variant_id) references product_variants (workspace_id, id) on delete set null (variant_id)
);
create index if not exists replenishment_reminders_due_idx on replenishment_reminders (workspace_id, remind_on) where status = 'scheduled';
create index if not exists replenishment_reminders_contact_idx on replenishment_reminders (workspace_id, contact_id, product_id);
select app.apply_tenant_rls('replenishment_reminders', 'select, insert, update, delete');

-- ---------------------------------------------------------------------------
-- G4. Bought-together pairs (both directions stored), rebuilt nightly.
-- ---------------------------------------------------------------------------
create table if not exists product_pairs (
  workspace_id      uuid not null,
  product_id        uuid not null,
  other_product_id  uuid not null,
  co_orders         int not null check (co_orders > 0),
  lift              numeric(10,3) not null,
  computed_at       timestamptz not null default now(),
  primary key (workspace_id, product_id, other_product_id),
  check (product_id <> other_product_id),
  foreign key (workspace_id, product_id) references products (workspace_id, id) on delete cascade,
  foreign key (workspace_id, other_product_id) references products (workspace_id, id) on delete cascade
);
create index if not exists product_pairs_rank_idx on product_pairs (workspace_id, product_id, lift desc);
select app.apply_tenant_rls('product_pairs', 'select, insert, update, delete');

-- Repeat-purchase lookups by product.
create index if not exists order_items_variant_idx on order_items (workspace_id, variant_id) where variant_id is not null;

-- ---------------------------------------------------------------------------
-- Journey trigger: "Product due for reorder". Appended to whatever the list holds now, so
-- triggers other migrations add are kept.
-- ---------------------------------------------------------------------------
do $$
declare
  cur text[] := app.journey_trigger_types();
begin
  if not ('reorder_due' = any(cur)) then
    cur := cur || 'reorder_due'::text;
  end if;
  execute format(
    'create or replace function app.journey_trigger_types() returns text[] language sql immutable as $f$ select %L::text[] $f$',
    cur);
end $$;

-- Playbook: "Time to reorder" on the new trigger (template from the library: product_reorder).
insert into playbooks (key, name, description, category, phase, trigger_type, default_definition, required_templates)
values ('product_reorder', 'Time to reorder (per product)',
 'A few days before a product they bought runs out (learned from repeat purchases, or the interval you set), sends a one-tap reorder link with the product in the cart. Once per order line; skipped if they already reordered; stops when they order.',
 'lifecycle', 'P2', 'reorder_due',
 $j${
  "schema_version": "1.0",
  "trigger": {"type": "reorder_due"},
  "entry": {"require_channel_reachable": ["whatsapp"]},
  "reentry": {"mode": "always_new", "on_retrigger_while_active": "ignore", "entry_key": "reorder:{{event.reorder_id}}"},
  "goals": [
    {"id": "g_order", "event": "order_created", "action": "exit_enrollment", "counts_as_conversion": true},
    {"id": "g_order_cod", "event": "order_cod_created", "action": "exit_enrollment", "counts_as_conversion": true}
  ],
  "nodes": [
    {"id": "n_send", "type": "send_whatsapp", "label": "Time to reorder", "config": {"template_key": "product_reorder", "max_delay": "PT6H"}},
    {"id": "n_exit", "type": "exit", "config": {}}
  ],
  "edges": [{"from": "trigger", "to": "n_send"}, {"from": "n_send", "to": "n_exit"}],
  "settings": {"timezone_strategy": "contact", "respect_quiet_hours": true, "respect_frequency_caps": true, "max_enrollment_age": "P3D"}
 }$j$::jsonb,
 '[{"key": "product_reorder", "channel": "whatsapp"}]'::jsonb)
on conflict (key) do nothing;

commit;
