-- 048: marketing and order email (BUILD-PLAN A7, doc 03 F-06, doc 07 §5).
--
-- email_templates: block-based emails. Unlike WhatsApp templates they need no provider approval,
-- so they live apart from `templates` (and never show up in WhatsApp template pickers).
-- A sender is a channel_accounts row with channel = 'email' (email_domain, from_address,
-- domain_verification already exist there).
-- email_unsubscribes: one random token per marketing email. The public unsubscribe page (ingress,
-- which cannot read tenant tables) marks it through app.email_unsubscribe(); the worker then
-- records the consent withdrawal, and the send gate treats a marked token as withdrawn at once.

begin;

create table if not exists email_templates (
  id           uuid primary key default app.uuid_v7(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  name         text not null check (char_length(name) between 1 and 80),
  purpose      consent_purpose not null check (purpose in ('marketing', 'transactional')),
  subject      text not null check (char_length(subject) <= 150),
  preheader    text not null default '' check (char_length(preheader) <= 200),
  blocks       jsonb not null default '[]' check (jsonb_typeof(blocks) = 'array'),
  starter_key  text,
  archived_at  timestamptz,
  created_by   uuid references users(id),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (workspace_id, id)
);
create index if not exists email_templates_ws_idx on email_templates (workspace_id, archived_at, updated_at desc);
select app.apply_tenant_rls('email_templates', 'select, insert, update');

alter table campaigns add column if not exists email_template_id uuid;
do $$ begin
  alter table campaigns add constraint campaigns_email_template_fk
    foreign key (workspace_id, email_template_id) references email_templates (workspace_id, id) on delete set null (email_template_id);
exception when duplicate_object then null; end $$;

alter table messages add column if not exists email_template_id uuid;

-- Footer details every marketing email carries (doc 07 §5.4).
alter table workspace_settings add column if not exists email_footer_address text
  check (email_footer_address is null or char_length(email_footer_address) <= 300);
alter table workspace_settings add column if not exists privacy_url text
  check (privacy_url is null or privacy_url ~ '^https://');

-- Three soft bounces in 30 days suppress an address for 30 days (doc 07 §5.5).
alter table suppression_list drop constraint if exists suppression_list_reason_check;
alter table suppression_list add constraint suppression_list_reason_check
  check (reason in ('opt_out_keyword', 'hard_bounce', 'complaint', 'manual', 'erasure', 'invalid_number',
                    'provider_block', 'soft_bounce_repeated'));

create table if not exists email_unsubscribes (
  token              text primary key check (token ~ '^[A-Za-z0-9]{24}$'),
  workspace_id       uuid not null references workspaces(id) on delete cascade,
  contact_id         uuid not null,
  message_id         uuid,
  message_created_at timestamptz,
  created_at         timestamptz not null default now(),
  unsubscribed_at    timestamptz,
  via                text check (via in ('one_click', 'page')),
  applied_at         timestamptz,
  unique (workspace_id, token),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade
);
create index if not exists email_unsubscribes_pending_idx on email_unsubscribes (workspace_id, contact_id)
  where unsubscribed_at is not null and applied_at is null;
select app.apply_tenant_rls('email_unsubscribes', 'select, insert, update');

drop policy if exists definer_read on email_unsubscribes;
create policy definer_read on email_unsubscribes for select to app_definer using (true);
drop policy if exists definer_mark on email_unsubscribes;
create policy definer_mark on email_unsubscribes for update to app_definer using (true) with check (true);
grant select (token, workspace_id, unsubscribed_at) on email_unsubscribes to app_definer;
grant update (unsubscribed_at, via) on email_unsubscribes to app_definer;

-- What the unsubscribe page shows: the brand, and whether this link was already used.
create or replace function app.email_unsubscribe_info(p_token text)
returns table (brand text, done boolean)
language sql stable security definer set search_path = public, app
as $$
  select w.name, u.unsubscribed_at is not null
    from email_unsubscribes u join workspaces w on w.id = u.workspace_id
   where p_token ~ '^[A-Za-z0-9]{24}$' and u.token = p_token
$$;

-- Marks the token (idempotent). Returns the brand, or no row for an unknown token.
create or replace function app.email_unsubscribe(p_token text, p_via text)
returns table (brand text, out_workspace_id uuid)
language plpgsql volatile security definer set search_path = public, app
as $$
begin
  if p_token !~ '^[A-Za-z0-9]{24}$' or p_via not in ('one_click', 'page') then
    return;
  end if;
  update email_unsubscribes set unsubscribed_at = now(), via = p_via
   where token = p_token and unsubscribed_at is null;
  return query
    select w.name, u.workspace_id from email_unsubscribes u join workspaces w on w.id = u.workspace_id
     where u.token = p_token;
end
$$;

alter function app.email_unsubscribe_info(text) owner to app_definer;
alter function app.email_unsubscribe(text, text) owner to app_definer;
revoke all on function app.email_unsubscribe_info(text) from public;
revoke all on function app.email_unsubscribe(text, text) from public;
grant execute on function app.email_unsubscribe_info(text) to app_ingress, app_user;
grant execute on function app.email_unsubscribe(text, text) to app_ingress, app_user;

-- Sweeps (worker): sending domains due their daily DNS re-check, and brands with
-- unsubscribes not yet recorded as consent withdrawals.
create or replace function app.email_senders_to_check(p_limit int default 500)
returns table (out_workspace_id uuid, out_account_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select c.workspace_id, c.id from channel_accounts c
   where c.channel = 'email' and c.provider = 'resend' and c.status <> 'disconnected'
     and (c.last_health_check_at is null
          or c.last_health_check_at < now() - case when c.status = 'active' then interval '1 day' else interval '15 minutes' end)
   order by c.last_health_check_at nulls first
   limit least(greatest(p_limit, 1), 2000)
$$;

drop policy if exists definer_pending on email_unsubscribes;
grant select (applied_at) on email_unsubscribes to app_definer;
create or replace function app.workspaces_with_pending_unsubscribes(p_limit int default 500)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select distinct u.workspace_id from email_unsubscribes u
   where u.unsubscribed_at is not null and u.applied_at is null
   limit least(greatest(p_limit, 1), 5000)
$$;

alter function app.email_senders_to_check(int) owner to app_definer;
alter function app.workspaces_with_pending_unsubscribes(int) owner to app_definer;
revoke all on function app.email_senders_to_check(int) from public;
revoke all on function app.workspaces_with_pending_unsubscribes(int) from public;
grant execute on function app.email_senders_to_check(int) to app_user;
grant execute on function app.workspaces_with_pending_unsubscribes(int) to app_user;

commit;
