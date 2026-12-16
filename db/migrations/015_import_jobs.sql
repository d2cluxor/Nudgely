-- 015: contact CSV imports (FR-CON-005/006, doc 07 §8.5, doc 09 C3).
-- One row per import. The file itself is not kept: rows are processed in the request in P1
-- (≤ 25,000 rows); the async Trigger.dev + Storage path (doc 04 §8) replaces this for larger files.
-- `errors` holds row numbers and reasons only (no customer data), capped by the app at 10,000.
create table if not exists import_jobs (
  id               uuid primary key default app.uuid_v7(),
  workspace_id     uuid not null references workspaces(id) on delete cascade,
  file_name        text not null check (length(file_name) between 1 and 255),
  file_sha256      bytea not null,
  mapping          jsonb not null,
  declaration      jsonb not null default '{}',   -- per channel: method, notice text, collected_on, attested
  status           text not null default 'running' check (status in ('running', 'done', 'failed')),
  total_rows       int not null default 0,
  created_count    int not null default 0,
  updated_count    int not null default 0,
  skipped_count    int not null default 0,
  consent_granted  int not null default 0,
  consent_kept_withdrawn int not null default 0,
  errors           jsonb not null default '[]',
  failure          text,
  created_by       uuid references users(id),
  created_at       timestamptz not null default now(),
  completed_at     timestamptz,
  unique (workspace_id, id)
);
create index if not exists import_jobs_ws_idx on import_jobs (workspace_id, created_at desc);
select app.apply_tenant_rls('import_jobs', 'select, insert, update');

-- Audited explicitly at completion (action contacts.import) so the entry carries the counts.
