-- 096: sign-up pop-ups (G7) and the product-finder quiz in WhatsApp (G9).
--
-- Pop-ups
--   popup_sites        one row per brand: the public script token, the WhatsApp number used for
--                      double opt-in, and the approved confirmation template (optional).
--   popups             each pop-up: kind (classic, spin, exit_intent, timed, back_in_stock), status
--                      and its definition (trigger, targeting, up to 3 A/B versions, a "show
--                      nothing" share, prizes). `version` goes up on every save; a sign-up must
--                      name the version it saw, so the stored consent text is exactly what was shown.
--   popup_stats_daily  views and sign-ups per pop-up, arm (A, B, C, void) and day.
--   popup_signups      what the public form sent: written by ingress through app.popup_submit,
--                      turned into a contact, consent events, a tag and a back-in-stock request by
--                      the worker. Phone and email are cleared once applied (the contact keeps
--                      them). One spin per visitor and per phone (and product, for back in stock).
--
-- Ingress (app_ingress) has no table access; it calls the SECURITY DEFINER functions below,
-- owned by app_definer, which take the public token and never return personal data.
--
-- Quiz
--   product_quizzes    a quiz, its scoring and the WhatsApp form (wa_forms) it is built on.
--   quiz_results       one row per completed quiz: answers, points, result and products sent.

begin;

-- =============================================================================================
-- Pop-ups
-- =============================================================================================

create table if not exists popup_sites (
  workspace_id        uuid primary key references workspaces(id) on delete cascade,
  public_token        text not null unique check (public_token ~ '^[A-Za-z0-9]{24}$'),
  enabled             boolean not null default true,
  channel_account_id  uuid,
  doi_template_id     uuid,
  updated_by          uuid references users(id),
  updated_at          timestamptz not null default now(),
  foreign key (workspace_id, channel_account_id) references channel_accounts (workspace_id, id) on delete set null (channel_account_id),
  foreign key (workspace_id, doi_template_id) references templates (workspace_id, id) on delete set null (doi_template_id)
);
select app.apply_tenant_rls('popup_sites', 'select, insert, update');

create table if not exists product_quizzes (
  id             uuid primary key default app.uuid_v7(),
  workspace_id   uuid not null references workspaces(id) on delete cascade,
  form_id        uuid not null,
  name           text not null check (char_length(name) between 1 and 80),
  starter_key    text check (starter_key is null or starter_key ~ '^[a-z_]{1,40}$'),
  definition     jsonb not null check (jsonb_typeof(definition) = 'object'),
  status         text not null default 'draft' check (status in ('draft', 'live', 'archived')),
  start_keyword  text check (start_keyword is null or start_keyword ~ '^[a-z0-9]{2,20}$'),
  created_by     uuid references users(id) on delete set null,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, form_id),
  foreign key (workspace_id, form_id) references wa_forms (workspace_id, id) on delete cascade
);
create unique index if not exists product_quizzes_keyword_uq on product_quizzes (workspace_id, start_keyword)
  where start_keyword is not null and status <> 'archived';
select app.apply_tenant_rls('product_quizzes', 'select, insert, update');

create table if not exists popups (
  id            uuid primary key default app.uuid_v7(),
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  name          text not null check (char_length(name) between 1 and 80),
  kind          text not null check (kind in ('classic', 'spin', 'exit_intent', 'timed', 'back_in_stock')),
  status        text not null default 'draft' check (status in ('draft', 'live', 'paused', 'archived')),
  definition    jsonb not null check (jsonb_typeof(definition) = 'object'),
  version       int not null default 1 check (version >= 1),
  priority      int not null default 100 check (priority between 0 and 1000),
  quiz_id       uuid,
  created_by    uuid references users(id) on delete set null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, quiz_id) references product_quizzes (workspace_id, id) on delete set null (quiz_id)
);
create index if not exists popups_ws_status_idx on popups (workspace_id, status, priority);
select app.apply_tenant_rls('popups', 'select, insert, update');

create table if not exists popup_stats_daily (
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  popup_id      uuid not null,
  arm           text not null check (arm in ('A', 'B', 'C', 'void')),
  day           date not null,
  views         int not null default 0 check (views >= 0),
  signups       int not null default 0 check (signups >= 0),
  primary key (workspace_id, popup_id, arm, day),
  foreign key (workspace_id, popup_id) references popups (workspace_id, id) on delete cascade
);
select app.apply_tenant_rls('popup_stats_daily', 'select');

create table if not exists popup_signups (
  id              uuid primary key default app.uuid_v7(),
  workspace_id    uuid not null references workspaces(id) on delete cascade,
  popup_id        uuid not null,
  popup_version   int not null,
  arm             text not null check (arm in ('A', 'B', 'C')),
  visitor_id      text not null check (visitor_id ~ '^[A-Za-z0-9]{12,40}$'),
  -- sha256 of phone (+ product variant for back in stock): finds a repeat after phone is cleared.
  phone_key       text not null check (phone_key ~ '^[0-9a-f]{64}$'),
  phone_e164      text check (phone_e164 is null or phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  email           text check (email is null or (length(email) <= 200 and email ~ '^[^\s@]+@[^\s@]+\.[^\s@]+$')),
  -- [{channel, purpose, text}] for each box the visitor ticked, with the text from the stored pop-up.
  consent         jsonb not null default '[]' check (jsonb_typeof(consent) = 'array'),
  -- {index, label, won, code, pool} for a spin; code may be filled in later from a coupon pool.
  prize           jsonb,
  -- {product_id, variant_id} (Shopify ids) for back in stock.
  product         jsonb,
  page_url        text check (page_url is null or length(page_url) <= 500),
  evidence        jsonb not null default '{}',
  status          text not null default 'pending'
                    check (status in ('pending', 'applied', 'awaiting_confirmation', 'confirmed', 'failed')),
  contact_id      uuid,
  doi_message_id  uuid,
  error           text check (error is null or length(error) <= 200),
  created_at      timestamptz not null default now(),
  applied_at      timestamptz,
  confirmed_at    timestamptz,
  unique (workspace_id, id),
  unique (workspace_id, popup_id, visitor_id),
  unique (workspace_id, popup_id, phone_key),
  foreign key (workspace_id, popup_id) references popups (workspace_id, id) on delete cascade,
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade
);
create index if not exists popup_signups_pending_idx on popup_signups (workspace_id, created_at) where status = 'pending';
create index if not exists popup_signups_contact_idx on popup_signups (workspace_id, contact_id) where contact_id is not null;
create index if not exists popup_signups_doi_idx on popup_signups (workspace_id, doi_message_id) where status = 'awaiting_confirmation';
select app.apply_tenant_rls('popup_signups', 'select, update');

create table if not exists quiz_results (
  id            uuid primary key default app.uuid_v7(),
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  quiz_id       uuid not null,
  contact_id    uuid,
  response_id   uuid,
  answers       jsonb not null default '{}',
  scores        jsonb not null default '[]',
  result_target text,
  product_ids   uuid[] not null default '{}',
  message_id    uuid,
  created_at    timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, quiz_id) references product_quizzes (workspace_id, id) on delete cascade,
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade
);
create index if not exists quiz_results_quiz_idx on quiz_results (workspace_id, quiz_id, created_at desc);
create unique index if not exists quiz_results_response_uq on quiz_results (workspace_id, response_id) where response_id is not null;
select app.apply_tenant_rls('quiz_results', 'select, insert');

-- ---------------------------------------------------------------------------------------------
-- What app_definer (the owner of the ingress functions) may touch
-- ---------------------------------------------------------------------------------------------
drop policy if exists definer_read on popup_sites;
create policy definer_read on popup_sites for select to app_definer using (true);
grant select (workspace_id, public_token, enabled, channel_account_id) on popup_sites to app_definer;

drop policy if exists definer_read on popups;
create policy definer_read on popups for select to app_definer using (status = 'live');
grant select (id, workspace_id, kind, status, definition, version, priority, quiz_id) on popups to app_definer;

drop policy if exists definer_read on product_quizzes;
create policy definer_read on product_quizzes for select to app_definer using (status = 'live');
grant select (id, workspace_id, form_id, status, start_keyword) on product_quizzes to app_definer;
grant select (id, workspace_id, channel_account_id, status, archived_at) on wa_forms to app_definer;
grant select (id, workspace_id, phone_e164, status) on channel_accounts to app_definer;

drop policy if exists definer_write on popup_stats_daily;
create policy definer_write on popup_stats_daily for all to app_definer using (true) with check (true);
grant select, insert, update on popup_stats_daily to app_definer;

drop policy if exists definer_read on popup_signups;
create policy definer_read on popup_signups for select to app_definer using (true);
drop policy if exists definer_insert on popup_signups;
create policy definer_insert on popup_signups for insert to app_definer with check (status = 'pending');
grant select (id, workspace_id, popup_id, visitor_id, phone_key, prize, status, created_at) on popup_signups to app_definer;
grant insert on popup_signups to app_definer;

-- ---------------------------------------------------------------------------------------------
-- Ingress functions (public token in, no personal data out)
-- ---------------------------------------------------------------------------------------------

-- Live pop-ups for the script. Prize codes and odds are removed again in ingress before the
-- config is sent to browsers (packages/core publicPopup).
create or replace function app.popup_site_config(p_token text)
returns jsonb
language sql stable security definer set search_path = public, app
as $$
  select jsonb_build_object(
    'brand', w.name,
    'popups', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', p.id, 'version', p.version, 'definition', p.definition,
               'quizLink', (select 'https://wa.me/' || regexp_replace(a.phone_e164, '[^0-9]', '', 'g') || '?text=' || q.start_keyword
                              from product_quizzes q
                              join wa_forms f on f.id = q.form_id and f.archived_at is null
                              join channel_accounts a on a.id = coalesce(f.channel_account_id, s.channel_account_id)
                                                     and a.status = 'active' and a.phone_e164 is not null
                             where q.id = p.quiz_id and q.status = 'live' and q.start_keyword is not null))
             order by p.priority, p.id)
        from popups p where p.workspace_id = s.workspace_id and p.status = 'live'), '[]'::jsonb))
    from popup_sites s join workspaces w on w.id = s.workspace_id
   where p_token ~ '^[A-Za-z0-9]{24}$' and s.public_token = p_token and s.enabled
$$;

-- One live pop-up, for checking a view or a sign-up (prizes included: ingress draws on the server).
create or replace function app.popup_for_submit(p_token text, p_popup_id uuid)
returns jsonb
language sql stable security definer set search_path = public, app
as $$
  select jsonb_build_object('version', p.version, 'definition', p.definition)
    from popup_sites s join popups p on p.workspace_id = s.workspace_id and p.id = p_popup_id and p.status = 'live'
   where p_token ~ '^[A-Za-z0-9]{24}$' and s.public_token = p_token and s.enabled
$$;

create or replace function app.popup_record_view(p_token text, p_popup_id uuid, p_arm text)
returns boolean
language plpgsql volatile security definer set search_path = public, app
as $$
declare v_ws uuid;
begin
  if p_arm not in ('A', 'B', 'C', 'void') then return false; end if;
  select s.workspace_id into v_ws
    from popup_sites s join popups p on p.workspace_id = s.workspace_id and p.id = p_popup_id and p.status = 'live'
   where p_token ~ '^[A-Za-z0-9]{24}$' and s.public_token = p_token and s.enabled;
  if v_ws is null then return false; end if;
  insert into popup_stats_daily as d (workspace_id, popup_id, arm, day, views)
  values (v_ws, p_popup_id, p_arm, (now() at time zone 'Asia/Kolkata')::date, 1)
  on conflict (workspace_id, popup_id, arm, day) do update set views = d.views + 1;
  return true;
end
$$;

-- Stores one sign-up. A repeat (same visitor, or same phone and product) returns the first
-- sign-up's prize instead of a new one. 'stale' when the pop-up changed since it was shown.
create or replace function app.popup_submit(
  p_token text, p_popup_id uuid, p_version int, p_arm text, p_visitor text, p_phone text, p_email text,
  p_consent jsonb, p_prize jsonb, p_product jsonb, p_page text, p_evidence jsonb)
returns table (out_status text, out_signup_id uuid, out_prize jsonb)
language plpgsql volatile security definer set search_path = public, app
as $$
declare
  v_ws uuid;
  v_version int;
  v_key text;
  v_id uuid;
  r record;
begin
  if p_arm not in ('A', 'B', 'C') or p_visitor !~ '^[A-Za-z0-9]{12,40}$' or p_phone !~ '^\+[1-9][0-9]{6,14}$'
     or jsonb_typeof(coalesce(p_consent, '[]')) <> 'array' then
    return query select 'invalid'::text, null::uuid, null::jsonb; return;
  end if;
  select s.workspace_id, p.version into v_ws, v_version
    from popup_sites s join popups p on p.workspace_id = s.workspace_id and p.id = p_popup_id and p.status = 'live'
   where p_token ~ '^[A-Za-z0-9]{24}$' and s.public_token = p_token and s.enabled;
  if v_ws is null then return query select 'not_found'::text, null::uuid, null::jsonb; return; end if;
  if v_version <> p_version then return query select 'stale'::text, null::uuid, null::jsonb; return; end if;
  v_key := encode(sha256(convert_to(p_phone || '|' || coalesce(p_product ->> 'variant_id', p_product ->> 'product_id', ''), 'UTF8')), 'hex');
  select g.id, g.prize into r from popup_signups g
   where g.workspace_id = v_ws and g.popup_id = p_popup_id and (g.visitor_id = p_visitor or g.phone_key = v_key)
   order by g.created_at limit 1;
  if found then return query select 'duplicate'::text, r.id, r.prize; return; end if;
  begin
    insert into popup_signups (workspace_id, popup_id, popup_version, arm, visitor_id, phone_key, phone_e164, email,
                               consent, prize, product, page_url, evidence)
    values (v_ws, p_popup_id, p_version, p_arm, p_visitor, v_key, p_phone, nullif(p_email, ''),
            coalesce(p_consent, '[]'), p_prize, p_product, left(p_page, 500), coalesce(p_evidence, '{}'))
    returning id into v_id;
  exception when unique_violation then
    select g.id, g.prize into r from popup_signups g
     where g.workspace_id = v_ws and g.popup_id = p_popup_id and (g.visitor_id = p_visitor or g.phone_key = v_key)
     order by g.created_at limit 1;
    return query select 'duplicate'::text, r.id, r.prize; return;
  end;
  insert into popup_stats_daily as d (workspace_id, popup_id, arm, day, signups)
  values (v_ws, p_popup_id, p_arm, (now() at time zone 'Asia/Kolkata')::date, 1)
  on conflict (workspace_id, popup_id, arm, day) do update set signups = d.signups + 1;
  return query select 'ok'::text, v_id, p_prize;
end
$$;

-- Worker sweep: brands with sign-ups waiting to be applied.
create or replace function app.workspaces_with_pending_popup_signups(p_limit int default 500)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select distinct g.workspace_id from popup_signups g
   where g.status = 'pending'
   limit least(greatest(p_limit, 1), 5000)
$$;

alter function app.popup_site_config(text) owner to app_definer;
alter function app.popup_for_submit(text, uuid) owner to app_definer;
alter function app.popup_record_view(text, uuid, text) owner to app_definer;
alter function app.popup_submit(text, uuid, int, text, text, text, text, jsonb, jsonb, jsonb, text, jsonb) owner to app_definer;
alter function app.workspaces_with_pending_popup_signups(int) owner to app_definer;
revoke all on function app.popup_site_config(text) from public;
revoke all on function app.popup_for_submit(text, uuid) from public;
revoke all on function app.popup_record_view(text, uuid, text) from public;
revoke all on function app.popup_submit(text, uuid, int, text, text, text, text, jsonb, jsonb, jsonb, text, jsonb) from public;
revoke all on function app.workspaces_with_pending_popup_signups(int) from public;
grant execute on function app.popup_site_config(text) to app_ingress, app_user;
grant execute on function app.popup_for_submit(text, uuid) to app_ingress, app_user;
grant execute on function app.popup_record_view(text, uuid, text) to app_ingress, app_user;
grant execute on function app.popup_submit(text, uuid, int, text, text, text, text, jsonb, jsonb, jsonb, text, jsonb) to app_ingress, app_user;
grant execute on function app.workspaces_with_pending_popup_signups(int) to app_user;

commit;
