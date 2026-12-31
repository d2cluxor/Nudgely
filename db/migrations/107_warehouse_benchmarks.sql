-- 107: Data warehouse export (BigQuery, Amazon S3 / Cloudflare R2) and Indian benchmarks
-- ("You vs similar brands").
--
-- Warehouse export
--   * warehouse_exports            one row per connected destination (max 3 per brand). The
--                                  destination's key lives in provider_credentials (envelope
--                                  encryption, see packages/db/src/credentials.ts); the HMAC key
--                                  used to hash phone and email lives there too.
--   * warehouse_export_watermarks  per export and table: (change time, id) of the last row copied.
--                                  Empty = backfill on the next run.
--   * warehouse_export_runs        run history: row counts per table, files, error, attempt.
--   * app.warehouse_exports_due    the worker's list of exports due (SECURITY DEFINER, app_definer).
--   * updated_at on campaign_runs, journey_enrollments and conversation_labels (they had no change
--     column), and (workspace_id, <change column>, id) indexes for the incremental reads.
--     NOTE for large production tables: run db/ops/concurrent-indexes.sql first (see
--     db/ops/README-indexes.md). It builds these indexes without blocking writes (per partition
--     for messages and message_events); the statements below then find them and skip them. If a
--     concurrent build was left unfinished (an INVALID index), this migration stops and says so
--     rather than carrying on with a broken index.
--
-- Benchmarks
--   * benchmark_settings           the brand's category and whether it contributes (default yes).
--   * benchmark_brand_metrics      the brand's own last-30-day numbers, worked out nightly inside
--                                  the brand (RLS as usual). Only the brand (and the definer
--                                  function below) can read them.
--   * benchmark_cohorts            GLOBAL: per metric, category and size band, the number of
--                                  brands and the rounded 25th/50th/75th percentiles. Only groups
--                                  with at least 10 contributing brands are written (k-anonymity).
--   * app.benchmarks_publish       builds benchmark_cohorts (SECURITY DEFINER, app_definer).
--   * app.bm_console               the platform console's read-only view of the cohorts (staff).
begin;

-- ------------------------------------------------------------------------------------------------
-- Change columns for incremental export
-- ------------------------------------------------------------------------------------------------
alter table campaign_runs add column if not exists updated_at timestamptz not null default now();
alter table journey_enrollments add column if not exists updated_at timestamptz not null default now();
alter table conversation_labels add column if not exists updated_at timestamptz not null default now();
create or replace trigger campaign_runs_updated_at before update on campaign_runs
  for each row execute function app.set_updated_at();
create or replace trigger journey_enrollments_updated_at before update on journey_enrollments
  for each row execute function app.set_updated_at();
create or replace trigger conversation_labels_updated_at before update on conversation_labels
  for each row execute function app.set_updated_at();

-- Built ahead by db/ops/concurrent-indexes.sql on big databases: refuse an unfinished one.
do $$
declare bad text;
begin
  select string_agg(ic.relname, ', ' order by ic.relname) into bad
    from pg_class ic join pg_index i on i.indexrelid = ic.oid
   where ic.relnamespace = 'public'::regnamespace and not i.indisvalid
     and ic.relname in ('contacts_ws_updated_idx', 'contacts_ws_erased_idx', 'consents_ws_updated_idx',
       'consent_events_ws_created_idx', 'messages_ws_updated_idx', 'message_events_ws_created_idx',
       'campaign_runs_ws_updated_idx', 'journeys_ws_updated_idx',
       'journey_enrollments_ws_updated_idx', 'orders_ws_updated_idx', 'conversions_ws_computed_idx',
       'link_clicks_ws_occurred_idx', 'conversation_labels_ws_updated_idx');
  if bad is not null then
    raise exception 'Unfinished index build: %. Run db/ops/concurrent-indexes.sql again to finish it (db/ops/README-indexes.md), then apply the migrations.', bad;
  end if;
end $$;

create index if not exists contacts_ws_updated_idx on contacts (workspace_id, updated_at, id);
create index if not exists contacts_ws_erased_idx on contacts (workspace_id, pseudonymised_at, id) where pseudonymised_at is not null;
create index if not exists consents_ws_updated_idx on consents (workspace_id, updated_at, id);
create index if not exists consent_events_ws_created_idx on consent_events (workspace_id, created_at, id);
create index if not exists messages_ws_updated_idx on messages (workspace_id, updated_at, id);
create index if not exists message_events_ws_created_idx on message_events (workspace_id, created_at, id);
create index if not exists campaigns_ws_updated_idx on campaigns (workspace_id, updated_at, id);
create index if not exists campaign_runs_ws_updated_idx on campaign_runs (workspace_id, updated_at, id);
create index if not exists journeys_ws_updated_idx on journeys (workspace_id, updated_at, id);
create index if not exists journey_enrollments_ws_updated_idx on journey_enrollments (workspace_id, updated_at, id);
create index if not exists orders_ws_updated_idx on orders (workspace_id, updated_at, id);
create index if not exists conversions_ws_computed_idx on conversions (workspace_id, computed_at, id);
create index if not exists link_clicks_ws_occurred_idx on link_clicks (workspace_id, occurred_at, id);
create index if not exists conversation_labels_ws_updated_idx on conversation_labels (workspace_id, updated_at, id);

-- ------------------------------------------------------------------------------------------------
-- Warehouse exports
-- ------------------------------------------------------------------------------------------------
create table if not exists warehouse_exports (
  id                    uuid primary key default app.uuid_v7(),
  workspace_id          uuid not null references workspaces(id) on delete cascade,
  destination           text not null check (destination in ('bigquery', 's3')),
  name                  text not null check (char_length(name) between 1 and 80),
  status                text not null default 'active' check (status in ('active', 'paused', 'disconnected')),
  -- s3: bucket, prefix, region, endpoint, format; bigquery: projectId, dataset, location
  config                jsonb not null check (jsonb_typeof(config) = 'object' and octet_length(config::text) <= 2000),
  schedule              text not null default 'daily' check (schedule in ('daily', 'hourly')),
  include_pii           boolean not null default false,
  tables                text[] not null default array['contacts', 'consents', 'consent_events', 'messages',
                          'message_events', 'campaigns', 'campaign_runs', 'journeys', 'journey_enrollments',
                          'orders', 'attribution', 'link_clicks', 'conversations', 'erasures']
                          check (cardinality(tables) between 1 and 14
                                 and tables <@ array['contacts', 'consents', 'consent_events', 'messages',
                                   'message_events', 'campaigns', 'campaign_runs', 'journeys', 'journey_enrollments',
                                   'orders', 'attribution', 'link_clicks', 'conversations', 'erasures']::text[]),
  credential_id         uuid,
  hash_credential_id    uuid,
  next_run_at           timestamptz,
  running_since         timestamptz,
  run_requested_at      timestamptz,
  consecutive_failures  int not null default 0 check (consecutive_failures >= 0),
  last_run_at           timestamptz,
  last_success_at       timestamptz,
  last_error            text check (last_error is null or char_length(last_error) <= 300),
  created_by            uuid references users(id) on delete set null,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, credential_id) references provider_credentials (workspace_id, id),
  foreign key (workspace_id, hash_credential_id) references provider_credentials (workspace_id, id)
);
create index if not exists warehouse_exports_due_idx on warehouse_exports (next_run_at) where status = 'active';
select app.apply_tenant_rls('warehouse_exports', 'select, insert, update');
create or replace trigger warehouse_exports_updated_at before update on warehouse_exports
  for each row execute function app.set_updated_at();

create table if not exists warehouse_export_watermarks (
  workspace_id   uuid not null,
  export_id      uuid not null,
  table_name     text not null check (table_name in ('contacts', 'consents', 'consent_events', 'messages',
                   'message_events', 'campaigns', 'campaign_runs', 'journeys', 'journey_enrollments',
                   'orders', 'attribution', 'link_clicks', 'conversations', 'erasures')),
  watermark_at   timestamptz,
  watermark_id   uuid,
  rows_total     bigint not null default 0,
  backfilled_at  timestamptz,
  updated_at     timestamptz not null default now(),
  primary key (workspace_id, export_id, table_name),
  check ((watermark_at is null) = (watermark_id is null)),
  foreign key (workspace_id, export_id) references warehouse_exports (workspace_id, id) on delete cascade
);
select app.apply_tenant_rls('warehouse_export_watermarks', 'select, insert, update, delete');

create table if not exists warehouse_export_runs (
  id            uuid primary key default app.uuid_v7(),
  workspace_id  uuid not null,
  export_id     uuid not null,
  trigger       text not null check (trigger in ('schedule', 'manual', 'retry')),
  status        text not null default 'running' check (status in ('running', 'succeeded', 'partial', 'failed')),
  attempt       int not null default 1 check (attempt >= 1),
  backfill      boolean not null default false,
  -- {"contacts": 120, "messages": 4000}
  row_counts    jsonb not null default '{}' check (jsonb_typeof(row_counts) = 'object'),
  files         int not null default 0,
  -- {"messages": "forbidden"}: per-table error codes (never a secret)
  errors        jsonb not null default '{}' check (jsonb_typeof(errors) = 'object'),
  error         text check (error is null or char_length(error) <= 300),
  window_until  timestamptz,
  started_at    timestamptz not null default now(),
  finished_at   timestamptz,
  unique (workspace_id, id),
  foreign key (workspace_id, export_id) references warehouse_exports (workspace_id, id) on delete cascade
);
create index if not exists warehouse_export_runs_export_idx on warehouse_export_runs (workspace_id, export_id, started_at desc);
select app.apply_tenant_rls('warehouse_export_runs', 'select, insert, update, delete');

-- Exports due: active, time has come, not running (a run that is stuck for 2 hours is retried),
-- brand still live. Oldest first.
create or replace function app.warehouse_exports_due(p_limit int default 100)
returns table (out_workspace_id uuid, out_export_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select e.workspace_id, e.id from warehouse_exports e join workspaces w on w.id = e.workspace_id
   where e.status = 'active' and e.next_run_at is not null and e.next_run_at <= now()
     and (e.running_since is null or e.running_since < now() - interval '2 hours')
     and w.status in ('trialing', 'active', 'past_due')
   order by e.next_run_at, e.id
   limit least(greatest(p_limit, 1), 1000)
$$;
drop policy if exists definer_read on warehouse_exports;
create policy definer_read on warehouse_exports for select to app_definer using (true);
grant select (workspace_id, id, status, next_run_at, running_since) on warehouse_exports to app_definer;
alter function app.warehouse_exports_due(int) owner to app_definer;
revoke all on function app.warehouse_exports_due(int) from public;
grant execute on function app.warehouse_exports_due(int) to app_user;

-- ------------------------------------------------------------------------------------------------
-- Benchmarks
-- ------------------------------------------------------------------------------------------------
create or replace function app.benchmark_categories()
returns text[] language sql immutable as $$
  select array['beauty', 'fashion', 'food', 'electronics', 'home', 'health', 'jewellery', 'kids', 'pets', 'other']::text[]
$$;
create or replace function app.benchmark_metrics()
returns text[] language sql immutable as $$
  select array['read_rate', 'click_rate', 'reply_rate', 'optout_rate', 'cart_recovery_rate',
               'cod_prepaid_rate', 'revenue_per_message']::text[]
$$;
grant execute on function app.benchmark_categories(), app.benchmark_metrics() to app_user, app_definer, app_staff;

create table if not exists benchmark_settings (
  workspace_id  uuid primary key references workspaces(id) on delete cascade,
  category      text check (category is null or category = any (app.benchmark_categories())),
  contribute    boolean not null default true,
  updated_by    uuid references users(id) on delete set null,
  updated_at    timestamptz not null default now()
);
select app.apply_tenant_rls('benchmark_settings', 'select, insert, update');
drop trigger if exists audit_changes on benchmark_settings;
create trigger audit_changes after insert or update or delete on benchmark_settings
  for each row execute function app.audit_row_change();

create table if not exists benchmark_brand_metrics (
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  period_end    date not null,
  metric        text not null check (metric = any (app.benchmark_metrics())),
  -- null when the brand's volume is too low to compare (then it does not count in any group)
  value         numeric check (value is null or value >= 0),
  numerator     numeric not null default 0,
  denominator   numeric not null default 0,
  category      text check (category is null or category = any (app.benchmark_categories())),
  size_band     text not null check (size_band in ('starter', 'growing', 'established')),
  computed_at   timestamptz not null default now(),
  primary key (workspace_id, period_end, metric)
);
create index if not exists benchmark_brand_metrics_period_idx on benchmark_brand_metrics (period_end, metric);
select app.apply_tenant_rls('benchmark_brand_metrics', 'select, insert, update, delete');
drop policy if exists definer_read on benchmark_brand_metrics;
create policy definer_read on benchmark_brand_metrics for select to app_definer using (true);
grant select on benchmark_brand_metrics to app_definer;
drop policy if exists definer_read on benchmark_settings;
create policy definer_read on benchmark_settings for select to app_definer using (true);
grant select (workspace_id, category, contribute) on benchmark_settings to app_definer;

-- Global, aggregate only. No workspace ids, no single brand's value.
create table if not exists benchmark_cohorts (
  period_end   date not null,
  metric       text not null check (metric = any (app.benchmark_metrics())),
  category     text not null check (category = 'all' or category = any (app.benchmark_categories())),
  size_band    text not null check (size_band in ('all', 'starter', 'growing', 'established')),
  brands       int not null check (brands >= 10),
  p25          numeric not null,
  p50          numeric not null,
  p75          numeric not null,
  computed_at  timestamptz not null default now(),
  primary key (period_end, metric, category, size_band),
  check (p25 <= p50 and p50 <= p75)
);
alter table benchmark_cohorts enable row level security;
alter table benchmark_cohorts force row level security;
revoke all on benchmark_cohorts from public, app_user, app_admin, app_ingress;
drop policy if exists read_all on benchmark_cohorts;
create policy read_all on benchmark_cohorts for select to app_user using (true);
grant select on benchmark_cohorts to app_user;
drop policy if exists definer_all on benchmark_cohorts;
create policy definer_all on benchmark_cohorts for all to app_definer using (true) with check (true);
grant select, insert, delete on benchmark_cohorts to app_definer;
drop policy if exists staff_read on benchmark_cohorts;
create policy staff_read on benchmark_cohorts for select to app_staff using (true);
grant select on benchmark_cohorts to app_staff;

-- Live brands that contribute (no settings row = contributes).
create or replace function app.benchmark_brands_due(p_limit int default 5000)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select w.id from workspaces w left join benchmark_settings s on s.workspace_id = w.id
   where w.status in ('trialing', 'active', 'past_due') and coalesce(s.contribute, true)
   order by w.id
   limit least(greatest(p_limit, 1), 20000)
$$;
alter function app.benchmark_brands_due(int) owner to app_definer;
revoke all on function app.benchmark_brands_due(int) from public;
grant execute on function app.benchmark_brands_due(int) to app_user;

-- Rounding step per metric before publishing (same as METRIC_INFO.step in packages/core).
create or replace function app.benchmark_step(p_metric text)
returns numeric language sql immutable as $$
  select case p_metric when 'optout_rate' then 0.001 when 'revenue_per_message' then 0.1 else 0.005 end
$$;
grant execute on function app.benchmark_step(text) to app_user, app_definer, app_staff;

-- Rebuild the cohorts of one period from the brands' own numbers. Counts only live brands that
-- contribute today and had enough volume (value not null). Groups: category × size band,
-- category, size band, all. Writes only groups with at least greatest(p_min_brands, 10) brands.
-- Returns the number of groups written.
create or replace function app.benchmarks_publish(p_period date, p_min_brands int default 10)
returns int
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare v_k int := greatest(coalesce(p_min_brands, 10), 10); v_n int;
begin
  delete from benchmark_cohorts where period_end = p_period;
  with b as (
    select m.metric, m.value, coalesce(s.category, m.category) as category, m.size_band
      from benchmark_brand_metrics m
      join workspaces w on w.id = m.workspace_id and w.status in ('trialing', 'active', 'past_due')
      left join benchmark_settings s on s.workspace_id = m.workspace_id
     where m.period_end = p_period and m.value is not null and coalesce(s.contribute, true)
  ), g as (
    select metric, category as raw_category, grouping(category) as g_cat,
           case when grouping(category) = 1 then 'all' else category end as category,
           case when grouping(size_band) = 1 then 'all' else size_band end as size_band,
           count(*)::int as brands,
           percentile_cont(0.25) within group (order by value) as p25,
           percentile_cont(0.5) within group (order by value) as p50,
           percentile_cont(0.75) within group (order by value) as p75
      from b
     group by grouping sets ((metric, category, size_band), (metric, category), (metric, size_band), (metric))
  )
  insert into benchmark_cohorts (period_end, metric, category, size_band, brands, p25, p50, p75)
  select p_period, metric, category, size_band, brands,
         round(p25::numeric / app.benchmark_step(metric)) * app.benchmark_step(metric),
         round(p50::numeric / app.benchmark_step(metric)) * app.benchmark_step(metric),
         round(p75::numeric / app.benchmark_step(metric)) * app.benchmark_step(metric)
    from g
   where brands >= v_k
     -- a brand with no category only counts in the "all categories" groups
     and not (g_cat = 0 and raw_category is null);
  get diagnostics v_n = row_count;
  -- Keep 60 days of history.
  delete from benchmark_cohorts where period_end < p_period - 60;
  return v_n;
end $$;
alter function app.benchmarks_publish(date, int) owner to app_definer;
revoke all on function app.benchmarks_publish(date, int) from public;
grant execute on function app.benchmarks_publish(date, int) to app_user;

-- Console: the latest cohorts, aggregate only (every staff level).
create or replace function app.bm_console(p_user uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer', 'sales', 'support']);
        v_period date := (select max(period_end) from benchmark_cohorts);
begin
  perform s;
  return jsonb_build_object('periodEnd', v_period, 'cohorts', coalesce((
    select jsonb_agg(jsonb_build_object('metric', metric, 'category', category, 'sizeBand', size_band,
             'brands', brands, 'p25', p25, 'p50', p50, 'p75', p75) order by metric, category, size_band)
      from benchmark_cohorts where period_end = v_period), '[]'));
end $$;
alter function app.bm_console(uuid) owner to app_staff;
revoke all on function app.bm_console(uuid) from public;
grant execute on function app.bm_console(uuid) to app_user;

-- ------------------------------------------------------------------------------------------------
-- View as brand: staff in write mode may never configure exports (second wall behind
-- requireRealMembership). Keeps every table from 103 and adds the export tables. A later
-- migration that redefines this list must keep these three names.
-- ------------------------------------------------------------------------------------------------
create or replace function app.view_as_blocked_tables()
returns text[]
language sql immutable
as $$
  select array[
    'subscriptions', 'wallets', 'wallet_ledger', 'wallet_holds', 'wallet_refund_requests', 'wallet_refund_lines',
    'invoices', 'invoice_lines', 'billing_profiles', 'shopify_billing_charges', 'agency_brand_markups',
    'payment_gateways', 'payment_refunds', 'wa_pay_configs', 'provider_credentials', 'workspace_keys',
    'loyalty_connections', 'app_integrations',
    'api_keys', 'oauth_clients', 'oauth_codes', 'oauth_grants', 'oauth_tokens', 'webhook_endpoints',
    'mobile_pairings', 'mobile_sessions',
    'workspace_members', 'invitations', 'workspace_access_reviews', 'workspace_access_review_items',
    'workspace_support_access', 'dpa_acceptances', 'partner_members',
    'data_exports', 'export_jobs', 'erasure_requests', 'erasure_certificates', 'privacy_requests',
    'messages', 'campaign_runs', 'message_retries', 'payment_links', 'wa_payment_requests',
    -- 107
    'warehouse_exports', 'warehouse_export_watermarks', 'warehouse_export_runs', 'benchmark_settings'
  ]::text[]
$$;

commit;
