-- 033_cod_to_prepaid.sql — COD-to-prepaid nudge (FR-PBK-003, F-11C).
-- The payment link mechanism is still open (spike S-5: Shopify-native vs the merchant's own
-- gateway). Until it is decided, links come from a built-in TEST provider: a page on the link
-- domain where a tester "pays" without money moving, like the test store and test WhatsApp
-- number. Real providers plug in behind the same payment_links rows.
alter type payment_link_provider add value if not exists 'test';

begin;

-- Discount for paying online (merchant-set, default none): flat rupees, or a percentage with an
-- optional cap. How long a link stays payable.
alter table workspace_settings add column if not exists prepaid_discount_kind text not null default 'none';
alter table workspace_settings drop constraint if exists workspace_settings_prepaid_discount_kind_check;
alter table workspace_settings add constraint workspace_settings_prepaid_discount_kind_check
  check (prepaid_discount_kind in ('none', 'flat', 'percent'));
alter table workspace_settings add column if not exists prepaid_discount_value numeric(10,2);
alter table workspace_settings add column if not exists prepaid_discount_cap numeric(10,2);
alter table workspace_settings add column if not exists payment_link_hours int not null default 24;
alter table workspace_settings drop constraint if exists workspace_settings_prepaid_discount_check;
alter table workspace_settings add constraint workspace_settings_prepaid_discount_check check (
  (prepaid_discount_kind = 'none')
  or (prepaid_discount_kind = 'flat' and prepaid_discount_value > 0)
  or (prepaid_discount_kind = 'percent' and prepaid_discount_value > 0 and prepaid_discount_value <= 50
      and (prepaid_discount_cap is null or prepaid_discount_cap > 0)));
alter table workspace_settings drop constraint if exists workspace_settings_payment_link_hours_check;
alter table workspace_settings add constraint workspace_settings_payment_link_hours_check
  check (payment_link_hours between 1 and 72);

create index if not exists payment_links_enrollment_idx on payment_links (workspace_id, journey_enrollment_id)
  where journey_enrollment_id is not null;
create index if not exists payment_links_order_idx on payment_links (workspace_id, order_id);

-- The test pay page reads and settles a link by its token, before any workspace is known.
drop policy if exists definer_rw on payment_links;
create policy definer_rw on payment_links for all to app_definer using (true) with check (true);
grant select on payment_links to app_definer;
grant update (status, paid_at) on payment_links to app_definer;
drop policy if exists definer_ins on domain_events;
create policy definer_ins on domain_events for insert to app_definer with check (true);
grant insert on domain_events to app_definer;
grant select (id, workspace_id, order_number, cancelled_at) on orders to app_definer;
grant select (id, name) on workspaces to app_definer;

-- What the pay page shows. Null for an unknown token. Never personal data.
create or replace function app.test_payment_link(p_token text)
returns jsonb
language plpgsql stable security definer set search_path = public, app
as $$
declare
  r record;
begin
  if p_token is null or p_token !~ '^[A-Za-z0-9]{24}$' then
    return null;
  end if;
  select l.amount, l.discount_amount, l.currency, l.status, l.expires_at, l.paid_at,
         o.order_number, o.cancelled_at, w.name as shop
    into r
    from payment_links l
    join orders o on o.workspace_id = l.workspace_id and o.id = l.order_id
    join workspaces w on w.id = l.workspace_id
   where l.provider = 'test' and l.provider_link_id = p_token;
  if not found then
    return null;
  end if;
  return jsonb_build_object(
    'shop', r.shop,
    'order_number', r.order_number,
    'amount', r.amount,
    'discount', r.discount_amount,
    'currency', r.currency,
    'status', case
      when r.status = 'paid' then 'paid'
      when r.status <> 'created' or r.cancelled_at is not null then 'closed'
      when r.expires_at is not null and r.expires_at <= now() then 'expired'
      else 'open' end,
    'paid_at', r.paid_at);
end
$$;

-- Settle a test link: marks it paid and records payment_link.paid for the worker, which updates
-- the order and moves the journey on. Returns paid | already_paid | expired | closed | not_found.
create or replace function app.pay_test_payment_link(p_token text)
returns text
language plpgsql volatile security definer set search_path = public, app
as $$
declare
  l record;
begin
  if p_token is null or p_token !~ '^[A-Za-z0-9]{24}$' then
    return 'not_found';
  end if;
  select pl.id, pl.workspace_id, pl.order_id, pl.contact_id, pl.journey_enrollment_id, pl.status, pl.expires_at,
         pl.amount, pl.discount_amount, o.cancelled_at
    into l
    from payment_links pl
    join orders o on o.workspace_id = pl.workspace_id and o.id = pl.order_id
   where pl.provider = 'test' and pl.provider_link_id = p_token
   for update of pl;
  if not found then
    return 'not_found';
  end if;
  if l.status = 'paid' then
    return 'already_paid';
  end if;
  if l.status <> 'created' or l.cancelled_at is not null then
    return 'closed';
  end if;
  if l.expires_at is not null and l.expires_at <= now() then
    return 'expired';
  end if;
  update payment_links set status = 'paid', paid_at = now() where id = l.id;
  insert into domain_events (workspace_id, event_type, aggregate_type, aggregate_id, contact_id, payload)
  values (l.workspace_id, 'payment_link.paid', 'order', l.order_id, l.contact_id,
          jsonb_build_object('payment_link_id', l.id, 'enrollment_id', l.journey_enrollment_id,
                             'amount', l.amount, 'discount', l.discount_amount, 'provider', 'test'));
  return 'paid';
end
$$;

alter function app.test_payment_link(text) owner to app_definer;
alter function app.pay_test_payment_link(text) owner to app_definer;
revoke all on function app.test_payment_link(text) from public;
revoke all on function app.pay_test_payment_link(text) from public;
grant execute on function app.test_payment_link(text), app.pay_test_payment_link(text) to app_ingress, app_user;

commit;
