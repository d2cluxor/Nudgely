-- 115: Outcome pricing for Shopify-billed brands: a Nudgely GST invoice when Shopify can no longer
-- charge the last month, and credit for a fixed fee Shopify billed after switching back.
--
-- 1. outcome_statements.charge_path: how a final statement's fee was (or is being) collected.
--    'invoice'          Nudgely GST invoice paid through the gateway (direct-billed brands).
--    'shopify_usage'    a Shopify usage record (Shopify-billed brands, migration 111).
--    'invoice_fallback' the app was uninstalled, or the Shopify charge was cancelled, before the
--                       month's usage charge was made: the uncharged part (the fee less the fixed
--                       fee Shopify already billed, less dispute credit) is billed on a Nudgely GST
--                       invoice instead and paid through the gateway like a direct statement.
--    fallback_state: 'awaiting_billing_details' (no billing profile yet: no invoice number is
--    used until the details exist, then the invoice is issued), 'invoiced', or 'nothing_due'.
--    fallback_reason: 'uninstalled' or 'cancelled'.
-- 2. outcome_statements.overlap_credit_minor: a 30-day fixed fee Shopify billed after the brand
--    switched back (the subscription stays open until the last month is charged), credited on
--    the final month's charge where possible.
-- 3. outcome_enrolments.shopify_ended_at: when the Shopify charge stopped (we cancelled it, the
--    merchant cancelled it, or the app was uninstalled). Fixed fees Shopify bills between the
--    opt-out and this time are the ones credited.
-- 4. app.op_fallback_console(): the console's list of fallback invoices.
--
-- No new tables. Money columns are integer paise.

begin;

alter table outcome_statements add column if not exists charge_path text;
alter table outcome_statements add column if not exists fallback_state text;
alter table outcome_statements add column if not exists fallback_reason text;
alter table outcome_statements add column if not exists fallback_at timestamptz;
alter table outcome_statements add column if not exists overlap_credit_minor bigint not null default 0;
alter table outcome_enrolments add column if not exists shopify_ended_at timestamptz;

do $$ begin
  alter table outcome_statements add constraint outcome_statements_charge_path_check
    check (charge_path is null or charge_path in ('invoice', 'shopify_usage', 'invoice_fallback'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table outcome_statements add constraint outcome_statements_fallback_state_check
    check (fallback_state is null or fallback_state in ('awaiting_billing_details', 'invoiced', 'nothing_due'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table outcome_statements add constraint outcome_statements_fallback_reason_check
    check (fallback_reason is null or fallback_reason in ('uninstalled', 'cancelled'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table outcome_statements add constraint outcome_statements_fallback_shape_check
    check ((charge_path = 'invoice_fallback') = (fallback_state is not null and fallback_at is not null)
           and (fallback_state is distinct from 'invoiced' or invoice_id is not null));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table outcome_statements add constraint outcome_statements_overlap_check check (overlap_credit_minor >= 0);
exception when duplicate_object then null; end $$;

-- Statements from 108/111.
update outcome_statements s set charge_path = 'invoice'
  from outcome_enrolments e
 where e.id = s.enrolment_id and e.channel = 'direct' and s.invoice_id is not null and s.charge_path is null;
update outcome_statements s set charge_path = 'shopify_usage'
  from outcome_enrolments e
 where e.id = s.enrolment_id and e.channel = 'shopify' and s.shopify_usage_record_gid is not null and s.charge_path is null;
update outcome_enrolments set shopify_ended_at = shopify_cancelled_at
 where shopify_ended_at is null and shopify_cancelled_at is not null;

create index if not exists outcome_statements_fallback_idx on outcome_statements (fallback_state)
  where charge_path = 'invoice_fallback';

-- Console: every fallback invoice, newest first (owner, developer, support).
create or replace function app.op_fallback_console(p_user uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer', 'support']);
begin
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'statementId', st.id, 'month', to_char(st.month, 'YYYY-MM'), 'status', st.status,
             'state', st.fallback_state, 'reason', st.fallback_reason, 'at', st.fallback_at,
             'feeMinor', st.fee_minor, 'overlapCreditMinor', st.overlap_credit_minor,
             'invoiceNumber', i.invoice_number, 'invoiceTotalMinor', case when i.id is null then null else round(i.total * 100)::bigint end,
             'dueAt', st.due_at, 'paidAt', st.paid_at,
             'brand', jsonb_build_object('id', w.id, 'name', w.name, 'slug', w.slug))
           order by st.fallback_at desc)
      from (select * from outcome_statements where charge_path = 'invoice_fallback' order by fallback_at desc limit 300) st
      join workspaces w on w.id = st.workspace_id
      left join invoices i on i.id = st.invoice_id), '[]');
end $$;

alter function app.op_fallback_console(uuid) owner to app_staff;
revoke all on function app.op_fallback_console(uuid) from public;
grant execute on function app.op_fallback_console(uuid) to app_user;

commit;
