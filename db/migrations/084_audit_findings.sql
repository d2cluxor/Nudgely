-- 084: Audit findings list for the platform console (E10).
--
-- Every finding from an audit, pentest, access review, incident or scan, tracked to closure:
-- severity with a due date, an owner on the staff, status, the fix, evidence, and a
-- risk-acceptance reason when a finding is knowingly left open. Only platform staff see it
-- (owner and developer levels), through SECURITY DEFINER functions owned by app_staff like the
-- rest of the security programme (078). Every change is written to the console audit log.

begin;

create table if not exists audit_findings (
  id                  uuid primary key default app.uuid_v7(),
  ref                 text not null unique,                 -- FND-2026-001
  title               text not null check (length(title) between 3 and 200),
  source              text not null check (source in ('internal_audit', 'external_audit', 'pentest', 'access_review',
                                                       'incident', 'vulnerability_scan', 'customer', 'other')),
  source_ref          text check (source_ref is null or length(source_ref) <= 100),   -- e.g. INC-2026-002
  control             text check (control is null or length(control) <= 100),         -- e.g. ISO A.8.8, SOC 2 CC7.1
  severity            text not null check (severity in ('critical', 'high', 'medium', 'low')),
  status              text not null default 'open'
                        check (status in ('open', 'in_progress', 'risk_accepted', 'resolved', 'verified')),
  description         text not null check (length(description) between 3 and 4000),
  remediation         text check (remediation is null or length(remediation) <= 4000),
  risk_acceptance     text check (risk_acceptance is null or length(risk_acceptance) <= 2000),
  evidence_url        text check (evidence_url is null or (evidence_url ~ '^https://' and length(evidence_url) <= 500)),
  owner_staff         uuid references admin_users(id),
  due_on              date not null,
  reported_by         uuid not null references admin_users(id),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  closed_at           timestamptz,
  check (status <> 'risk_accepted' or risk_acceptance is not null),
  check (status not in ('resolved', 'verified') or remediation is not null)
);
create index if not exists audit_findings_open_idx on audit_findings (status, due_on);

create table if not exists audit_finding_updates (
  id          uuid primary key default app.uuid_v7(),
  finding_id  uuid not null references audit_findings(id) on delete cascade,
  at          timestamptz not null default now(),
  by_staff    uuid not null references admin_users(id),
  status      text check (status in ('open', 'in_progress', 'risk_accepted', 'resolved', 'verified')),
  note        text not null check (length(note) between 1 and 4000)
);
create index if not exists audit_finding_updates_idx on audit_finding_updates (finding_id, at);

do $$
declare t text;
begin
  foreach t in array array['audit_findings', 'audit_finding_updates']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('drop policy if exists staff_all on %I', t);
    execute format('create policy staff_all on %I for all to app_staff using (true) with check (true)', t);
  end loop;
end $$;
grant select, insert, update on audit_findings to app_staff;
grant select, insert on audit_finding_updates to app_staff;

-- Save (create when p_id is null). Due date defaults from severity: 7 / 30 / 90 / 180 days.
create or replace function app.sec_finding_save(p_user uuid, p_id uuid, p jsonb)
returns uuid
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer']); v uuid := p_id;
        old audit_findings; v_status text := coalesce(p->>'status', 'open');
        v_due date := coalesce((p->>'dueOn')::date, (now() at time zone 'Asia/Kolkata')::date +
                        case p->>'severity' when 'critical' then 7 when 'high' then 30 when 'medium' then 90 else 180 end);
        v_owner uuid := nullif(p->>'ownerStaff', '')::uuid;
begin
  if v_owner is not null and not exists (select 1 from admin_users where id = v_owner and disabled_at is null) then
    raise exception 'owner not found' using errcode = '22023';
  end if;
  if v is null then
    perform pg_advisory_xact_lock(hashtext('audit_finding_ref'));
    insert into audit_findings (ref, title, source, source_ref, control, severity, status, description, remediation,
                                risk_acceptance, evidence_url, owner_staff, due_on, reported_by, closed_at)
    values ('FND-' || to_char(now() at time zone 'Asia/Kolkata', 'YYYY') || '-' ||
              lpad((select count(*) + 1 from audit_findings
                     where ref like 'FND-' || to_char(now() at time zone 'Asia/Kolkata', 'YYYY') || '-%')::text, 3, '0'),
            p->>'title', p->>'source', nullif(p->>'sourceRef', ''), nullif(p->>'control', ''), p->>'severity', v_status,
            p->>'description', nullif(p->>'remediation', ''), nullif(p->>'riskAcceptance', ''),
            nullif(p->>'evidenceUrl', ''), v_owner, v_due, s.id,
            case when v_status in ('verified', 'risk_accepted') then now() end)
    returning id into v;
    insert into audit_finding_updates (finding_id, by_staff, status, note) values (v, s.id, v_status, 'Finding recorded.');
    perform app.staff_log(s.id, 'audit.finding_created', 'audit_finding', v::text, null, p->>'title',
                          jsonb_build_object('severity', p->>'severity', 'source', p->>'source'));
  else
    select * into old from audit_findings where id = v for update;
    if old.id is null then raise exception 'not found' using errcode = 'P0002'; end if;
    update audit_findings set
      title = p->>'title', source = p->>'source', source_ref = nullif(p->>'sourceRef', ''),
      control = nullif(p->>'control', ''), severity = p->>'severity', status = v_status,
      description = p->>'description', remediation = nullif(p->>'remediation', ''),
      risk_acceptance = nullif(p->>'riskAcceptance', ''), evidence_url = nullif(p->>'evidenceUrl', ''),
      owner_staff = v_owner, due_on = coalesce((p->>'dueOn')::date, old.due_on), updated_at = now(),
      closed_at = case when v_status in ('verified', 'risk_accepted') then coalesce(old.closed_at, now()) end
     where id = v;
    if old.status <> v_status then
      insert into audit_finding_updates (finding_id, by_staff, status, note)
      values (v, s.id, v_status, 'Status changed from ' || replace(old.status, '_', ' ') || ' to ' || replace(v_status, '_', ' ') || '.');
    end if;
    perform app.staff_log(s.id, 'audit.finding_updated', 'audit_finding', v::text, null, p->>'title',
      jsonb_build_object('status', v_status, 'before', (
        select coalesce(jsonb_object_agg(o.key, o.value), '{}') from jsonb_each(to_jsonb(old)) o
         where o.key in ('title', 'source', 'source_ref', 'control', 'severity', 'status', 'description', 'remediation',
                         'risk_acceptance', 'evidence_url', 'owner_staff', 'due_on')
           and o.value is distinct from (select n.value from audit_findings f, jsonb_each(to_jsonb(f)) n
                                          where f.id = v and n.key = o.key))));
  end if;
  return v;
end $$;

create or replace function app.sec_finding_note(p_user uuid, p_id uuid, p_note text)
returns boolean
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer']);
begin
  if not exists (select 1 from audit_findings where id = p_id) then return false; end if;
  insert into audit_finding_updates (finding_id, by_staff, note) values (p_id, s.id, p_note);
  update audit_findings set updated_at = now() where id = p_id;
  perform app.staff_log(s.id, 'audit.finding_note', 'audit_finding', p_id::text, null, left(p_note, 300));
  return true;
end $$;

create or replace function app.sec_finding_json(f audit_findings, p_full boolean)
returns jsonb
language sql stable security definer set search_path = public, app, pg_temp
as $$
  select jsonb_build_object('id', f.id, 'ref', f.ref, 'title', f.title, 'source', f.source, 'sourceRef', f.source_ref,
    'control', f.control, 'severity', f.severity, 'status', f.status, 'description', f.description,
    'remediation', f.remediation, 'riskAcceptance', f.risk_acceptance, 'evidenceUrl', f.evidence_url,
    'ownerStaff', f.owner_staff,
    'owner', (select u.email from admin_users a join users u on u.id = a.user_id where a.id = f.owner_staff),
    'dueOn', f.due_on,
    'overdue', f.status in ('open', 'in_progress') and f.due_on < (now() at time zone 'Asia/Kolkata')::date,
    'createdAt', f.created_at, 'updatedAt', f.updated_at, 'closedAt', f.closed_at,
    'reportedBy', (select u.email from admin_users a join users u on u.id = a.user_id where a.id = f.reported_by))
  || case when p_full then jsonb_build_object('updates', coalesce((select jsonb_agg(jsonb_build_object(
        'at', x.at, 'status', x.status, 'note', x.note,
        'by', (select u.email from admin_users a join users u on u.id = a.user_id where a.id = x.by_staff)) order by x.at)
      from audit_finding_updates x where x.finding_id = f.id), '[]')) else '{}'::jsonb end
$$;

-- One finding (p_id) or the list: open first, then by due date.
create or replace function app.sec_findings(p_user uuid, p_id uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer']); f audit_findings;
begin
  if p_id is not null then
    select * into f from audit_findings where id = p_id;
    return case when f.id is null then null else app.sec_finding_json(f, true) end;
  end if;
  return coalesce((select jsonb_agg(app.sec_finding_json(x, false)
                                    order by (x.status in ('open', 'in_progress')) desc,
                                             array_position(array['critical', 'high', 'medium', 'low'], x.severity),
                                             x.due_on)
                     from (select * from audit_findings order by created_at desc limit 500) x), '[]');
end $$;

-- Counts for the Compliance overview.
create or replace function app.sec_findings_summary(p_user uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer']);
begin
  return jsonb_build_object(
    'open', (select count(*) from audit_findings where status in ('open', 'in_progress')),
    'openHigh', (select count(*) from audit_findings where status in ('open', 'in_progress')
                                                       and severity in ('critical', 'high')),
    'overdue', (select count(*) from audit_findings where status in ('open', 'in_progress')
                                                      and due_on < (now() at time zone 'Asia/Kolkata')::date),
    'riskAccepted', (select count(*) from audit_findings where status = 'risk_accepted'),
    'awaitingCheck', (select count(*) from audit_findings where status = 'resolved'));
end $$;

-- Evidence export (owner only, logged like app.sec_export).
create or replace function app.sec_findings_export(p_user uuid, p_from date, p_to date)
returns jsonb
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner']); v jsonb;
begin
  v := coalesce((select jsonb_agg(jsonb_build_object('ref', f.ref, 'title', f.title, 'source', f.source,
        'source_ref', f.source_ref, 'control', f.control, 'severity', f.severity, 'status', f.status,
        'owner', (select u.email from admin_users a join users u on u.id = a.user_id where a.id = f.owner_staff),
        'due_on', f.due_on, 'created_at', f.created_at, 'closed_at', f.closed_at, 'remediation', f.remediation,
        'risk_acceptance', f.risk_acceptance, 'evidence_url', f.evidence_url) order by f.created_at)
      from audit_findings f where f.created_at::date between p_from and p_to), '[]');
  perform app.staff_log(s.id, 'compliance.evidence_exported', 'export', 'findings', null, 'evidence export',
                        jsonb_build_object('from', p_from, 'to', p_to, 'rows', jsonb_array_length(v)));
  return v;
end $$;

do $$
declare f text;
begin
  foreach f in array array[
    'app.sec_finding_save(uuid, uuid, jsonb)', 'app.sec_finding_note(uuid, uuid, text)',
    'app.sec_finding_json(audit_findings, boolean)', 'app.sec_findings(uuid, uuid)',
    'app.sec_findings_summary(uuid)', 'app.sec_findings_export(uuid, date, date)']
  loop
    execute format('alter function %s owner to app_staff', f);
    execute format('revoke all on function %s from public', f);
  end loop;
end $$;
grant execute on function
  app.sec_finding_save(uuid, uuid, jsonb), app.sec_finding_note(uuid, uuid, text), app.sec_findings(uuid, uuid),
  app.sec_findings_summary(uuid), app.sec_findings_export(uuid, date, date)
to app_user;
grant execute on function app.sec_finding_json(audit_findings, boolean) to app_staff;

commit;
