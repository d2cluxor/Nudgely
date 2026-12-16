-- 012_integrator_additions.sql — integrator cross-check (15 Dec 2026).
-- Closes table/column requests left open after 011:
--   doc 13 §17: wallet_holds, billing_profiles, invoice_lines, rate cards
--   doc 09:     onboarding_progress, notification_preferences, user_preferences, rate cards
--   doc 07 §17: column additions on contact_identities, suppression_list, template_versions, messages
-- Decision: doc 13's `meta_rate_cards` and doc 09's `channel_rate_cards` are ONE global table,
--           `channel_rate_cards` (channel column covers whatsapp/email/sms). Docs updated to match.
-- billing_events: NOT created — doc 13 recommends reusing inbound_events (source razorpay / shopify_billing).
-- Same D8 rules as 001–011; tenant RLS via app.apply_tenant_rls() from 011.

begin;

-- 1. Global rate card (estimates only; never used to charge under merchant_direct_meta)
create table if not exists channel_rate_cards (
  id              uuid primary key default app.uuid_v7(),
  channel         channel_type not null,
  category        text not null,                 -- marketing / utility / authentication / service / email / sms_promo ...
  country         char(2) not null default 'IN',
  currency        char(3) not null default 'INR',
  rate_micros     bigint not null check (rate_micros >= 0),
  effective_from  date not null,
  effective_to    date,
  source_url      text,
  is_verified     boolean not null default false,  -- HYPOTHESIS until verified against provider rate card
  verified_by     uuid references users(id),
  verified_at     timestamptz,
  created_at      timestamptz not null default now(),
  unique (channel, category, country, currency, effective_from),
  check (effective_to is null or effective_to > effective_from)
);
alter table channel_rate_cards enable row level security;
alter table channel_rate_cards force row level security;
drop policy if exists global_read on channel_rate_cards;
create policy global_read on channel_rate_cards for select to app_user, app_admin using (true);
revoke all on channel_rate_cards from public;
grant select on channel_rate_cards to app_user, app_admin;

-- 2. Wallet holds (reservation before campaign/journey sends; doc 13 §8.4)
create table if not exists wallet_holds (
  id              uuid primary key default app.uuid_v7(),
  workspace_id    uuid not null references workspaces(id) on delete restrict,
  wallet_id       uuid not null,
  source_type     text not null check (source_type in ('campaign_run', 'journey_rolling', 'ai_usage', 'manual')),
  source_id       uuid,
  amount_minor    bigint not null check (amount_minor > 0),
  captured_minor  bigint not null default 0 check (captured_minor >= 0),
  released_minor  bigint not null default 0 check (released_minor >= 0),
  status          text not null default 'active' check (status in ('active', 'settled', 'expired', 'released')),
  expires_at      timestamptz not null,
  created_at      timestamptz not null default now(),
  settled_at      timestamptz,
  unique (workspace_id, id),
  check (captured_minor + released_minor <= amount_minor),
  foreign key (workspace_id, wallet_id) references wallets (workspace_id, id) on delete restrict
);
create index if not exists wallet_holds_active_idx on wallet_holds (workspace_id, status, expires_at) where status = 'active';
select app.apply_tenant_rls('wallet_holds', 'select, insert, update');

-- 3. Billing profiles (GSTIN capture with history; doc 13 §12.2)
create table if not exists billing_profiles (
  id              uuid primary key default app.uuid_v7(),
  workspace_id    uuid not null references workspaces(id) on delete restrict,
  legal_name      text not null,
  gstin           text check (gstin is null or gstin ~ '^[0-9]{2}[A-Z0-9]{13}$'),
  address_line1   text not null,
  address_line2   text,
  city            text not null,
  state_code      char(2) not null,
  pincode         text not null check (pincode ~ '^[1-9][0-9]{5}$'),
  billing_emails  text[] not null default '{}',
  valid_from      timestamptz not null default now(),
  valid_to        timestamptz,
  created_by      uuid references users(id),
  unique (workspace_id, id)
);
create unique index if not exists billing_profiles_current_uq on billing_profiles (workspace_id) where valid_to is null;
select app.apply_tenant_rls('billing_profiles', 'select, insert, update');

-- 4. Invoice lines (plan + seats + overage)
create table if not exists invoice_lines (
  id                uuid primary key default app.uuid_v7(),
  workspace_id      uuid not null,
  invoice_id        uuid not null,
  line_no           int not null check (line_no > 0),
  description       text not null,
  sac               text,
  quantity          numeric(14,4) not null default 1,
  unit_price_minor  bigint not null,
  taxable_minor     bigint not null,
  tax_rate_bp       int not null default 1800 check (tax_rate_bp between 0 and 10000),
  unique (workspace_id, id),
  unique (workspace_id, invoice_id, line_no),
  foreign key (workspace_id, invoice_id) references invoices (workspace_id, id) on delete restrict
);
select app.apply_tenant_rls('invoice_lines', 'select');

-- 5. Onboarding progress (M1 armed / M2 first message delivered; doc 09)
create table if not exists onboarding_progress (
  id            uuid primary key default app.uuid_v7(),
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  step          text not null,
  status        text not null default 'not_started' check (status in ('not_started', 'in_progress', 'done', 'skipped', 'error')),
  started_at    timestamptz,
  completed_at  timestamptz,
  error_code    text,
  m1_at         timestamptz,
  m2_at         timestamptz,
  unique (workspace_id, id),
  unique (workspace_id, step)
);
select app.apply_tenant_rls('onboarding_progress', 'select, insert, update');

-- 6. Notification preferences (per member, per workspace)
create table if not exists notification_preferences (
  id            uuid primary key default app.uuid_v7(),
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  user_id       uuid not null references users(id) on delete cascade,
  type          text not null,
  in_app        boolean not null default true,
  email         boolean not null default true,
  whatsapp      boolean not null default false,   -- P2
  unique (workspace_id, id),
  unique (workspace_id, user_id, type),
  foreign key (workspace_id, user_id) references workspace_members (workspace_id, user_id) on delete cascade
);
select app.apply_tenant_rls('notification_preferences', 'select, insert, update, delete');
drop policy if exists own_rows_only on notification_preferences;
create policy own_rows_only on notification_preferences as restrictive for all to app_user
  using (user_id = app.current_user_id()) with check (user_id = app.current_user_id());

-- 7. User preferences (global per user; RLS by user, not workspace)
create table if not exists user_preferences (
  user_id            uuid primary key references users(id) on delete cascade,
  locale             text not null default 'en-IN',
  theme              text not null default 'system' check (theme in ('light', 'dark', 'system')),
  sidebar_collapsed  boolean not null default false,
  last_workspace_id  uuid references workspaces(id) on delete set null,
  updated_at         timestamptz not null default now()
);
alter table user_preferences enable row level security;
alter table user_preferences force row level security;
drop policy if exists own_user on user_preferences;
create policy own_user on user_preferences for all to app_user
  using (user_id = app.current_user_id()) with check (user_id = app.current_user_id());
revoke all on user_preferences from public;
grant select, insert, update on user_preferences to app_user;

-- 8. Column additions requested by doc 07 §17 (HMAC columns already exist as value_hmac / address_hmac)
alter table contact_identities add column if not exists wa_last_inbound_at timestamptz;
alter table contact_identities add column if not exists wa_unreachable_at  timestamptz;
alter table contact_identities add column if not exists hmac_key_version   int not null default 1;
alter table suppression_list   add column if not exists hmac_key_version   int not null default 1;
alter table suppression_list   add column if not exists scope text not null default 'all'
  check (scope in ('all', 'marketing'));
alter table template_versions  add column if not exists requested_category    text;
alter table template_versions  add column if not exists category              text;
alter table template_versions  add column if not exists provider_template_ref text;
alter table template_versions  add column if not exists rejection_reason      text;
alter table template_versions  add column if not exists language              text not null default 'en';

commit;
