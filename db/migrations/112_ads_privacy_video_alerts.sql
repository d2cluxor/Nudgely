-- 112: Ad audiences kept up to date, video ads, and the data-export alert setting.
--
-- 1. Ad audiences after erasure or opt-out
--    Custom audiences for ad promotions (migration 104) are a copy, made at launch, of the hashed
--    phones of contacts with WhatsApp marketing consent. Until now a person who opted out or was
--    erased stayed in that copy until the promotion ended. Now, whenever a contact
--      * loses WhatsApp marketing consent (consents row leaves 'granted'),
--      * is put on the WhatsApp suppression list (STOP keyword, block, erasure, manual),
--      * is erased (pseudonymised), deleted, or changes phone number,
--    a trigger works out the SHA-256 code Meta matches on (the same normalisation as
--    normalizePhoneForMeta in @nudgely/core) from the phone *before* the change wipes it, and
--    queues ONLY that code in ad_audience_removals. Nothing is queued when the brand has no live
--    audience on Meta. The worker (task `ad-audience-removals`, hourly) sends
--    DELETE /{audience_id}/users for every live audience and then deletes the queue row. Rows that
--    still fail after 7 days are dropped (the audience itself is deleted when its promotion ends).
--    The raw number is never stored here.
--
-- 2. Video ads: ad_promotions.video_file_id (an MP4 from the media library) and meta_video_id (the
--    id Meta gave the uploaded video). The image (media_file_id) is then the video's thumbnail.
--
-- 3. warehouse_exports.alert_after_failures: how many failed runs in a row raise the "data export
--    is failing" health alert (default 3, 1 to 10).
begin;

-- ------------------------------------------------------------------------------------------------
-- 1. Audience removal queue
-- ------------------------------------------------------------------------------------------------
create table if not exists ad_audience_removals (
  id               uuid primary key default app.uuid_v7(),
  workspace_id     uuid not null references workspaces(id) on delete cascade,
  -- SHA-256 (hex) of the phone normalised as Meta asks: digits with country code, no "+" or
  -- leading zeros. Never the number itself.
  phone_hash       text not null check (phone_hash ~ '^[0-9a-f]{64}$'),
  reason           text not null check (reason in ('consent_withdrawn', 'suppressed', 'erased', 'deleted', 'phone_changed')),
  attempts         int not null default 0 check (attempts >= 0),
  last_error       text check (last_error is null or char_length(last_error) <= 300),
  next_attempt_at  timestamptz not null default now(),
  created_at       timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, phone_hash)
);
create index if not exists ad_audience_removals_due_idx on ad_audience_removals (next_attempt_at);
-- Rows are written only by the triggers below; the worker reads, retries and deletes them.
select app.apply_tenant_rls('ad_audience_removals', 'select, update, delete');

-- Meta's phone code: SHA-256 hex of the digits (country code, no leading zeros), or null when the
-- number is not 8 to 15 digits. Must match normalizePhoneForMeta + sha256 in packages/db.
create or replace function app.meta_phone_hash(p_phone text)
returns text
language sql immutable parallel safe
set search_path = public, app
as $$
  select case when length(d) between 8 and 15 then encode(sha256(convert_to(d, 'UTF8')), 'hex') end
    from (select regexp_replace(regexp_replace(coalesce(p_phone, ''), '\D', '', 'g'), '^0+', '') as d) x
$$;

-- True when the brand has a custom audience on Meta (or one being uploaded right now).
create or replace function app.ad_audience_live(p_workspace uuid)
returns boolean
language sql stable security definer
set search_path = public, app
as $$
  select exists (select 1 from ad_promotions p
                  where p.workspace_id = p_workspace
                    and ((p.meta_audience_id is not null and p.audience_deleted_at is null)
                         or (p.status = 'launching' and p.use_custom_audience)))
$$;

create or replace function app.queue_audience_removal(p_workspace uuid, p_phone text, p_reason text)
returns void
language plpgsql security definer
set search_path = public, app
as $$
declare h text := app.meta_phone_hash(p_phone);
begin
  if h is null or not app.ad_audience_live(p_workspace) then return; end if;
  insert into ad_audience_removals (workspace_id, phone_hash, reason)
  values (p_workspace, h, p_reason)
  on conflict (workspace_id, phone_hash) do update set next_attempt_at = least(ad_audience_removals.next_attempt_at, now());
end $$;

-- Consent: WhatsApp marketing consent left 'granted'.
create or replace function app.ad_audience_on_consent()
returns trigger
language plpgsql security definer
set search_path = public, app
as $$
begin
  if new.channel = 'whatsapp' and new.purpose = 'marketing' and new.status <> 'granted'
     and (tg_op = 'INSERT' or old.status = 'granted') then
    perform app.queue_audience_removal(new.workspace_id,
      (select c.phone_e164 from contacts c where c.workspace_id = new.workspace_id and c.id = new.contact_id),
      'consent_withdrawn');
  end if;
  return null;
end $$;

drop trigger if exists ad_audience_on_consent on consents;
create trigger ad_audience_on_consent after insert or update of status on consents
  for each row execute function app.ad_audience_on_consent();

-- Suppression: a WhatsApp suppression for any contact with that phone.
create or replace function app.ad_audience_on_suppression()
returns trigger
language plpgsql security definer
set search_path = public, app
as $$
declare ph text;
begin
  if new.channel = 'whatsapp' and (new.expires_at is null or new.expires_at > now()) then
    for ph in
      select distinct coalesce(c.phone_e164, i.value)
        from contact_identities i join contacts c on c.workspace_id = i.workspace_id and c.id = i.contact_id
       where i.workspace_id = new.workspace_id and i.type = 'phone' and i.value_hmac = new.address_hmac
    loop
      perform app.queue_audience_removal(new.workspace_id, ph, 'suppressed');
    end loop;
  end if;
  return null;
end $$;

drop trigger if exists ad_audience_on_suppression on suppression_list;
create trigger ad_audience_on_suppression after insert or update of channel, address_hmac, expires_at on suppression_list
  for each row execute function app.ad_audience_on_suppression();

-- Contact: erased, deleted or a new phone. Uses the OLD phone, before erasure wipes it.
create or replace function app.ad_audience_on_contact()
returns trigger
language plpgsql security definer
set search_path = public, app
as $$
declare why text;
begin
  if old.phone_e164 is null then return null; end if;
  if new.pseudonymised_at is not null and old.pseudonymised_at is null then why := 'erased';
  elsif new.deleted_at is not null and old.deleted_at is null then why := 'deleted';
  elsif new.phone_e164 is distinct from old.phone_e164 then why := 'phone_changed';
  else return null;
  end if;
  -- A deleted duplicate or an old number may still belong to another contact who agreed: keep it.
  if why <> 'erased' and exists (
       select 1 from contacts c2 join consents k on k.workspace_id = c2.workspace_id and k.contact_id = c2.id
        where c2.workspace_id = old.workspace_id and c2.id <> old.id and c2.phone_e164 = old.phone_e164
          and c2.deleted_at is null and k.channel = 'whatsapp' and k.purpose = 'marketing' and k.status = 'granted') then
    return null;
  end if;
  perform app.queue_audience_removal(old.workspace_id, old.phone_e164, why);
  return null;
end $$;

drop trigger if exists ad_audience_on_contact on contacts;
create trigger ad_audience_on_contact after update of phone_e164, deleted_at, pseudonymised_at on contacts
  for each row execute function app.ad_audience_on_contact();

grant execute on function app.meta_phone_hash(text) to app_user, app_admin, app_ingress;

-- Worker: brands with removals due.
drop policy if exists definer_read on ad_audience_removals;
create policy definer_read on ad_audience_removals for select to app_definer using (true);
grant select (workspace_id, next_attempt_at) on ad_audience_removals to app_definer;

create or replace function app.ad_audience_removals_due(p_limit int)
returns table (workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select r.workspace_id from ad_audience_removals r
   where r.next_attempt_at <= now()
   group by r.workspace_id
   order by min(r.next_attempt_at)
   limit least(greatest(p_limit, 1), 1000)
$$;
alter function app.ad_audience_removals_due(int) owner to app_definer;
revoke all on function app.ad_audience_removals_due(int) from public;
grant execute on function app.ad_audience_removals_due(int) to app_user;

-- ------------------------------------------------------------------------------------------------
-- 2. Video ads
-- ------------------------------------------------------------------------------------------------
alter table ad_promotions add column if not exists video_file_id uuid;
alter table ad_promotions add column if not exists meta_video_id text;
alter table ad_promotions drop constraint if exists ad_promotions_meta_video_id_check;
alter table ad_promotions add constraint ad_promotions_meta_video_id_check
  check (meta_video_id is null or meta_video_id ~ '^[0-9]{5,30}$');
alter table ad_promotions drop constraint if exists ad_promotions_video_file_fk;
alter table ad_promotions add constraint ad_promotions_video_file_fk
  foreign key (workspace_id, video_file_id) references media_files (workspace_id, id) on delete set null (video_file_id);

-- ------------------------------------------------------------------------------------------------
-- 3. Data export alert threshold
-- ------------------------------------------------------------------------------------------------
alter table warehouse_exports add column if not exists alert_after_failures int not null default 3;
alter table warehouse_exports drop constraint if exists warehouse_exports_alert_after_failures_check;
alter table warehouse_exports add constraint warehouse_exports_alert_after_failures_check
  check (alert_after_failures between 1 and 10);

commit;
