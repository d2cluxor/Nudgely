-- 098: Max price per marketing message (G11), pay in chat through Meta's India Payments API per
-- WhatsApp number (G12), and link-open tracking from Meta's landing_page_view webhook (A6).
--
-- G11 Max price (Meta Marketing Messages API, open beta since Oct 2026):
--   * max_price_settings: one row per brand. The brand's default cap per DELIVERED marketing
--     message (paise), what to do where Meta does not offer max price (error 131065: send at the
--     normal rate, or skip), and an optional higher cap for likely buyers (prediction scores).
--   * campaigns.max_price_mode/max_price_paise/max_price_buyer_paise: per campaign ('default'
--     follows the brand, 'off', or 'custom').
--   * templates.max_price_bid: what we last set on the template at Meta (optimization_spec
--     bid_amount: paise per 1,000 deliveries). Meta's cap lives on the template; each message
--     scales it with bid_spec.per_message_bid_multiplier (cap / template cap).
--   * messages.max_price_paise: the cap used for that message; cost_amount/cost_currency: what
--     Meta's delivered/read webhook says the message cost (pricing.cost, in rupees).
--
-- G12 Pay in chat:
--   * wa_pay_configs: the payment configuration name per WhatsApp number (WABA); a number with
--     no row uses the brand default in wa_pay_settings.
--   * wa_payment_requests.reconciled_at/reconcile_result: the daily reconciliation pass.
--   * payment_refunds may refund an in-chat payment (wa_payment_request_id) through the brand's
--     connected gateway (E1), not only a payment link.
--
-- A6 Link opens:
--   * link_clicks.meta_click_id: the click id Meta appends to our short link when a customer
--     opens it from a Marketing Messages API message; app.follow_short_link_mm records it.
--   * mm_link_events: Meta's click and landing_page_view events, deduped, mapped to our
--     message, short link, campaign and template once we can.

begin;

-- ---------------------------------------------------------------------------
-- G11 Max price
-- ---------------------------------------------------------------------------
create table if not exists max_price_settings (
  workspace_id          uuid primary key references workspaces (id) on delete cascade,
  enabled               boolean not null default false,
  -- Cap per delivered marketing message, in paise (₹0.10 to ₹20).
  default_cap_paise     int check (default_cap_paise is null or default_cap_paise between 10 and 2000),
  -- 131065 (max price not offered in the customer's country): send at the normal rate or skip.
  unavailable_action    text not null default 'send_uncapped' check (unavailable_action in ('send_uncapped', 'skip')),
  -- Optional higher cap for likely buyers (prediction scores); null = one cap for everyone.
  buyer_cap_paise       int check (buyer_cap_paise is null or buyer_cap_paise between 10 and 2000),
  -- Countries where Meta answered 131065 (ISO 3166-1 alpha-2), learned from sends.
  unsupported_countries text[] not null default '{}',
  updated_by            uuid,
  updated_at            timestamptz not null default now(),
  check (not enabled or default_cap_paise is not null),
  check (buyer_cap_paise is null or default_cap_paise is null or buyer_cap_paise >= default_cap_paise)
);
select app.apply_tenant_rls('max_price_settings', 'select, insert, update');

alter table campaigns add column if not exists max_price_mode text not null default 'default';
alter table campaigns add column if not exists max_price_paise int;
alter table campaigns add column if not exists max_price_buyer_paise int;
alter table campaigns drop constraint if exists campaigns_max_price_chk;
alter table campaigns add constraint campaigns_max_price_chk check (
  max_price_mode in ('default', 'off', 'custom')
  and (max_price_paise is null or max_price_paise between 10 and 2000)
  and (max_price_buyer_paise is null or max_price_buyer_paise between 10 and 2000)
  and (max_price_mode <> 'custom' or max_price_paise is not null)
  and (max_price_buyer_paise is null or max_price_paise is null or max_price_buyer_paise >= max_price_paise));

alter table templates add column if not exists max_price_bid int;
alter table templates add column if not exists max_price_set_at timestamptz;
alter table templates drop constraint if exists templates_max_price_bid_chk;
alter table templates add constraint templates_max_price_bid_chk
  check (max_price_bid is null or max_price_bid between 1 and 2000000000);

-- Skip reason for "Meta does not offer max price there and the brand chose to skip"
-- (additive, so other migrations' additions are kept).
do $do$
declare cur text[] := app.skip_reasons();
begin
  if not ('max_price_unavailable' = any (cur)) then
    cur := cur || 'max_price_unavailable'::text;
    execute format('create or replace function app.skip_reasons() returns text[] language sql immutable as %L',
                   format('select %L::text[]', cur));
  end if;
end $do$;

alter table messages add column if not exists max_price_paise int;
alter table messages add column if not exists cost_amount numeric(12, 5);
alter table messages add column if not exists cost_currency text;
alter table messages drop constraint if exists messages_max_price_chk;
alter table messages add constraint messages_max_price_chk check (
  (max_price_paise is null or max_price_paise between 1 and 20000)
  and (cost_amount is null or cost_amount >= 0)
  and (cost_currency is null or cost_currency ~ '^[A-Z]{3}$'));

-- ---------------------------------------------------------------------------
-- G12 Pay in chat
-- ---------------------------------------------------------------------------
create table if not exists wa_pay_configs (
  workspace_id        uuid not null references workspaces (id) on delete cascade,
  channel_account_id  uuid not null,
  provider            text not null check (provider in ('razorpay', 'payu', 'billdesk', 'zaakpay', 'upi')),
  configuration_name  text not null check (length(configuration_name) between 1 and 60 and configuration_name ~ '^[A-Za-z0-9 _.-]+$'),
  updated_by          uuid,
  updated_at          timestamptz not null default now(),
  primary key (workspace_id, channel_account_id),
  foreign key (workspace_id, channel_account_id) references channel_accounts (workspace_id, id) on delete cascade
);
select app.apply_tenant_rls('wa_pay_configs', 'select, insert, update, delete');

alter table wa_payment_requests add column if not exists reconciled_at timestamptz;
alter table wa_payment_requests add column if not exists reconcile_result text;
alter table wa_payment_requests drop constraint if exists wa_payment_requests_reconcile_chk;
alter table wa_payment_requests add constraint wa_payment_requests_reconcile_chk
  check (reconcile_result is null or reconcile_result in ('ok', 'paid_late', 'not_paid', 'mismatch', 'error'));
create index if not exists wa_payment_requests_reconcile_idx on wa_payment_requests (workspace_id, created_at)
  where reconciled_at is null and status in ('paid', 'expired');

-- Brands with in-chat payments to reconcile (the daily pass; ids only): paid or expired in the
-- last 3 days and not reconciled yet.
create or replace function app.workspaces_with_wa_reconcile_work(p_limit int default 500)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select distinct r.workspace_id from wa_payment_requests r
   where r.reconciled_at is null and r.status in ('paid', 'expired')
     and r.created_at > now() - interval '10 days'
     and coalesce(r.paid_at, r.expires_at) between now() - interval '3 days' and now() - interval '30 minutes'
   limit least(greatest(p_limit, 1), 1000)
$$;
grant select (workspace_id, status, created_at, paid_at, expires_at, reconciled_at) on wa_payment_requests to app_definer;
alter function app.workspaces_with_wa_reconcile_work(int) owner to app_definer;
revoke all on function app.workspaces_with_wa_reconcile_work(int) from public;
grant execute on function app.workspaces_with_wa_reconcile_work(int) to app_user;

alter table payment_refunds alter column payment_link_id drop not null;
alter table payment_refunds add column if not exists wa_payment_request_id uuid;
alter table payment_refunds drop constraint if exists payment_refunds_wa_request_fk;
alter table payment_refunds add constraint payment_refunds_wa_request_fk foreign key (workspace_id, wa_payment_request_id)
  references wa_payment_requests (workspace_id, id) on delete cascade;
alter table payment_refunds drop constraint if exists payment_refunds_target_chk;
alter table payment_refunds add constraint payment_refunds_target_chk
  check ((payment_link_id is null) <> (wa_payment_request_id is null));
create index if not exists payment_refunds_wa_request_idx on payment_refunds (workspace_id, wa_payment_request_id)
  where wa_payment_request_id is not null;

-- ---------------------------------------------------------------------------
-- A6 Link opens (Meta click and landing_page_view events)
-- ---------------------------------------------------------------------------
alter table link_clicks add column if not exists meta_click_id text;
alter table link_clicks drop constraint if exists link_clicks_meta_click_id_chk;
alter table link_clicks add constraint link_clicks_meta_click_id_chk
  check (meta_click_id is null or meta_click_id ~ '^[A-Za-z0-9_.:-]{1,200}$');
create index if not exists link_clicks_meta_click_idx on link_clicks (workspace_id, meta_click_id) where meta_click_id is not null;
grant insert (meta_click_id) on link_clicks to app_definer;

-- Same as app.follow_short_link, and keeps the click id Meta appended to the URL.
create or replace function app.follow_short_link_mm(p_code text, p_bot boolean, p_click_id text)
returns text
language plpgsql
volatile
security definer
set search_path = public, app
as $$
declare
  l record;
  cid text := case when p_click_id ~ '^[A-Za-z0-9_.:-]{1,200}$' then p_click_id end;
begin
  if p_code is null or p_code !~ '^[A-Za-z0-9]{10}$' then
    return null;
  end if;
  select s.id, s.workspace_id, s.destination_url into l
    from short_links s
   where s.code = p_code and (s.expires_at is null or s.expires_at > now());
  if not found then
    return null;
  end if;
  insert into link_clicks (workspace_id, short_link_id, bot_suspected, meta_click_id) values (l.workspace_id, l.id, p_bot, cid);
  if not p_bot then
    update short_links
       set click_count = click_count + 1,
           first_clicked_at = coalesce(first_clicked_at, now()),
           last_clicked_at = now()
     where id = l.id;
  end if;
  return l.destination_url;
end
$$;
alter function app.follow_short_link_mm(text, boolean, text) owner to app_definer;
revoke all on function app.follow_short_link_mm(text, boolean, text) from public;
grant execute on function app.follow_short_link_mm(text, boolean, text) to app_ingress, app_user;

create table if not exists mm_link_events (
  id                  uuid primary key default app.uuid_v7(),
  workspace_id        uuid not null references workspaces (id) on delete cascade,
  channel_account_id  uuid,
  action              text not null check (action in ('click', 'landing_page_view')),
  -- Meta's retries and repeats collapse onto one row.
  dedupe_key          text not null check (length(dedupe_key) between 1 and 300),
  tracking_token      text check (length(tracking_token) <= 500),
  click_id            text check (length(click_id) <= 200),
  click_component     text check (length(click_component) <= 20),
  product_id          text check (length(product_id) <= 100),
  occurred_at         timestamptz not null,
  -- Mapped to our message (and its short link, campaign and template) when we can tell.
  message_id          uuid,
  message_created_at  timestamptz,
  short_link_id       uuid,
  campaign_id         uuid,
  template_id         uuid,
  match_method        text check (match_method in ('click_id', 'tracking_token', 'time_window')),
  matched_at          timestamptz,
  created_at          timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, dedupe_key),
  foreign key (workspace_id, channel_account_id) references channel_accounts (workspace_id, id) on delete set null (channel_account_id),
  foreign key (workspace_id, short_link_id) references short_links (workspace_id, id) on delete set null (short_link_id)
);
create index if not exists mm_link_events_campaign_idx on mm_link_events (workspace_id, campaign_id, action) where campaign_id is not null;
create index if not exists mm_link_events_template_idx on mm_link_events (workspace_id, template_id, action) where template_id is not null;
create index if not exists mm_link_events_unmatched_idx on mm_link_events (workspace_id, occurred_at) where message_id is null;
create index if not exists mm_link_events_token_idx on mm_link_events (workspace_id, tracking_token) where tracking_token is not null;
create index if not exists mm_link_events_click_idx on mm_link_events (workspace_id, click_id) where click_id is not null;
select app.apply_tenant_rls('mm_link_events', 'select, insert, update');

commit;
