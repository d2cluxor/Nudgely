-- 093: DPDP + TRAI pack (F5).
--
-- Nudgely is a data processor for brands (the data fiduciaries) under the DPDP Act 2023 and the
-- DPDP Rules 2025 (core duties in force about 13 May 2027). TRAI's TCCCPR Third Amendment 2026
-- (notified 18 Sep 2026) asks for consent recorded per purpose and per channel in a consent
-- register. This migration adds:
--
--   1. Consent register: consent_events and consents carry an optional expiry and the notice text
--      shown. A brand can set a default expiry for marketing consent per channel (off unless set).
--      Expired consent stops marketing sends: the send gate checks it, and a sweep records an
--      expiry (a withdraw event with source 'consent_expired') so every other reader agrees.
--   2. Data Processing Agreement: versions (staff publish, 30 days' notice) and acceptances by
--      brand owners (who, when, version; no IP address).
--   3. Sub-processors: the public list and change notices announced 30 days ahead.
--   4. Consent Managers: per-brand configuration and the artefacts received from them.
--   5. Data principal rights: requests with due dates, and the no-login request form's email
--      verification.
--   6. Breach notices per brand from a personal-data incident in the console register (078).
--   7. Erasure certificates: written when an erasure request completes, with a SHA-256 hash.
--   8. An outbox for the emails this pack sends (worker sends them; one row per person and event).
--
-- Platform tables (no workspace_id) are staff-only (policy staff_all). Tenant tables use tenant
-- RLS, plus a staff policy where the console needs them. Brand users, the public form and the
-- worker reach platform rows only through the SECURITY DEFINER functions below, owned by
-- app_staff (like 078/084/088); brand functions take the user from app.user_id.
--
-- Legal timelines here are configurable defaults, not legal advice (to be reviewed by a lawyer).

begin;

-- =============================================================================================
-- 1. Consent register
-- =============================================================================================

alter table consent_events add column if not exists expires_at timestamptz;
alter table consent_events add column if not exists notice_text text;
alter table consent_events drop constraint if exists consent_events_notice_text_len;
alter table consent_events add constraint consent_events_notice_text_len
  check (notice_text is null or length(notice_text) <= 2000);
alter table consents add column if not exists expires_at timestamptz;
create index if not exists consents_expiry_idx on consents (expires_at)
  where status = 'granted' and expires_at is not null;

-- Brand privacy settings (one row per brand).
create table if not exists dpdp_settings (
  workspace_id           uuid primary key references workspaces(id) on delete cascade,
  -- {"sms": 180, "voice": 180}: days a new marketing consent on that channel lasts. Missing = no expiry.
  marketing_expiry_days  jsonb not null default '{}',
  rights_due_days        int not null default 30 check (rights_due_days between 1 and 90),
  grievance_name         text check (grievance_name is null or length(grievance_name) between 2 and 120),
  grievance_email        text check (grievance_email is null or (length(grievance_email) <= 200 and grievance_email ~ '^[^\s@]+@[^\s@]+\.[^\s@]+$')),
  grievance_phone        text check (grievance_phone is null or grievance_phone ~ '^\+[1-9][0-9]{6,14}$'),
  public_requests        boolean not null default false,
  public_token           text unique check (public_token is null or public_token ~ '^[A-Za-z0-9_-]{24,64}$'),
  updated_by             uuid references users(id),
  updated_at             timestamptz not null default now(),
  check (jsonb_typeof(marketing_expiry_days) = 'object')
);
select app.apply_tenant_rls('dpdp_settings', 'select, insert, update');

-- Before a consent event is stored: default expiry from the brand's settings (marketing grants
-- only), and the text of the quoted notice version when the caller did not pass one.
create or replace function app.consent_event_defaults()
returns trigger
language plpgsql
security definer
set search_path = public, app
as $$
declare d int;
begin
  if new.action = 'withdraw' then
    new.expires_at := null;
  elsif new.expires_at is null and new.purpose = 'marketing' then
    select case when jsonb_typeof(s.marketing_expiry_days -> new.channel::text) = 'number'
                then (s.marketing_expiry_days ->> new.channel::text)::int end
      into d from dpdp_settings s where s.workspace_id = new.workspace_id;
    if d is not null and d > 0 then
      new.expires_at := new.occurred_at + make_interval(days => d);
    end if;
  end if;
  if new.notice_text is null and new.notice_version ~ '^[0-9]{1,6}$' then
    select n.text into new.notice_text from consent_notices n
     where n.workspace_id = new.workspace_id and n.channel = new.channel and n.purpose = new.purpose
       and n.language = 'en' and n.version = new.notice_version::int and n.published_at is not null;
  end if;
  return new;
end
$$;
drop trigger if exists consent_events_defaults on consent_events;
create trigger consent_events_defaults before insert on consent_events
  for each row execute function app.consent_event_defaults();

-- After the projection (trigger consent_events_apply runs first: triggers fire in name order),
-- copy the expiry onto the current-state row when this event became the current state.
create or replace function app.apply_consent_expiry()
returns trigger
language plpgsql
security definer
set search_path = public, app
as $$
begin
  update consents set expires_at = new.expires_at
   where workspace_id = new.workspace_id and contact_id = new.contact_id
     and channel = new.channel and purpose = new.purpose and last_event_id = new.id
     and expires_at is distinct from new.expires_at;
  return new;
end
$$;
drop trigger if exists consent_events_zz_expiry on consent_events;
create trigger consent_events_zz_expiry after insert on consent_events
  for each row execute function app.apply_consent_expiry();
grant execute on function app.consent_event_defaults(), app.apply_consent_expiry() to app_user, app_ingress;

-- The worker finds brands with granted consent past its expiry (ids only).
drop policy if exists definer_expiry_read on consents;
create policy definer_expiry_read on consents for select to app_definer using (true);
grant select (workspace_id, status, expires_at) on consents to app_definer;

create or replace function app.workspaces_with_expired_consents(p_limit int default 200)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select distinct k.workspace_id from consents k
   where k.status = 'granted' and k.expires_at is not null and k.expires_at <= now()
   limit least(greatest(p_limit, 1), 1000)
$$;
alter function app.workspaces_with_expired_consents(int) owner to app_definer;
revoke all on function app.workspaces_with_expired_consents(int) from public;
grant execute on function app.workspaces_with_expired_consents(int) to app_user;

-- =============================================================================================
-- 2. Data Processing Agreement
-- =============================================================================================

create table if not exists dpa_versions (
  version        text primary key check (version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  title          text not null check (length(title) between 3 and 140),
  summary        text not null check (length(summary) between 3 and 2000),
  published_at   timestamptz not null default now(),
  effective_at   timestamptz not null,
  published_by   uuid references admin_users(id),
  check (effective_at >= published_at - interval '1 minute')
);

create table if not exists dpa_acceptances (
  id             uuid primary key default app.uuid_v7(),
  workspace_id   uuid not null references workspaces(id) on delete cascade,
  version        text not null,                 -- dpa_versions.version (checked in app.dpa_accept)
  accepted_by    uuid references users(id) on delete set null,
  accepted_email text not null,
  accepted_role  text not null check (accepted_role = 'owner'),
  accepted_at    timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, version)
);
select app.apply_tenant_rls('dpa_acceptances', 'select');

-- =============================================================================================
-- 3. Sub-processors
-- =============================================================================================

create table if not exists subprocessors (
  id               uuid primary key default app.uuid_v7(),
  name             text not null unique check (length(name) between 2 and 120),
  purpose          text not null check (length(purpose) between 3 and 400),
  data_categories  text not null check (length(data_categories) between 2 and 400),
  location         text not null check (length(location) between 2 and 120),
  effective_from   timestamptz not null,
  effective_until  timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  check (effective_until is null or effective_until >= effective_from)
);

create table if not exists subprocessor_notices (
  id               uuid primary key default app.uuid_v7(),
  subprocessor_id  uuid not null references subprocessors(id) on delete cascade,
  change           text not null check (change in ('added', 'changed', 'removed')),
  summary          text not null check (length(summary) between 3 and 1000),
  announced_at     timestamptz not null default now(),
  effective_at     timestamptz not null,
  announced_by     uuid references admin_users(id),
  -- A new or changed sub-processor needs 30 days' notice; a removal can take effect at once.
  check (change = 'removed' or effective_at >= announced_at + interval '30 days' - interval '1 minute')
);
create index if not exists subprocessor_notices_time_idx on subprocessor_notices (effective_at desc);

-- =============================================================================================
-- 4. Consent Managers (DPDP Rule 4)
-- =============================================================================================

create table if not exists consent_managers (
  id                uuid primary key default app.uuid_v7(),
  workspace_id      uuid not null references workspaces(id) on delete cascade,
  name              text not null check (length(name) between 2 and 120),
  registration_no   text check (registration_no is null or length(registration_no) <= 80),
  algorithm         text not null check (algorithm in ('hmac-sha256', 'jws-es256', 'jws-rs256', 'jws-eddsa')),
  public_key_pem    text check (public_key_pem is null or (length(public_key_pem) <= 8000 and public_key_pem like '-----BEGIN PUBLIC KEY-----%')),
  credential_id     uuid,
  key_id            text check (key_id is null or length(key_id) <= 120),
  default_channels  channel_type[] not null default '{whatsapp,sms,email}',
  status            text not null default 'active' check (status in ('active', 'disabled')),
  created_by        uuid references users(id),
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  last_received_at  timestamptz,
  unique (workspace_id, id),
  check ((algorithm = 'hmac-sha256') = (credential_id is not null)),
  check ((algorithm <> 'hmac-sha256') = (public_key_pem is not null))
);
select app.apply_tenant_rls('consent_managers', 'select, insert, update');

create table if not exists consent_artefacts (
  id                  uuid primary key default app.uuid_v7(),
  workspace_id        uuid not null,
  consent_manager_id  uuid not null,
  artefact_id         text not null check (length(artefact_id) between 1 and 200),
  status              text not null check (status in ('granted', 'withdrawn')),
  principal_type      text not null check (principal_type in ('phone', 'email')),
  principal_hash      text not null check (principal_hash ~ '^[0-9a-f]{64}$'),
  contact_id          uuid,
  purposes            consent_purpose[] not null,
  channels            channel_type[] not null,
  notice_version      text check (notice_version is null or length(notice_version) <= 80),
  issued_at           timestamptz not null,
  expires_at          timestamptz,
  received_at         timestamptz not null default now(),
  outcome             text not null check (outcome in ('applied', 'unmatched', 'stale')),
  events_written      int not null default 0,
  unique (workspace_id, id),
  unique (workspace_id, consent_manager_id, artefact_id, status, issued_at),
  foreign key (workspace_id, consent_manager_id) references consent_managers (workspace_id, id) on delete cascade,
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id)
);
create index if not exists consent_artefacts_lookup_idx on consent_artefacts (workspace_id, consent_manager_id, artefact_id, issued_at desc);
select app.apply_tenant_rls('consent_artefacts', 'select, insert');

-- Before a brand is known: the endpoint resolves the consent manager by its id.
drop policy if exists definer_read on consent_managers;
create policy definer_read on consent_managers for select to app_definer using (true);
grant select (id, workspace_id, algorithm, public_key_pem, credential_id, key_id, status) on consent_managers to app_definer;

create or replace function app.consent_manager_lookup(p_id uuid)
returns table (out_workspace_id uuid, out_algorithm text, out_public_key_pem text, out_credential_id uuid, out_key_id text)
language sql stable security definer set search_path = public, app
as $$
  select m.workspace_id, m.algorithm, m.public_key_pem, m.credential_id, m.key_id
    from consent_managers m where m.id = p_id and m.status = 'active'
$$;
alter function app.consent_manager_lookup(uuid) owner to app_definer;
revoke all on function app.consent_manager_lookup(uuid) from public;
grant execute on function app.consent_manager_lookup(uuid) to app_user;

-- =============================================================================================
-- 5. Data principal rights
-- =============================================================================================

create table if not exists privacy_requests (
  id                  uuid primary key default app.uuid_v7(),
  workspace_id        uuid not null references workspaces(id) on delete cascade,
  kind                text not null check (kind in ('access', 'correction', 'erasure', 'grievance', 'withdraw_consent', 'nomination')),
  status              text not null default 'new' check (status in ('new', 'in_progress', 'waiting_on_customer', 'completed', 'rejected')),
  source              text not null check (source in ('team', 'public_form')),
  requester_name      text check (requester_name is null or length(requester_name) <= 120),
  requester_email     citext check (requester_email is null or length(requester_email) <= 200),
  requester_phone     text check (requester_phone is null or requester_phone ~ '^\+[1-9][0-9]{6,14}$'),
  details             text check (details is null or length(details) <= 4000),
  verification        text check (verification is null or length(verification) <= 500),
  verified_at         timestamptz,
  contact_id          uuid,
  erasure_request_id  uuid,
  due_at              timestamptz not null,
  completed_at        timestamptz,
  resolution          text check (resolution is null or length(resolution) <= 2000),
  steps               jsonb not null default '[]',
  created_by          uuid references users(id),
  handled_by          uuid references users(id),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (workspace_id, id),
  check (requester_email is not null or requester_phone is not null or contact_id is not null),
  check ((status in ('completed', 'rejected')) = (completed_at is not null)),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id),
  foreign key (workspace_id, erasure_request_id) references erasure_requests (workspace_id, id) on delete set null (erasure_request_id)
);
create index if not exists privacy_requests_open_idx on privacy_requests (workspace_id, status, due_at);
select app.apply_tenant_rls('privacy_requests', 'select, insert, update');
create or replace trigger privacy_requests_updated_at before update on privacy_requests
  for each row execute function app.set_updated_at();

-- The public form's pending requests, until the person clicks the link we email them.
create table if not exists privacy_request_verifications (
  id               uuid primary key default app.uuid_v7(),
  workspace_id     uuid not null references workspaces(id) on delete cascade,
  token_hash       bytea not null unique check (length(token_hash) = 32),
  kind             text not null check (kind in ('access', 'correction', 'erasure', 'grievance', 'withdraw_consent', 'nomination')),
  requester_email  citext not null check (length(requester_email) <= 200),
  requester_phone  text check (requester_phone is null or requester_phone ~ '^\+[1-9][0-9]{6,14}$'),
  requester_name   text check (requester_name is null or length(requester_name) <= 120),
  details          text check (details is null or length(details) <= 4000),
  created_at       timestamptz not null default now(),
  expires_at       timestamptz not null,
  used_at          timestamptz,
  request_id       uuid,
  unique (workspace_id, id)
);
create index if not exists privacy_request_verifications_email_idx on privacy_request_verifications (workspace_id, requester_email, created_at desc);
select app.apply_tenant_rls('privacy_request_verifications', 'select');

-- =============================================================================================
-- 6. Breach notices to brands (from the console incident register, 078)
-- =============================================================================================

create table if not exists breach_notices (
  id               uuid primary key default app.uuid_v7(),
  workspace_id     uuid not null references workspaces(id) on delete cascade,
  incident_id      uuid not null,                -- security_incidents.id (platform table; checked in app.breach_save_drafts)
  incident_ref     text not null,
  detected_at      timestamptz not null,
  what_happened    text not null check (length(what_happened) between 10 and 4000),
  data_affected    text not null check (length(data_affected) between 3 and 2000),
  steps_taken      text not null check (length(steps_taken) between 3 and 4000),
  contact          text not null check (length(contact) between 3 and 400),
  status           text not null default 'draft' check (status in ('draft', 'sent')),
  drafted_by       uuid references admin_users(id),
  drafted_at       timestamptz not null default now(),
  sent_by          uuid references admin_users(id),
  sent_at          timestamptz,
  acknowledged_by  uuid references users(id) on delete set null,
  acknowledged_at  timestamptz,
  unique (workspace_id, id),
  unique (incident_id, workspace_id),
  check ((status = 'sent') = (sent_at is not null))
);
select app.apply_tenant_rls('breach_notices', 'select');
grant update (acknowledged_by, acknowledged_at) on breach_notices to app_user;
-- Brands only ever see notices that were sent.
drop policy if exists brand_sent_only on breach_notices;
create policy brand_sent_only on breach_notices as restrictive for all to app_user using (status = 'sent') with check (status = 'sent');

-- =============================================================================================
-- 7. Erasure certificates
-- =============================================================================================

create table if not exists erasure_certificates (
  id                  uuid primary key default app.uuid_v7(),
  workspace_id        uuid not null,
  erasure_request_id  uuid not null,
  issued_at           timestamptz not null default now(),
  payload             jsonb not null,
  payload_text        text not null,
  sha256              text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  unique (workspace_id, id),
  unique (workspace_id, erasure_request_id),
  foreign key (workspace_id, erasure_request_id) references erasure_requests (workspace_id, id) on delete cascade
);
select app.apply_tenant_rls('erasure_certificates', 'select, insert');

-- The certificate body. No personal data: ids, times, origin and counts only. The hash is the
-- SHA-256 of payload_text, which is stored as written so anyone can check it.
create or replace function app.erasure_certificate_payload(r erasure_requests)
returns jsonb
language sql stable
set search_path = public, app
as $$
  with c as (
    select coalesce((select s -> 'counts' from jsonb_array_elements(r.steps) s
                      where s ->> 'step' = 'completed' order by s ->> 'at' desc limit 1), '{}'::jsonb) as k
  )
  select jsonb_build_object(
    'certificate', 'erasure', 'version', 1,
    'requestId', r.id, 'workspaceId', r.workspace_id, 'origin', r.origin,
    'requestedAt', r.requested_at, 'completedAt', r.completed_at,
    'scope', case when r.contact_id is null then 'no_matching_contact' else 'one_customer' end,
    'contactRecord', r.contact_id,
    'tablesCleared', jsonb_build_array(
      jsonb_build_object('table', 'contacts', 'action', 'personal fields removed, row kept empty', 'rows', case when r.contact_id is null then 0 else 1 end),
      jsonb_build_object('table', 'contact_identities', 'action', 'deleted', 'rows', coalesce((select (k ->> 'identities')::int from c), 0)),
      jsonb_build_object('table', 'messages', 'action', 'address and content removed', 'rows', coalesce((select (k ->> 'messages')::int from c), 0)),
      jsonb_build_object('table', 'messages (queued)', 'action', 'cancelled', 'rows', coalesce((select (k ->> 'messagesCancelled')::int from c), 0)),
      jsonb_build_object('table', 'inbound_messages', 'action', 'text and sender removed', 'rows', coalesce((select (k ->> 'replies')::int from c), 0)),
      jsonb_build_object('table', 'orders', 'action', 'contact details and raw data removed', 'rows', coalesce((select (k ->> 'orders')::int from c), 0)),
      jsonb_build_object('table', 'checkouts', 'action', 'contact details removed', 'rows', coalesce((select (k ->> 'checkouts')::int from c), 0)),
      jsonb_build_object('table', 'journey_enrollments', 'action', 'stopped', 'rows', coalesce((select (k ->> 'enrollmentsStopped')::int from c), 0)),
      jsonb_build_object('table', 'webhook_deliveries', 'action', 'personal fields removed', 'rows', coalesce((select (k ->> 'webhookPayloads')::int from c), 0)),
      jsonb_build_object('table', 'suppression_list', 'action', 'keyed hash added so offers are not sent again', 'rows', coalesce((select (k ->> 'suppressed')::int from c), 0)),
      jsonb_build_object('table', 'segment_members, form answers, media, AI memories, ad click ids, helpdesk links', 'action', 'deleted or emptied', 'rows', null)),
    'kept', jsonb_build_array('consent history (evidence of what was agreed and withdrawn)',
                              'order totals and message counts', 'keyed hashes on the suppression list'))
$$;

create or replace function app.erasure_certificate_issue()
returns trigger
language plpgsql
set search_path = public, app
as $$
declare p jsonb; t text;
begin
  if new.status = 'completed' and old.status is distinct from 'completed' then
    p := app.erasure_certificate_payload(new);
    t := p::text;
    insert into erasure_certificates (workspace_id, erasure_request_id, payload, payload_text, sha256)
    values (new.workspace_id, new.id, p, t, encode(digest(t, 'sha256'), 'hex'))
    on conflict (workspace_id, erasure_request_id) do nothing;
  end if;
  return new;
end
$$;
grant execute on function app.erasure_certificate_payload(erasure_requests), app.erasure_certificate_issue() to app_user, app_admin;
drop trigger if exists erasure_requests_certificate on erasure_requests;
create trigger erasure_requests_certificate after update of status on erasure_requests
  for each row execute function app.erasure_certificate_issue();

-- Certificates for requests completed before this migration (skipped where RLS stops the owner).
do $$
begin
  insert into erasure_certificates (workspace_id, erasure_request_id, payload, payload_text, sha256)
  select r.workspace_id, r.id, x.p, x.p::text, encode(digest(x.p::text, 'sha256'), 'hex')
    from erasure_requests r cross join lateral (select app.erasure_certificate_payload(r) as p) x
   where r.status = 'completed'
  on conflict (workspace_id, erasure_request_id) do nothing;
exception when insufficient_privilege then
  raise notice 'erasure certificates not back-filled (row security); they are issued on the next completion';
end $$;

-- =============================================================================================
-- 8. Email outbox for this pack
-- =============================================================================================

create table if not exists dpdp_mail_outbox (
  id          uuid primary key default app.uuid_v7(),
  kind        text not null check (kind in ('dpa_new_version', 'subprocessor_notice', 'breach_notice', 'rights_verify')),
  brand_id    uuid not null references workspaces(id) on delete cascade,
  user_id     uuid references users(id) on delete cascade,
  to_email    text not null check (length(to_email) <= 200),
  payload     jsonb not null default '{}',
  dedupe_key  text not null unique check (length(dedupe_key) <= 200),
  status      text not null default 'pending' check (status in ('pending', 'sending', 'sent', 'skipped', 'failed')),
  reason      text check (reason is null or length(reason) <= 80),
  claimed_at  timestamptz,
  sent_at     timestamptz,
  created_at  timestamptz not null default now()
);
create index if not exists dpdp_mail_outbox_work_idx on dpdp_mail_outbox (status, created_at);

-- =============================================================================================
-- Policies and grants
-- =============================================================================================

do $$
declare t text;
begin
  foreach t in array array['dpa_versions', 'subprocessors', 'subprocessor_notices', 'dpdp_mail_outbox']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('revoke all on %I from public, app_user, app_admin, app_ingress', t);
  end loop;
  foreach t in array array['dpa_versions', 'subprocessors', 'subprocessor_notices', 'dpdp_mail_outbox',
                           'dpa_acceptances', 'breach_notices', 'dpdp_settings', 'privacy_requests',
                           'privacy_request_verifications']
  loop
    execute format('drop policy if exists staff_all on %I', t);
    execute format('create policy staff_all on %I for all to app_staff using (true) with check (true)', t);
  end loop;
end $$;
grant select, insert on dpa_versions to app_staff;
grant select, insert, update on subprocessors to app_staff;
grant select, insert on subprocessor_notices to app_staff;
grant select, insert, update, delete on dpdp_mail_outbox to app_staff;
grant select, insert on dpa_acceptances to app_staff;
grant select, insert, update on breach_notices to app_staff;
grant select on dpdp_settings to app_staff;
grant select, insert on privacy_requests to app_staff;
grant select, insert, update, delete on privacy_request_verifications to app_staff;
-- In-app notices to brand owners from the console and the public form.
drop policy if exists dpdp_staff_ins on notifications;
create policy dpdp_staff_ins on notifications for insert to app_staff with check (true);
grant insert on notifications to app_staff;

-- =============================================================================================
-- Seed: the first DPA version and today's sub-processors (docs/compliance/subprocessors.md)
-- =============================================================================================

insert into dpa_versions (version, title, summary, published_at, effective_at)
values ('2026-12-27', 'Data Processing Agreement, first version',
        'First version of the Nudgely Data Processing Agreement for brands, written for the DPDP Act 2023 and DPDP Rules 2025.',
        '2026-12-27T00:00:00+05:30', '2026-12-27T00:00:00+05:30')
on conflict (version) do nothing;

insert into subprocessors (name, purpose, data_categories, location, effective_from) values
  ('Hosting provider (to be named before launch)', 'Runs the Nudgely apps and the PostgreSQL database', 'All data held in Nudgely', 'India (preferred; to be confirmed)', '2026-12-27T00:00:00+05:30'),
  ('Backup storage (to be named before launch)', 'Encrypted off-server database backups', 'All data held in Nudgely (in encrypted backups)', 'To be confirmed', '2026-12-27T00:00:00+05:30'),
  ('Meta Platforms (WhatsApp Business Platform, Instagram)', 'Sends and receives WhatsApp and Instagram messages', 'Phone number, name, message content, purchase events for ads', 'Global', '2026-12-27T00:00:00+05:30'),
  ('Resend', 'Sends email: account emails and the brand''s email campaigns', 'Email address, name, email content', 'To be confirmed', '2026-12-27T00:00:00+05:30'),
  ('Anthropic', 'AI reply assistant and campaign planner (only when the brand turns it on)', 'Chat text, customer first name, recent orders', 'USA', '2026-12-27T00:00:00+05:30'),
  ('Expo (650 Industries)', 'Push notifications to the Nudgely phone app', 'Customer name and optional message preview, device token', 'USA', '2026-12-27T00:00:00+05:30'),
  ('Browser push services (Google, Apple, Mozilla)', 'Web push notifications to the team', 'Customer name, optional preview (encrypted end to end)', 'Global', '2026-12-27T00:00:00+05:30'),
  ('Razorpay (Nudgely billing)', 'Brands pay Nudgely for plans and top-ups', 'Billing contact, payment status', 'India', '2026-12-27T00:00:00+05:30'),
  ('Shopify (Billing)', 'Plan billing for brands that install through Shopify', 'Billing contact, payment status', 'Global', '2026-12-27T00:00:00+05:30'),
  ('Google (Sign in with Google)', 'Optional sign-in for the brand''s team', 'Team member name and email', 'Global', '2026-12-27T00:00:00+05:30')
on conflict (name) do nothing;

-- =============================================================================================
-- Shared helpers
-- =============================================================================================

-- Active owners (and admins when p_admins) of a brand, with verified email.
create or replace function app.dpdp_brand_people(p_workspace uuid, p_admins boolean)
returns table (user_id uuid, email text, name text, role text)
language sql stable security definer set search_path = public, app, pg_temp
as $$
  select m.user_id, u.email::text, u.name, m.role::text
    from workspace_members m join users u on u.id = m.user_id and u.disabled_at is null
   where m.workspace_id = p_workspace and m.status = 'active'
     and (m.role = 'owner' or (p_admins and m.role = 'admin'))
$$;

-- In-app notice plus a queued email for each owner (and admin) of one brand.
create or replace function app.dpdp_notify_brand(p_workspace uuid, p_type text, p_admins boolean, p_mail_kind text,
                                                 p_ref text, p_payload jsonb)
returns int
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare v int := 0; r record;
begin
  for r in select * from app.dpdp_brand_people(p_workspace, p_admins) loop
    insert into notifications (workspace_id, user_id, type, payload) values (p_workspace, r.user_id, p_type, p_payload);
    if p_mail_kind is not null then
      insert into dpdp_mail_outbox (kind, brand_id, user_id, to_email, payload, dedupe_key, status, reason)
      select p_mail_kind, p_workspace, r.user_id, r.email,
             p_payload || jsonb_build_object('brandName', w.name, 'brandSlug', w.slug, 'name', r.name),
             p_mail_kind || ':' || p_ref || ':' || p_workspace || ':' || r.user_id,
             case when u.email_verified then 'pending' else 'skipped' end,
             case when u.email_verified then null else 'email_not_verified' end
        from workspaces w, users u where w.id = p_workspace and u.id = r.user_id
      on conflict (dedupe_key) do nothing;
    end if;
    v := v + 1;
  end loop;
  return v;
end $$;

-- =============================================================================================
-- DPA functions
-- =============================================================================================

-- Brand side: the latest version and this brand's acceptances. Any active member can read.
create or replace function app.dpa_brand_status(p_workspace uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
declare v_user uuid := app.rn_member_check(p_workspace); d dpa_versions;
begin
  select * into d from dpa_versions order by published_at desc, version desc limit 1;
  return jsonb_build_object(
    'latest', case when d.version is null then null else jsonb_build_object('version', d.version, 'title', d.title,
                'summary', d.summary, 'publishedAt', d.published_at, 'effectiveAt', d.effective_at) end,
    'isOwner', exists (select 1 from workspace_members m where m.workspace_id = p_workspace and m.user_id = v_user
                         and m.status = 'active' and m.role = 'owner'),
    'acceptances', coalesce((select jsonb_agg(jsonb_build_object('version', a.version, 'acceptedAt', a.accepted_at,
                     'acceptedBy', a.accepted_email, 'role', a.accepted_role) order by a.accepted_at desc)
                     from dpa_acceptances a where a.workspace_id = p_workspace), '[]'));
end $$;

-- Owner accepts a version (the latest one). Records who and when; no IP address.
create or replace function app.dpa_accept(p_workspace uuid, p_version text)
returns boolean
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare v_user uuid := app.rn_member_check(p_workspace); v_email text; v int;
begin
  if not exists (select 1 from workspace_members m where m.workspace_id = p_workspace and m.user_id = v_user
                   and m.status = 'active' and m.role = 'owner') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_version is distinct from (select version from dpa_versions order by published_at desc, version desc limit 1) then
    raise exception 'not the latest version' using errcode = '22023';
  end if;
  select email::text into v_email from users where id = v_user;
  insert into dpa_acceptances (workspace_id, version, accepted_by, accepted_email, accepted_role)
  values (p_workspace, p_version, v_user, v_email, 'owner')
  on conflict (workspace_id, version) do nothing;
  get diagnostics v = row_count;
  if v > 0 then
    insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
    values (p_workspace, 'user', v_user, v_email, 'dpa.accepted', 'dpa_versions', null,
            jsonb_build_object('version', p_version));
  end if;
  return v > 0;
end $$;

-- Console: publish a new version. It takes effect at least 30 days later; every brand owner gets
-- an in-app notice and an email asking them to accept it.
create or replace function app.dpa_publish(p_user uuid, p_version text, p_title text, p_summary text, p_effective_at timestamptz)
returns int
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner']); w record; v int := 0;
begin
  if p_effective_at is null or p_effective_at < now() + interval '30 days' - interval '1 minute' then
    raise exception 'needs 30 days notice' using errcode = '22023';
  end if;
  insert into dpa_versions (version, title, summary, effective_at, published_by)
  values (p_version, p_title, p_summary, p_effective_at, s.id);
  for w in select id from workspaces where status <> 'closed' loop
    v := v + app.dpdp_notify_brand(w.id, 'dpa_new_version', false, 'dpa_new_version', p_version,
           jsonb_build_object('version', p_version, 'title', p_title, 'summary', p_summary, 'effectiveAt', p_effective_at));
  end loop;
  perform app.staff_log(s.id, 'dpa.published', 'dpa_version', p_version, null, p_title,
                        jsonb_build_object('effectiveAt', p_effective_at, 'owners', v));
  return v;
end $$;

-- Console: versions and every brand's acceptance status. Every staff level can read.
create or replace function app.dpa_console(p_user uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer', 'sales', 'support']);
        v_latest text := (select version from dpa_versions order by published_at desc, version desc limit 1);
begin
  return jsonb_build_object(
    'latest', v_latest,
    'versions', coalesce((select jsonb_agg(jsonb_build_object('version', d.version, 'title', d.title, 'summary', d.summary,
                   'publishedAt', d.published_at, 'effectiveAt', d.effective_at,
                   'accepted', (select count(*) from dpa_acceptances a where a.version = d.version))
                   order by d.published_at desc) from dpa_versions d), '[]'),
    'brands', coalesce((select jsonb_agg(x.j order by x.ok, x.name) from (
      select w.name, coalesce(a.version = v_latest, false) as ok,
             jsonb_build_object('id', w.id, 'name', w.name, 'slug', w.slug, 'acceptedVersion', a.version,
                                'acceptedAt', a.accepted_at, 'acceptedBy', a.accepted_email,
                                'upToDate', coalesce(a.version = v_latest, false)) as j
        from workspaces w
        left join lateral (select * from dpa_acceptances x where x.workspace_id = w.id
                            order by x.accepted_at desc limit 1) a on true
       where w.status <> 'closed'
       order by w.created_at desc limit 1000) x), '[]'));
end $$;

-- =============================================================================================
-- Sub-processor functions
-- =============================================================================================

-- Public: today's list, changes announced and not yet in effect, and the last year's changes.
create or replace function app.subp_public()
returns jsonb
language sql stable security definer set search_path = public, app, pg_temp
as $$
  select jsonb_build_object(
    'current', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name, 'purpose', p.purpose,
                  'dataCategories', p.data_categories, 'location', p.location, 'since', p.effective_from,
                  'until', p.effective_until) order by p.name)
                  from subprocessors p where p.effective_from <= now() and (p.effective_until is null or p.effective_until > now())), '[]'),
    'changes', coalesce((select jsonb_agg(jsonb_build_object('id', n.id, 'name', p.name, 'change', n.change, 'summary', n.summary,
                  'announcedAt', n.announced_at, 'effectiveAt', n.effective_at, 'upcoming', n.effective_at > now(),
                  'purpose', p.purpose, 'dataCategories', p.data_categories, 'location', p.location)
                  order by n.effective_at desc)
                  from subprocessor_notices n join subprocessors p on p.id = n.subprocessor_id
                 where n.announced_at > now() - interval '366 days'), '[]'))
$$;

-- Console: announce a new sub-processor, a change, or a removal. Owners of every brand get an
-- in-app notice and an email. p: {id?, name, purpose, dataCategories, location, change, summary, effectiveAt}.
create or replace function app.subp_announce(p_user uuid, p jsonb)
returns uuid
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer']);
        v_change text := p->>'change'; v_at timestamptz := (p->>'effectiveAt')::timestamptz;
        v_id uuid := nullif(p->>'id', '')::uuid; v_notice uuid; sp subprocessors; w record; v int := 0;
begin
  if v_change not in ('added', 'changed', 'removed') then raise exception 'bad change' using errcode = '22023'; end if;
  if v_at is null then v_at := case when v_change = 'removed' then now() else now() + interval '30 days' end; end if;
  if v_change <> 'removed' and v_at < now() + interval '30 days' - interval '1 minute' then
    raise exception 'needs 30 days notice' using errcode = '22023';
  end if;
  if v_change = 'added' then
    insert into subprocessors (name, purpose, data_categories, location, effective_from)
    values (p->>'name', p->>'purpose', p->>'dataCategories', p->>'location', v_at) returning * into sp;
  else
    select * into sp from subprocessors where id = v_id for update;
    if sp.id is null then raise exception 'not found' using errcode = 'P0002'; end if;
    if v_change = 'removed' then
      update subprocessors set effective_until = greatest(v_at, effective_from), updated_at = now() where id = v_id returning * into sp;
    else
      update subprocessors set purpose = coalesce(nullif(p->>'purpose', ''), purpose),
             data_categories = coalesce(nullif(p->>'dataCategories', ''), data_categories),
             location = coalesce(nullif(p->>'location', ''), location), updated_at = now()
       where id = v_id returning * into sp;
    end if;
  end if;
  insert into subprocessor_notices (subprocessor_id, change, summary, effective_at, announced_by)
  values (sp.id, v_change, p->>'summary', v_at, s.id) returning id into v_notice;
  for w in select id from workspaces where status <> 'closed' loop
    v := v + app.dpdp_notify_brand(w.id, 'subprocessor_notice', false, 'subprocessor_notice', v_notice::text,
           jsonb_build_object('noticeId', v_notice, 'name', sp.name, 'change', v_change, 'summary', p->>'summary',
                              'effectiveAt', v_at, 'purpose', sp.purpose, 'location', sp.location));
  end loop;
  perform app.staff_log(s.id, 'subprocessor.' || v_change, 'subprocessor', sp.id::text, null, sp.name,
                        jsonb_build_object('effectiveAt', v_at, 'owners', v));
  return v_notice;
end $$;

-- =============================================================================================
-- Breach notice functions
-- =============================================================================================

-- Console: save (or replace) drafts for one incident. p_drafts: [{workspaceId, whatHappened,
-- dataAffected, stepsTaken, contact}]. The incident must be marked as affecting personal data.
create or replace function app.breach_save_drafts(p_user uuid, p_incident uuid, p_drafts jsonb)
returns int
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer']); i security_incidents; v int;
begin
  select * into i from security_incidents where id = p_incident;
  if i.id is null then raise exception 'not found' using errcode = 'P0002'; end if;
  if not i.personal_data then raise exception 'incident does not affect personal data' using errcode = '22023'; end if;
  insert into breach_notices (workspace_id, incident_id, incident_ref, detected_at, what_happened, data_affected,
                              steps_taken, contact, drafted_by)
  select d.workspace_id, i.id, i.ref, i.detected_at, d.what_happened, d.data_affected, d.steps_taken, d.contact, s.id
    from jsonb_to_recordset(coalesce(p_drafts, '[]')) as d(workspace_id uuid, what_happened text, data_affected text,
                                                          steps_taken text, contact text)
    join workspaces w on w.id = d.workspace_id
  on conflict (incident_id, workspace_id) do update
    set what_happened = excluded.what_happened, data_affected = excluded.data_affected,
        steps_taken = excluded.steps_taken, contact = excluded.contact, drafted_by = s.id, drafted_at = now()
    where breach_notices.status = 'draft';
  get diagnostics v = row_count;
  perform app.staff_log(s.id, 'security.breach_notices_drafted', 'security_incident', i.id::text, null, i.ref,
                        jsonb_build_object('drafts', v));
  return v;
end $$;

-- Console: send the drafts (all of the incident's drafts when p_ids is null). Each brand's owners
-- and admins get an in-app notice; owners also get an email. Records when each brand was told.
create or replace function app.breach_send(p_user uuid, p_incident uuid, p_ids uuid[])
returns int
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer']); n breach_notices; v int := 0;
begin
  for n in select * from breach_notices where incident_id = p_incident and status = 'draft'
             and (p_ids is null or id = any (p_ids)) for update loop
    update breach_notices set status = 'sent', sent_at = now(), sent_by = s.id where id = n.id;
    perform app.dpdp_notify_brand(n.workspace_id, 'breach_notice', true, null, n.id::text,
              jsonb_build_object('noticeId', n.id, 'incidentRef', n.incident_ref));
    insert into dpdp_mail_outbox (kind, brand_id, user_id, to_email, payload, dedupe_key, status, reason)
    select 'breach_notice', n.workspace_id, p.user_id, p.email,
           jsonb_build_object('noticeId', n.id, 'incidentRef', n.incident_ref, 'detectedAt', n.detected_at,
                              'whatHappened', n.what_happened, 'dataAffected', n.data_affected,
                              'stepsTaken', n.steps_taken, 'contact', n.contact,
                              'brandName', w.name, 'brandSlug', w.slug, 'name', p.name),
           'breach_notice:' || n.id || ':' || p.user_id,
           case when u.email_verified then 'pending' else 'skipped' end,
           case when u.email_verified then null else 'email_not_verified' end
      from app.dpdp_brand_people(n.workspace_id, false) p
      join users u on u.id = p.user_id join workspaces w on w.id = n.workspace_id
    on conflict (dedupe_key) do nothing;
    v := v + 1;
  end loop;
  if v > 0 then
    update security_incidents set brands_affected = (select count(*) from breach_notices where incident_id = p_incident and status = 'sent'),
           updated_at = now() where id = p_incident;
    insert into security_incident_updates (incident_id, by_staff, note)
    values (p_incident, s.id, 'Breach notices sent to ' || v || ' brand' || case when v = 1 then '' else 's' end || '.');
    perform app.staff_log(s.id, 'security.breach_notices_sent', 'security_incident', p_incident::text, null,
                          'breach notices sent', jsonb_build_object('brands', v));
  end if;
  return v;
end $$;

-- Console: the incident's notices with brand names.
create or replace function app.breach_console(p_user uuid, p_incident uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer']);
begin
  return coalesce((select jsonb_agg(jsonb_build_object('id', n.id, 'workspaceId', n.workspace_id, 'brand', w.name,
      'status', n.status, 'whatHappened', n.what_happened, 'dataAffected', n.data_affected, 'stepsTaken', n.steps_taken,
      'contact', n.contact, 'draftedAt', n.drafted_at, 'sentAt', n.sent_at, 'acknowledgedAt', n.acknowledged_at)
      order by w.name)
    from breach_notices n join workspaces w on w.id = n.workspace_id where n.incident_id = p_incident), '[]');
end $$;

-- =============================================================================================
-- Public rights request form (no sign-in) and its email verification
-- =============================================================================================

-- The brand behind a public form token: name and grievance contact. Null when off.
create or replace function app.dpdp_public_brand(p_token text)
returns jsonb
language sql stable security definer set search_path = public, app, pg_temp
as $$
  select jsonb_build_object('name', w.name, 'grievanceName', s.grievance_name, 'grievanceEmail', s.grievance_email,
                            'grievancePhone', s.grievance_phone, 'dueDays', s.rights_due_days)
    from dpdp_settings s join workspaces w on w.id = s.workspace_id and w.status <> 'closed'
   where p_token ~ '^[A-Za-z0-9_-]{24,64}$' and s.public_token = p_token and s.public_requests
$$;

-- Store a pending request and queue the verification email. Answers the same whether or not the
-- person is a customer of the brand (no enumeration). False only when the form is off or busy.
create or replace function app.dpdp_public_submit(p_token text, p_kind text, p_email text, p_phone text, p_name text,
                                                  p_details text, p_hash bytea, p_link text)
returns boolean
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare v_ws uuid; v_name text; v_id uuid;
begin
  select s.workspace_id, w.name into v_ws, v_name from dpdp_settings s join workspaces w on w.id = s.workspace_id
   where p_token ~ '^[A-Za-z0-9_-]{24,64}$' and s.public_token = p_token and s.public_requests and w.status <> 'closed';
  if v_ws is null then return false; end if;
  if p_link !~ '^https?://\S+$' or length(p_link) > 500 then raise exception 'bad link' using errcode = '22023'; end if;
  -- At most 3 pending links per address per brand per day, and 200 per brand per day.
  if (select count(*) from privacy_request_verifications v where v.workspace_id = v_ws
        and v.requester_email = p_email::citext and v.created_at > now() - interval '1 day') >= 3
     or (select count(*) from privacy_request_verifications v where v.workspace_id = v_ws
           and v.created_at > now() - interval '1 day') >= 200 then
    return true; -- quietly: the person sees the same answer
  end if;
  insert into privacy_request_verifications (workspace_id, token_hash, kind, requester_email, requester_phone,
                                             requester_name, details, expires_at)
  values (v_ws, p_hash, p_kind, p_email, nullif(p_phone, ''), nullif(p_name, ''), nullif(p_details, ''),
          now() + interval '24 hours')
  returning id into v_id;
  insert into dpdp_mail_outbox (kind, brand_id, to_email, payload, dedupe_key)
  values ('rights_verify', v_ws, p_email, jsonb_build_object('brandName', v_name, 'kind', p_kind, 'link', p_link),
          'rights_verify:' || v_id);
  return true;
end $$;

-- The person clicked the link: create the request (due date from the brand's setting) and tell
-- the brand's owners and admins. Null when the link is unknown, used or expired.
create or replace function app.dpdp_public_verify(p_hash bytea)
returns jsonb
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare v privacy_request_verifications; v_req uuid; v_due timestamptz; v_contact uuid; v_name text;
begin
  select * into v from privacy_request_verifications where token_hash = p_hash for update;
  if v.id is null or v.expires_at < now() then return null; end if;
  select name into v_name from workspaces where id = v.workspace_id;
  if v.used_at is not null then
    return (select jsonb_build_object('brandName', v_name, 'kind', r.kind, 'dueAt', r.due_at, 'already', true)
              from privacy_requests r where r.id = v.request_id);
  end if;
  v_due := now() + make_interval(days => coalesce((select rights_due_days from dpdp_settings where workspace_id = v.workspace_id), 30));
  -- Link a contact only by the verified email, and only when exactly one matches.
  select case when count(*) = 1 then min(c.id::text)::uuid end into v_contact from contacts c
   where c.workspace_id = v.workspace_id and c.email = v.requester_email and c.pseudonymised_at is null and c.deleted_at is null;
  insert into privacy_requests (workspace_id, kind, status, source, requester_name, requester_email, requester_phone,
                                details, verification, verified_at, contact_id, due_at, steps)
  values (v.workspace_id, v.kind, 'new', 'public_form', v.requester_name, v.requester_email, v.requester_phone, v.details,
          'Email address confirmed by link', now(), v_contact, v_due,
          jsonb_build_array(jsonb_build_object('at', now(), 'step', 'received', 'note', 'Submitted on the public form; email confirmed.')))
  returning id into v_req;
  update privacy_request_verifications set used_at = now(), request_id = v_req where id = v.id;
  perform app.dpdp_notify_brand(v.workspace_id, 'privacy_request', true, null, v_req::text,
            jsonb_build_object('privacy_request_id', v_req, 'kind', v.kind));
  return jsonb_build_object('brandName', v_name, 'kind', v.kind, 'dueAt', v_due, 'already', false);
end $$;

-- =============================================================================================
-- Worker: the outbox and housekeeping
-- =============================================================================================

create or replace function app.dpdp_mail_claim(p_limit int)
returns jsonb
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare v jsonb;
begin
  perform app.rn_worker_check();
  update dpdp_mail_outbox set status = 'failed', reason = 'interrupted', payload = payload - 'link'
   where status = 'sending' and claimed_at < now() - interval '15 minutes';
  with c as (
    select id from dpdp_mail_outbox where status = 'pending' order by created_at, id
     limit least(greatest(coalesce(p_limit, 50), 1), 500) for update skip locked
  ), u as (
    update dpdp_mail_outbox o set status = 'sending', claimed_at = now() from c where o.id = c.id returning o.*
  )
  select coalesce(jsonb_agg(jsonb_build_object('id', u.id, 'kind', u.kind, 'to', u.to_email, 'payload', u.payload)), '[]')
    into v from u;
  return v;
end $$;

-- [{id, status: sent|skipped|failed, reason}]. The verification link is dropped once handled.
create or replace function app.dpdp_mail_record(p_results jsonb)
returns int
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare v int;
begin
  perform app.rn_worker_check();
  update dpdp_mail_outbox o set status = r.status, reason = left(nullif(r.reason, ''), 80),
         sent_at = case when r.status = 'sent' then now() end, payload = o.payload - 'link'
    from jsonb_to_recordset(coalesce(p_results, '[]')) as r(id uuid, status text, reason text)
   where o.id = r.id and o.status = 'sending' and r.status in ('sent', 'skipped', 'failed');
  get diagnostics v = row_count;
  return v;
end $$;

-- Drop unused verification links after 7 days and handled emails after 180 days.
create or replace function app.dpdp_housekeeping()
returns jsonb
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare a int; b int;
begin
  perform app.rn_worker_check();
  delete from privacy_request_verifications where used_at is null and expires_at < now() - interval '7 days';
  get diagnostics a = row_count;
  delete from dpdp_mail_outbox where status in ('sent', 'skipped', 'failed') and created_at < now() - interval '180 days';
  get diagnostics b = row_count;
  return jsonb_build_object('verifications', a, 'emails', b);
end $$;

-- =============================================================================================
-- Ownership and grants
-- =============================================================================================

do $$
declare f text;
begin
  foreach f in array array[
    'app.dpdp_brand_people(uuid, boolean)', 'app.dpdp_notify_brand(uuid, text, boolean, text, text, jsonb)',
    'app.dpa_brand_status(uuid)', 'app.dpa_accept(uuid, text)',
    'app.dpa_publish(uuid, text, text, text, timestamptz)', 'app.dpa_console(uuid)',
    'app.subp_public()', 'app.subp_announce(uuid, jsonb)',
    'app.breach_save_drafts(uuid, uuid, jsonb)', 'app.breach_send(uuid, uuid, uuid[])', 'app.breach_console(uuid, uuid)',
    'app.dpdp_public_brand(text)', 'app.dpdp_public_submit(text, text, text, text, text, text, bytea, text)',
    'app.dpdp_public_verify(bytea)', 'app.dpdp_mail_claim(int)', 'app.dpdp_mail_record(jsonb)', 'app.dpdp_housekeeping()']
  loop
    execute format('alter function %s owner to app_staff', f);
    execute format('revoke all on function %s from public', f);
  end loop;
end $$;
grant execute on function
  app.dpa_brand_status(uuid), app.dpa_accept(uuid, text), app.dpa_publish(uuid, text, text, text, timestamptz),
  app.dpa_console(uuid), app.subp_public(), app.subp_announce(uuid, jsonb),
  app.breach_save_drafts(uuid, uuid, jsonb), app.breach_send(uuid, uuid, uuid[]), app.breach_console(uuid, uuid),
  app.dpdp_public_brand(text), app.dpdp_public_submit(text, text, text, text, text, text, bytea, text),
  app.dpdp_public_verify(bytea), app.dpdp_mail_claim(int), app.dpdp_mail_record(jsonb), app.dpdp_housekeeping()
to app_user;
grant execute on function app.dpdp_brand_people(uuid, boolean), app.dpdp_notify_brand(uuid, text, boolean, text, text, jsonb)
to app_staff;

commit;
