-- 045: photos, videos, voice notes and documents in WhatsApp chats.
--
-- media_files holds one file a customer sent us (direction 'in') or a team member sent a
-- customer ('out'). Received files arrive as a Meta media id; the worker downloads them
-- (status pending -> stored, or failed / too_large) because Meta's download links expire.
-- Bytes live in Postgres under the workspace's RLS for now (MAX 16 MB a file; an object store
-- can replace the bytea column later without changing callers). The bytes are personal data:
-- erasure deletes them, and a retention sweep clears bytes older than the workspace's window
-- (status purged), keeping the row so the chat still shows "photo (removed)".

begin;

create table if not exists media_files (
  id                uuid primary key default app.uuid_v7(),
  workspace_id      uuid not null references workspaces(id) on delete cascade,
  contact_id        uuid,
  direction         text not null check (direction in ('in', 'out')),
  kind              text not null check (kind in ('image', 'video', 'audio', 'document', 'sticker')),
  mime              text check (mime is null or (length(mime) <= 100 and mime ~ '^[a-z0-9.+-]+/[a-z0-9.+-]+$')),
  filename          text check (filename is null or length(filename) <= 200),
  voice             boolean not null default false,
  size_bytes        int check (size_bytes is null or size_bytes between 0 and 16777216),
  sha256            text check (sha256 is null or sha256 ~ '^[0-9a-f]{64}$'),
  bytes             bytea check (bytes is null or length(bytes) <= 16777216),
  provider_media_id text check (provider_media_id is null or length(provider_media_id) <= 200),
  channel_account_id uuid,
  status            text not null default 'pending'
                      check (status in ('pending', 'stored', 'failed', 'too_large', 'purged')),
  attempts          int not null default 0 check (attempts >= 0),
  error             text check (error is null or length(error) <= 200),
  created_by        uuid references users(id),
  created_at        timestamptz not null default now(),
  stored_at         timestamptz,
  unique (workspace_id, id),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade,
  check (status <> 'stored' or bytes is not null),
  check (direction = 'in' or created_by is not null or status <> 'pending')
);
create index if not exists media_files_pending_idx on media_files (workspace_id, created_at) where status = 'pending';
create index if not exists media_files_contact_idx on media_files (workspace_id, contact_id, created_at);
select app.apply_tenant_rls('media_files', 'select, insert, update, delete');

alter table inbound_messages add column if not exists media_file_id uuid;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'inbound_messages_media_fk') then
    alter table inbound_messages add constraint inbound_messages_media_fk
      foreign key (workspace_id, media_file_id) references media_files (workspace_id, id) on delete set null (media_file_id);
  end if;
end $$;

-- Days to keep media bytes (the chat keeps a "removed" note after that).
alter table messaging_policies add column if not exists media_retention_days int not null default 180
  check (media_retention_days between 7 and 3650);

-- The worker's sweep: workspaces with files to download, or bytes past their retention window.
-- Returns ids only; no file data or personal data leaves RLS.
drop policy if exists definer_read on media_files;
create policy definer_read on media_files for select to app_definer using (true);
grant select (workspace_id, status, attempts, created_at) on media_files to app_definer;
drop policy if exists definer_read on messaging_policies;
create policy definer_read on messaging_policies for select to app_definer using (true);
grant select (workspace_id, media_retention_days) on messaging_policies to app_definer;

create or replace function app.workspaces_with_media_work(p_limit int default 200)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select distinct f.workspace_id from media_files f
    left join messaging_policies p on p.workspace_id = f.workspace_id
   where (f.status = 'pending' and f.attempts < 5)
      or (f.status in ('stored', 'failed', 'too_large')
          and f.created_at < now() - make_interval(days => coalesce(p.media_retention_days, 180)))
   limit least(greatest(p_limit, 1), 1000)
$$;
alter function app.workspaces_with_media_work(int) owner to app_definer;
revoke all on function app.workspaces_with_media_work(int) from public;
grant execute on function app.workspaces_with_media_work(int) to app_user;

commit;
