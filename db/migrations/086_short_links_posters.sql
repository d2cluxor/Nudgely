-- 086: custom short links and printable QR posters (E7).
--
-- custom_links: a brand's own short links on the shared link domain (https://<link domain>/diwali).
-- Each one stores the full destination (an https address with UTMs added, a wa.me chat with one
-- of the brand's numbers, or an opt-in link's wa.me address). The redirect returns only that
-- stored destination, so the link domain is never an open redirect.
--
-- The back-half (slug) is unique per link domain across ALL brands, because the domain is shared.
-- `domain` is always 'default' for now; a brand's own domain (go.brand.com) is planned later.
-- Deleting a link keeps its row as a tombstone (deleted_at): the slug may be printed on posters,
-- so it is never handed to another brand.
--
-- custom_link_clicks: one row per visit. Bots and link previews are recorded but never counted.
-- No IP address or user agent is stored: only an optional 16-hex visitor key, a keyed hash of
-- (day, link, address, browser) made by the ingress app, so unique visitors can be counted per
-- day and cannot be linked across days. `source` is the ?src= label (poster, qr, instagram...).
--
-- poster_brand_kits: the logo (normalised PNG, at most 1 MB), colour and default texts for
-- printable QR posters, one row per brand.

begin;

create table if not exists custom_links (
  id                  uuid primary key default app.uuid_v7(),
  workspace_id        uuid not null references workspaces(id) on delete cascade,
  domain              text not null default 'default' check (domain = 'default'),
  slug                text not null check (slug ~ '^[a-z0-9]([a-z0-9]|-(?=[a-z0-9])){2,39}$'),
  custom_slug         boolean not null default false,
  name                text not null check (length(name) between 1 and 80),
  kind                text not null check (kind in ('url', 'whatsapp', 'optin')),
  target_url          text not null check (target_url ~ '^https://[^/\s]+\.[^/\s]+' and length(target_url) <= 2000),
  channel_account_id  uuid,
  wa_text             text check (wa_text is null or length(wa_text) <= 500),
  entry_point_id      uuid,
  utm                 jsonb not null default '{}' check (jsonb_typeof(utm) = 'object'),
  destination_url     text not null check (destination_url ~ '^https://[^/\s]+\.[^/\s]+' and length(destination_url) <= 2600),
  expires_at          timestamptz,
  paused_at           timestamptz,
  deleted_at          timestamptz,
  click_count         int not null default 0,
  last_clicked_at     timestamptz,
  created_by          uuid references users(id),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (workspace_id, id),
  unique (domain, slug),
  foreign key (workspace_id, channel_account_id) references channel_accounts (workspace_id, id),
  foreign key (workspace_id, entry_point_id) references entry_points (workspace_id, id),
  check (kind <> 'whatsapp' or channel_account_id is not null),
  check (kind <> 'optin' or entry_point_id is not null)
);
create index if not exists custom_links_ws_idx on custom_links (workspace_id, created_at desc) where deleted_at is null;
select app.apply_tenant_rls('custom_links', 'select, insert, update');

create table if not exists custom_link_clicks (
  id             uuid primary key default app.uuid_v7(),
  workspace_id   uuid not null references workspaces(id) on delete cascade,
  link_id        uuid not null,
  occurred_at    timestamptz not null default now(),
  bot_suspected  boolean not null,
  source         text check (source is null or source ~ '^[a-z0-9-]{1,24}$'),
  visitor        text check (visitor is null or visitor ~ '^[0-9a-f]{16}$'),
  unique (workspace_id, id),
  foreign key (workspace_id, link_id) references custom_links (workspace_id, id) on delete cascade
);
create index if not exists custom_link_clicks_link_idx on custom_link_clicks (workspace_id, link_id, occurred_at);
select app.apply_tenant_rls('custom_link_clicks', 'select');

create table if not exists poster_brand_kits (
  workspace_id  uuid primary key references workspaces(id) on delete cascade,
  logo          bytea check (logo is null or length(logo) <= 1048576),
  logo_width    int check (logo_width is null or logo_width between 1 and 4096),
  logo_height   int check (logo_height is null or logo_height between 1 and 4096),
  logo_sha256   text check (logo_sha256 is null or logo_sha256 ~ '^[0-9a-f]{64}$'),
  color         text not null default '#1f9d55' check (color ~ '^#[0-9a-f]{6}$'),
  headline      text not null default 'Chat with us on WhatsApp' check (length(headline) between 1 and 60),
  subtext       text not null default 'Scan to chat with us on WhatsApp' check (length(subtext) <= 120),
  updated_by    uuid references users(id),
  updated_at    timestamptz not null default now(),
  check ((logo is null) = (logo_width is null) and (logo is null) = (logo_height is null))
);
select app.apply_tenant_rls('poster_brand_kits', 'select, insert, update');

-- The redirect (SECURITY DEFINER, no tenant context) reads links and appends clicks.
drop policy if exists definer_rw on custom_links;
create policy definer_rw on custom_links for all to app_definer using (true) with check (true);
grant select (id, workspace_id, domain, slug, destination_url, expires_at, paused_at, deleted_at, click_count) on custom_links to app_definer;
grant update (click_count, last_clicked_at) on custom_links to app_definer;
drop policy if exists definer_ins on custom_link_clicks;
create policy definer_ins on custom_link_clicks for insert to app_definer with check (true);
grant insert (workspace_id, link_id, bot_suspected, source, visitor) on custom_link_clicks to app_definer;

-- Follow a custom short link: the stored destination (null when unknown, paused, deleted or
-- expired), recording the visit. Bots are recorded but do not bump the counter.
create or replace function app.follow_custom_link(p_slug text, p_source text, p_bot boolean, p_visitor text)
returns text
language plpgsql
volatile
security definer
set search_path = public, app
as $$
declare
  l record;
begin
  if p_slug is null or p_slug !~ '^[a-z0-9]([a-z0-9]|-(?=[a-z0-9])){2,39}$' then
    return null;
  end if;
  select c.id, c.workspace_id, c.destination_url into l
    from custom_links c
   where c.domain = 'default' and c.slug = p_slug
     and c.deleted_at is null and c.paused_at is null
     and (c.expires_at is null or c.expires_at > now());
  if not found then
    return null;
  end if;
  insert into custom_link_clicks (workspace_id, link_id, bot_suspected, source, visitor)
  values (l.workspace_id, l.id, coalesce(p_bot, true),
          case when p_source ~ '^[a-z0-9-]{1,24}$' then p_source end,
          case when p_visitor ~ '^[0-9a-f]{16}$' then p_visitor end);
  if not coalesce(p_bot, true) then
    update custom_links set click_count = click_count + 1, last_clicked_at = now() where id = l.id;
  end if;
  return l.destination_url;
end
$$;
alter function app.follow_custom_link(text, text, boolean, text) owner to app_definer;
revoke all on function app.follow_custom_link(text, text, boolean, text) from public;
grant execute on function app.follow_custom_link(text, text, boolean, text) to app_ingress, app_user;

commit;
