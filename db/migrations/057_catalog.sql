-- 057: WhatsApp catalog (BUILD-PLAN B4). A number can have one Meta catalog; its approved
-- products are copied here (synced by the worker) so the inbox can pick and send them.
begin;

alter table channel_accounts
  add column if not exists catalog_id text check (catalog_id is null or catalog_id ~ '^\d{1,30}$'),
  add column if not exists catalog_name text check (catalog_name is null or length(catalog_name) <= 200),
  add column if not exists catalog_cart_enabled boolean not null default true,
  add column if not exists catalog_visible boolean not null default true,
  add column if not exists catalog_synced_at timestamptz,
  add column if not exists catalog_sync_error text check (catalog_sync_error is null or length(catalog_sync_error) <= 200);

create table if not exists catalog_products (
  workspace_id        uuid not null,
  channel_account_id  uuid not null,
  retailer_id         text not null check (length(retailer_id) between 1 and 100),
  name                text not null check (length(name) between 1 and 200),
  price_text          text check (price_text is null or length(price_text) <= 40),
  currency            text check (currency is null or currency ~ '^[A-Z]{3}$'),
  image_url           text check (image_url is null or (image_url like 'https://%' and length(image_url) <= 2000)),
  url                 text check (url is null or (url like 'https://%' and length(url) <= 2000)),
  availability        text check (availability is null or length(availability) <= 40),
  synced_at           timestamptz not null default now(),
  primary key (workspace_id, channel_account_id, retailer_id),
  foreign key (workspace_id, channel_account_id) references channel_accounts (workspace_id, id) on delete cascade
);
create index if not exists catalog_products_name_idx on catalog_products (workspace_id, channel_account_id, lower(name));
select app.apply_tenant_rls('catalog_products', 'select, insert, update, delete');

-- The worker's sweep: linked catalogs not refreshed recently (across workspaces).
create or replace function app.catalogs_due_for_sync(p_hours int, p_limit int default 100)
returns table (out_workspace_id uuid, out_account_id uuid, out_catalog_id text, out_provider text)
language sql stable security definer set search_path = public, app
as $$
  select c.workspace_id, c.id, c.catalog_id, c.provider from channel_accounts c
   where c.catalog_id is not null and c.channel = 'whatsapp' and c.status = 'active'
     and (c.catalog_synced_at is null or c.catalog_synced_at < now() - make_interval(hours => greatest(p_hours, 1)))
   order by c.catalog_synced_at nulls first
   limit least(greatest(p_limit, 1), 1000)
$$;
alter function app.catalogs_due_for_sync(int, int) owner to app_definer;
revoke all on function app.catalogs_due_for_sync(int, int) from public;
grant execute on function app.catalogs_due_for_sync(int, int) to app_user;

commit;
