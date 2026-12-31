-- 108: Outcome-based pricing (H5). An optional plan type, OFF by default.
--
-- What it adds:
-- 1. outcome_plan_terms (platform): per plan, whether outcome pricing is offered and its fixed
--    fee, percentage of attributed revenue, monthly cap and minimum, "pay only for lift" and the
--    attribution rules (window, channels, revenue measure). Only owner-level staff change it,
--    through app.op_terms_save(); brands read it to see the offer.
-- 2. outcome_enrolments: a brand's opt-in, with the terms and rules it agreed to (snapshot) and
--    its lift-mode choice. One active enrolment per brand; switching ends one and starts another.
-- 3. outcome_statements + outcome_statement_lines: one statement per enrolment per calendar
--    month (India time) listing every attributed order and whether and how much it counted.
--    Draft until 15 days after the month ends (COD deliveries, refunds and RTO settle), then
--    final: a GST invoice is issued and the brand pays through the gateway (or a Shopify usage
--    charge for Shopify-billed brands).
-- 4. outcome_disputes: a brand flags an order on a final statement; owner-level staff accept or
--    reject it in the console; accepted ones get a GST credit note.
-- 5. orders.refunded_total: refunds from Shopify order payloads, taken off counted revenue.
--
-- The fee replaces the plan's flat price while a brand is enrolled; per-message charges (Meta,
-- wallet) are separate and never counted here. Money columns are integer paise (bigint).

begin;

-- ---------------------------------------------------------------------------------------------
-- 0. Refunds on orders
-- ---------------------------------------------------------------------------------------------
alter table orders add column if not exists refunded_total numeric(14,2) not null default 0;
do $$ begin
  alter table orders add constraint orders_refunded_total_check check (refunded_total >= 0);
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------------------------------------
-- 1. Terms per plan (platform table)
-- ---------------------------------------------------------------------------------------------
create table if not exists outcome_plan_terms (
  plan_id            uuid primary key references plans(id) on delete cascade,
  enabled            boolean not null default false,
  fixed_fee_minor    bigint not null default 0 check (fixed_fee_minor >= 0),
  rate_bp            int not null default 300 check (rate_bp between 0 and 1000),
  cap_minor          bigint not null check (cap_minor > 0),
  minimum_minor      bigint not null default 0,
  lift_mode_allowed  boolean not null default false,
  window_hours       int not null default 24 check (window_hours between 1 and 168),
  channels           text[] not null default array['whatsapp', 'email', 'sms']
                       check (cardinality(channels) between 1 and 5
                              and channels <@ array['whatsapp', 'email', 'sms', 'rcs', 'instagram']),
  revenue_measure    text not null default 'subtotal' check (revenue_measure in ('subtotal', 'order_total')),
  version            int not null default 1,
  updated_by         uuid references admin_users(id),
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  check (minimum_minor between 0 and cap_minor),
  check (fixed_fee_minor <= cap_minor)
);
alter table outcome_plan_terms enable row level security;
alter table outcome_plan_terms force row level security;
drop policy if exists read_all on outcome_plan_terms;
create policy read_all on outcome_plan_terms for select to app_user, app_admin, app_definer using (true);
drop policy if exists staff_all on outcome_plan_terms;
create policy staff_all on outcome_plan_terms for all to app_staff using (true) with check (true);
revoke all on outcome_plan_terms from public;
grant select on outcome_plan_terms to app_user, app_admin, app_definer;
grant select, insert, update on outcome_plan_terms to app_staff;

-- ---------------------------------------------------------------------------------------------
-- 2. Enrolments
-- ---------------------------------------------------------------------------------------------
create table if not exists outcome_enrolments (
  id                          uuid primary key default app.uuid_v7(),
  workspace_id                uuid not null references workspaces(id) on delete cascade,
  plan_id                     uuid not null references plans(id),
  status                      text not null default 'active' check (status in ('pending', 'active', 'ended')),
  mode                        text not null default 'attributed' check (mode in ('attributed', 'lift')),
  lift_fallback_agreed        boolean not null default false,
  -- The terms and rules the brand agreed to (OutcomeTerms), unchanged by later console edits.
  terms                       jsonb not null check (jsonb_typeof(terms) = 'object' and pg_column_size(terms) < 4096),
  terms_version               int not null,
  channel                     text not null default 'direct' check (channel in ('direct', 'shopify')),
  shopify_subscription_gid    text check (shopify_subscription_gid is null or shopify_subscription_gid ~ '^gid://shopify/AppSubscription/[0-9]{1,20}$'),
  shopify_usage_line_item_gid text check (shopify_usage_line_item_gid is null or length(shopify_usage_line_item_gid) <= 200),
  started_at                  timestamptz not null default now(),
  ended_at                    timestamptz,
  agreed_by                   uuid not null references users(id),
  agreed_at                   timestamptz not null default now(),
  ended_by                    uuid references users(id),
  -- GST credit note for unused prepaid flat-plan days at opt-in.
  switch_credit_note_id       uuid,
  created_at                  timestamptz not null default now(),
  updated_at                  timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, switch_credit_note_id) references invoices (workspace_id, id),
  check ((status = 'ended') = (ended_at is not null)),
  check (mode = 'lift' or not lift_fallback_agreed)
);
create unique index if not exists outcome_enrolments_live_uq on outcome_enrolments (workspace_id)
  where status in ('pending', 'active');
create index if not exists outcome_enrolments_status_idx on outcome_enrolments (status, ended_at);

-- ---------------------------------------------------------------------------------------------
-- 3. Monthly statements and their orders
-- ---------------------------------------------------------------------------------------------
create table if not exists outcome_statements (
  id                        uuid primary key default app.uuid_v7(),
  workspace_id              uuid not null references workspaces(id) on delete restrict,
  enrolment_id              uuid not null,
  month                     date not null check (extract(day from month) = 1),
  period_start              timestamptz not null,
  period_end                timestamptz not null,
  status                    text not null default 'draft' check (status in ('draft', 'final', 'paid', 'void')),
  active_days               int not null check (active_days between 0 and 31),
  month_days                int not null check (month_days between 28 and 31),
  mode                      text not null check (mode in ('attributed', 'lift')),
  basis                     text not null check (basis in ('attributed', 'lift', 'lift_fallback', 'lift_waiting')),
  lift_share                numeric(7,6) check (lift_share is null or lift_share between 0 and 1),
  basis_note                text check (basis_note is null or length(basis_note) <= 500),
  orders_counted            int not null default 0,
  counted_minor             bigint not null default 0,
  deducted_minor            bigint not null default 0,
  -- Orders counted on an earlier statement and since refunded or returned (zero or negative).
  adjustments_minor         bigint not null default 0 check (adjustments_minor <= 0),
  basis_minor               bigint not null default 0 check (basis_minor >= 0),
  fixed_minor               bigint not null default 0,
  variable_minor            bigint not null default 0,
  cap_minor                 bigint not null default 0,
  minimum_minor             bigint not null default 0,
  adjustment_minor          bigint not null default 0,
  fee_minor                 bigint not null default 0 check (fee_minor >= 0),
  terms                     jsonb not null,
  invoice_id                uuid,
  -- Credit (with GST) netted off the payment: credit notes from disputes and plan switches.
  credit_applied_minor      bigint not null default 0 check (credit_applied_minor >= 0),
  payment_transaction_id    uuid,
  shopify_usage_record_gid  text check (shopify_usage_record_gid is null or length(shopify_usage_record_gid) <= 200),
  charge_error              text check (charge_error is null or length(charge_error) <= 300),
  due_at                    timestamptz,
  computed_at               timestamptz not null default now(),
  finalised_at              timestamptz,
  paid_at                   timestamptz,
  created_at                timestamptz not null default now(),
  updated_at                timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, enrolment_id, month),
  foreign key (workspace_id, enrolment_id) references outcome_enrolments (workspace_id, id),
  foreign key (workspace_id, invoice_id) references invoices (workspace_id, id),
  foreign key (workspace_id, payment_transaction_id) references payment_transactions (workspace_id, id),
  check (status = 'draft' or finalised_at is not null),
  check (period_end > period_start)
);
create index if not exists outcome_statements_ws_idx on outcome_statements (workspace_id, month desc);
create index if not exists outcome_statements_open_idx on outcome_statements (status, due_at) where status in ('draft', 'final');

create table if not exists outcome_statement_lines (
  id              uuid primary key default app.uuid_v7(),
  workspace_id    uuid not null references workspaces(id) on delete restrict,
  statement_id    uuid not null,
  order_id        uuid,
  order_number    text check (order_number is null or length(order_number) <= 40),
  placed_at       timestamptz not null,
  channel         text,
  campaign_id     uuid,
  journey_id      uuid,
  click_at        timestamptz,
  match_method    text,
  measure_minor   bigint not null default 0,
  refunded_minor  bigint not null default 0,
  counted_minor   bigint not null default 0,
  status          text not null check (status in ('counted', 'counted_late', 'excluded_cancelled', 'excluded_refunded',
                                                  'excluded_rto', 'excluded_cod_pending', 'excluded_channel',
                                                  'excluded_window', 'adjustment')),
  -- For counted_late and adjustment: the line on the earlier statement.
  ref_line_id     uuid,
  created_at      timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, statement_id) references outcome_statements (workspace_id, id) on delete cascade,
  foreign key (workspace_id, order_id) references orders (workspace_id, id) on delete set null (order_id),
  check (status <> 'adjustment' or counted_minor <= 0),
  check (status = 'adjustment' or counted_minor >= 0),
  check (status not in ('counted', 'counted_late') or counted_minor > 0)
);
create index if not exists outcome_statement_lines_stmt_idx on outcome_statement_lines (workspace_id, statement_id, placed_at);
create index if not exists outcome_statement_lines_order_idx on outcome_statement_lines (workspace_id, order_id);

-- ---------------------------------------------------------------------------------------------
-- 4. Disputes
-- ---------------------------------------------------------------------------------------------
create table if not exists outcome_disputes (
  id              uuid primary key default app.uuid_v7(),
  workspace_id    uuid not null references workspaces(id) on delete restrict,
  statement_id    uuid not null,
  line_id         uuid not null,
  reason          text not null check (reason in ('not_from_messages', 'refunded', 'returned', 'cod_not_paid', 'duplicate', 'other')),
  note            text check (note is null or length(note) <= 1000),
  status          text not null default 'open' check (status in ('open', 'accepted', 'rejected', 'credited')),
  raised_by       uuid not null references users(id),
  raised_at       timestamptz not null default now(),
  decided_by      uuid references admin_users(id),
  decided_at      timestamptz,
  decision_note   text check (decision_note is null or length(decision_note) <= 1000),
  -- Taxable credit (fee with the order minus fee without it), known once credited.
  credit_minor    bigint check (credit_minor is null or credit_minor >= 0),
  credit_note_id  uuid,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, statement_id) references outcome_statements (workspace_id, id),
  foreign key (workspace_id, line_id) references outcome_statement_lines (workspace_id, id),
  foreign key (workspace_id, credit_note_id) references invoices (workspace_id, id),
  check (status = 'open' or decided_at is not null),
  check (status <> 'rejected' or decision_note is not null)
);
create unique index if not exists outcome_disputes_line_uq on outcome_disputes (line_id) where status <> 'rejected';
create index if not exists outcome_disputes_queue_idx on outcome_disputes (status, raised_at);

select app.apply_tenant_rls('outcome_enrolments', 'select, insert, update');
select app.apply_tenant_rls('outcome_statements', 'select, insert, update');
select app.apply_tenant_rls('outcome_statement_lines', 'select, insert, delete');
select app.apply_tenant_rls('outcome_disputes', 'select, insert, update');

do $$
declare t text;
begin
  foreach t in array array['outcome_enrolments', 'outcome_statements', 'outcome_statement_lines', 'outcome_disputes']
  loop
    execute format('drop policy if exists staff_all on %I', t);
    execute format('create policy staff_all on %I for all to app_staff using (true) with check (true)', t);
  end loop;
end $$;
grant select on outcome_enrolments, outcome_statements, outcome_statement_lines to app_staff;
grant select, update on outcome_disputes to app_staff;

create or replace trigger outcome_plan_terms_updated_at before update on outcome_plan_terms for each row execute function app.set_updated_at();
create or replace trigger outcome_enrolments_updated_at before update on outcome_enrolments for each row execute function app.set_updated_at();
create or replace trigger outcome_statements_updated_at before update on outcome_statements for each row execute function app.set_updated_at();
create or replace trigger outcome_disputes_updated_at before update on outcome_disputes for each row execute function app.set_updated_at();

-- ---------------------------------------------------------------------------------------------
-- 5. Console
-- ---------------------------------------------------------------------------------------------

-- Every paid plan with its outcome terms (null when never set) and how many brands use them.
create or replace function app.op_terms_console(p_user uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer', 'support', 'sales']);
begin
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'planCode', p.code, 'planName', p.name, 'flatMonthlyMinor', round(coalesce(p.price_inr_monthly, 0) * 100)::bigint,
             'terms', case when t.plan_id is null then null else jsonb_build_object(
               'enabled', t.enabled, 'fixedFeeMinor', t.fixed_fee_minor, 'rateBp', t.rate_bp, 'capMinor', t.cap_minor,
               'minimumMinor', t.minimum_minor, 'liftModeAllowed', t.lift_mode_allowed,
               'rules', jsonb_build_object('windowHours', t.window_hours, 'channels', to_jsonb(t.channels), 'revenueMeasure', t.revenue_measure)) end,
             'version', t.version, 'updatedAt', t.updated_at,
             'enrolled', (select count(*) from outcome_enrolments e where e.plan_id = p.id and e.status = 'active'))
           order by p.sort_order)
      from plans p left join outcome_plan_terms t on t.plan_id = p.id
     where p.code in ('starter', 'growth', 'scale')), '[]');
end $$;

-- Owner only. p_t: OutcomeTerms as checked by cleanOutcomeTerms() in core. A change applies to
-- brands that opt in afterwards; enrolled brands keep the terms they agreed to.
create or replace function app.op_terms_save(p_user uuid, p_plan text, p_t jsonb, p_reason text)
returns jsonb
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner']); v_plan plans; v_ch text[];
begin
  select * into v_plan from plans where code = p_plan and code in ('starter', 'growth', 'scale');
  if v_plan.id is null then raise exception 'not found' using errcode = 'P0002'; end if;
  select coalesce(array_agg(x), '{}') into v_ch from jsonb_array_elements_text(coalesce(p_t #> '{rules,channels}', '[]')) x;
  insert into outcome_plan_terms (plan_id, enabled, fixed_fee_minor, rate_bp, cap_minor, minimum_minor, lift_mode_allowed,
                                  window_hours, channels, revenue_measure, updated_by)
  values (v_plan.id, coalesce((p_t ->> 'enabled')::boolean, false), (p_t ->> 'fixedFeeMinor')::bigint, (p_t ->> 'rateBp')::int,
          (p_t ->> 'capMinor')::bigint, (p_t ->> 'minimumMinor')::bigint, coalesce((p_t ->> 'liftModeAllowed')::boolean, false),
          (p_t #>> '{rules,windowHours}')::int, v_ch, coalesce(p_t #>> '{rules,revenueMeasure}', 'subtotal'), s.id)
  on conflict (plan_id) do update set
    enabled = excluded.enabled, fixed_fee_minor = excluded.fixed_fee_minor, rate_bp = excluded.rate_bp,
    cap_minor = excluded.cap_minor, minimum_minor = excluded.minimum_minor, lift_mode_allowed = excluded.lift_mode_allowed,
    window_hours = excluded.window_hours, channels = excluded.channels, revenue_measure = excluded.revenue_measure,
    updated_by = excluded.updated_by,
    version = outcome_plan_terms.version + case when (outcome_plan_terms.fixed_fee_minor, outcome_plan_terms.rate_bp,
              outcome_plan_terms.cap_minor, outcome_plan_terms.minimum_minor, outcome_plan_terms.lift_mode_allowed,
              outcome_plan_terms.window_hours, outcome_plan_terms.channels, outcome_plan_terms.revenue_measure)
              is distinct from (excluded.fixed_fee_minor, excluded.rate_bp, excluded.cap_minor, excluded.minimum_minor,
              excluded.lift_mode_allowed, excluded.window_hours, excluded.channels, excluded.revenue_measure) then 1 else 0 end;
  perform app.staff_log(s.id, 'billing.outcome_terms_saved', 'plan', p_plan, null, p_reason, p_t);
  return (select v from jsonb_array_elements(app.op_terms_console(p_user)) v where v ->> 'planCode' = p_plan);
end $$;

-- Owner only: outcome revenue by month and what is waiting.
create or replace function app.op_revenue_console(p_user uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner']);
begin
  return jsonb_build_object(
    'activeBrands', (select count(*) from outcome_enrolments where status = 'active'),
    'openDisputes', (select count(*) from outcome_disputes where status = 'open'),
    'unpaid', (select count(*) from outcome_statements where status = 'final' and due_at < now()),
    'months', coalesce((select jsonb_agg(m order by m ->> 'month' desc) from (
        select jsonb_build_object('month', to_char(st.month, 'YYYY-MM'), 'brands', count(distinct st.workspace_id),
                 'statements', count(*), 'final', count(*) filter (where st.status in ('final', 'paid')),
                 'paid', count(*) filter (where st.status = 'paid'),
                 'countedMinor', coalesce(sum(st.counted_minor + st.adjustments_minor), 0),
                 'feeMinor', coalesce(sum(st.fee_minor), 0),
                 'creditMinor', coalesce((select sum(d.credit_minor) from outcome_disputes d join outcome_statements s2 on s2.id = d.statement_id
                                          where s2.month = st.month and d.status = 'credited'), 0)) as m
          from outcome_statements st
         where st.month >= (date_trunc('month', now() at time zone 'Asia/Kolkata') - interval '12 months')::date
         group by st.month) x), '[]'));
end $$;

create or replace function app.op_dispute_json(d outcome_disputes)
returns jsonb
language sql stable security definer set search_path = public, app, pg_temp
as $$
  select jsonb_build_object('id', d.id, 'workspaceId', d.workspace_id, 'statementId', d.statement_id, 'lineId', d.line_id,
    'reason', d.reason, 'note', d.note, 'status', d.status, 'raisedAt', d.raised_at,
    'raisedBy', (select u.email from users u where u.id = d.raised_by),
    'decidedAt', d.decided_at, 'decisionNote', d.decision_note, 'creditMinor', d.credit_minor,
    'decidedBy', (select u.email from admin_users a join users u on u.id = a.user_id where a.id = d.decided_by),
    'brand', (select jsonb_build_object('id', w.id, 'name', w.name, 'slug', w.slug) from workspaces w where w.id = d.workspace_id),
    'month', (select to_char(s.month, 'YYYY-MM') from outcome_statements s where s.id = d.statement_id),
    'line', (select jsonb_build_object('orderNumber', l.order_number, 'placedAt', l.placed_at, 'channel', l.channel,
                      'countedMinor', l.counted_minor, 'refundedMinor', l.refunded_minor, 'matchMethod', l.match_method,
                      'clickAt', l.click_at, 'status', l.status,
                      'orderNow', (select jsonb_build_object('financialStatus', o.financial_status, 'cancelled', o.cancelled_at is not null,
                                                             'returned', o.returned_at is not null, 'refundedTotal', o.refunded_total,
                                                             'paymentMethod', o.payment_method)
                                     from orders o where o.id = l.order_id))
               from outcome_statement_lines l where l.id = d.line_id))
$$;

create or replace function app.op_disputes_console(p_user uuid, p_status text)
returns jsonb
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer', 'support']);
begin
  return coalesce((select jsonb_agg(app.op_dispute_json(d) order by (d.status = 'open') desc, d.raised_at)
                     from (select * from outcome_disputes where p_status is null or status = p_status
                            order by raised_at desc limit 300) d), '[]');
end $$;

-- Owner only: accept (a credit note follows from the app) or reject with a note for the brand.
create or replace function app.op_dispute_decide(p_user uuid, p_id uuid, p_accept boolean, p_note text)
returns jsonb
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner']); d outcome_disputes;
        v_note text := nullif(left(trim(coalesce(p_note, '')), 1000), '');
begin
  select * into d from outcome_disputes where id = p_id for update;
  if d.id is null then raise exception 'not found' using errcode = 'P0002'; end if;
  if d.status <> 'open' then raise exception 'already decided' using errcode = '55000'; end if;
  if not p_accept and v_note is null then raise exception 'reason required' using errcode = '22023'; end if;
  update outcome_disputes set status = case when p_accept then 'accepted' else 'rejected' end,
         decided_by = s.id, decided_at = now(), decision_note = v_note
   where id = p_id returning * into d;
  perform app.staff_log(s.id, case when p_accept then 'billing.outcome_dispute_accepted' else 'billing.outcome_dispute_rejected' end,
                        'outcome_dispute', p_id::text, d.workspace_id, v_note, jsonb_build_object('line_id', d.line_id));
  return app.op_dispute_json(d);
end $$;

-- Worker sweep: brands with an outcome enrolment, recent statements still open, or accepted
-- disputes waiting for a credit note.
create or replace function app.op_work_workspaces(p_limit int)
returns setof uuid
language sql stable security definer set search_path = public, app, pg_temp
as $$
  select workspace_id from (
    select workspace_id from outcome_enrolments where status in ('pending', 'active') or ended_at > now() - interval '75 days'
    union
    select workspace_id from outcome_statements where status in ('draft', 'final')
    union
    select workspace_id from outcome_disputes where status = 'accepted') x
  limit least(greatest(coalesce(p_limit, 500), 1), 2000)
$$;

do $$
declare f text;
begin
  foreach f in array array['app.op_terms_console(uuid)', 'app.op_terms_save(uuid, text, jsonb, text)',
                           'app.op_revenue_console(uuid)', 'app.op_dispute_json(outcome_disputes)',
                           'app.op_disputes_console(uuid, text)', 'app.op_dispute_decide(uuid, uuid, boolean, text)',
                           'app.op_work_workspaces(int)']
  loop
    execute format('alter function %s owner to app_staff', f);
    execute format('revoke all on function %s from public', f);
  end loop;
end $$;
grant execute on function app.op_terms_console(uuid), app.op_terms_save(uuid, text, jsonb, text),
  app.op_revenue_console(uuid), app.op_disputes_console(uuid, text), app.op_dispute_decide(uuid, uuid, boolean, text),
  app.op_work_workspaces(int)
to app_user;
grant execute on function app.op_dispute_json(outcome_disputes) to app_staff;

-- Console reads of invoices are already allowed (050); app_staff also reads the users and
-- workspaces it names (041).

-- Staff "view as brand" (103) may never touch outcome billing or send to groups (106). This is the
-- full list: later migrations that redefine it must keep every entry.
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
    'warehouse_exports', 'warehouse_export_watermarks', 'warehouse_export_runs', 'benchmark_settings',
    -- 106: sending to groups
    'wa_group_messages', 'wa_group_invites', 'wa_group_ops',
    -- 108: outcome billing
    'outcome_enrolments', 'outcome_statements', 'outcome_statement_lines', 'outcome_disputes'
  ]::text[]
$$;

commit;
