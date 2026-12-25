-- 056: Template media (BUILD-PLAN B4). Header and carousel files live in media_files with
-- purpose 'template' (never purged by retention); uploads to Meta are cached per number, since a
-- Meta media id stays usable for about 30 days.
begin;

alter table media_files add column if not exists purpose text
  check (purpose is null or purpose in ('template'));
create index if not exists media_files_template_idx on media_files (workspace_id) where purpose = 'template';

create table if not exists template_media_uploads (
  workspace_id        uuid not null,
  media_file_id       uuid not null,
  channel_account_id  uuid not null,
  provider_media_id   text not null check (length(provider_media_id) between 1 and 200),
  uploaded_at         timestamptz not null default now(),
  primary key (workspace_id, media_file_id, channel_account_id),
  foreign key (workspace_id, media_file_id) references media_files (workspace_id, id) on delete cascade
);
select app.apply_tenant_rls('template_media_uploads', 'select, insert, update, delete');

commit;
