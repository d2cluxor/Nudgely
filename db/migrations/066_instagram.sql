-- C1 Instagram Direct and comment-to-DM.
--
-- * An Instagram professional account is a channel_accounts row (channel 'instagram', provider
--   'meta_instagram', or 'instagram_sandbox' for a test account), routed by its Instagram user id.
-- * A customer is known on Instagram by their Instagram-scoped id (IGSID) and username.
-- * DMs land in inbound_messages / messages like WhatsApp, so they show in the same inbox.
-- * instagram_comment_rules: keyword → private reply (a DM to the comment) and an optional
--   public reply. instagram_comments: every comment we saw, what we did about it.

alter type inbound_provider add value if not exists 'meta_instagram';

alter table channel_accounts add column if not exists instagram_user_id text
  check (instagram_user_id is null or instagram_user_id ~ '^[0-9]{5,30}$');
alter table channel_accounts add column if not exists instagram_username text
  check (instagram_username is null or char_length(instagram_username) <= 60);
create unique index if not exists channel_accounts_instagram_uq on channel_accounts (instagram_user_id)
  where instagram_user_id is not null and status <> 'disconnected';

alter table contacts add column if not exists instagram_id text
  check (instagram_id is null or instagram_id ~ '^[0-9]{5,30}$');
alter table contacts add column if not exists instagram_username text
  check (instagram_username is null or char_length(instagram_username) <= 60);
create unique index if not exists contacts_ws_instagram_uq on contacts (workspace_id, instagram_id)
  where instagram_id is not null and deleted_at is null;

create or replace function app.resolve_workspace_for_ingress(p_provider text, p_external_account_id text)
returns uuid
language plpgsql stable security definer set search_path = public, app
as $$
declare
  v_ws uuid;
  v_is_uuid boolean := p_external_account_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
begin
  if p_provider in ('shopify', 'woocommerce') then
    select s.workspace_id into v_ws from stores s
     where s.shop_domain = p_external_account_id::citext
     order by s.uninstalled_at desc nulls first, s.created_at desc limit 1;
  elsif p_provider = 'meta_whatsapp' then
    select c.workspace_id into v_ws from channel_accounts c
     where c.phone_number_id = p_external_account_id
     order by (c.status = 'disconnected'), c.created_at desc limit 1;
    if v_ws is null then
      select c.workspace_id into v_ws from channel_accounts c
       where c.waba_id = p_external_account_id
       order by (c.status = 'disconnected'), c.created_at desc limit 1;
    end if;
  elsif p_provider = 'meta_instagram' then
    select c.workspace_id into v_ws from channel_accounts c
     where c.instagram_user_id = p_external_account_id and c.channel = 'instagram'
     order by (c.status = 'disconnected'), c.created_at desc limit 1;
  elsif v_is_uuid and p_provider in ('ses', 'resend', 'sms_aggregator') then
    select c.workspace_id into v_ws from channel_accounts c where c.id = p_external_account_id::uuid;
  elsif v_is_uuid and p_provider in ('razorpay', 'shopify_billing', 'storefront_pixel') then
    select w.id into v_ws from workspaces w where w.id = p_external_account_id::uuid;
  end if;
  return v_ws;
end
$$;
alter function app.resolve_workspace_for_ingress(text, text) owner to app_definer;
revoke all on function app.resolve_workspace_for_ingress(text, text) from public;
grant execute on function app.resolve_workspace_for_ingress(text, text) to app_ingress;

create table if not exists instagram_comment_rules (
  id                  uuid primary key default app.uuid_v7(),
  workspace_id        uuid not null references workspaces(id) on delete cascade,
  channel_account_id  uuid not null,
  name                text not null check (char_length(name) between 1 and 80),
  active              boolean not null default true,
  position            int not null default 0,
  match               text not null default 'keyword' check (match in ('keyword', 'any')),
  keywords            text[] not null default '{}' check (cardinality(keywords) <= 20),
  media_ids           text[] not null default '{}' check (cardinality(media_ids) <= 50),
  dm_text             text not null check (char_length(dm_text) between 1 and 1000),
  button_title        text check (button_title is null or char_length(button_title) <= 20),
  button_url          text check (button_url is null or (button_url ~ '^https://' and char_length(button_url) <= 1000)),
  public_replies      text[] not null default '{}' check (cardinality(public_replies) <= 5),
  created_by          uuid references users(id) on delete set null,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (workspace_id, id),
  check (match = 'any' or cardinality(keywords) > 0),
  check ((button_title is null) = (button_url is null)),
  foreign key (workspace_id, channel_account_id) references channel_accounts (workspace_id, id) on delete cascade
);
create index if not exists instagram_comment_rules_account_idx on instagram_comment_rules (workspace_id, channel_account_id, position);
select app.apply_tenant_rls('instagram_comment_rules', 'select, insert, update, delete');

create table if not exists instagram_comments (
  id                  uuid primary key default app.uuid_v7(),
  workspace_id        uuid not null,
  channel_account_id  uuid not null,
  comment_id          text not null check (char_length(comment_id) between 1 and 80),
  media_id            text check (media_id is null or char_length(media_id) <= 40),
  media_type          text check (media_type is null or char_length(media_type) <= 20),
  parent_id           text check (parent_id is null or char_length(parent_id) <= 80),
  text                text,                      -- nulled on erasure
  from_igsid          text check (from_igsid is null or from_igsid ~ '^[0-9]{5,30}$'),
  from_username       text check (from_username is null or char_length(from_username) <= 60),
  contact_id          uuid,
  rule_id             uuid,
  -- matched: a rule fired; no_match: none did; skipped: a rule fired but no DM (too old, repeat).
  outcome             text not null check (outcome in ('matched', 'no_match', 'skipped')),
  skip_reason         text check (skip_reason is null or char_length(skip_reason) <= 40),
  dm_message_id       uuid,
  public_reply_text   text check (public_reply_text is null or char_length(public_reply_text) <= 300),
  public_reply_status text check (public_reply_status in ('queued', 'sent', 'failed')),
  public_reply_id     text,
  public_reply_error  text check (public_reply_error is null or char_length(public_reply_error) <= 80),
  live                boolean not null default false,
  commented_at        timestamptz not null,
  created_at          timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, channel_account_id, comment_id),
  check ((public_reply_status is null) = (public_reply_text is null)),
  foreign key (workspace_id, channel_account_id) references channel_accounts (workspace_id, id) on delete cascade,
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id),
  foreign key (workspace_id, rule_id) references instagram_comment_rules (workspace_id, id) on delete set null (rule_id)
);
create index if not exists instagram_comments_recent_idx on instagram_comments (workspace_id, commented_at desc);
create index if not exists instagram_comments_rule_idx on instagram_comments (workspace_id, rule_id, commented_at desc);
create index if not exists instagram_comments_reply_idx on instagram_comments (workspace_id) where public_reply_status = 'queued';
select app.apply_tenant_rls('instagram_comments', 'select, insert, update, delete');


-- Sweep: workspaces with public replies waiting (a simulated comment, or a retry).
drop policy if exists definer_read on instagram_comments;
create policy definer_read on instagram_comments for select to app_definer using (true);
grant select (workspace_id, public_reply_status, created_at) on instagram_comments to app_definer;

create or replace function app.workspaces_with_instagram_work(p_limit int default 200)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select distinct c.workspace_id from instagram_comments c
   where c.public_reply_status = 'queued' and c.created_at > now() - interval '7 days'
   limit least(greatest(p_limit, 1), 1000)
$$;
alter function app.workspaces_with_instagram_work(int) owner to app_definer;
revoke all on function app.workspaces_with_instagram_work(int) from public;
grant execute on function app.workspaces_with_instagram_work(int) to app_user;

do $$ begin
  create trigger audit_changes after insert or update or delete on instagram_comment_rules
    for each row execute function app.audit_row_change();
exception when duplicate_object then null; end $$;
