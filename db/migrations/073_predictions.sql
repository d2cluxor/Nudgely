-- 073: customer predictions (BUILD-PLAN C6): predicted value over the next year, churn risk
-- (from the chance the customer is still "alive", BG/NBD) and the predicted next order date.
--
-- * Per-contact values live on contacts, written by the nightly predictions run (after RFM).
-- * prediction_runs keeps one row per run: which model was used (bgnbd, or the simple
--   heuristic for small stores), its parameters, totals per risk band and a holdout check of
--   how good the predictions were. Aggregates only, no PII.
-- * Journey triggers: churn_risk_high (a customer moves into high churn risk) and order_due
--   (their predicted next order date arrives).

begin;

alter table contacts add column if not exists predicted_value numeric(14,2) check (predicted_value is null or predicted_value >= 0);
alter table contacts add column if not exists p_alive numeric(5,4) check (p_alive is null or p_alive between 0 and 1);
alter table contacts add column if not exists churn_risk text check (churn_risk is null or churn_risk in ('low', 'medium', 'high'));
alter table contacts add column if not exists expected_orders_90d numeric(8,3) check (expected_orders_90d is null or expected_orders_90d >= 0);
alter table contacts add column if not exists next_order_on date;
alter table contacts add column if not exists predicted_at timestamptz;
-- When the last "order due" reminder event went out: one per buying cycle (reset by a new order).
alter table contacts add column if not exists due_notified_at timestamptz;
create index if not exists contacts_ws_churn_idx on contacts (workspace_id, churn_risk) where churn_risk is not null;
create index if not exists contacts_ws_next_order_idx on contacts (workspace_id, next_order_on) where next_order_on is not null;

create table if not exists prediction_runs (
  id                uuid primary key default app.uuid_v7(),
  workspace_id      uuid not null references workspaces(id) on delete cascade,
  computed_at       timestamptz not null default now(),
  model             text not null check (model in ('bgnbd', 'heuristic')),
  reason            text check (reason is null or length(reason) <= 60),
  params            jsonb not null default '{}' check (jsonb_typeof(params) = 'object'),
  horizon_days      int not null check (horizon_days between 30 and 1095),
  customers         int not null check (customers >= 0),
  repeat_customers  int not null check (repeat_customers >= 0),
  median_gap_days   numeric(8,1),
  totals            jsonb not null default '{}' check (jsonb_typeof(totals) = 'object'),  -- {predicted_value, by_risk: {low: {contacts, value}, ...}, due_30d}
  backtest          jsonb check (backtest is null or jsonb_typeof(backtest) = 'object'),
  duration_ms       int,
  trigger           text not null check (trigger in ('schedule', 'manual')),
  unique (workspace_id, id)
);
create index if not exists prediction_runs_ws_idx on prediction_runs (workspace_id, computed_at desc);
select app.apply_tenant_rls('prediction_runs', 'select, insert, delete');

create or replace function app.journey_trigger_types()
returns text[] language sql immutable as $$
  select array['checkout_abandoned', 'order_created', 'order_cod_created', 'order_cod_confirmed', 'order_paid', 'order_cancelled',
               'fulfillment_created', 'fulfillment_status_changed', 'customer_created', 'marketing_consent_granted',
               'product_viewed', 'cart_updated', 'segment_entered', 'api_event', 'date_attribute',
               'back_in_stock', 'price_drop', 'birthday',
               'loyalty_points_earned', 'loyalty_points_expiring', 'loyalty_coupon_issued',
               'loyalty_tier_changed', 'loyalty_referral_reward',
               'delivery_failed', 'review_created',
               'ticket_created', 'ticket_resolved',
               'churn_risk_high', 'order_due']::text[]
$$;

commit;
