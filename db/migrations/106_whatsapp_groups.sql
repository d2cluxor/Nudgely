-- 106: WhatsApp Groups for brands (H3), on Meta's Cloud API Groups.
--
-- Meta's rules (checked 31 Dec 2026; see packages/core/src/wa-groups.ts): Official Business
-- Account (blue tick) only, not coexistence numbers; up to 8 participants; invite-link only;
-- text, media and text/media templates only; a member's message opens a service window for the
-- whole group.
--
--   * wa_groups: one row per group a brand creates from Nudgely (purpose, name, description,
--     join approval, Meta's group id and invite link, picture, status).
--   * wa_group_participants: who is in the group now (or asked to join, left, was removed),
--     linked to a contact when the phone matches one.
--   * wa_group_events: APPEND-ONLY history of joins, leaves, removals and join requests. A join
--     through the invite link is the customer's own choice for that group: it is kept here as
--     group-membership consent and is NEVER written to consent_events, so it can never count as
--     marketing consent for 1:1 messages.
--   * wa_group_messages: the group conversation (member messages and the brand's posts) with
--     delivery counts; wa_group_post_links: short links in a post, for click analytics.
--   * wa_group_ops: API work waiting for the worker (create, settings, picture, invite link
--     reset, remove, join decisions, posts, delete). Retried with backoff.
--   * wa_group_invites: 1:1 invite templates sent (or skipped, with the reason) per contact.

begin;

create table if not exists wa_groups (
  id                   uuid primary key default app.uuid_v7(),
  workspace_id         uuid not null references workspaces (id) on delete cascade,
  channel_account_id   uuid not null,
  purpose              text not null default 'other' check (purpose in ('vip', 'launch', 'workshop', 'community', 'other')),
  subject              text not null check (length(subject) between 1 and 128),
  description          text not null default '' check (length(description) <= 2048),
  join_approval_mode   text not null default 'auto_approve' check (join_approval_mode in ('auto_approve', 'approval_required')),
  external_group_id    text check (external_group_id is null or external_group_id ~ '^[A-Za-z0-9@._:-]{3,128}$'),
  request_id           text check (request_id is null or length(request_id) <= 200),
  invite_link          text check (invite_link is null or invite_link ~ '^https://chat\.whatsapp\.com/[A-Za-z0-9_-]{6,64}$'),
  invite_link_at       timestamptz,
  picture_file_id      uuid,
  invite_template_id   uuid,
  status               text not null default 'creating'
                         check (status in ('creating', 'active', 'failed', 'deleting', 'deleted', 'suspended')),
  error                text check (error is null or length(error) <= 300),
  last_inbound_at      timestamptz,
  team_read_at         timestamptz,
  created_by           uuid references users (id),
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  deleted_at           timestamptz,
  unique (workspace_id, id),
  foreign key (workspace_id, channel_account_id) references channel_accounts (workspace_id, id) on delete cascade,
  foreign key (workspace_id, picture_file_id) references media_files (workspace_id, id) on delete set null (picture_file_id),
  foreign key (workspace_id, invite_template_id) references templates (workspace_id, id) on delete set null (invite_template_id)
);
create unique index if not exists wa_groups_external_uq on wa_groups (workspace_id, external_group_id) where external_group_id is not null;
create index if not exists wa_groups_ws_idx on wa_groups (workspace_id, created_at desc) where deleted_at is null;
create index if not exists wa_groups_request_idx on wa_groups (workspace_id, request_id) where request_id is not null;
select app.apply_tenant_rls('wa_groups', 'select, insert, update');

create table if not exists wa_group_participants (
  id               uuid primary key default app.uuid_v7(),
  workspace_id     uuid not null,
  group_id         uuid not null,
  contact_id       uuid,
  member_key       text not null check (member_key ~ '^[up]:[A-Za-z0-9+._:-]{4,130}$'),
  phone_e164       text check (phone_e164 is null or phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  user_id          text check (user_id is null or user_id ~ '^[A-Za-z0-9._:-]{4,128}$'),
  username         text check (username is null or length(username) <= 100),
  display_name     text check (display_name is null or length(display_name) <= 100),
  status           text not null check (status in ('member', 'requested', 'left', 'removed', 'rejected', 'removing')),
  join_request_id  text check (join_request_id is null or length(join_request_id) <= 200),
  joined_at        timestamptz,
  left_at          timestamptz,
  last_message_at  timestamptz,
  message_count    int not null default 0 check (message_count >= 0),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, group_id, member_key),
  foreign key (workspace_id, group_id) references wa_groups (workspace_id, id) on delete cascade,
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id)
);
create index if not exists wa_group_participants_contact_idx on wa_group_participants (workspace_id, contact_id) where contact_id is not null;
select app.apply_tenant_rls('wa_group_participants', 'select, insert, update');

-- Append-only: app_user may only read and insert (no update, delete or truncate).
create table if not exists wa_group_events (
  id              uuid primary key default app.uuid_v7(),
  workspace_id    uuid not null,
  group_id        uuid not null,
  participant_id  uuid,
  contact_id      uuid,
  kind            text not null check (kind in ('joined', 'left', 'removed', 'join_requested', 'join_request_revoked',
                                                'join_approved', 'join_rejected')),
  -- Meta's reason (invite_link) or ours (simulated, team).
  reason          text check (reason is null or length(reason) <= 60),
  initiated_by    text check (initiated_by is null or initiated_by in ('participant', 'business')),
  actor_id        uuid references users (id),
  occurred_at     timestamptz not null default now(),
  evidence        jsonb not null default '{}',
  created_at      timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, group_id) references wa_groups (workspace_id, id) on delete cascade,
  foreign key (workspace_id, participant_id) references wa_group_participants (workspace_id, id) on delete set null (participant_id),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id)
);
create index if not exists wa_group_events_group_idx on wa_group_events (workspace_id, group_id, occurred_at);
create index if not exists wa_group_events_contact_idx on wa_group_events (workspace_id, contact_id, occurred_at desc) where contact_id is not null;
select app.apply_tenant_rls('wa_group_events', 'select, insert');

create table if not exists wa_group_messages (
  id                          uuid primary key default app.uuid_v7(),
  workspace_id                uuid not null,
  group_id                    uuid not null,
  direction                   text not null check (direction in ('in', 'out')),
  participant_id              uuid,
  contact_id                  uuid,
  sender_name                 text check (sender_name is null or length(sender_name) <= 100),
  type                        text not null check (length(type) between 1 and 30),
  body                        text check (body is null or length(body) <= 4096),
  media_file_id               uuid,
  template_id                 uuid,
  provider_message_id         text check (provider_message_id is null or length(provider_message_id) <= 200),
  context_provider_message_id text check (context_provider_message_id is null or length(context_provider_message_id) <= 200),
  status                      text not null check (status in ('received', 'queued', 'sending', 'sent', 'delivered', 'read', 'failed')),
  error_code                  text check (error_code is null or length(error_code) <= 60),
  error_text                  text check (error_text is null or length(error_text) <= 300),
  delivered_count             int not null default 0 check (delivered_count >= 0),
  read_count                  int not null default 0 check (read_count >= 0),
  sent_by                     uuid references users (id),
  created_at                  timestamptz not null default now(),
  sent_at                     timestamptz,
  unique (workspace_id, id),
  foreign key (workspace_id, group_id) references wa_groups (workspace_id, id) on delete cascade,
  foreign key (workspace_id, participant_id) references wa_group_participants (workspace_id, id) on delete set null (participant_id),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id),
  foreign key (workspace_id, media_file_id) references media_files (workspace_id, id) on delete set null (media_file_id),
  foreign key (workspace_id, template_id) references templates (workspace_id, id) on delete set null (template_id)
);
create unique index if not exists wa_group_messages_provider_uq on wa_group_messages (workspace_id, provider_message_id)
  where provider_message_id is not null;
create index if not exists wa_group_messages_group_idx on wa_group_messages (workspace_id, group_id, created_at desc);
select app.apply_tenant_rls('wa_group_messages', 'select, insert, update');

create table if not exists wa_group_post_links (
  workspace_id  uuid not null,
  message_id    uuid not null,
  link_id       uuid not null,
  primary key (workspace_id, message_id, link_id),
  foreign key (workspace_id, message_id) references wa_group_messages (workspace_id, id) on delete cascade,
  foreign key (workspace_id, link_id) references custom_links (workspace_id, id) on delete cascade
);
select app.apply_tenant_rls('wa_group_post_links', 'select, insert');

create table if not exists wa_group_ops (
  id           uuid primary key default app.uuid_v7(),
  workspace_id uuid not null,
  group_id     uuid not null,
  kind         text not null check (kind in ('create', 'update', 'picture', 'reset_link', 'remove', 'approve', 'reject', 'post', 'delete')),
  payload      jsonb not null default '{}',
  status       text not null default 'pending' check (status in ('pending', 'running', 'done', 'failed')),
  attempts     int not null default 0 check (attempts >= 0),
  next_at      timestamptz not null default now(),
  last_error   text check (last_error is null or length(last_error) <= 300),
  created_by   uuid references users (id),
  created_at   timestamptz not null default now(),
  done_at      timestamptz,
  unique (workspace_id, id),
  foreign key (workspace_id, group_id) references wa_groups (workspace_id, id) on delete cascade
);
create index if not exists wa_group_ops_due_idx on wa_group_ops (workspace_id, next_at) where status in ('pending', 'running');
select app.apply_tenant_rls('wa_group_ops', 'select, insert, update');

create table if not exists wa_group_invites (
  id           uuid primary key default app.uuid_v7(),
  workspace_id uuid not null,
  group_id     uuid not null,
  contact_id   uuid not null,
  message_id   uuid,
  status       text not null check (status in ('queued', 'skipped')),
  skip_reason  text check (skip_reason is null or length(skip_reason) <= 40),
  created_by   uuid references users (id),
  created_at   timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, group_id) references wa_groups (workspace_id, id) on delete cascade,
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade
);
create index if not exists wa_group_invites_contact_idx on wa_group_invites (workspace_id, group_id, contact_id, created_at desc);
select app.apply_tenant_rls('wa_group_invites', 'select, insert');

-- Worker: brands with group API work due (ids only).
drop policy if exists definer_read on wa_group_ops;
create policy definer_read on wa_group_ops for select to app_definer using (true);
grant select (workspace_id, status, next_at) on wa_group_ops to app_definer;

create or replace function app.workspaces_with_wa_group_work(p_limit int default 500)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select distinct o.workspace_id from wa_group_ops o
   where o.status in ('pending', 'running') and o.next_at <= now()
   limit least(greatest(p_limit, 1), 5000)
$$;
alter function app.workspaces_with_wa_group_work(int) owner to app_definer;
revoke all on function app.workspaces_with_wa_group_work(int) from public;
grant execute on function app.workspaces_with_wa_group_work(int) to app_user;

commit;
