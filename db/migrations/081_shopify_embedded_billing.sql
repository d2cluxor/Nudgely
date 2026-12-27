-- 081: Embedded Shopify app and Shopify Billing (E2).
--
-- Brands that install Nudgely from the Shopify App Store can pay for their plan through their
-- Shopify bill (Shopify requires this for App Store apps). Each attempt is one Shopify
-- AppSubscription (a recurring charge every 30 days at the plan's monthly price), kept here.
-- Once Shopify says it is ACTIVE, the workspace's live subscription moves to billing_channel
-- 'shopify' with the AppSubscription GID in external_subscription_id, so plan limits, meters and
-- holds work exactly as for Razorpay. Nudgely issues no GST invoice for these: Shopify bills the
-- merchant. [Tax treatment of Shopify app charges to be confirmed by a CA.]
--
-- The embedded app (Shopify admin → Apps → Nudgely) knows only the shop from Shopify's session
-- token, so a narrow definer function finds the brand linked to a shop.

begin;

create table if not exists shopify_billing_charges (
  id                  uuid primary key default app.uuid_v7(),
  workspace_id        uuid not null references workspaces(id) on delete cascade,
  store_id            uuid not null,
  shop_domain         citext not null check (shop_domain ~ '^[a-z0-9][a-z0-9-]{0,60}\.myshopify\.com$'),
  subscription_gid    text check (subscription_gid ~ '^gid://shopify/AppSubscription/[0-9]{1,20}$'),
  plan_id             uuid not null references plans(id),
  amount              numeric(12,2) not null check (amount > 0),
  currency            char(3) not null default 'INR',
  test                boolean not null default true,
  status              text not null default 'pending'
                        check (status in ('pending', 'active', 'declined', 'expired', 'frozen', 'cancelled')),
  confirmation_url    text check (confirmation_url is null or (confirmation_url ~ '^https://' and length(confirmation_url) <= 2000)),
  current_period_end  timestamptz,
  -- When the worker should next ask Shopify about this charge (null: nothing to check).
  next_check_at       timestamptz,
  last_checked_at     timestamptz,
  created_by          uuid references users(id),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  activated_at        timestamptz,
  ended_at            timestamptz,
  unique (workspace_id, id),
  foreign key (workspace_id, store_id) references stores (workspace_id, id) on delete cascade
);
create unique index if not exists shopify_billing_charges_gid_uq on shopify_billing_charges (subscription_gid)
  where subscription_gid is not null;
create index if not exists shopify_billing_charges_ws_idx on shopify_billing_charges (workspace_id, created_at desc);
create index if not exists shopify_billing_charges_check_idx on shopify_billing_charges (next_check_at)
  where next_check_at is not null;

create or replace trigger shopify_billing_charges_updated_at before update on shopify_billing_charges
  for each row execute function app.set_updated_at();

alter table shopify_billing_charges enable row level security;
alter table shopify_billing_charges force row level security;
drop policy if exists tenant_isolation on shopify_billing_charges;
create policy tenant_isolation on shopify_billing_charges as permissive for all to public
  using (workspace_id = app.current_workspace_id())
  with check (workspace_id = app.current_workspace_id());
drop policy if exists admin_read on shopify_billing_charges;
create policy admin_read on shopify_billing_charges for select to app_admin using (app.admin_access_enabled());
drop policy if exists staff_read on shopify_billing_charges;
create policy staff_read on shopify_billing_charges for select to app_staff using (true);
revoke all on shopify_billing_charges from public;
grant select, insert, update on shopify_billing_charges to app_user;
grant select on shopify_billing_charges to app_staff, app_admin;

-- The worker's sweep: workspaces with a Shopify charge to check (just approved, a webhook came,
-- or the 30-day period is about to roll over).
grant select (workspace_id, next_check_at, status) on shopify_billing_charges to app_definer;
drop policy if exists definer_read on shopify_billing_charges;
create policy definer_read on shopify_billing_charges for select to app_definer using (true);

create or replace function app.workspaces_with_shopify_billing_due(p_limit int)
returns setof uuid
language sql stable security definer set search_path = public, app, pg_temp
as $$
  select workspace_id from shopify_billing_charges
   where next_check_at is not null and next_check_at <= now()
     and status in ('pending', 'active', 'frozen')
   group by workspace_id
   order by min(next_check_at)
   limit least(greatest(p_limit, 1), 1000)
$$;
alter function app.workspaces_with_shopify_billing_due(int) owner to app_definer;
revoke all on function app.workspaces_with_shopify_billing_due(int) from public;
grant execute on function app.workspaces_with_shopify_billing_due(int) to app_user;

-- Embedded app: the brand a shop is linked to (live Shopify store only). Names and slug only;
-- everything else is read inside that workspace's own context.
create or replace function app.shopify_shop_link(p_shop text)
returns table (out_workspace_id uuid, out_workspace_name text, out_workspace_slug text, out_store_id uuid,
               out_store_status text, out_billing_channel text)
language sql stable security definer set search_path = public, app, pg_temp
as $$
  select w.id, w.name, w.slug::text, s.id, s.status::text, w.billing_channel::text
    from stores s join workspaces w on w.id = s.workspace_id
   where s.platform = 'shopify' and s.shop_domain = lower(p_shop)::citext and s.uninstalled_at is null
     and s.external_shop_id not like 'test:%' and w.closed_at is null
   limit 1
$$;
alter function app.shopify_shop_link(text) owner to app_definer;
revoke all on function app.shopify_shop_link(text) from public;
grant execute on function app.shopify_shop_link(text) to app_user;

commit;
