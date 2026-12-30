-- 097: Reviews collected in WhatsApp (G8) and subscriptions with UPI Autopay (G10).
--
-- G8 Reviews
--   review_settings   one row per brand: when to ask, how (star list or a Form), the template for
--                     outside the 24-hour window, publish every review to Judge.me (all or none,
--                     there is deliberately no rating filter), low-rating follow-up, reward code.
--   review_requests   one per order: the ask, its state while the customer rates and writes.
--   reviews           one per order line (dedupe key line_key): rating, text, photos, verified
--                     buyer, Judge.me push state, inbox follow-up for 1–2 stars.
--   The Judge.me API token lives in the credential vault, linked from app_integrations
--   (app 'judgeme', credential_id, config.shop_domain), like the helpdesk keys.
--   Photos are media_files rows; Judge.me fetches them from a signed, expiring ingress link
--   (/m/...), served by app.review_photo(), which only returns files attached to a review.
--
-- G10 Subscriptions
--   product_subscription_plans     product, allowed variants, every N days/weeks/months, price, discount,
--                          UPI mandate maximum, the code customers send ("SUBSCRIBE CODE").
--   product_subscription_settings  reminder template and the Razorpay webhook secret (vault).
--   product_subscriptions          one per customer and plan: mandate at the brand's gateway (Razorpay or
--                          Cashfree; 'sandbox' when none is connected), status, next charge.
--   product_subscription_charges   one per cycle: scheduled, raised, paid/failed/skipped, Shopify order.
--   product_subscription_events    webhook events applied, unique per gateway event id (idempotency).
--   Webhooks arrive at /webhooks/subscriptions/<gateway>/<workspace id> and are stored as
--   inbound_events with provider 'razorpay' (routed by workspace id since 040); the worker checks
--   the signature with the brand's secret before using one.
begin;

-- =============================================================================================
-- G8 Reviews
-- =============================================================================================
create table if not exists review_settings (
  workspace_id         uuid primary key references workspaces(id) on delete cascade,
  enabled              boolean not null default false,
  delay_days           int not null default 5 check (delay_days between 1 and 60),
  ask_mode             text not null default 'buttons' check (ask_mode in ('buttons', 'form')),
  form_id              uuid,
  template_id          uuid,
  publish_to_judgeme   boolean not null default false,
  low_rating_followup  boolean not null default true,
  reward_mode          text not null default 'none' check (reward_mode in ('none', 'static', 'unique')),
  reward_code          text check (reward_code is null or reward_code ~ '^[A-Za-z0-9_-]{3,40}$'),
  reward_message       text check (reward_message is null or length(reward_message) <= 500),
  reward_pool_id       uuid,
  -- Orders delivered before this are never asked (switching on does not message old orders).
  enabled_at           timestamptz,
  updated_by           uuid references users(id) on delete set null,
  updated_at           timestamptz not null default now(),
  foreign key (workspace_id, form_id) references wa_forms (workspace_id, id) on delete set null (form_id),
  foreign key (workspace_id, template_id) references templates (workspace_id, id) on delete set null (template_id)
);
select app.apply_tenant_rls('review_settings', 'select, insert, update');

create table if not exists review_requests (
  id                  uuid primary key default app.uuid_v7(),
  workspace_id        uuid not null,
  order_id            uuid not null,
  order_item_id       uuid,
  product_id          uuid,
  contact_id          uuid not null,
  channel_account_id  uuid,
  message_id          uuid,
  short_id            text not null check (short_id ~ '^[0-9a-f]{10}$'),
  ask_mode            text not null check (ask_mode in ('buttons', 'form', 'template')),
  status              text not null default 'sent'
                        check (status in ('sent', 'rated', 'collecting', 'submitted', 'skipped', 'expired', 'failed')),
  skip_reason         text check (skip_reason is null or length(skip_reason) <= 120),
  delivered_at        timestamptz,
  sent_at             timestamptz not null default now(),
  rated_at            timestamptz,
  expires_at          timestamptz not null,
  created_at          timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, order_id),
  unique (workspace_id, short_id),
  foreign key (workspace_id, order_id) references orders (workspace_id, id) on delete cascade,
  foreign key (workspace_id, order_item_id) references order_items (workspace_id, id) on delete set null (order_item_id),
  foreign key (workspace_id, product_id) references products (workspace_id, id) on delete set null (product_id),
  -- message_id: messages is partitioned by created_at, so no foreign key.
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade
);
create index if not exists review_requests_open_idx on review_requests (workspace_id, contact_id, sent_at desc)
  where status in ('sent', 'rated', 'collecting');
select app.apply_tenant_rls('review_requests', 'select, insert, update');

create table if not exists reviews (
  id                 uuid primary key default app.uuid_v7(),
  workspace_id       uuid not null,
  request_id         uuid,
  order_id           uuid,
  order_item_id      uuid,
  product_id         uuid,
  contact_id         uuid,
  line_key           text not null check (length(line_key) between 3 and 200),
  rating             smallint not null check (rating between 1 and 5),
  title              text check (title is null or length(title) <= 100),
  body               text check (body is null or length(body) <= 2000),
  photo_file_ids     uuid[] not null default '{}' check (cardinality(photo_file_ids) <= 5),
  verified_buyer     boolean not null default false,
  source             text not null check (source in ('whatsapp_buttons', 'whatsapp_form', 'whatsapp_template')),
  status             text not null default 'collecting' check (status in ('collecting', 'submitted')),
  submitted_at       timestamptz,
  push_status        text not null default 'not_sent'
                       check (push_status in ('not_sent', 'pending', 'sent', 'failed', 'skipped')),
  push_after         timestamptz,
  push_attempts      int not null default 0,
  push_error         text check (push_error is null or length(push_error) <= 300),
  judgeme_review_id  text check (judgeme_review_id is null or length(judgeme_review_id) <= 80),
  pushed_at          timestamptz,
  followup_status    text not null default 'none' check (followup_status in ('none', 'open', 'done')),
  followup_done_by   uuid references users(id) on delete set null,
  followup_done_at   timestamptz,
  reward_code        text check (reward_code is null or length(reward_code) <= 60),
  reward_sent_at     timestamptz,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, line_key),
  foreign key (workspace_id, request_id) references review_requests (workspace_id, id) on delete set null (request_id),
  foreign key (workspace_id, order_id) references orders (workspace_id, id) on delete set null (order_id),
  foreign key (workspace_id, order_item_id) references order_items (workspace_id, id) on delete set null (order_item_id),
  foreign key (workspace_id, product_id) references products (workspace_id, id) on delete set null (product_id),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id)
);
create index if not exists reviews_push_idx on reviews (workspace_id, push_after) where push_status = 'pending';
create index if not exists reviews_created_idx on reviews (workspace_id, created_at desc);
create index if not exists reviews_product_idx on reviews (workspace_id, product_id);
select app.apply_tenant_rls('reviews', 'select, insert, update');

-- =============================================================================================
-- G10 Subscriptions
-- =============================================================================================
create table if not exists product_subscription_plans (
  id                   uuid primary key default app.uuid_v7(),
  workspace_id         uuid not null,
  name                 text not null check (length(name) between 1 and 60),
  code                 text not null check (code ~ '^[A-Z0-9]{3,20}$'),
  product_id           uuid not null,
  variant_id           uuid,
  allowed_variant_ids  uuid[] not null default '{}' check (cardinality(allowed_variant_ids) <= 9),
  interval_unit        text not null check (interval_unit in ('day', 'week', 'month')),
  interval_count       int not null check (interval_count between 1 and 12),
  price                numeric(12,2) not null check (price >= 1 and price <= 100000),
  discount_percent     numeric(5,2) not null default 0 check (discount_percent between 0 and 90),
  mandate_max_amount   numeric(12,2) not null check (mandate_max_amount >= 1 and mandate_max_amount <= 15000),
  status               text not null default 'active' check (status in ('active', 'archived')),
  created_by           uuid references users(id) on delete set null,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  check (interval_unit <> 'day' or interval_count >= 7),
  unique (workspace_id, id),
  foreign key (workspace_id, product_id) references products (workspace_id, id) on delete cascade,
  foreign key (workspace_id, variant_id) references product_variants (workspace_id, id) on delete set null (variant_id)
);
create unique index if not exists subscription_plans_code_uq on product_subscription_plans (workspace_id, code) where status = 'active';
select app.apply_tenant_rls('product_subscription_plans', 'select, insert, update');

create table if not exists product_subscription_settings (
  workspace_id               uuid primary key references workspaces(id) on delete cascade,
  reminder_template_id       uuid,
  webhook_credential_id      uuid,
  webhook_secret_hint        text check (webhook_secret_hint is null or length(webhook_secret_hint) <= 12),
  last_webhook_at            timestamptz,
  updated_by                 uuid references users(id) on delete set null,
  updated_at                 timestamptz not null default now(),
  foreign key (workspace_id, reminder_template_id) references templates (workspace_id, id) on delete set null (reminder_template_id),
  foreign key (workspace_id, webhook_credential_id) references provider_credentials (workspace_id, id)
);
select app.apply_tenant_rls('product_subscription_settings', 'select, insert, update');

create table if not exists product_subscriptions (
  id                        uuid primary key default app.uuid_v7(),
  workspace_id              uuid not null,
  plan_id                   uuid not null,
  contact_id                uuid not null,
  channel_account_id        uuid,
  short_id                  text not null check (short_id ~ '^[0-9a-f]{10}$'),
  page_token                text not null check (page_token ~ '^[A-Za-z0-9]{24}$'),
  provider                  text not null check (provider in ('razorpay', 'cashfree', 'sandbox')),
  gateway_id                uuid,
  provider_subscription_id  text check (provider_subscription_id is null or length(provider_subscription_id) <= 250),
  provider_plan_id          text check (provider_plan_id is null or length(provider_plan_id) <= 80),
  provider_status           text check (provider_status is null or length(provider_status) <= 40),
  auth_url                  text check (auth_url is null or auth_url ~ '^https://'),
  auth_links                jsonb check (auth_links is null or (jsonb_typeof(auth_links) = 'object' and pg_column_size(auth_links) < 16384)),
  status                    text not null default 'pending_mandate'
                              check (status in ('pending_mandate', 'active', 'paused', 'halted', 'cancelled', 'completed', 'failed')),
  pause_source              text check (pause_source is null or pause_source in ('merchant', 'customer')),
  our_pause_at              timestamptz,
  resume_at                 timestamptz,
  variant_id                uuid,
  quantity                  int not null default 1 check (quantity between 1 and 20),
  unit_price                numeric(12,2) not null,
  amount                    numeric(12,2) not null check (amount > 0),
  mandate_max_amount        numeric(12,2) not null,
  anchor_day                smallint check (anchor_day is null or anchor_day between 1 and 31),
  next_charge_at            timestamptz,
  cycle                     int not null default 0,
  reminded_for              timestamptz,
  reminder_message_id       uuid,
  create_attempts           int not null default 0,
  last_error                text check (last_error is null or length(last_error) <= 300),
  replaces_subscription_id  uuid,
  -- A customer or staff change waiting for the worker (it calls the gateway, then confirms).
  pending_action            text check (pending_action is null or pending_action in ('skip', 'pause', 'resume', 'cancel', 'swap')),
  pending_arg               jsonb check (pending_arg is null or (jsonb_typeof(pending_arg) = 'object' and pg_column_size(pending_arg) < 2048)),
  pending_by                text check (pending_by is null or pending_by in ('customer', 'staff')),
  link_sent_at              timestamptz,
  cancel_reason             text check (cancel_reason is null or length(cancel_reason) <= 120),
  activated_at              timestamptz,
  cancelled_at              timestamptz,
  created_at                timestamptz not null default now(),
  updated_at                timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, short_id),
  unique (page_token),
  foreign key (workspace_id, plan_id) references product_subscription_plans (workspace_id, id) on delete restrict,
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade,
  foreign key (workspace_id, gateway_id) references payment_gateways (workspace_id, id) on delete set null (gateway_id),
  foreign key (workspace_id, variant_id) references product_variants (workspace_id, id) on delete set null (variant_id),
  foreign key (workspace_id, replaces_subscription_id) references product_subscriptions (workspace_id, id) on delete set null (replaces_subscription_id)
);
create unique index if not exists product_subscriptions_provider_uq on product_subscriptions (workspace_id, provider, provider_subscription_id)
  where provider_subscription_id is not null;
create index if not exists product_subscriptions_due_idx on product_subscriptions (workspace_id, next_charge_at)
  where status in ('active', 'paused', 'halted');
create index if not exists product_subscriptions_contact_idx on product_subscriptions (workspace_id, contact_id);
select app.apply_tenant_rls('product_subscriptions', 'select, insert, update');

create table if not exists product_subscription_charges (
  id                    uuid primary key default app.uuid_v7(),
  workspace_id          uuid not null,
  subscription_id       uuid not null,
  cycle                 int not null check (cycle >= 1),
  scheduled_at          timestamptz not null,
  amount                numeric(12,2) not null check (amount > 0),
  variant_id            uuid,
  status                text not null default 'scheduled'
                          check (status in ('scheduled', 'raised', 'paid', 'failed', 'skipped', 'cancelled')),
  provider_payment_id   text check (provider_payment_id is null or length(provider_payment_id) <= 120),
  attempts              int not null default 0,
  retry_at              timestamptz,
  failure_reason        text check (failure_reason is null or length(failure_reason) <= 200),
  dunning_sent          int not null default 0,
  paid_at               timestamptz,
  failed_at             timestamptz,
  order_status          text not null default 'pending' check (order_status in ('pending', 'created', 'failed', 'not_applicable')),
  shopify_order_id      text check (shopify_order_id is null or length(shopify_order_id) <= 80),
  order_attempts        int not null default 0,
  order_error           text check (order_error is null or length(order_error) <= 300),
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, subscription_id, cycle),
  foreign key (workspace_id, subscription_id) references product_subscriptions (workspace_id, id) on delete cascade,
  foreign key (workspace_id, variant_id) references product_variants (workspace_id, id) on delete set null (variant_id)
);
create unique index if not exists subscription_charges_payment_uq on product_subscription_charges (workspace_id, provider_payment_id)
  where provider_payment_id is not null;
create index if not exists subscription_charges_work_idx on product_subscription_charges (workspace_id, status, retry_at);
select app.apply_tenant_rls('product_subscription_charges', 'select, insert, update');

create table if not exists product_subscription_events (
  id               uuid primary key default app.uuid_v7(),
  workspace_id     uuid not null,
  subscription_id  uuid,
  provider         text not null check (provider in ('razorpay', 'cashfree', 'sandbox')),
  event_id         text not null check (length(event_id) between 3 and 120),
  event_type       text not null check (length(event_type) <= 80),
  outcome          text not null check (outcome in ('applied', 'no_match', 'ignored', 'rejected')),
  note             text check (note is null or length(note) <= 200),
  received_at      timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, provider, event_id),
  foreign key (workspace_id, subscription_id) references product_subscriptions (workspace_id, id) on delete set null (subscription_id)
);
create index if not exists subscription_events_recent_idx on product_subscription_events (workspace_id, received_at desc);
select app.apply_tenant_rls('product_subscription_events', 'select, insert');

-- =============================================================================================
-- Worker sweeps (SECURITY DEFINER, read only the columns they need)
-- =============================================================================================
drop policy if exists definer_read on review_settings;
create policy definer_read on review_settings for select to app_definer using (true);
grant select (workspace_id, enabled) on review_settings to app_definer;
drop policy if exists definer_read on reviews;
create policy definer_read on reviews for select to app_definer using (true);
grant select (workspace_id, push_status, push_after, status, photo_file_ids) on reviews to app_definer;
drop policy if exists definer_read on review_requests;
create policy definer_read on review_requests for select to app_definer using (true);
grant select (workspace_id, status, expires_at) on review_requests to app_definer;

create or replace function app.workspaces_with_review_work(p_limit int default 200)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select w from (
    select s.workspace_id as w from review_settings s where s.enabled
    union
    select r.workspace_id from reviews r where r.push_status = 'pending' and (r.push_after is null or r.push_after <= now())
    union
    select q.workspace_id from review_requests q where q.status in ('sent', 'rated', 'collecting') and q.expires_at <= now()
  ) x
  limit least(greatest(p_limit, 1), 1000)
$$;
alter function app.workspaces_with_review_work(int) owner to app_definer;
revoke all on function app.workspaces_with_review_work(int) from public;
grant execute on function app.workspaces_with_review_work(int) to app_user;

drop policy if exists definer_read on product_subscriptions;
create policy definer_read on product_subscriptions for select to app_definer using (true);
grant select (workspace_id, status, next_charge_at, resume_at, provider_subscription_id, create_attempts,
              page_token, provider, auth_url, auth_links, amount, plan_id, id, pending_action, link_sent_at) on product_subscriptions to app_definer;
drop policy if exists definer_upd on product_subscriptions;
create policy definer_upd on product_subscriptions for update to app_definer using (provider = 'sandbox') with check (provider = 'sandbox');
grant update (status, provider_status, activated_at, updated_at) on product_subscriptions to app_definer;
drop policy if exists definer_read on product_subscription_charges;
create policy definer_read on product_subscription_charges for select to app_definer using (true);
grant select (workspace_id, status, retry_at, order_status, order_attempts) on product_subscription_charges to app_definer;
drop policy if exists definer_read on product_subscription_plans;
create policy definer_read on product_subscription_plans for select to app_definer using (true);
grant select (id, workspace_id, name, interval_unit, interval_count) on product_subscription_plans to app_definer;

create or replace function app.workspaces_with_subscription_work(p_limit int default 200)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select w from (
    select s.workspace_id as w from product_subscriptions s
     where (s.status = 'pending_mandate' and s.provider_subscription_id is null and s.create_attempts < 5)
        or (s.status in ('active', 'halted') and (s.next_charge_at is null or s.next_charge_at <= now() + interval '49 hours'))
        or (s.status = 'paused' and s.resume_at is not null and s.resume_at <= now())
        or s.pending_action is not null
        or (s.provider_subscription_id is not null and s.link_sent_at is null and s.status = 'pending_mandate')
    union
    select c.workspace_id from product_subscription_charges c
     where (c.status in ('raised', 'failed') and c.retry_at is not null and c.retry_at <= now())
        or (c.status = 'paid' and c.order_status = 'pending' and c.order_attempts < 5)
  ) x
  limit least(greatest(p_limit, 1), 1000)
$$;
alter function app.workspaces_with_subscription_work(int) owner to app_definer;
revoke all on function app.workspaces_with_subscription_work(int) from public;
grant execute on function app.workspaces_with_subscription_work(int) to app_user;

-- =============================================================================================
-- Ingress pages (no personal data)
-- =============================================================================================
-- /sub/<token>: where the customer approves the UPI mandate. Razorpay: a redirect to its page;
-- Cashfree: UPI app links; sandbox: a test approval button.
create or replace function app.subscription_auth_page(p_token text)
returns jsonb
language plpgsql stable security definer set search_path = public, app
as $$
declare
  r record;
begin
  if p_token is null or p_token !~ '^[A-Za-z0-9]{24}$' then
    return null;
  end if;
  select s.provider, s.status, s.auth_url, s.auth_links, s.amount, p.name as plan, p.interval_unit, p.interval_count,
         w.name as shop
    into r
    from product_subscriptions s
    join product_subscription_plans p on p.workspace_id = s.workspace_id and p.id = s.plan_id
    join workspaces w on w.id = s.workspace_id
   where s.page_token = p_token;
  if not found then
    return null;
  end if;
  return jsonb_build_object(
    'provider', r.provider, 'test', r.provider = 'sandbox', 'status', r.status,
    'redirect', r.auth_url, 'links', r.auth_links, 'amount', r.amount, 'plan', r.plan,
    'interval_unit', r.interval_unit, 'interval_count', r.interval_count, 'shop', r.shop);
end
$$;

-- The test page's "approve" button: sandbox subscriptions only, nothing else changes.
create or replace function app.subscription_test_approve(p_token text)
returns text
language plpgsql volatile security definer set search_path = public, app
as $$
begin
  if p_token is null or p_token !~ '^[A-Za-z0-9]{24}$' then
    return 'not_found';
  end if;
  update product_subscriptions set status = 'active', provider_status = 'active', activated_at = now(), updated_at = now()
   where page_token = p_token and provider = 'sandbox' and status = 'pending_mandate';
  if found then
    return 'approved';
  end if;
  return case when exists (select 1 from product_subscriptions where page_token = p_token and provider = 'sandbox') then 'already' else 'not_found' end;
end
$$;

-- /m/<file>.<expiry>.<sig>: a review photo for Judge.me (the ingress checks the signature first).
drop policy if exists definer_read_review_photo on media_files;
create policy definer_read_review_photo on media_files for select to app_definer
  using (exists (select 1 from reviews r where r.workspace_id = media_files.workspace_id
                   and r.status = 'submitted' and media_files.id = any (r.photo_file_ids)));
grant select (id, workspace_id, bytes, mime, status, kind) on media_files to app_definer;

create or replace function app.review_photo(p_file_id uuid)
returns table (bytes bytea, mime text)
language sql stable security definer set search_path = public, app
as $$
  select f.bytes, f.mime from media_files f
   where f.id = p_file_id and f.status = 'stored' and f.kind = 'image'
     and exists (select 1 from reviews r where r.workspace_id = f.workspace_id
                   and r.status = 'submitted' and f.id = any (r.photo_file_ids))
$$;

alter function app.subscription_auth_page(text) owner to app_definer;
alter function app.subscription_test_approve(text) owner to app_definer;
alter function app.review_photo(uuid) owner to app_definer;
revoke all on function app.subscription_auth_page(text) from public;
revoke all on function app.subscription_test_approve(text) from public;
revoke all on function app.review_photo(uuid) from public;
grant execute on function app.subscription_auth_page(text), app.subscription_test_approve(text), app.review_photo(uuid) to app_ingress, app_user;

commit;
