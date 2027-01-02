-- 078: Security programme for ISO 27001 / SOC 2 (BUILD-PLAN C11).
--
-- What auditors sample, kept in the product so evidence builds up by itself:
--   compliance_tasks / compliance_task_runs   recurring activities (access review, restore drill,
--                                             pentest ...) and who did each one, when, with notes
--   staff_access_reviews / _items             quarterly review of Nudgely staff (console)
--   workspace_access_reviews / _items         a brand owner's review of their own team (tenant)
--   security_incidents / _updates             incident register with the CERT-In 6-hour clock
--   retention_runs                            proof that the nightly clean-up ran and what it removed
--
-- Platform tables follow migration 041: no login role reads them; app_staff owns SECURITY DEFINER
-- functions that check the caller's staff level first. Every write is in platform_audit_logs.

begin;

-- Recurring compliance tasks ------------------------------------------------------------------------
create table if not exists compliance_tasks (
  key            text primary key check (key ~ '^[a-z0-9_]{2,40}$'),
  title          text not null,
  description    text not null,
  every_days     int not null check (every_days between 1 and 800),
  frameworks     text not null default '',      -- e.g. 'ISO A.5.18 · SOC2 CC6.2'
  sort           int not null default 100,
  active         boolean not null default true
);

insert into compliance_tasks (key, title, description, every_days, frameworks, sort) values
  ('access_review', 'Access review', 'Check every Nudgely staff member and their level, remove anyone who left or no longer needs access, and remind brand owners to review their teams.', 91, 'ISO A.5.15, A.5.18, A.8.2 · SOC2 CC6.2, CC6.3', 10),
  ('restore_drill', 'Backup restore drill', 'Restore last night''s backup into a separate database, check row counts and that the app starts on it, then delete it. Note how long it took.', 91, 'ISO A.8.13, A.5.30 · SOC2 A1.2, A1.3', 20),
  ('risk_review', 'Risk register review', 'Go through docs/compliance/risk-register.md: update scores, add new risks, close finished actions.', 91, 'ISO 6.1, 8.2, A.5.7 · SOC2 CC3.1–CC3.4', 30),
  ('log_review', 'Security log review', 'Look at the console audit log, failed sign-ins and system health for anything unusual; open an incident if needed.', 30, 'ISO A.8.15, A.8.16 · SOC2 CC7.2', 40),
  ('pentest', 'External penetration test', 'Have an outside firm test the web app, API, webhooks and phone app. Fix high and critical findings and keep the report.', 365, 'ISO A.8.8, A.8.29 · SOC2 CC4.1, CC7.1', 50),
  ('policy_review', 'Policy review and sign-off', 'Re-read every policy in docs/compliance/policies, update what changed, and have the owner approve the new versions.', 365, 'ISO 5.2, 7.5, A.5.1 · SOC2 CC1.1, CC5.3', 60),
  ('incident_tabletop', 'Incident response exercise', 'Walk through a pretend incident (for example a leaked API key) using the incident policy, and write down what to improve.', 365, 'ISO A.5.24, A.5.27 · SOC2 CC7.4, CC7.5', 70),
  ('vendor_review', 'Vendor and sub-processor review', 'Check each vendor in docs/compliance/subprocessors.md: their security reports, data location, contract and whether we still need them.', 365, 'ISO A.5.19–A.5.22 · SOC2 CC9.2', 80),
  ('security_training', 'Security awareness training', 'Every staff member completes the yearly training (phishing, passwords, handling customer data) and it is recorded.', 365, 'ISO A.6.3 · SOC2 CC1.4, CC2.2', 90),
  ('internal_audit', 'Internal audit', 'Someone independent checks a sample of controls against docs/compliance/internal-audit-plan.md and writes findings.', 365, 'ISO 9.2 · SOC2 CC4.1', 100),
  ('management_review', 'Management review', 'The owner reviews security results, incidents, risks and audit findings using docs/compliance/management-review-template.md.', 365, 'ISO 9.3 · SOC2 CC2.3, CC4.2', 110)
on conflict (key) do update set title = excluded.title, description = excluded.description,
  every_days = excluded.every_days, frameworks = excluded.frameworks, sort = excluded.sort;

create table if not exists compliance_task_runs (
  id            uuid primary key default app.uuid_v7(),
  task_key      text not null references compliance_tasks(key),
  done_on       date not null,
  done_by       uuid not null references admin_users(id),
  notes         text not null check (length(notes) between 3 and 4000),
  evidence_url  text check (evidence_url is null or (evidence_url ~ '^https://' and length(evidence_url) <= 500)),
  created_at    timestamptz not null default now()
);
create index if not exists compliance_task_runs_task_idx on compliance_task_runs (task_key, done_on desc);

-- Staff access reviews (platform) ---------------------------------------------------------------
create table if not exists staff_access_reviews (
  id            uuid primary key default app.uuid_v7(),
  started_by    uuid not null references admin_users(id),
  started_at    timestamptz not null default now(),
  completed_by  uuid references admin_users(id),
  completed_at  timestamptz,
  notes         text check (notes is null or length(notes) <= 4000)
);
-- At most one open review at a time.
create unique index if not exists staff_access_reviews_open_uq on staff_access_reviews ((true)) where completed_at is null;

create table if not exists staff_access_review_items (
  review_id     uuid not null references staff_access_reviews(id) on delete cascade,
  admin_user_id uuid not null references admin_users(id),
  email         text not null,          -- as it was when the review started
  level         text not null,
  two_factor    boolean not null,
  last_sign_in  timestamptz,
  decision      text check (decision in ('keep', 'remove', 'change')),
  new_level     text check (new_level is null or new_level in ('owner', 'developer', 'sales', 'support')),
  note          text check (note is null or length(note) <= 1000),
  decided_by    uuid references admin_users(id),
  decided_at    timestamptz,
  primary key (review_id, admin_user_id),
  check ((decision = 'change') = (new_level is not null))
);

-- Brand team access reviews (tenant) --------------------------------------------------------------
create table if not exists workspace_access_reviews (
  id            uuid not null default app.uuid_v7(),
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  started_by    uuid not null references users(id),
  started_at    timestamptz not null default now(),
  completed_by  uuid references users(id),
  completed_at  timestamptz,
  notes         text check (notes is null or length(notes) <= 4000),
  primary key (id),
  unique (workspace_id, id)
);
create unique index if not exists workspace_access_reviews_open_uq on workspace_access_reviews (workspace_id) where completed_at is null;
select app.apply_tenant_rls('workspace_access_reviews', 'select, insert, update');

create table if not exists workspace_access_review_items (
  workspace_id  uuid not null,
  review_id     uuid not null,
  user_id       uuid not null references users(id),
  email         text not null,
  role          text not null,
  two_factor    boolean not null,
  last_sign_in  timestamptz,
  decision      text check (decision in ('keep', 'remove', 'change')),
  new_role      text check (new_role is null or new_role in ('admin', 'marketer', 'analyst', 'support', 'developer')),
  note          text check (note is null or length(note) <= 1000),
  decided_by    uuid references users(id),
  decided_at    timestamptz,
  primary key (workspace_id, review_id, user_id),
  foreign key (workspace_id, review_id) references workspace_access_reviews (workspace_id, id) on delete cascade,
  check ((decision = 'change') = (new_role is not null))
);
select app.apply_tenant_rls('workspace_access_review_items', 'select, insert, update');

-- Last sign-in, kept on users when a session is created (sessions themselves are deleted after
-- they expire, so they cannot tell a dormant account from one that never signed in).
alter table users add column if not exists last_sign_in_at timestamptz;
update users u set last_sign_in_at = s.at
  from (select user_id, max(created_at) as at from auth_sessions group by user_id) s
 where s.user_id = u.id and u.last_sign_in_at is null;
-- Runs as the inserting role (app_auth, which may update users).
create or replace function app.note_sign_in()
returns trigger
language plpgsql set search_path = public, app, pg_temp
as $$
begin
  update users set last_sign_in_at = new.created_at
   where id = new.user_id and (last_sign_in_at is null or last_sign_in_at < new.created_at);
  return new;
end $$;
drop trigger if exists auth_sessions_note_sign_in on auth_sessions;
create trigger auth_sessions_note_sign_in after insert on auth_sessions
  for each row execute function app.note_sign_in();

-- Last sign-in and two-step state for an access review. Only for people the caller may review:
-- members of a workspace where the caller is owner or admin, or anyone for console staff.
-- Owned by app_staff, which already reads users, admin_users and workspace_members (041).
drop policy if exists staff_read on auth_sessions;
create or replace function app.review_sign_in_facts(p_users uuid[])
returns table (user_id uuid, two_factor boolean, last_sign_in timestamptz)
language sql stable security definer set search_path = public, app, pg_temp
as $$
  select u.id, coalesce(u.two_factor_enabled, false), u.last_sign_in_at
    from users u
   where u.id = any (p_users)
     and (exists (select 1 from admin_users a where a.user_id = app.current_user_id() and a.disabled_at is null
                     and a.level in ('owner', 'developer'))
          -- A brand owner or admin: only active members of the brand they are working in now.
          or exists (select 1 from workspace_members me join workspace_members them on them.workspace_id = me.workspace_id
                      where me.workspace_id = app.current_workspace_id()
                        and me.user_id = app.current_user_id() and me.role in ('owner', 'admin') and me.status = 'active'
                        and them.user_id = u.id and them.status = 'active' and not them.platform_staff))
$$;
grant execute on function app.current_workspace_id() to app_staff;
alter function app.review_sign_in_facts(uuid[]) owner to app_staff;
revoke all on function app.review_sign_in_facts(uuid[]) from public;
grant execute on function app.review_sign_in_facts(uuid[]) to app_user, app_staff;

-- Security incidents --------------------------------------------------------------------------------
create table if not exists security_incidents (
  id                   uuid primary key default app.uuid_v7(),
  ref                  text not null unique,                 -- INC-2026-001
  title                text not null check (length(title) between 3 and 200),
  severity             text not null check (severity in ('sev1', 'sev2', 'sev3', 'sev4')),
  status               text not null default 'open' check (status in ('open', 'contained', 'resolved', 'closed')),
  detected_at          timestamptz not null,
  summary              text not null check (length(summary) between 3 and 4000),
  personal_data        boolean not null default false,       -- DPDP: personal data affected
  cert_in_reportable   boolean not null default false,       -- CERT-In: report within 6 hours of noticing (checked 2 Jan 2027: cert-in.org.in/Directions70B.jsp)
  cert_in_reported_at  timestamptz,
  dpdp_notified_at     timestamptz,                          -- Data Protection Board / affected people
  brands_affected      int check (brands_affected is null or brands_affected >= 0),
  root_cause           text check (root_cause is null or length(root_cause) <= 4000),
  actions              text check (actions is null or length(actions) <= 4000),
  reported_by          uuid not null references admin_users(id),
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  closed_at            timestamptz,
  check (status <> 'closed' or root_cause is not null)
);
create index if not exists security_incidents_time_idx on security_incidents (detected_at desc);

create table if not exists security_incident_updates (
  id           uuid primary key default app.uuid_v7(),
  incident_id  uuid not null references security_incidents(id) on delete cascade,
  at           timestamptz not null default now(),
  by_staff     uuid not null references admin_users(id),
  status       text check (status in ('open', 'contained', 'resolved', 'closed')),
  note         text not null check (length(note) between 1 and 4000)
);
create index if not exists security_incident_updates_idx on security_incident_updates (incident_id, at);

-- Retention runs ------------------------------------------------------------------------------------
create table if not exists retention_runs (
  id           uuid primary key default app.uuid_v7(),
  started_at   timestamptz not null default now(),
  finished_at  timestamptz,
  removed      jsonb not null default '{}',     -- {"inbound_events": 120, ...}
  error        text
);
create index if not exists retention_runs_time_idx on retention_runs (started_at desc);

do $$
declare t text;
begin
  foreach t in array array['compliance_tasks', 'compliance_task_runs', 'staff_access_reviews',
                           'staff_access_review_items', 'security_incidents', 'security_incident_updates',
                           'retention_runs']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('drop policy if exists staff_all on %I', t);
    execute format('create policy staff_all on %I for all to app_staff using (true) with check (true)', t);
  end loop;
end $$;
grant select on compliance_tasks, retention_runs to app_staff;
grant select, insert on compliance_task_runs, security_incident_updates to app_staff;
grant select, insert, update on staff_access_reviews, staff_access_review_items, security_incidents to app_staff;
-- app_staff already reads admin_users and users (041).

-- Staff functions -----------------------------------------------------------------------------------

-- The live control picture for the Compliance overview.
create or replace function app.sec_overview(p_user uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer']);
begin
  return jsonb_build_object(
    'staff', (select count(*) from admin_users a where a.disabled_at is null),
    'staffWithTwoFactor', (select count(*) from admin_users a join users u on u.id = a.user_id
                            where a.disabled_at is null and u.two_factor_enabled),
    'tasks', coalesce((select jsonb_agg(jsonb_build_object(
        'key', t.key, 'title', t.title, 'description', t.description, 'everyDays', t.every_days,
        'frameworks', t.frameworks, 'lastDone', r.done_on, 'lastBy', r.by_email, 'lastNotes', r.notes,
        'lastEvidenceUrl', r.evidence_url,
        'dueOn', coalesce(r.done_on + t.every_days, current_date)) order by t.sort)
      from compliance_tasks t
      left join lateral (select x.done_on, x.notes, x.evidence_url, u.email::text as by_email
                           from compliance_task_runs x join admin_users a on a.id = x.done_by join users u on u.id = a.user_id
                          where x.task_key = t.key order by x.done_on desc, x.created_at desc limit 1) r on true
     where t.active), '[]'),
    'openIncidents', (select count(*) from security_incidents where status in ('open', 'contained')),
    'certInOverdue', (select count(*) from security_incidents where cert_in_reportable and cert_in_reported_at is null
                         and detected_at < now() - interval '6 hours'),
    'lastRetention', (select jsonb_build_object('at', started_at, 'finishedAt', finished_at, 'removed', removed, 'error', error)
                        from retention_runs order by started_at desc limit 1),
    'openStaffReview', (select id from staff_access_reviews where completed_at is null),
    'lastStaffReview', (select max(completed_at) from staff_access_reviews)
  );
end $$;

create or replace function app.sec_task_done(p_user uuid, p_key text, p_done_on date, p_notes text, p_url text)
returns uuid
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer']); v uuid;
begin
  if not exists (select 1 from compliance_tasks where key = p_key and active) then
    raise exception 'not found' using errcode = 'P0002';
  end if;
  insert into compliance_task_runs (task_key, done_on, done_by, notes, evidence_url)
  values (p_key, p_done_on, s.id, p_notes, p_url) returning id into v;
  perform app.staff_log(s.id, 'compliance.task_done', 'compliance_task', p_key, null, p_notes,
                        jsonb_build_object('done_on', p_done_on));
  return v;
end $$;

create or replace function app.sec_task_history(p_user uuid, p_key text, p_limit int)
returns jsonb
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer']);
begin
  return coalesce((select jsonb_agg(jsonb_build_object('id', x.id, 'taskKey', x.task_key, 'title', t.title,
      'doneOn', x.done_on, 'by', u.email, 'notes', x.notes, 'evidenceUrl', x.evidence_url, 'at', x.created_at)
      order by x.done_on desc, x.created_at desc)
    from (select * from compliance_task_runs where p_key is null or task_key = p_key
           order by done_on desc, created_at desc limit least(greatest(p_limit, 1), 1000)) x
    join compliance_tasks t on t.key = x.task_key
    join admin_users a on a.id = x.done_by join users u on u.id = a.user_id), '[]');
end $$;

-- Start a staff access review: one item per active staff member, with today's facts.
create or replace function app.sec_staff_review_start(p_user uuid)
returns uuid
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner']); v uuid;
begin
  perform pg_advisory_xact_lock(hashtext('staff_access_review_start'));
  select id into v from staff_access_reviews where completed_at is null;
  if v is not null then return v; end if;
  insert into staff_access_reviews (started_by) values (s.id) returning id into v;
  insert into staff_access_review_items (review_id, admin_user_id, email, level, two_factor, last_sign_in)
  select v, a.id, u.email, a.level, coalesce(u.two_factor_enabled, false), f.last_sign_in
    from admin_users a join users u on u.id = a.user_id
    left join app.review_sign_in_facts(array[a.user_id]) f on true
   where a.disabled_at is null;
  perform app.staff_log(s.id, 'compliance.access_review_started', 'staff_access_review', v::text, null, 'access review');
  return v;
end $$;

create or replace function app.sec_staff_review(p_user uuid, p_review uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer']); r staff_access_reviews;
begin
  if p_review is null then
    select * into r from staff_access_reviews order by (completed_at is null) desc, started_at desc limit 1;
  else
    select * into r from staff_access_reviews where id = p_review;
  end if;
  if r.id is null then return null; end if;
  return jsonb_build_object('id', r.id, 'startedAt', r.started_at, 'completedAt', r.completed_at, 'notes', r.notes,
    'startedBy', (select u.email from admin_users a join users u on u.id = a.user_id where a.id = r.started_by),
    'completedBy', (select u.email from admin_users a join users u on u.id = a.user_id where a.id = r.completed_by),
    'items', coalesce((select jsonb_agg(jsonb_build_object('adminUserId', i.admin_user_id, 'email', i.email,
        'level', i.level, 'twoFactor', i.two_factor, 'lastSignIn', i.last_sign_in, 'decision', i.decision,
        'newLevel', i.new_level, 'note', i.note, 'decidedAt', i.decided_at,
        'decidedBy', (select u.email from admin_users a join users u on u.id = a.user_id where a.id = i.decided_by),
        'me', (select a.user_id = p_user from admin_users a where a.id = i.admin_user_id))
        order by array_position(array['owner', 'developer', 'sales', 'support'], i.level), i.email)
      from staff_access_review_items i where i.review_id = r.id), '[]'));
end $$;

create or replace function app.sec_staff_reviews(p_user uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer']);
begin
  return coalesce((select jsonb_agg(jsonb_build_object('id', r.id, 'startedAt', r.started_at, 'completedAt', r.completed_at,
      'people', (select count(*) from staff_access_review_items i where i.review_id = r.id),
      'removed', (select count(*) from staff_access_review_items i where i.review_id = r.id and i.decision = 'remove'),
      'changed', (select count(*) from staff_access_review_items i where i.review_id = r.id and i.decision = 'change'))
      order by r.started_at desc)
    from (select * from staff_access_reviews order by started_at desc limit 40) r), '[]');
end $$;

-- Record one decision. Removing or changing a level is applied by the caller (TypeScript) through
-- the existing staff functions, which keep their own rules (no self-change, audit log).
create or replace function app.sec_staff_review_decide(p_user uuid, p_review uuid, p_admin uuid, p_decision text,
                                                       p_new_level text, p_note text)
returns boolean
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner']);
begin
  update staff_access_review_items i
     set decision = p_decision, new_level = case when p_decision = 'change' then p_new_level end,
         note = nullif(trim(p_note), ''), decided_by = s.id, decided_at = now()
    from staff_access_reviews r
   where r.id = i.review_id and r.id = p_review and r.completed_at is null and i.admin_user_id = p_admin;
  if not found then return false; end if;
  perform app.staff_log(s.id, 'compliance.access_review_decision', 'admin_user', p_admin::text, null,
                        coalesce(nullif(trim(p_note), ''), p_decision),
                        jsonb_build_object('review', p_review, 'decision', p_decision, 'new_level', p_new_level));
  return true;
end $$;

create or replace function app.sec_staff_review_complete(p_user uuid, p_review uuid, p_notes text)
returns text
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner']);
begin
  if not exists (select 1 from staff_access_reviews where id = p_review and completed_at is null) then
    return 'not_found';
  end if;
  if exists (select 1 from staff_access_review_items where review_id = p_review and decision is null) then
    return 'undecided';
  end if;
  update staff_access_reviews set completed_at = now(), completed_by = s.id, notes = nullif(trim(p_notes), '')
   where id = p_review;
  -- The review counts as this quarter's access review task.
  insert into compliance_task_runs (task_key, done_on, done_by, notes)
  values ('access_review', current_date, s.id,
          'Staff access review completed in the console (' ||
          (select count(*) from staff_access_review_items where review_id = p_review) || ' people; ' ||
          (select count(*) from staff_access_review_items where review_id = p_review and decision = 'remove') || ' removed, ' ||
          (select count(*) from staff_access_review_items where review_id = p_review and decision = 'change') || ' changed).');
  perform app.staff_log(s.id, 'compliance.access_review_completed', 'staff_access_review', p_review::text, null,
                        coalesce(nullif(trim(p_notes), ''), 'access review completed'));
  return 'ok';
end $$;

-- Incidents
create or replace function app.sec_incident_save(p_user uuid, p_id uuid, p jsonb)
returns uuid
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer']); v uuid := p_id;
        old security_incidents; v_status text := coalesce(p->>'status', 'open');
begin
  if v is null then
    perform pg_advisory_xact_lock(hashtext('security_incident_ref'));
    insert into security_incidents (ref, title, severity, status, detected_at, summary, personal_data,
                                    cert_in_reportable, cert_in_reported_at, dpdp_notified_at, brands_affected,
                                    root_cause, actions, reported_by, closed_at)
    values ('INC-' || to_char(now() at time zone 'Asia/Kolkata', 'YYYY') || '-' ||
              lpad((select count(*) + 1 from security_incidents
                     where ref like 'INC-' || to_char(now() at time zone 'Asia/Kolkata', 'YYYY') || '-%')::text, 3, '0'),
            p->>'title', p->>'severity', v_status, (p->>'detectedAt')::timestamptz, p->>'summary',
            coalesce((p->>'personalData')::boolean, false), coalesce((p->>'certInReportable')::boolean, false),
            (p->>'certInReportedAt')::timestamptz, (p->>'dpdpNotifiedAt')::timestamptz, (p->>'brandsAffected')::int,
            nullif(p->>'rootCause', ''), nullif(p->>'actions', ''), s.id,
            case when v_status = 'closed' then now() end)
    returning id into v;
    insert into security_incident_updates (incident_id, by_staff, status, note) values (v, s.id, v_status, 'Incident recorded.');
    perform app.staff_log(s.id, 'security.incident_created', 'security_incident', v::text, null, p->>'title',
                          jsonb_build_object('severity', p->>'severity'));
  else
    select * into old from security_incidents where id = v for update;
    if old.id is null then raise exception 'not found' using errcode = 'P0002'; end if;
    update security_incidents set
      title = p->>'title', severity = p->>'severity', status = v_status,
      detected_at = (p->>'detectedAt')::timestamptz, summary = p->>'summary',
      personal_data = coalesce((p->>'personalData')::boolean, false),
      cert_in_reportable = coalesce((p->>'certInReportable')::boolean, false),
      cert_in_reported_at = (p->>'certInReportedAt')::timestamptz, dpdp_notified_at = (p->>'dpdpNotifiedAt')::timestamptz,
      brands_affected = (p->>'brandsAffected')::int, root_cause = nullif(p->>'rootCause', ''),
      actions = nullif(p->>'actions', ''), updated_at = now(),
      closed_at = case when v_status = 'closed' then coalesce(old.closed_at, now()) end
     where id = v;
    if old.status <> v_status then
      insert into security_incident_updates (incident_id, by_staff, status, note)
      values (v, s.id, v_status, 'Status changed from ' || old.status || ' to ' || v_status || '.');
    end if;
    -- Old values of every changed field, so later edits (dates, root cause) stay traceable.
    perform app.staff_log(s.id, 'security.incident_updated', 'security_incident', v::text, null, p->>'title',
      jsonb_build_object('status', v_status, 'before', (
        select coalesce(jsonb_object_agg(o.key, o.value), '{}') from jsonb_each(to_jsonb(old)) o
         where o.key in ('title', 'severity', 'status', 'detected_at', 'summary', 'personal_data', 'cert_in_reportable',
                         'cert_in_reported_at', 'dpdp_notified_at', 'brands_affected', 'root_cause', 'actions')
           and o.value is distinct from (select n.value from security_incidents i, jsonb_each(to_jsonb(i)) n
                                          where i.id = v and n.key = o.key))));
  end if;
  return v;
end $$;

create or replace function app.sec_incident_note(p_user uuid, p_id uuid, p_note text)
returns boolean
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer']);
begin
  if not exists (select 1 from security_incidents where id = p_id) then return false; end if;
  insert into security_incident_updates (incident_id, by_staff, note) values (p_id, s.id, p_note);
  update security_incidents set updated_at = now() where id = p_id;
  perform app.staff_log(s.id, 'security.incident_note', 'security_incident', p_id::text, null, left(p_note, 300));
  return true;
end $$;

create or replace function app.sec_incident_json(i security_incidents, p_full boolean)
returns jsonb
language sql stable security definer set search_path = public, app, pg_temp
as $$
  select jsonb_build_object('id', i.id, 'ref', i.ref, 'title', i.title, 'severity', i.severity, 'status', i.status,
    'detectedAt', i.detected_at, 'summary', i.summary, 'personalData', i.personal_data,
    'certInReportable', i.cert_in_reportable, 'certInReportedAt', i.cert_in_reported_at,
    'certInDueAt', case when i.cert_in_reportable then i.detected_at + interval '6 hours' end,
    'dpdpNotifiedAt', i.dpdp_notified_at, 'brandsAffected', i.brands_affected, 'rootCause', i.root_cause,
    'actions', i.actions, 'createdAt', i.created_at, 'updatedAt', i.updated_at, 'closedAt', i.closed_at,
    'reportedBy', (select u.email from admin_users a join users u on u.id = a.user_id where a.id = i.reported_by))
  || case when p_full then jsonb_build_object('updates', coalesce((select jsonb_agg(jsonb_build_object(
        'at', x.at, 'status', x.status, 'note', x.note,
        'by', (select u.email from admin_users a join users u on u.id = a.user_id where a.id = x.by_staff)) order by x.at)
      from security_incident_updates x where x.incident_id = i.id), '[]')) else '{}'::jsonb end
$$;

create or replace function app.sec_incidents(p_user uuid, p_id uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer']); i security_incidents;
begin
  if p_id is not null then
    select * into i from security_incidents where id = p_id;
    return case when i.id is null then null else app.sec_incident_json(i, true) end;
  end if;
  return coalesce((select jsonb_agg(app.sec_incident_json(x, false)
                                    order by (x.status in ('open', 'contained')) desc, x.detected_at desc)
                     from (select * from security_incidents order by detected_at desc limit 200) x), '[]');
end $$;

create or replace function app.sec_retention_runs(p_user uuid, p_limit int)
returns jsonb
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer']);
begin
  return coalesce((select jsonb_agg(jsonb_build_object('id', r.id, 'at', r.started_at, 'finishedAt', r.finished_at,
      'removed', r.removed, 'error', r.error) order by r.started_at desc)
    from (select * from retention_runs order by started_at desc limit least(greatest(p_limit, 1), 1000)) r), '[]');
end $$;

-- Evidence export: one recorded download, then the rows (TypeScript turns them into CSV).
create or replace function app.sec_export(p_user uuid, p_kind text, p_from date, p_to date)
returns jsonb
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner']); v jsonb;
begin
  case p_kind
    when 'tasks' then
      v := coalesce((select jsonb_agg(jsonb_build_object('task', t.title, 'done_on', x.done_on, 'by', u.email,
            'notes', x.notes, 'evidence_url', x.evidence_url, 'recorded_at', x.created_at) order by x.done_on)
          from compliance_task_runs x join compliance_tasks t on t.key = x.task_key
          join admin_users a on a.id = x.done_by join users u on u.id = a.user_id
         where x.done_on between p_from and p_to), '[]');
    when 'access_reviews' then
      v := coalesce((select jsonb_agg(jsonb_build_object('review_started', r.started_at, 'review_completed', r.completed_at,
            'person', i.email, 'level', i.level, 'two_factor', i.two_factor, 'last_sign_in', i.last_sign_in,
            'decision', i.decision, 'new_level', i.new_level, 'note', i.note, 'decided_at', i.decided_at,
            'decided_by', (select u.email from admin_users a join users u on u.id = a.user_id where a.id = i.decided_by))
            order by r.started_at, i.email)
          from staff_access_reviews r join staff_access_review_items i on i.review_id = r.id
         where r.started_at::date between p_from and p_to), '[]');
    when 'incidents' then
      v := coalesce((select jsonb_agg(jsonb_build_object('ref', i.ref, 'title', i.title, 'severity', i.severity,
            'status', i.status, 'detected_at', i.detected_at, 'personal_data', i.personal_data,
            'cert_in_reportable', i.cert_in_reportable, 'cert_in_reported_at', i.cert_in_reported_at,
            'dpdp_notified_at', i.dpdp_notified_at, 'brands_affected', i.brands_affected,
            'root_cause', i.root_cause, 'actions', i.actions, 'closed_at', i.closed_at) order by i.detected_at)
          from security_incidents i where i.detected_at::date between p_from and p_to), '[]');
    when 'retention' then
      v := coalesce((select jsonb_agg(jsonb_build_object('started_at', r.started_at, 'finished_at', r.finished_at,
            'removed', r.removed::text, 'error', r.error) order by r.started_at)
          from retention_runs r where r.started_at::date between p_from and p_to), '[]');
    when 'staff' then
      v := coalesce((select jsonb_agg(jsonb_build_object('email', u.email, 'level', a.level, 'since', a.created_at,
            'two_factor', coalesce(u.two_factor_enabled, false), 'last_sign_in', f.last_sign_in) order by u.email)
          from admin_users a join users u on u.id = a.user_id
          left join app.review_sign_in_facts(array[a.user_id]) f on true
         where a.disabled_at is null), '[]');
    when 'console_audit' then
      v := coalesce((select jsonb_agg(jsonb_build_object('at', l.occurred_at, 'staff', u.email, 'action', l.action,
            'target_type', l.target_type, 'target_id', l.target_id, 'workspace_id', l.workspace_id, 'reason', l.reason)
            order by l.occurred_at)
          from platform_audit_logs l left join admin_users a on a.id = l.admin_user_id left join users u on u.id = a.user_id
         where l.occurred_at::date between p_from and p_to), '[]');
    else
      raise exception 'unknown export' using errcode = '22023';
  end case;
  perform app.staff_log(s.id, 'compliance.evidence_exported', 'export', p_kind, null, 'evidence export',
                        jsonb_build_object('from', p_from, 'to', p_to, 'rows', jsonb_array_length(v)));
  return v;
end $$;

-- Nightly retention (worker) ----------------------------------------------------------------------
-- Deletes data past the fixed limits in doc 10 §17 that the product does not let brands change.
-- Messages, orders and contacts keep the brand's own settings (not touched here). Audit logs are kept.
create or replace function app.sec_retention_run(p_batch int default 5000)
returns jsonb
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare v_id uuid; v_removed jsonb := '{}'; n int;
begin
  -- Only the worker calls this (no signed-in person on the connection).
  if app.current_user_id() is not null then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  insert into retention_runs default values returning id into v_id;
  begin
    -- Raw webhook payloads: 7 days once processed, 30 days if processing failed.
    -- Partitioned table: match on the primary key (a ctid is only unique inside one partition).
    -- Rows still waiting or being processed are never deleted here.
    delete from inbound_events e using (
      select workspace_id, id, received_at from inbound_events
       where (status in ('processed', 'ignored') and received_at < now() - interval '7 days')
          or (status = 'failed' and received_at < now() - interval '30 days')
       limit p_batch) x
     where e.workspace_id = x.workspace_id and e.id = x.id and e.received_at = x.received_at;
    get diagnostics n = row_count; v_removed := v_removed || jsonb_build_object('inbound_events', n);

    delete from inbound_event_keys where ctid in (
      select ctid from inbound_event_keys where first_seen_at < now() - interval '30 days' limit p_batch);
    get diagnostics n = row_count; v_removed := v_removed || jsonb_build_object('inbound_event_keys', n);

    delete from inbound_events_unrouted where received_at < now() - interval '7 days';
    get diagnostics n = row_count; v_removed := v_removed || jsonb_build_object('inbound_events_unrouted', n);

    -- Outbound webhook attempts: 30 days once finished; dead letters past their replay window.
    delete from webhook_dead_letters where expires_at < now();
    get diagnostics n = row_count; v_removed := v_removed || jsonb_build_object('webhook_dead_letters', n);
    delete from webhook_deliveries where ctid in (
      select d.ctid from webhook_deliveries d
       where d.created_at < now() - interval '30 days' and d.status not in ('pending', 'in_flight', 'retrying')
         and not exists (select 1 from webhook_dead_letters l where l.workspace_id = d.workspace_id and l.delivery_id = d.id)
       limit p_batch);
    get diagnostics n = row_count; v_removed := v_removed || jsonb_build_object('webhook_deliveries', n);

    -- Sign-in leftovers: sessions 7 days after they expired, used or expired codes after a day.
    delete from auth_sessions where expires_at < now() - interval '7 days';
    get diagnostics n = row_count; v_removed := v_removed || jsonb_build_object('auth_sessions', n);
    delete from auth_verifications where expires_at < now() - interval '1 day';
    get diagnostics n = row_count; v_removed := v_removed || jsonb_build_object('auth_verifications', n);

    -- Phone app (077): expired phone sessions and old pairing codes.
    delete from mobile_sessions where expires_at < now();
    get diagnostics n = row_count; v_removed := v_removed || jsonb_build_object('mobile_sessions', n);
    delete from mobile_pairings where expires_at < now() - interval '1 day';
    get diagnostics n = row_count; v_removed := v_removed || jsonb_build_object('mobile_pairings', n);

    -- Our own evidence: retention runs older than 2 years.
    delete from retention_runs where started_at < now() - interval '2 years';

    update retention_runs set finished_at = now(), removed = v_removed where id = v_id;
  exception when others then
    -- Every delete above was rolled back with the error, so nothing counts as removed.
    update retention_runs set finished_at = now(), removed = '{}', error = left(sqlerrm, 500) where id = v_id;
    return jsonb_build_object('error', left(sqlerrm, 500));
  end;
  return v_removed;
end $$;

-- app_staff runs the retention function (it already writes the platform tables), with narrow delete rights.
do $$
declare t text;
begin
  foreach t in array array['inbound_events', 'inbound_event_keys', 'inbound_events_unrouted', 'webhook_dead_letters',
                           'webhook_deliveries', 'auth_sessions', 'auth_verifications', 'mobile_sessions', 'mobile_pairings']
  loop
    execute format('drop policy if exists retention_delete on %I', t);
    execute format('create policy retention_delete on %I for delete to app_staff using (true)', t);
    execute format('drop policy if exists retention_read on %I', t);
    execute format('create policy retention_read on %I for select to app_staff using (true)', t);
    execute format('grant delete on %I to app_staff', t);
  end loop;
end $$;
-- Read rights: whole rows only where nothing secret is stored; for sign-in tables only the dates.
grant select on inbound_events, inbound_event_keys, inbound_events_unrouted, webhook_dead_letters, webhook_deliveries to app_staff;
grant select (user_id, created_at, expires_at) on auth_sessions to app_staff;
grant select (expires_at) on auth_verifications, mobile_sessions, mobile_pairings to app_staff;
grant insert, update, delete on retention_runs to app_staff;

-- Ownership and grants ------------------------------------------------------------------------------
do $$
declare f text;
begin
  foreach f in array array[
    'app.sec_overview(uuid)', 'app.sec_task_done(uuid, text, date, text, text)', 'app.sec_task_history(uuid, text, int)',
    'app.sec_staff_review_start(uuid)', 'app.sec_staff_review(uuid, uuid)', 'app.sec_staff_reviews(uuid)',
    'app.sec_staff_review_decide(uuid, uuid, uuid, text, text, text)', 'app.sec_staff_review_complete(uuid, uuid, text)',
    'app.sec_incident_save(uuid, uuid, jsonb)', 'app.sec_incident_note(uuid, uuid, text)',
    'app.sec_incident_json(security_incidents, boolean)', 'app.sec_incidents(uuid, uuid)',
    'app.sec_retention_runs(uuid, int)', 'app.sec_export(uuid, text, date, date)', 'app.sec_retention_run(int)']
  loop
    execute format('alter function %s owner to app_staff', f);
    execute format('revoke all on function %s from public', f);
  end loop;
end $$;
grant execute on function
  app.sec_overview(uuid), app.sec_task_done(uuid, text, date, text, text), app.sec_task_history(uuid, text, int),
  app.sec_staff_review_start(uuid), app.sec_staff_review(uuid, uuid), app.sec_staff_reviews(uuid),
  app.sec_staff_review_decide(uuid, uuid, uuid, text, text, text), app.sec_staff_review_complete(uuid, uuid, text),
  app.sec_incident_save(uuid, uuid, jsonb), app.sec_incident_note(uuid, uuid, text), app.sec_incidents(uuid, uuid),
  app.sec_retention_runs(uuid, int), app.sec_export(uuid, text, date, date)
to app_user;
-- The worker runs retention as app_user with no person set (the function refuses otherwise).
grant execute on function app.sec_retention_run(int) to app_user;
grant execute on function app.sec_incident_json(security_incidents, boolean) to app_staff;

commit;
