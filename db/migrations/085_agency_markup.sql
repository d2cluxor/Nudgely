-- 085: Agencies set their own markup on Nudgely's prices (E6).
--
-- An agency owner sets a markup for the brands it manages: a percentage on Nudgely's plan price,
-- a percentage on per-message (Meta) charges, and a fixed monthly fee per brand. One default for
-- all its brands (columns on partners) and an optional override per brand (agency_brand_markups,
-- an override replaces the default as a whole). Caps: 0–300% and ₹0–50,000 a month, mirrored in
-- packages/core agency-markup.ts.
--
-- How money flows (kept simple):
--   * Plan markup and the monthly fee: the brand pays the marked-up plan price to Nudgely through
--     the usual payment link (or Shopify Billing), and gets Nudgely's GST invoice for what it paid.
--     The server records the markup part of each payment at checkout ('quoted' row here); once the
--     payment is captured and invoiced, the row becomes 'pending' (owed to the agency). Nudgely
--     staff pay agencies outside the app and mark rows paid with a reference. No automatic payouts.
--   * Per-message markup: Meta bills WhatsApp fees to the brand's own Meta account, so Nudgely
--     never collects them. The per-message markup only changes the estimates the brand sees; the
--     agency bills that part to the brand itself. It is never in the payout ledger.
--
-- Brands never see markup rows: no grants to app_user on these tables, and the partners markup
-- columns are outside app_user's column grants. Brand-side server code asks for its own terms
-- through app.brand_markup_terms(), which only answers for the session's workspace.
-- Every markup change is written to agency_markup_log (not to the brand's audit log, which the
-- brand can read). Staff payouts are also written to platform_audit_logs.
--
-- Commission (069) is now worked out on the invoice amount without the markup, so an agency does
-- not earn Nudgely's commission on its own markup. The commission sweep also counts invoices with
-- purpose 'subscription' (what billing.ts writes), not only 'plan'.

begin;

-- Default markup on the agency ------------------------------------------------------------------
alter table partners add column if not exists markup_plan_percent numeric(5,2) not null default 0;
alter table partners add column if not exists markup_message_percent numeric(5,2) not null default 0;
alter table partners add column if not exists markup_monthly_fee numeric(12,2) not null default 0;
alter table partners add column if not exists markup_updated_at timestamptz;
alter table partners drop constraint if exists partners_markup_check;
alter table partners add constraint partners_markup_check check (
  markup_plan_percent between 0 and 300 and markup_message_percent between 0 and 300
  and markup_monthly_fee between 0 and 50000);

-- Per-brand override ----------------------------------------------------------------------------
create table if not exists agency_brand_markups (
  id               uuid primary key default app.uuid_v7(),
  workspace_id     uuid not null references workspaces(id) on delete cascade,
  partner_id       uuid not null references partners(id) on delete cascade,
  plan_percent     numeric(5,2) not null check (plan_percent between 0 and 300),
  message_percent  numeric(5,2) not null check (message_percent between 0 and 300),
  monthly_fee      numeric(12,2) not null check (monthly_fee between 0 and 50000),
  updated_by       uuid references users(id) on delete set null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (workspace_id, partner_id)
);
create unique index if not exists agency_brand_markups_ws_id_key on agency_brand_markups (workspace_id, id);
create index if not exists agency_brand_markups_partner_idx on agency_brand_markups (partner_id);
select app.apply_tenant_rls('agency_brand_markups', null);

-- Payout ledger: the markup part of each payment ----------------------------------------------
create table if not exists agency_markup_charges (
  id                      uuid primary key default app.uuid_v7(),
  workspace_id            uuid not null references workspaces(id) on delete cascade,
  partner_id              uuid not null references partners(id) on delete cascade,
  source                  text not null check (source in ('invoice', 'shopify')),
  payment_transaction_id  uuid,
  shopify_charge_id       uuid,
  invoice_id              uuid,
  period_start            date,
  period_end              date,
  base_amount             numeric(14,2) not null check (base_amount >= 0),   -- Nudgely's price, before GST
  amount                  numeric(14,2) not null check (amount > 0),         -- the agency's markup, before GST
  plan_percent            numeric(5,2) not null,
  monthly_fee             numeric(12,2) not null,
  status                  text not null default 'quoted' check (status in ('quoted', 'pending', 'paid', 'void')),
  quoted_at               timestamptz not null default now(),
  earned_at               timestamptz,
  paid_at                 timestamptz,
  paid_reference          text check (paid_reference is null or length(paid_reference) <= 120),
  created_at              timestamptz not null default now(),
  check (source <> 'invoice' or payment_transaction_id is not null),
  check (source <> 'shopify' or shopify_charge_id is not null),
  check (status <> 'paid' or (paid_at is not null and paid_reference is not null))
);
create unique index if not exists agency_markup_charges_ws_id_key on agency_markup_charges (workspace_id, id);
create unique index if not exists agency_markup_charges_payment_key on agency_markup_charges (payment_transaction_id)
  where payment_transaction_id is not null;
-- Shopify: one template row per charge (period_end null, stays 'quoted') and one row per 30-day period.
create unique index if not exists agency_markup_charges_shopify_key on agency_markup_charges (shopify_charge_id, period_end)
  nulls not distinct where shopify_charge_id is not null;
create index if not exists agency_markup_charges_partner_idx on agency_markup_charges (partner_id, status, earned_at desc);
alter table agency_markup_charges drop constraint if exists agency_markup_charges_payment_fk;
alter table agency_markup_charges add constraint agency_markup_charges_payment_fk
  foreign key (workspace_id, payment_transaction_id) references payment_transactions (workspace_id, id) on delete cascade;
alter table agency_markup_charges drop constraint if exists agency_markup_charges_invoice_fk;
alter table agency_markup_charges add constraint agency_markup_charges_invoice_fk
  foreign key (workspace_id, invoice_id) references invoices (workspace_id, id) on delete cascade;
alter table agency_markup_charges drop constraint if exists agency_markup_charges_shopify_fk;
alter table agency_markup_charges add constraint agency_markup_charges_shopify_fk
  foreign key (workspace_id, shopify_charge_id) references shopify_billing_charges (workspace_id, id) on delete cascade;
select app.apply_tenant_rls('agency_markup_charges', null);

-- Change log (agency-wide, so brand_id instead of workspace_id; never shown to brands) ------------
create table if not exists agency_markup_log (
  id           uuid primary key default app.uuid_v7(),
  partner_id   uuid not null references partners(id) on delete cascade,
  brand_id     uuid references workspaces(id) on delete set null,
  actor_user   uuid references users(id) on delete set null,
  actor_staff  uuid references admin_users(id) on delete set null,
  action       text not null check (action in ('markup.default', 'markup.brand', 'markup.brand_cleared', 'markup.payout')),
  before       jsonb,
  after        jsonb,
  created_at   timestamptz not null default now()
);
create index if not exists agency_markup_log_partner_idx on agency_markup_log (partner_id, created_at desc);
alter table agency_markup_log enable row level security;
alter table agency_markup_log force row level security;
revoke all on agency_markup_log from public, app_user, app_admin, app_ingress;

-- Policies and grants ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['agency_brand_markups', 'agency_markup_charges', 'agency_markup_log']
  loop
    execute format('drop policy if exists partner_read on %I', t);
    execute format('create policy partner_read on %I for select to app_partner using (true)', t);
    execute format('drop policy if exists partner_write on %I', t);
    execute format('create policy partner_write on %I for all to app_partner using (true) with check (true)', t);
    execute format('drop policy if exists staff_read on %I', t);
    execute format('create policy staff_read on %I for select to app_staff using (true)', t);
    execute format('grant select on %I to app_partner, app_staff', t);
  end loop;
  -- What the definer functions read to settle markup rows.
  foreach t in array array['payment_transactions', 'shopify_billing_charges']
  loop
    execute format('drop policy if exists partner_read on %I', t);
    execute format('create policy partner_read on %I for select to app_partner using (true)', t);
    execute format('grant select on %I to app_partner', t);
  end loop;
end $$;
grant insert, update, delete on agency_brand_markups to app_partner;
grant insert, update on agency_markup_charges to app_partner;
grant insert on agency_markup_log to app_partner;
grant update (markup_plan_percent, markup_message_percent, markup_monthly_fee, markup_updated_at) on partners to app_partner;

drop policy if exists staff_write on agency_markup_charges;
create policy staff_write on agency_markup_charges for update to app_staff using (true) with check (true);
grant update (status, paid_at, paid_reference) on agency_markup_charges to app_staff;
drop policy if exists staff_ins on agency_markup_log;
create policy staff_ins on agency_markup_log for insert to app_staff with check (true);
grant insert on agency_markup_log to app_staff;

-- Terms -----------------------------------------------------------------------------------------
-- A brand's markup: its override, else the agency default. Null without an active agency.
create or replace function app.markup_terms_for(p_ws uuid)
returns jsonb
language sql stable security definer set search_path = public, app
as $$
  select jsonb_build_object(
           'partner_id', p.id,
           'plan', coalesce(b.plan_percent, p.markup_plan_percent),
           'message', coalesce(b.message_percent, p.markup_message_percent),
           'fee', coalesce(b.monthly_fee, p.markup_monthly_fee),
           'override', b.id is not null)
    from workspaces w
    join partners p on p.id = w.partner_id and p.kind = 'agency' and p.status = 'active'
    left join agency_brand_markups b on b.workspace_id = w.id and b.partner_id = p.id
   where w.id = p_ws
$$;

-- Brand-side server code: the terms to price with, for the session's own workspace only.
create or replace function app.brand_markup_terms(p_ws uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app
as $$
declare t jsonb;
begin
  if p_ws is null or p_ws is distinct from app.current_workspace_id() then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  t := app.markup_terms_for(p_ws);
  return jsonb_build_object('plan', coalesce((t->>'plan')::numeric, 0), 'message', coalesce((t->>'message')::numeric, 0),
                            'fee', coalesce((t->>'fee')::numeric, 0));
end $$;

-- Checkout: notes the markup part of an open payment (direct) or a pending Shopify charge.
create or replace function app.agency_markup_quote(p_source text, p_ref uuid, p_base numeric, p_amount numeric)
returns boolean
language plpgsql volatile security definer set search_path = public, app
as $$
declare v_ws uuid := app.current_workspace_id(); t jsonb;
begin
  if v_ws is null then raise exception 'not allowed' using errcode = '42501'; end if;
  if p_source = 'invoice' then
    if not exists (select 1 from payment_transactions where id = p_ref and workspace_id = v_ws and status = 'created') then
      raise exception 'not found' using errcode = '22023';
    end if;
  elsif p_source = 'shopify' then
    if not exists (select 1 from shopify_billing_charges where id = p_ref and workspace_id = v_ws and status = 'pending') then
      raise exception 'not found' using errcode = '22023';
    end if;
  else
    raise exception 'bad source' using errcode = '22023';
  end if;
  t := app.markup_terms_for(v_ws);
  if t is null or coalesce(p_amount, 0) <= 0 then return false; end if;
  -- Never more than the terms allow (a year of fees at most), whatever the server sends.
  if p_base is null or p_base < 0
     or p_amount > p_base * (t->>'plan')::numeric / 100 + (t->>'fee')::numeric * 12 + 1 then
    raise exception 'bad markup' using errcode = '22023';
  end if;
  insert into agency_markup_charges (workspace_id, partner_id, source, payment_transaction_id, shopify_charge_id,
                                     base_amount, amount, plan_percent, monthly_fee)
  values (v_ws, (t->>'partner_id')::uuid, p_source, case when p_source = 'invoice' then p_ref end,
          case when p_source = 'shopify' then p_ref end, round(p_base, 2), round(p_amount, 2),
          (t->>'plan')::numeric, (t->>'fee')::numeric)
  on conflict do nothing;
  return true;
end $$;

-- Shopify: one ledger row per paid 30-day period of a live (non-test) charge.
create or replace function app.agency_markup_shopify_period(p_charge uuid, p_period_end timestamptz)
returns void
language plpgsql volatile security definer set search_path = public, app
as $$
declare v_ws uuid := app.current_workspace_id();
begin
  if v_ws is null then raise exception 'not allowed' using errcode = '42501'; end if;
  insert into agency_markup_charges (workspace_id, partner_id, source, shopify_charge_id, period_start, period_end,
                                     base_amount, amount, plan_percent, monthly_fee, status, quoted_at, earned_at)
  select q.workspace_id, q.partner_id, 'shopify', q.shopify_charge_id, (p_period_end - interval '30 days')::date,
         p_period_end::date, q.base_amount, q.amount, q.plan_percent, q.monthly_fee, 'pending', q.quoted_at, now()
    from agency_markup_charges q
    join shopify_billing_charges c on c.id = q.shopify_charge_id and c.workspace_id = q.workspace_id and not c.test
   where q.workspace_id = v_ws and q.shopify_charge_id = p_charge and q.period_end is null and q.status = 'quoted'
  on conflict do nothing;
end $$;

-- Worker: paid and invoiced payments make their markup owed; closed unpaid links void it.
create or replace function app.agency_markup_refresh()
returns int
language plpgsql volatile security definer set search_path = public, app
as $$
declare v_count int;
begin
  update agency_markup_charges c
     set status = 'pending', invoice_id = i.id, earned_at = coalesce(i.paid_at, now()),
         period_start = i.period_start, period_end = i.period_end
    from payment_transactions pt
    join invoices i on i.id = pt.invoice_id and i.workspace_id = pt.workspace_id and i.status = 'paid'
   where c.source = 'invoice' and c.status = 'quoted'
     and pt.id = c.payment_transaction_id and pt.workspace_id = c.workspace_id and pt.status = 'captured';
  get diagnostics v_count = row_count;

  update agency_markup_charges c set status = 'void'
    from payment_transactions pt
   where c.source = 'invoice' and c.status = 'quoted'
     and pt.id = c.payment_transaction_id and pt.workspace_id = c.workspace_id
     and (pt.status in ('failed', 'refunded')
          or (pt.status = 'created' and pt.expires_at is not null and pt.expires_at < now() - interval '1 day'));

  update agency_markup_charges c set status = 'void'
    from shopify_billing_charges s
   where c.source = 'shopify' and c.status = 'quoted' and c.period_end is null
     and s.id = c.shopify_charge_id and s.workspace_id = c.workspace_id
     and s.activated_at is null and s.status in ('declined', 'expired', 'cancelled');
  return v_count;
end $$;

-- Commission (069), now on the invoice amount without the agency's markup.
create or replace function app.partner_commissions_refresh()
returns int
language plpgsql volatile security definer set search_path = public, app
as $$
declare v_count int;
begin
  perform app.agency_markup_refresh();

  update partners p set paying_clients = x.n, tier = app.partner_tier_for(x.n),
                        rev_share_percent = coalesce(p.rev_share_override, app.partner_tier_rate(app.partner_tier_for(x.n)))
    from (select p2.id, (select count(*)::int from workspaces w where w.partner_id = p2.id and w.status = 'active'
                          and w.closed_at is null) as n
            from partners p2 where p2.kind = 'agency') x
   where p.id = x.id and (p.paying_clients <> x.n or p.tier <> app.partner_tier_for(x.n)
                          or p.rev_share_percent is distinct from coalesce(p.rev_share_override, app.partner_tier_rate(app.partner_tier_for(x.n))));

  insert into partner_commissions (partner_id, workspace_id, invoice_id, base_amount, rate_percent, amount, invoice_paid_at)
  select p.id, w.id, i.id, b.base, r.rate, floor(b.base * r.rate) / 100, i.paid_at
    from invoices i
    join workspaces w on w.id = i.workspace_id
    join partners p on p.id = w.partner_id and p.status = 'active'
    join partner_link_history h on h.partner_id = p.id and h.workspace_id = w.id
    cross join lateral (select coalesce(p.rev_share_override, app.partner_tier_rate(p.tier)) as rate) r
    cross join lateral (select i.subtotal - coalesce((select sum(m.amount) from agency_markup_charges m
                                                       where m.invoice_id = i.id and m.workspace_id = i.workspace_id
                                                         and m.status in ('pending', 'paid')), 0) as base) b
   where i.status = 'paid' and i.paid_at is not null and b.base > 0
     and coalesce(i.purpose, 'plan') in ('plan', 'subscription')
     and i.paid_at >= h.first_linked_at and i.paid_at < h.first_linked_at + interval '12 months'
     and not exists (select 1 from partner_commissions c where c.invoice_id = i.id)
  on conflict (invoice_id) do nothing;
  get diagnostics v_count = row_count;
  return v_count;
end $$;

-- Agency side ------------------------------------------------------------------------------------
create or replace function app.agency_markup_get(p_user uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app
as $$
declare m partner_members := app.partner_require(p_user, false);
begin
  return (select jsonb_build_object(
    'can_edit', m.role = 'owner',
    'default', jsonb_build_object('plan', p.markup_plan_percent, 'message', p.markup_message_percent,
                                  'fee', p.markup_monthly_fee, 'updated_at', p.markup_updated_at),
    'brands', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', w.id, 'name', w.name,
        'plan_code', (select pl.code from subscriptions s join plans pl on pl.id = s.plan_id
                       where s.workspace_id = w.id and s.status in ('trialing', 'active', 'past_due', 'paused')
                       order by s.created_at desc limit 1),
        'interval', (select s.interval from subscriptions s
                      where s.workspace_id = w.id and s.status in ('trialing', 'active', 'past_due', 'paused')
                      order by s.created_at desc limit 1),
        'override', case when b.id is null then null else
                      jsonb_build_object('plan', b.plan_percent, 'message', b.message_percent, 'fee', b.monthly_fee,
                                         'updated_at', b.updated_at) end)
        order by w.name)
        from workspaces w
        left join agency_brand_markups b on b.workspace_id = w.id and b.partner_id = m.partner_id
       where w.partner_id = m.partner_id and w.closed_at is null), '[]'::jsonb),
    'plans', coalesce((select jsonb_agg(jsonb_build_object('code', pl.code, 'name', pl.name,
                                                           'monthly', pl.price_inr_monthly, 'annual', pl.price_inr_annual)
                                        order by pl.sort_order)
                         from plans pl where pl.code in ('starter', 'growth', 'scale')), '[]'::jsonb),
    'log', coalesce((select jsonb_agg(x.r order by x.at desc) from (
        select jsonb_build_object('at', l.created_at, 'action', l.action, 'brand', w.name,
                                  'by', coalesce(u.email::text, case when l.actor_staff is not null then 'Nudgely' end),
                                  'before', l.before, 'after', l.after) as r, l.created_at as at
          from agency_markup_log l
          left join workspaces w on w.id = l.brand_id
          left join users u on u.id = l.actor_user
         where l.partner_id = m.partner_id order by l.created_at desc limit 30) x), '[]'::jsonb))
    from partners p where p.id = m.partner_id);
end $$;

-- Owner only. p_ws null: the default for all brands. p_clear: drop a brand's override.
create or replace function app.agency_markup_set(p_user uuid, p_ws uuid, p_plan numeric, p_message numeric,
                                                 p_fee numeric, p_clear boolean)
returns void
language plpgsql volatile security definer set search_path = public, app
as $$
declare m partner_members := app.partner_require(p_user, true); v_before jsonb; v_after jsonb;
begin
  if not coalesce(p_clear, false) and (
       p_plan is null or p_message is null or p_fee is null
       or p_plan not between 0 and 300 or p_message not between 0 and 300 or p_fee not between 0 and 50000
       or p_plan <> round(p_plan, 2) or p_message <> round(p_message, 2) or p_fee <> round(p_fee, 2)) then
    raise exception 'bad markup' using errcode = '22023';
  end if;
  if p_ws is null then
    if coalesce(p_clear, false) then raise exception 'bad markup' using errcode = '22023'; end if;
    select jsonb_build_object('plan', markup_plan_percent, 'message', markup_message_percent, 'fee', markup_monthly_fee)
      into v_before from partners where id = m.partner_id;
    update partners set markup_plan_percent = p_plan, markup_message_percent = p_message, markup_monthly_fee = p_fee,
                        markup_updated_at = now()
     where id = m.partner_id;
    v_after := jsonb_build_object('plan', p_plan, 'message', p_message, 'fee', p_fee);
    insert into agency_markup_log (partner_id, actor_user, action, before, after)
    values (m.partner_id, p_user, 'markup.default', v_before, v_after);
    return;
  end if;
  if not exists (select 1 from workspaces where id = p_ws and partner_id = m.partner_id and closed_at is null) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select jsonb_build_object('plan', plan_percent, 'message', message_percent, 'fee', monthly_fee)
    into v_before from agency_brand_markups where workspace_id = p_ws and partner_id = m.partner_id;
  if coalesce(p_clear, false) then
    if v_before is null then return; end if;
    delete from agency_brand_markups where workspace_id = p_ws and partner_id = m.partner_id;
    insert into agency_markup_log (partner_id, brand_id, actor_user, action, before, after)
    values (m.partner_id, p_ws, p_user, 'markup.brand_cleared', v_before, null);
    return;
  end if;
  insert into agency_brand_markups (workspace_id, partner_id, plan_percent, message_percent, monthly_fee, updated_by)
  values (p_ws, m.partner_id, p_plan, p_message, p_fee, p_user)
  on conflict (workspace_id, partner_id) do update
     set plan_percent = excluded.plan_percent, message_percent = excluded.message_percent,
         monthly_fee = excluded.monthly_fee, updated_by = excluded.updated_by, updated_at = now();
  v_after := jsonb_build_object('plan', p_plan, 'message', p_message, 'fee', p_fee);
  insert into agency_markup_log (partner_id, brand_id, actor_user, action, before, after)
  values (m.partner_id, p_ws, p_user, 'markup.brand', v_before, v_after);
end $$;

-- Earnings from markup: the ledger (owed and paid) and WhatsApp message counts for the per-message
-- markup the agency bills itself (last three calendar months, India time).
create or replace function app.agency_markup_earnings(p_user uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app
as $$
declare m partner_members := app.partner_require(p_user, false);
        v_from timestamptz := (date_trunc('month', now() at time zone 'Asia/Kolkata') - interval '2 months') at time zone 'Asia/Kolkata';
begin
  return jsonb_build_object(
    'pending', coalesce((select sum(amount) from agency_markup_charges where partner_id = m.partner_id and status = 'pending'), 0),
    'paid', coalesce((select sum(amount) from agency_markup_charges where partner_id = m.partner_id and status = 'paid'), 0),
    'rows', coalesce((select jsonb_agg(x.r order by x.at desc) from (
        select jsonb_build_object('id', c.id, 'brand_id', w.id, 'brand', w.name, 'source', c.source,
                                  'invoice', i.invoice_number, 'period_start', c.period_start, 'period_end', c.period_end,
                                  'earned_at', c.earned_at, 'base', c.base_amount, 'amount', c.amount,
                                  'status', c.status, 'paid_at', c.paid_at, 'reference', c.paid_reference) as r,
               c.earned_at as at
          from agency_markup_charges c
          join workspaces w on w.id = c.workspace_id
          left join invoices i on i.id = c.invoice_id and i.workspace_id = c.workspace_id
         where c.partner_id = m.partner_id and c.status in ('pending', 'paid')
         order by c.earned_at desc limit 500) x), '[]'::jsonb),
    'usage', coalesce((select jsonb_agg(jsonb_build_object('brand_id', u.id, 'brand', u.name, 'month', u.month,
                                                           'category', u.category, 'messages', u.n, 'message_percent', u.pct)
                                        order by u.month desc, u.name, u.category)
        from (select w.id, w.name, to_char(g.sent_at at time zone 'Asia/Kolkata', 'YYYY-MM') as month,
                     g.pricing_category as category, count(*)::int as n,
                     coalesce((app.markup_terms_for(w.id)->>'message')::numeric, 0) as pct
                from workspaces w
                join messages g on g.workspace_id = w.id
               where w.partner_id = m.partner_id and w.closed_at is null
                 and g.channel = 'whatsapp' and g.billable is not false and g.sent_at >= v_from
                 and g.status in ('sent', 'delivered', 'read')
                 and g.pricing_category in ('marketing', 'utility', 'authentication')
               group by w.id, w.name, 3, g.pricing_category) u), '[]'::jsonb));
end $$;

-- Console (staff) --------------------------------------------------------------------------------
create or replace function app.staff_markups(p_user uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer', 'sales', 'support']);
begin
  return coalesce((select jsonb_agg(jsonb_build_object(
      'partner_id', p.id, 'name', p.name, 'code', p.code,
      'default', jsonb_build_object('plan', p.markup_plan_percent, 'message', p.markup_message_percent, 'fee', p.markup_monthly_fee),
      'overrides', coalesce((select jsonb_agg(jsonb_build_object('brand', w.name, 'plan', b.plan_percent,
                                                                'message', b.message_percent, 'fee', b.monthly_fee)
                                              order by w.name)
                               from agency_brand_markups b join workspaces w on w.id = b.workspace_id
                              where b.partner_id = p.id and w.partner_id = p.id), '[]'::jsonb),
      'pending', coalesce((select sum(amount) from agency_markup_charges c where c.partner_id = p.id and c.status = 'pending'), 0),
      'paid', coalesce((select sum(amount) from agency_markup_charges c where c.partner_id = p.id and c.status = 'paid'), 0),
      'rows', coalesce((select jsonb_agg(x.r order by x.at desc) from (
          select jsonb_build_object('brand', w.name, 'source', c.source, 'invoice', i.invoice_number,
                                    'period_start', c.period_start, 'earned_at', c.earned_at,
                                    'base', c.base_amount, 'amount', c.amount, 'status', c.status,
                                    'paid_at', c.paid_at, 'reference', c.paid_reference) as r, c.earned_at as at
            from agency_markup_charges c
            join workspaces w on w.id = c.workspace_id
            left join invoices i on i.id = c.invoice_id and i.workspace_id = c.workspace_id
           where c.partner_id = p.id and c.status in ('pending', 'paid')
           order by c.earned_at desc limit 50) x), '[]'::jsonb))
    order by p.created_at desc)
    from partners p where p.kind = 'agency'), '[]'::jsonb);
end $$;

create or replace function app.staff_markup_mark_paid(p_user uuid, p_partner uuid, p_reference text)
returns jsonb
language plpgsql volatile security definer set search_path = public, app
as $$
declare s admin_users := app.staff_require(p_user, array['owner']); v_n int; v_sum numeric;
begin
  if length(trim(coalesce(p_reference, ''))) < 3 then
    raise exception 'reason required' using errcode = '22023';
  end if;
  with u as (
    update agency_markup_charges set status = 'paid', paid_at = now(), paid_reference = left(trim(p_reference), 120)
     where partner_id = p_partner and status = 'pending' returning amount)
  select count(*), coalesce(sum(amount), 0) into v_n, v_sum from u;
  if v_n > 0 then
    perform app.staff_log(s.id, 'partner.markup_payout', 'partner', p_partner::text, null, p_reference,
                          jsonb_build_object('rows', v_n, 'amount', v_sum));
    insert into agency_markup_log (partner_id, actor_staff, action, after)
    values (p_partner, s.id, 'markup.payout', jsonb_build_object('rows', v_n, 'amount', v_sum, 'reference', left(trim(p_reference), 120)));
  end if;
  return jsonb_build_object('rows', v_n, 'amount', v_sum);
end $$;

-- Ownership and grants ---------------------------------------------------------------------------
do $$
declare f text;
begin
  foreach f in array array[
    'app.markup_terms_for(uuid)', 'app.brand_markup_terms(uuid)',
    'app.agency_markup_quote(text, uuid, numeric, numeric)', 'app.agency_markup_shopify_period(uuid, timestamptz)',
    'app.agency_markup_refresh()', 'app.partner_commissions_refresh()', 'app.agency_markup_get(uuid)',
    'app.agency_markup_set(uuid, uuid, numeric, numeric, numeric, boolean)', 'app.agency_markup_earnings(uuid)']
  loop
    execute format('alter function %s owner to app_partner', f);
    execute format('revoke all on function %s from public', f);
  end loop;
  foreach f in array array['app.staff_markups(uuid)', 'app.staff_markup_mark_paid(uuid, uuid, text)']
  loop
    execute format('alter function %s owner to app_staff', f);
    execute format('revoke all on function %s from public', f);
  end loop;
end $$;

grant execute on function
  app.brand_markup_terms(uuid), app.agency_markup_quote(text, uuid, numeric, numeric),
  app.agency_markup_shopify_period(uuid, timestamptz), app.partner_commissions_refresh(),
  app.agency_markup_get(uuid), app.agency_markup_set(uuid, uuid, numeric, numeric, numeric, boolean),
  app.agency_markup_earnings(uuid), app.staff_markups(uuid), app.staff_markup_mark_paid(uuid, uuid, text)
to app_user;
grant execute on function app.markup_terms_for(uuid), app.agency_markup_refresh() to app_partner;
grant execute on function app.current_workspace_id() to app_partner;

commit;
