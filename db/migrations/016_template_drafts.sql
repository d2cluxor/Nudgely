-- 016: template drafts before a channel is connected (doc 03 F-05, doc 09 T1/T2).
-- Merchants write templates during onboarding, often before WhatsApp Embedded Signup finishes.
-- A draft has no channel account; it is attached when the account connects and before submission.
alter table templates alter column channel_account_id drop not null;

-- Fix: 004's check `name ~ '^[a-z0-9_]{1,512}$'` can never be evaluated because Postgres caps
-- regex repetition at 255 ("invalid repetition count(s)"), so every insert failed. Same rule:
alter table templates drop constraint if exists templates_name_check;
alter table templates add constraint templates_name_check
  check (name ~ '^[a-z0-9_]+$' and length(name) between 1 and 512);

-- Names stay unique per workspace + channel + language while unattached
-- (the existing unique constraint covers attached templates; NULLs never collide there).
create unique index if not exists templates_unattached_name_uniq
  on templates (workspace_id, channel, name, language) where channel_account_id is null;

-- Submission needs an account: enforced in the database, not only in the app.
do $$ begin
  alter table templates add constraint templates_submitted_needs_account
    check (status = 'draft' or channel_account_id is not null);
exception when duplicate_object then null; end $$;

create index if not exists templates_ws_updated_idx on templates (workspace_id, updated_at desc);
