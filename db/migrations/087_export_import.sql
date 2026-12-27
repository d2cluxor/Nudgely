-- 087: Segment export, and moving in from another WhatsApp provider (E8).
--
-- data_exports: one CSV export of a segment's members. Small segments are streamed straight to
--   the browser and only leave an audit row; larger ones are queued here, built by the worker
--   (file bytes in Postgres under the workspace's RLS, like media_files). Only the person who
--   asked can download it, for 24 hours after it is ready; the bytes are deleted after 7 days
--   (the row stays, so the history shows who exported what and how many rows).
-- move_in_jobs: a file a brand uploaded while moving in (a contacts CSV from WATI, Interakt,
--   AiSensy, Gallabox ... or WhatsApp "Export chat" files). The worker processes it in batches
--   and records progress; the uploaded bytes are cleared as soon as the job finishes.
-- imported_chat_messages: chat history from a WhatsApp chat export, attached to a contact. It is
--   history only: it is never sent, never billed and never counted in analytics, which is why it
--   has its own table instead of rows in messages / inbound_messages. Erasure deletes it.

begin;

-- ---------------------------------------------------------------------------
-- Segment exports
-- ---------------------------------------------------------------------------
create table if not exists data_exports (
  id                   uuid primary key default app.uuid_v7(),
  workspace_id         uuid not null references workspaces(id) on delete cascade,
  kind                 text not null default 'segment' check (kind in ('segment')),
  segment_id           uuid,
  segment_name         text not null check (length(segment_name) between 1 and 200),
  columns              text[] not null check (cardinality(columns) between 1 and 40),
  masked               boolean not null default false,       -- phones/emails masked (no contacts.export_pii)
  delivery             text not null check (delivery in ('direct', 'file')),
  status               text not null default 'queued'
                         check (status in ('queued', 'running', 'done', 'failed', 'deleted')),
  row_count            int check (row_count is null or row_count >= 0),
  file_name            text check (file_name is null or length(file_name) <= 200),
  file_bytes           bytea check (file_bytes is null or length(file_bytes) <= 268435456),
  size_bytes           int check (size_bytes is null or size_bytes >= 0),
  download_expires_at  timestamptz,
  delete_after         timestamptz,
  downloads            int not null default 0 check (downloads >= 0),
  error                text check (error is null or length(error) <= 300),
  attempts             int not null default 0 check (attempts >= 0),
  created_by           uuid not null references users(id),
  created_at           timestamptz not null default now(),
  started_at           timestamptz,
  finished_at          timestamptz,
  unique (workspace_id, id),
  foreign key (workspace_id, segment_id) references segments (workspace_id, id) on delete set null (segment_id),
  check (status <> 'done' or delivery = 'direct' or file_bytes is not null)
);
create index if not exists data_exports_ws_time_idx on data_exports (workspace_id, created_at desc);
create index if not exists data_exports_queued_idx on data_exports (workspace_id, created_at) where status in ('queued', 'running');
create index if not exists data_exports_purge_idx on data_exports (workspace_id, delete_after) where file_bytes is not null;
select app.apply_tenant_rls('data_exports', 'select, insert, update');

-- ---------------------------------------------------------------------------
-- Move-in jobs (contacts from another provider, WhatsApp chat exports)
-- ---------------------------------------------------------------------------
create table if not exists move_in_jobs (
  id             uuid primary key default app.uuid_v7(),
  workspace_id   uuid not null references workspaces(id) on delete cascade,
  kind           text not null check (kind in ('contacts', 'chats')),
  provider       text check (provider is null or provider in ('wati', 'interakt', 'aisensy', 'gallabox', 'gupshup', 'other', 'whatsapp_app')),
  -- draft: chat files uploaded, waiting for the brand to confirm who is who (deleted after a day).
  status         text not null default 'queued' check (status in ('draft', 'queued', 'running', 'done', 'failed')),
  file_name      text not null check (length(file_name) between 1 and 255),
  file_sha256    bytea check (file_sha256 is null or length(file_sha256) = 32),
  file_bytes     bytea check (file_bytes is null or length(file_bytes) <= 16777216),
  options        jsonb not null default '{}',
  total          int check (total is null or total >= 0),
  processed      int not null default 0 check (processed >= 0),
  progress       int not null default 0 check (progress between 0 and 100),
  result         jsonb not null default '{}',
  issues         jsonb not null default '[]' check (jsonb_typeof(issues) = 'array'),
  import_job_id  uuid,
  error          text check (error is null or length(error) <= 500),
  attempts       int not null default 0 check (attempts >= 0),
  created_by     uuid not null references users(id),
  created_at     timestamptz not null default now(),
  started_at     timestamptz,
  finished_at    timestamptz,
  unique (workspace_id, id),
  foreign key (workspace_id, import_job_id) references import_jobs (workspace_id, id) on delete set null (import_job_id),
  check (status in ('draft', 'queued', 'running') or file_bytes is null)
);
create index if not exists move_in_jobs_ws_time_idx on move_in_jobs (workspace_id, created_at desc);
create index if not exists move_in_jobs_queued_idx on move_in_jobs (workspace_id, created_at) where status in ('queued', 'running');
select app.apply_tenant_rls('move_in_jobs', 'select, insert, update');

-- ---------------------------------------------------------------------------
-- Imported chat history (read-only, never sent)
-- ---------------------------------------------------------------------------
create table if not exists imported_chat_messages (
  id             uuid primary key default app.uuid_v7(),
  workspace_id   uuid not null references workspaces(id) on delete cascade,
  contact_id     uuid not null,
  move_in_job_id uuid,
  direction      text not null check (direction in ('in', 'out', 'system')),   -- in = from the customer
  author         text check (author is null or length(author) <= 200),
  body           text check (body is null or length(body) <= 65536),
  sent_at        timestamptz not null,
  media_filename text check (media_filename is null or length(media_filename) <= 200),
  media_file_id  uuid,
  dedupe_key     bytea not null check (length(dedupe_key) = 32),
  created_at     timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, contact_id, dedupe_key),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade,
  foreign key (workspace_id, move_in_job_id) references move_in_jobs (workspace_id, id) on delete set null (move_in_job_id),
  foreign key (workspace_id, media_file_id) references media_files (workspace_id, id) on delete set null (media_file_id)
);
create index if not exists imported_chat_messages_contact_idx on imported_chat_messages (workspace_id, contact_id, sent_at);
select app.apply_tenant_rls('imported_chat_messages', 'select, insert, delete');

-- ---------------------------------------------------------------------------
-- Worker sweep: workspaces with exports or move-in files to process, or export files to delete.
-- ---------------------------------------------------------------------------
drop policy if exists definer_read on data_exports;
create policy definer_read on data_exports for select to app_definer using (true);
grant select (workspace_id, status, started_at, delete_after, file_bytes) on data_exports to app_definer;
drop policy if exists definer_read on move_in_jobs;
create policy definer_read on move_in_jobs for select to app_definer using (true);
grant select (workspace_id, status, started_at, created_at) on move_in_jobs to app_definer;

-- A job left 'running' for 30 minutes (worker restarted) is picked up again; unconfirmed chat
-- uploads are cleared after a day.
create or replace function app.workspaces_with_export_import_work(p_limit int default 200)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select distinct w from (
    select e.workspace_id as w from data_exports e
     where e.status = 'queued' or (e.status = 'running' and e.started_at < now() - interval '30 minutes')
        or (e.file_bytes is not null and e.delete_after < now())
    union all
    select j.workspace_id from move_in_jobs j
     where j.status = 'queued' or (j.status = 'running' and j.started_at < now() - interval '30 minutes')
        or (j.status = 'draft' and j.created_at < now() - interval '1 day')
  ) x
  limit least(greatest(p_limit, 1), 1000)
$$;
alter function app.workspaces_with_export_import_work(int) owner to app_definer;
revoke all on function app.workspaces_with_export_import_work(int) from public;
grant execute on function app.workspaces_with_export_import_work(int) to app_user;

commit;
