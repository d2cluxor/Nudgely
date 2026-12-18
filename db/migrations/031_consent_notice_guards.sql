-- 031_consent_notice_guards.sql — consent notices are fixed once published (doc 09 S8, doc 07 §3):
-- consent evidence quotes a notice version, so that version's text must never change. Only
-- retiring it (when a newer version is published) is allowed. At most one live version and one
-- draft per channel, purpose and language.
begin;

create or replace function app.guard_published_notice()
returns trigger
language plpgsql
as $$
begin
  if old.published_at is not null and (
       (new.text, new.version, new.channel, new.purpose, new.language, new.url, new.published_at)
         is distinct from (old.text, old.version, old.channel, old.purpose, old.language, old.url, old.published_at)
       or (old.retired_at is not null and new.retired_at is distinct from old.retired_at)) then
    raise exception 'consent notice version % is published and cannot be changed', old.version
      using errcode = 'insufficient_privilege';
  end if;
  return new;
end
$$;
grant execute on function app.guard_published_notice() to app_user, app_admin, app_definer;

drop trigger if exists consent_notices_published_guard on consent_notices;
create trigger consent_notices_published_guard before update on consent_notices
  for each row execute function app.guard_published_notice();

create unique index if not exists consent_notices_one_live
  on consent_notices (workspace_id, channel, purpose, language)
  where published_at is not null and retired_at is null;
create unique index if not exists consent_notices_one_draft
  on consent_notices (workspace_id, channel, purpose, language)
  where published_at is null;

alter table consent_notices drop constraint if exists consent_notices_text_len;
alter table consent_notices add constraint consent_notices_text_len check (length(text) between 20 and 1000);
alter table consent_notices drop constraint if exists consent_notices_url_https;
alter table consent_notices add constraint consent_notices_url_https check (url is null or url ~ '^https://');

commit;
