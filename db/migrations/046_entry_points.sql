-- 046: ways for customers to start a WhatsApp chat with the brand (opt-in tools).
--
-- An entry point is a wa.me link with a pre-filled message ending in a short reference,
-- "(ref: IG)". It is shared as a link, printed as a QR code (packaging, store counter) or used
-- by the website chat button. When a customer sends that message from their own phone, the
-- inbound handler knows where they came from, creates the contact if needed, adds the entry
-- point's tag and, for an entry point that subscribes, records a marketing opt-in with the
-- message as evidence. Nobody can be subscribed by typing someone else's number: the message
-- comes from the customer's own WhatsApp.
--
-- website_widgets: the website chat button and pop-up. Its public token goes in the embed
-- snippet; app.widget_config(token) gives the ingress app the button's public settings only.

begin;

create table if not exists entry_points (
  id                 uuid primary key default app.uuid_v7(),
  workspace_id       uuid not null references workspaces(id) on delete cascade,
  code               text not null check (code ~ '^[A-Z0-9]{2,12}$'),
  name               text not null check (length(name) between 1 and 80),
  kind               text not null check (kind in ('link', 'qr', 'widget')),
  channel_account_id uuid not null,
  message            text not null check (length(message) between 1 and 500),
  subscribes         boolean not null default false,
  tag                text check (tag is null or tag ~ '^[a-z0-9][a-z0-9_-]{0,39}$'),
  archived_at        timestamptz,
  created_by         uuid references users(id),
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, code),
  foreign key (workspace_id, channel_account_id) references channel_accounts (workspace_id, id)
);
select app.apply_tenant_rls('entry_points', 'select, insert, update');

create table if not exists website_widgets (
  workspace_id        uuid primary key references workspaces(id) on delete cascade,
  enabled             boolean not null default false,
  public_token        text not null unique check (public_token ~ '^[A-Za-z0-9]{24}$'),
  entry_point_id      uuid,
  greeting            text not null default '' check (length(greeting) <= 200),
  button_label        text not null default 'Chat with us' check (length(button_label) between 1 and 30),
  color               text not null default '#1f9d55' check (color ~ '^#[0-9a-f]{6}$'),
  position            text not null default 'right' check (position in ('left', 'right')),
  popup_enabled       boolean not null default false,
  popup_delay_seconds int not null default 8 check (popup_delay_seconds between 2 and 120),
  popup_title         text not null default '' check (length(popup_title) <= 60),
  popup_text          text not null default '' check (length(popup_text) <= 200),
  updated_by          uuid references users(id),
  updated_at          timestamptz not null default now(),
  foreign key (workspace_id, entry_point_id) references entry_points (workspace_id, id)
);
select app.apply_tenant_rls('website_widgets', 'select, insert, update');

-- The ingress app reads a widget's public settings by its token. No personal data.
drop policy if exists definer_read on website_widgets;
create policy definer_read on website_widgets for select to app_definer using (true);
grant select on website_widgets to app_definer;
drop policy if exists definer_read on entry_points;
create policy definer_read on entry_points for select to app_definer using (true);
grant select (id, workspace_id, code, message, channel_account_id, archived_at) on entry_points to app_definer;

create or replace function app.widget_config(p_token text)
returns jsonb
language sql stable security definer set search_path = public, app
as $$
  select jsonb_build_object(
    'brand', w2.name,
    'phone', regexp_replace(a.phone_e164, '[^0-9]', '', 'g'),
    'text', e.message || ' (ref: ' || e.code || ')',
    'greeting', w.greeting,
    'label', w.button_label,
    'color', w.color,
    'position', w.position,
    'popup', case when w.popup_enabled then jsonb_build_object(
               'delay', w.popup_delay_seconds, 'title', w.popup_title, 'text', w.popup_text) end)
    from website_widgets w
    join entry_points e on e.id = w.entry_point_id and e.workspace_id = w.workspace_id and e.archived_at is null
    join channel_accounts a on a.id = e.channel_account_id and a.status = 'active' and a.phone_e164 is not null
    join workspaces w2 on w2.id = w.workspace_id
   where p_token ~ '^[A-Za-z0-9]{24}$' and w.public_token = p_token and w.enabled
$$;
alter function app.widget_config(text) owner to app_definer;
revoke all on function app.widget_config(text) from public;
grant execute on function app.widget_config(text) to app_ingress, app_user;

commit;
