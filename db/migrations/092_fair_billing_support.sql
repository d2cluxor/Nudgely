-- 092: Fair billing and visible support (F4).
--
-- Why: most one-star reviews of rival Indian WhatsApp apps are about support nobody answers and
-- billing traps (surprise renewals, wallets that cannot be refunded, price hikes, a card for the
-- trial). This migration adds what the fair billing package and the support desk need:
--
-- 1. Price lock: each subscription keeps the Nudgely price it paid for (plan, interval, amount)
--    for at least 12 months. A higher list price reaches it only after the lock ends and 30
--    days after we told it (price_notice_at); the worker finds who needs telling.
-- 2. Cancel reason is optional (cancel_reason), cancelling is one click from Billing.
-- 3. Refundable wallet: an owner asks for the unused wallet balance back; an owner-level staff
--    member approves it in the console; the money goes back through the gateway that took each
--    top-up (newest first), with a GST credit note per refund line.
-- 4. Support tickets: brands open tickets from Help (subject, category, description, optional
--    screenshot) and reply in a thread; staff (owner, developer, support) see every ticket in
--    the console, assign, reply, add internal notes brands never see, and change the status.
--    First-reply targets are in business hours (computed by the app) and overdue tickets stand out.
-- 5. Status page: staff-posted incidents with updates, and app.status_public() for the public
--    /status page (counts only, never brand data).
--
-- Brand tables carry workspace_id with the usual tenant RLS. Console access is through
-- SECURITY DEFINER functions owned by app_staff that check the staff level first (as in 078,
-- 084, 088); every console action is written to platform_audit_logs with app.staff_log().

begin;

-- ---------------------------------------------------------------------------------------------
-- 1. Price lock and cancellation on subscriptions
-- ---------------------------------------------------------------------------------------------

alter table subscriptions add column if not exists price_locked_minor bigint
  check (price_locked_minor is null or price_locked_minor >= 0);
alter table subscriptions add column if not exists price_locked_plan_id uuid references plans(id);
alter table subscriptions add column if not exists price_locked_interval text
  check (price_locked_interval is null or price_locked_interval in ('month', 'year'));
alter table subscriptions add column if not exists price_locked_until timestamptz;
-- When we told the brand about a higher price, the price we told it, and from when it applies.
alter table subscriptions add column if not exists price_notice_at timestamptz;
alter table subscriptions add column if not exists price_notice_minor bigint
  check (price_notice_minor is null or price_notice_minor >= 0);
alter table subscriptions add column if not exists price_applies_at timestamptz;
alter table subscriptions add column if not exists cancel_reason text
  check (cancel_reason is null or length(cancel_reason) <= 500);
alter table subscriptions add column if not exists cancel_requested_at timestamptz;

-- Plans already paid for directly: lock what they pay today for 12 months from their period start.
update subscriptions s
   set price_locked_plan_id = s.plan_id,
       price_locked_interval = s.interval,
       price_locked_minor = round(100 * case s.interval when 'year' then p.price_inr_annual else p.price_inr_monthly end)::bigint,
       price_locked_until = coalesce(s.current_period_start, s.created_at) + interval '12 months'
  from plans p
 where p.id = s.plan_id and s.price_locked_minor is null and p.code <> 'trial'
   and s.status in ('active', 'past_due', 'paused') and s.billing_channel = 'direct'
   and (case s.interval when 'year' then p.price_inr_annual else p.price_inr_monthly end) is not null;

-- Brands on a locked price whose plan's list price went up and who were not told yet.
create or replace function app.fb_price_notice_due(p_limit int)
returns setof uuid
language sql stable security definer set search_path = public, app, pg_temp
as $$
  select s.workspace_id from subscriptions s join plans p on p.id = s.price_locked_plan_id
   where s.status in ('active', 'past_due') and s.billing_channel = 'direct'
     and s.price_locked_minor is not null and s.price_notice_at is null
     and round(100 * case s.price_locked_interval when 'year' then p.price_inr_annual else p.price_inr_monthly end)
         > s.price_locked_minor
   order by s.price_locked_until
   limit least(greatest(coalesce(p_limit, 100), 1), 1000)
$$;

-- ---------------------------------------------------------------------------------------------
-- 2. Wallet refunds
-- ---------------------------------------------------------------------------------------------

create table if not exists wallet_refund_requests (
  id              uuid primary key default app.uuid_v7(),
  workspace_id    uuid not null references workspaces(id) on delete restrict,
  wallet_id       uuid not null,
  -- Wallet balance to return (before GST) and what goes back with GST (known once allocated).
  amount_minor    bigint not null check (amount_minor > 0),
  gross_minor     bigint check (gross_minor is null or gross_minor >= amount_minor),
  status          text not null default 'requested'
                    check (status in ('requested', 'approved', 'rejected', 'cancelled', 'refunding', 'refunded', 'failed')),
  reason          text check (reason is null or length(reason) <= 1000),
  requested_by    uuid not null references users(id),
  requested_at    timestamptz not null default now(),
  decided_by      uuid references admin_users(id),
  decided_at      timestamptz,
  decision_note   text check (decision_note is null or length(decision_note) <= 1000),
  completed_at    timestamptz,
  updated_at      timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, wallet_id) references wallets (workspace_id, id),
  check (status not in ('approved', 'rejected') or decided_at is not null)
);
-- One request in progress per brand.
create unique index if not exists wallet_refund_requests_open_uq on wallet_refund_requests (workspace_id)
  where status in ('requested', 'approved', 'refunding');
create index if not exists wallet_refund_requests_status_idx on wallet_refund_requests (status, requested_at);

-- One line per top-up the refund is paid back against.
create table if not exists wallet_refund_lines (
  id                      uuid primary key default app.uuid_v7(),
  workspace_id            uuid not null references workspaces(id) on delete restrict,
  request_id              uuid not null,
  payment_transaction_id  uuid not null,
  provider                text not null,
  method                  text not null check (method in ('gateway', 'manual')),
  taxable_minor           bigint not null check (taxable_minor > 0),
  gst_minor               bigint not null check (gst_minor >= 0),
  gross_minor             bigint not null check (gross_minor > 0),
  status                  text not null default 'pending' check (status in ('pending', 'sent', 'processed', 'failed')),
  provider_refund_id      text check (provider_refund_id is null or length(provider_refund_id) <= 200),
  provider_status         text check (provider_status is null or length(provider_status) <= 60),
  attempts                int not null default 0,
  last_error              text check (last_error is null or length(last_error) <= 300),
  credit_note_id          uuid,
  processed_at            timestamptz,
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now(),
  unique (workspace_id, id),
  unique (request_id, payment_transaction_id),
  foreign key (workspace_id, request_id) references wallet_refund_requests (workspace_id, id),
  foreign key (workspace_id, payment_transaction_id) references payment_transactions (workspace_id, id),
  foreign key (workspace_id, credit_note_id) references invoices (workspace_id, id)
);
create index if not exists wallet_refund_lines_work_idx on wallet_refund_lines (status) where status in ('pending', 'sent');

select app.apply_tenant_rls('wallet_refund_requests', 'select, insert, update');
select app.apply_tenant_rls('wallet_refund_lines', 'select, insert, update');

-- Staff read wallets in the console (balance next to a refund request), never change them here.
drop policy if exists staff_read on wallet_ledger;
create policy staff_read on wallet_ledger for select to app_staff using (true);
grant select on wallet_ledger to app_staff;
drop policy if exists staff_read on payment_transactions;
create policy staff_read on payment_transactions for select to app_staff using (true);
grant select (id, workspace_id, provider, purpose, amount, status, captured_at, created_at) on payment_transactions to app_staff;

-- ---------------------------------------------------------------------------------------------
-- 3. Support tickets
-- ---------------------------------------------------------------------------------------------

create sequence if not exists support_ticket_number_seq start 1001;

create table if not exists support_tickets (
  id                   uuid primary key default app.uuid_v7(),
  workspace_id         uuid not null references workspaces(id) on delete cascade,
  number               bigint not null unique default nextval('support_ticket_number_seq'),
  subject              text not null check (length(subject) between 3 and 200),
  category             text not null check (category in ('billing', 'whatsapp', 'sending', 'integrations', 'bug', 'other')),
  status               text not null default 'open'
                         check (status in ('open', 'waiting_on_brand', 'waiting_on_nudgely', 'resolved')),
  -- The brand's plan when the ticket was opened decides the first-reply target.
  plan_code            text not null default 'trial',
  first_reply_due_at   timestamptz not null,
  first_replied_at     timestamptz,
  assigned_to          uuid references admin_users(id),
  created_by           uuid not null references users(id),
  last_message_at      timestamptz not null default now(),
  last_message_by      text not null default 'brand' check (last_message_by in ('brand', 'staff')),
  resolved_at          timestamptz,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  unique (workspace_id, id)
);
create index if not exists support_tickets_ws_idx on support_tickets (workspace_id, last_message_at desc);
create index if not exists support_tickets_queue_idx on support_tickets (status, first_reply_due_at);
alter sequence support_ticket_number_seq owned by support_tickets.number;

create table if not exists support_attachments (
  id           uuid primary key default app.uuid_v7(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  ticket_id    uuid not null,
  mime         text not null check (mime in ('image/jpeg', 'image/png', 'image/webp')),
  filename     text not null check (length(filename) between 1 and 200),
  size_bytes   int not null check (size_bytes between 1 and 5242880),
  sha256       text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  bytes        bytea not null,
  uploaded_by  uuid not null references users(id),
  created_at   timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, ticket_id) references support_tickets (workspace_id, id) on delete cascade
);
create index if not exists support_attachments_ticket_idx on support_attachments (workspace_id, ticket_id);

create table if not exists support_ticket_messages (
  id             uuid primary key default app.uuid_v7(),
  workspace_id   uuid not null references workspaces(id) on delete cascade,
  ticket_id      uuid not null,
  author_type    text not null check (author_type in ('brand', 'staff')),
  author_user    uuid references users(id),
  author_staff   uuid references admin_users(id),
  body           text not null check (length(body) between 1 and 10000),
  -- Internal notes are for Nudgely staff only (hidden from brand users by policy below).
  internal       boolean not null default false,
  attachment_id  uuid,
  created_at     timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, ticket_id) references support_tickets (workspace_id, id) on delete cascade,
  foreign key (workspace_id, attachment_id) references support_attachments (workspace_id, id),
  check (not internal or author_type = 'staff'),
  check ((author_type = 'brand') = (author_user is not null)),
  check ((author_type = 'staff') = (author_staff is not null))
);
create index if not exists support_ticket_messages_ticket_idx on support_ticket_messages (workspace_id, ticket_id, created_at);

select app.apply_tenant_rls('support_tickets', 'select, insert, update');
select app.apply_tenant_rls('support_attachments', 'select, insert');
select app.apply_tenant_rls('support_ticket_messages', 'select, insert');
grant usage on sequence support_ticket_number_seq to app_user, app_staff;

-- Brand users never read internal notes and only ever write as the brand.
drop policy if exists brand_no_internal on support_ticket_messages;
create policy brand_no_internal on support_ticket_messages as restrictive for all to app_user
  using (not internal) with check (not internal and author_type = 'brand');

-- ---------------------------------------------------------------------------------------------
-- 4. Status incidents (platform tables)
-- ---------------------------------------------------------------------------------------------

create table if not exists status_incidents (
  id           uuid primary key default app.uuid_v7(),
  title        text not null check (length(title) between 3 and 200),
  status       text not null check (status in ('investigating', 'identified', 'monitoring', 'resolved')),
  impact       text not null default 'degraded' check (impact in ('degraded', 'outage')),
  components   text[] not null check (cardinality(components) between 1 and 5
                 and components <@ array['web', 'whatsapp', 'webhooks', 'email', 'sms']),
  started_at   timestamptz not null default now(),
  resolved_at  timestamptz,
  created_by   uuid not null references admin_users(id),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  check ((status = 'resolved') = (resolved_at is not null))
);
create index if not exists status_incidents_open_idx on status_incidents (status, started_at desc);

create table if not exists status_incident_updates (
  id           uuid primary key default app.uuid_v7(),
  incident_id  uuid not null references status_incidents(id) on delete cascade,
  status       text not null check (status in ('investigating', 'identified', 'monitoring', 'resolved')),
  body         text not null check (length(body) between 3 and 2000),
  by_staff     uuid not null references admin_users(id),
  at           timestamptz not null default now()
);
create index if not exists status_incident_updates_idx on status_incident_updates (incident_id, at);

-- Console access for every table above (tenant tables keep their tenant policy for brands).
do $$
declare t text;
begin
  foreach t in array array['wallet_refund_requests', 'wallet_refund_lines', 'support_tickets', 'support_attachments',
                           'support_ticket_messages', 'status_incidents', 'status_incident_updates']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('drop policy if exists staff_all on %I', t);
    execute format('create policy staff_all on %I for all to app_staff using (true) with check (true)', t);
  end loop;
end $$;
grant select, update on wallet_refund_requests to app_staff;
grant select, update on wallet_refund_lines to app_staff;
grant select, update on support_tickets to app_staff;
grant select on support_attachments to app_staff;
grant select, insert on support_ticket_messages to app_staff;
grant select, insert, update on status_incidents to app_staff;
grant select, insert on status_incident_updates to app_staff;

-- ---------------------------------------------------------------------------------------------
-- 5a. Console: wallet refunds
-- ---------------------------------------------------------------------------------------------

create or replace function app.fb_refund_json(r wallet_refund_requests)
returns jsonb
language sql stable security definer set search_path = public, app, pg_temp
as $$
  select jsonb_build_object('id', r.id, 'workspaceId', r.workspace_id, 'amountMinor', r.amount_minor,
    'grossMinor', r.gross_minor, 'status', r.status, 'reason', r.reason, 'requestedAt', r.requested_at,
    'requestedBy', (select u.email from users u where u.id = r.requested_by),
    'decidedAt', r.decided_at, 'decisionNote', r.decision_note, 'completedAt', r.completed_at,
    'decidedBy', (select u.email from admin_users a join users u on u.id = a.user_id where a.id = r.decided_by),
    'brand', (select jsonb_build_object('id', w.id, 'name', w.name, 'slug', w.slug) from workspaces w where w.id = r.workspace_id),
    'balanceMinor', (select round(coalesce(sum(l.amount), 0) * 100)::bigint from wallet_ledger l where l.workspace_id = r.workspace_id),
    'lines', coalesce((select jsonb_agg(jsonb_build_object('id', x.id, 'provider', x.provider, 'method', x.method,
                 'taxableMinor', x.taxable_minor, 'gstMinor', x.gst_minor, 'grossMinor', x.gross_minor, 'status', x.status,
                 'providerRefundId', x.provider_refund_id, 'lastError', x.last_error, 'processedAt', x.processed_at)
                 order by x.created_at) from wallet_refund_lines x where x.request_id = r.id), '[]'))
$$;

-- Every staff level but sales can see refund requests; p_status null = all.
create or replace function app.fb_refunds_console(p_user uuid, p_status text)
returns jsonb
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer', 'support']);
begin
  return coalesce((select jsonb_agg(app.fb_refund_json(r) order by (r.status = 'requested') desc, r.requested_at desc)
                     from (select * from wallet_refund_requests
                            where p_status is null or status = p_status
                            order by requested_at desc limit 200) r), '[]');
end $$;

-- Approve or reject (owner level only: money leaves Nudgely). Returns the request.
create or replace function app.fb_refund_decide(p_user uuid, p_id uuid, p_approve boolean, p_note text)
returns jsonb
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner']); r wallet_refund_requests;
        v_note text := nullif(left(trim(coalesce(p_note, '')), 1000), '');
begin
  select * into r from wallet_refund_requests where id = p_id for update;
  if r.id is null then raise exception 'not found' using errcode = 'P0002'; end if;
  if r.status <> 'requested' then raise exception 'already decided' using errcode = '55000'; end if;
  if not p_approve and v_note is null then raise exception 'reason required' using errcode = '22023'; end if;
  update wallet_refund_requests
     set status = case when p_approve then 'approved' else 'rejected' end,
         decided_by = s.id, decided_at = now(), decision_note = v_note, updated_at = now(),
         completed_at = case when p_approve then null else now() end
   where id = p_id returning * into r;
  perform app.staff_log(s.id, case when p_approve then 'billing.refund_approved' else 'billing.refund_rejected' end,
                        'wallet_refund_request', p_id::text, r.workspace_id, v_note,
                        jsonb_build_object('amount_minor', r.amount_minor));
  return app.fb_refund_json(r);
end $$;

-- A line paid back by hand (bank transfer, or a top-up past the gateway's refund window).
create or replace function app.fb_refund_line_manual(p_user uuid, p_line uuid, p_reference text)
returns uuid
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner']); l wallet_refund_lines;
        v_ref text := nullif(left(trim(coalesce(p_reference, '')), 200), '');
begin
  if v_ref is null then raise exception 'reference required' using errcode = '22023'; end if;
  select * into l from wallet_refund_lines where id = p_line for update;
  if l.id is null then raise exception 'not found' using errcode = 'P0002'; end if;
  if l.status = 'processed' then return l.workspace_id; end if;
  if l.method <> 'manual' and l.status <> 'failed' then raise exception 'not manual' using errcode = '55000'; end if;
  update wallet_refund_lines set status = 'processed', method = 'manual', provider_refund_id = v_ref,
         provider_status = 'paid by hand', processed_at = now(), updated_at = now(), last_error = null
   where id = p_line;
  perform app.staff_log(s.id, 'billing.refund_paid_manually', 'wallet_refund_line', p_line::text, l.workspace_id, v_ref,
                        jsonb_build_object('gross_minor', l.gross_minor, 'request_id', l.request_id));
  return l.workspace_id;
end $$;

-- Worker: brands with refund work (approved and not allocated, or lines at the gateway).
create or replace function app.fb_refund_work(p_limit int)
returns setof uuid
language sql stable security definer set search_path = public, app, pg_temp
as $$
  select distinct workspace_id from (
    select workspace_id from wallet_refund_requests where status in ('approved', 'refunding')
    union all
    select workspace_id from wallet_refund_lines where status in ('pending', 'sent')
  ) x limit least(greatest(coalesce(p_limit, 100), 1), 1000)
$$;

-- ---------------------------------------------------------------------------------------------
-- 5b. Console: support tickets
-- ---------------------------------------------------------------------------------------------

create or replace function app.sup_ticket_json(t support_tickets)
returns jsonb
language sql stable security definer set search_path = public, app, pg_temp
as $$
  select jsonb_build_object('id', t.id, 'number', t.number, 'subject', t.subject, 'category', t.category,
    'status', t.status, 'planCode', t.plan_code, 'firstReplyDueAt', t.first_reply_due_at,
    'firstRepliedAt', t.first_replied_at, 'createdAt', t.created_at, 'updatedAt', t.updated_at,
    'lastMessageAt', t.last_message_at, 'lastMessageBy', t.last_message_by, 'resolvedAt', t.resolved_at,
    'overdue', t.first_replied_at is null and t.status <> 'resolved' and t.first_reply_due_at < now(),
    'assignedTo', t.assigned_to,
    'assignedEmail', (select u.email from admin_users a join users u on u.id = a.user_id where a.id = t.assigned_to),
    'createdByEmail', (select u.email from users u where u.id = t.created_by),
    'brand', (select jsonb_build_object('id', w.id, 'name', w.name, 'slug', w.slug, 'status', w.status,
                     'plan', app.rn_brand_plan(w.id)) from workspaces w where w.id = t.workspace_id))
$$;

-- The queue. Filters (all optional): status ('open_any' = not resolved), plan, overdue, mine,
-- unassigned, q (subject, brand or ticket number).
create or replace function app.sup_list(p_user uuid, p jsonb)
returns jsonb
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer', 'support']);
        v_status text := nullif(p->>'status', ''); v_plan text := nullif(p->>'plan', '');
        v_q text := nullif(trim(coalesce(p->>'q', '')), '');
begin
  return jsonb_build_object(
    'counts', (select jsonb_build_object(
                 'open', count(*) filter (where status <> 'resolved'),
                 'overdue', count(*) filter (where status <> 'resolved' and first_replied_at is null and first_reply_due_at < now()),
                 'waitingOnUs', count(*) filter (where status in ('open', 'waiting_on_nudgely')),
                 'unassigned', count(*) filter (where status <> 'resolved' and assigned_to is null),
                 'mine', count(*) filter (where status <> 'resolved' and assigned_to = s.id))
                 from support_tickets),
    'items', coalesce((select jsonb_agg(app.sup_ticket_json(t) order by
                (t.status <> 'resolved' and t.first_replied_at is null and t.first_reply_due_at < now()) desc,
                (t.status = 'resolved'), t.first_reply_due_at, t.last_message_at desc)
      from (select t.* from support_tickets t join workspaces w on w.id = t.workspace_id
             where (v_status is null or (v_status = 'open_any' and t.status <> 'resolved') or t.status = v_status)
               and (v_plan is null or t.plan_code = v_plan or (v_plan = 'paid' and t.plan_code <> 'trial'))
               and (coalesce((p->>'overdue')::boolean, false) = false
                    or (t.status <> 'resolved' and t.first_replied_at is null and t.first_reply_due_at < now()))
               and (coalesce((p->>'mine')::boolean, false) = false or t.assigned_to = s.id)
               and (coalesce((p->>'unassigned')::boolean, false) = false or t.assigned_to is null)
               and (v_q is null or t.subject ilike '%' || v_q || '%' or w.name ilike '%' || v_q || '%'
                    or t.number::text = ltrim(v_q, '#'))
             order by t.last_message_at desc limit 300) t), '[]'));
end $$;

-- One ticket with the whole thread, internal notes included, and the brand's context.
create or replace function app.sup_get(p_user uuid, p_id uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer', 'support']); t support_tickets;
begin
  select * into t from support_tickets where id = p_id;
  if t.id is null then return null; end if;
  return app.sup_ticket_json(t) || jsonb_build_object(
    'messages', coalesce((select jsonb_agg(jsonb_build_object('id', m.id, 'authorType', m.author_type,
                  'author', case when m.author_type = 'brand' then (select u.email from users u where u.id = m.author_user)
                                 else (select u.email from admin_users a join users u on u.id = a.user_id where a.id = m.author_staff) end,
                  'body', m.body, 'internal', m.internal, 'createdAt', m.created_at,
                  'attachment', (select jsonb_build_object('id', a.id, 'filename', a.filename, 'mime', a.mime, 'sizeBytes', a.size_bytes)
                                   from support_attachments a where a.id = m.attachment_id))
                  order by m.created_at) from support_ticket_messages m where m.ticket_id = t.id), '[]'),
    'otherTickets', coalesce((select jsonb_agg(jsonb_build_object('id', o.id, 'number', o.number, 'subject', o.subject,
                  'status', o.status, 'createdAt', o.created_at) order by o.created_at desc)
                  from (select * from support_tickets where workspace_id = t.workspace_id and id <> t.id
                         order by created_at desc limit 10) o), '[]'));
end $$;

-- Reply to the brand (p_internal false) or add an internal note. Returns what the app needs to
-- tell the brand (null for notes).
create or replace function app.sup_reply(p_user uuid, p_id uuid, p_body text, p_internal boolean)
returns jsonb
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer', 'support']); t support_tickets;
        v_body text := trim(coalesce(p_body, '')); v_internal boolean := coalesce(p_internal, false);
begin
  if length(v_body) < 1 or length(v_body) > 10000 then raise exception 'bad body' using errcode = '22023'; end if;
  select * into t from support_tickets where id = p_id for update;
  if t.id is null then raise exception 'not found' using errcode = 'P0002'; end if;
  insert into support_ticket_messages (workspace_id, ticket_id, author_type, author_staff, body, internal)
  values (t.workspace_id, t.id, 'staff', s.id, v_body, v_internal);
  if not v_internal then
    update support_tickets set status = case when status = 'resolved' then 'resolved' else 'waiting_on_brand' end,
           first_replied_at = coalesce(first_replied_at, now()), last_message_at = now(), last_message_by = 'staff',
           assigned_to = coalesce(assigned_to, s.id), updated_at = now()
     where id = t.id returning * into t;
  end if;
  perform app.staff_log(s.id, case when v_internal then 'support.note_added' else 'support.replied' end,
                        'support_ticket', t.id::text, t.workspace_id, null,
                        jsonb_build_object('number', t.number, 'length', length(v_body)));
  if v_internal then return null; end if;
  return jsonb_build_object('ticketId', t.id, 'workspaceId', t.workspace_id, 'number', t.number,
    'subject', t.subject, 'createdBy', t.created_by,
    'brand', (select jsonb_build_object('name', w.name, 'slug', w.slug) from workspaces w where w.id = t.workspace_id),
    'notify', coalesce((select jsonb_agg(jsonb_build_object('userId', u.id, 'email', u.email)) from users u
                         join workspace_members m on m.user_id = u.id and m.workspace_id = t.workspace_id and m.status = 'active'
                        where u.id = t.created_by and u.disabled_at is null), '[]'));
end $$;

create or replace function app.sup_set_status(p_user uuid, p_id uuid, p_status text)
returns text
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer', 'support']); t support_tickets;
begin
  if p_status not in ('open', 'waiting_on_brand', 'waiting_on_nudgely', 'resolved') then
    raise exception 'bad status' using errcode = '22023';
  end if;
  select * into t from support_tickets where id = p_id for update;
  if t.id is null then raise exception 'not found' using errcode = 'P0002'; end if;
  if t.status = p_status then return p_status; end if;
  update support_tickets set status = p_status, updated_at = now(),
         resolved_at = case when p_status = 'resolved' then now() end
   where id = p_id;
  perform app.staff_log(s.id, 'support.status_changed', 'support_ticket', p_id::text, t.workspace_id, null,
                        jsonb_build_object('number', t.number, 'from', t.status, 'to', p_status));
  return p_status;
end $$;

-- Assign to a staff member who may work tickets (p_staff null = unassign).
create or replace function app.sup_assign(p_user uuid, p_id uuid, p_staff uuid)
returns boolean
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer', 'support']); t support_tickets;
begin
  if p_staff is not null and not exists (select 1 from admin_users where id = p_staff and disabled_at is null
                                           and level in ('owner', 'developer', 'support')) then
    raise exception 'staff not found' using errcode = '22023';
  end if;
  select * into t from support_tickets where id = p_id for update;
  if t.id is null then raise exception 'not found' using errcode = 'P0002'; end if;
  if t.assigned_to is not distinct from p_staff then return false; end if;
  update support_tickets set assigned_to = p_staff, updated_at = now() where id = p_id;
  perform app.staff_log(s.id, 'support.assigned', 'support_ticket', p_id::text, t.workspace_id, null,
    jsonb_build_object('number', t.number,
      'to', (select u.email from admin_users a join users u on u.id = a.user_id where a.id = p_staff)));
  return true;
end $$;

create or replace function app.sup_staff_options(p_user uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer', 'support']);
begin
  return jsonb_build_object('me', s.id, 'staff', coalesce((select jsonb_agg(jsonb_build_object('id', a.id, 'email', u.email,
           'level', a.level) order by u.email)
    from admin_users a join users u on u.id = a.user_id
   where a.disabled_at is null and a.level in ('owner', 'developer', 'support')), '[]'));
end $$;

-- A screenshot, for staff viewing a ticket (base64; at most 5 MB by the table's check).
create or replace function app.sup_attachment(p_user uuid, p_id uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer', 'support']);
begin
  return (select jsonb_build_object('mime', a.mime, 'filename', a.filename, 'data', encode(a.bytes, 'base64'))
            from support_attachments a where a.id = p_id);
end $$;

-- ---------------------------------------------------------------------------------------------
-- 5c. Status page
-- ---------------------------------------------------------------------------------------------

create or replace function app.si_json(i status_incidents)
returns jsonb
language sql stable security definer set search_path = public, app, pg_temp
as $$
  select jsonb_build_object('id', i.id, 'title', i.title, 'status', i.status, 'impact', i.impact,
    'components', to_jsonb(i.components), 'startedAt', i.started_at, 'resolvedAt', i.resolved_at,
    'updatedAt', i.updated_at,
    'updates', coalesce((select jsonb_agg(jsonb_build_object('status', u.status, 'body', u.body, 'at', u.at)
                 order by u.at desc) from status_incident_updates u where u.incident_id = i.id), '[]'))
$$;

-- Post a new incident (owner, developer and support staff).
create or replace function app.si_create(p_user uuid, p jsonb)
returns uuid
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer', 'support']); v status_incidents;
        v_components text[] := coalesce((select array_agg(distinct x order by x) from jsonb_array_elements_text(coalesce(p->'components', '[]')) x), '{}');
begin
  insert into status_incidents (title, status, impact, components, created_by, resolved_at)
  values (p->>'title', p->>'status', coalesce(p->>'impact', 'degraded'), v_components, s.id,
          case when p->>'status' = 'resolved' then now() end)
  returning * into v;
  insert into status_incident_updates (incident_id, status, body, by_staff) values (v.id, v.status, p->>'body', s.id);
  perform app.staff_log(s.id, 'status.incident_created', 'status_incident', v.id::text, null, v.title,
                        jsonb_build_object('status', v.status, 'impact', v.impact, 'components', to_jsonb(v.components)));
  return v.id;
end $$;

-- Add an update; it also sets the incident's status (and impact/components when given).
create or replace function app.si_update(p_user uuid, p_id uuid, p jsonb)
returns text
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer', 'support']); v status_incidents;
        v_components text[] := case when jsonb_typeof(p->'components') = 'array'
                                 then (select array_agg(distinct x order by x) from jsonb_array_elements_text(p->'components') x) end;
begin
  select * into v from status_incidents where id = p_id for update;
  if v.id is null then raise exception 'not found' using errcode = 'P0002'; end if;
  update status_incidents set status = p->>'status', impact = coalesce(nullif(p->>'impact', ''), impact),
         components = coalesce(v_components, components), updated_at = now(),
         resolved_at = case when p->>'status' = 'resolved' then coalesce(resolved_at, now()) end
   where id = p_id returning * into v;
  insert into status_incident_updates (incident_id, status, body, by_staff) values (p_id, v.status, p->>'body', s.id);
  perform app.staff_log(s.id, 'status.incident_updated', 'status_incident', p_id::text, null, v.title,
                        jsonb_build_object('status', v.status, 'impact', v.impact));
  return v.status;
end $$;

create or replace function app.si_console(p_user uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
declare s admin_users := app.staff_require(p_user, array['owner', 'developer', 'sales', 'support']);
begin
  return coalesce((select jsonb_agg(app.si_json(i) order by (i.status <> 'resolved') desc, i.started_at desc)
                     from (select * from status_incidents order by started_at desc limit 100) i), '[]');
end $$;

-- What the public status page needs: counts from the health checks (no brand data) and the
-- incidents that are open or ended in the last 14 days.
create or replace function app.status_public()
returns jsonb
language plpgsql stable security definer set search_path = public, app, pg_temp
as $$
declare v_tick int; v_ch jsonb := '{}'; c text; v_stuck int; v_att int; v_fail int;
begin
  select extract(epoch from now() - max(claimed_at))::int into v_tick from job_schedule_claims
   where claimed_at > now() - interval '2 days';
  foreach c in array array['whatsapp', 'email', 'sms'] loop
    select count(*) filter (where status in ('queued', 'sending') and created_at < now() - interval '30 minutes'
                              and (scheduled_at is null or scheduled_at < now() - interval '30 minutes')),
           count(*) filter (where coalesce(sent_at, failed_at) > now() - interval '1 hour'),
           count(*) filter (where status = 'failed' and failed_at > now() - interval '1 hour')
      into v_stuck, v_att, v_fail
      from messages where channel = c::channel_type and created_at > now() - interval '3 days';
    v_ch := v_ch || jsonb_build_object(c, jsonb_build_object('stuck', v_stuck, 'attempted1h', v_att, 'failed1h', v_fail));
  end loop;
  return jsonb_build_object(
    'signals', v_ch || jsonb_build_object(
      'workerTickS', v_tick,
      'webhooksWaiting', (select count(*) from inbound_events where status in ('received', 'processing')
                            and received_at > now() - interval '2 days' and received_at < now() - interval '10 minutes'),
      'webhooksFailed1h', (select count(*) from inbound_events where status = 'failed' and received_at > now() - interval '1 hour'),
      'outboundWebhooksFailed1h', (select count(*) from webhook_deliveries where status in ('failed', 'dead')
                                     and created_at > now() - interval '1 hour')),
    'incidents', coalesce((select jsonb_agg(app.si_json(i) order by (i.status <> 'resolved') desc, i.started_at desc)
                  from (select * from status_incidents
                         where status <> 'resolved' or resolved_at > now() - interval '14 days'
                         order by started_at desc limit 30) i), '[]'));
end $$;

-- Open incidents only (cheap; for the dashboard banner).
create or replace function app.status_open_incidents()
returns jsonb
language sql stable security definer set search_path = public, app, pg_temp
as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', i.id, 'title', i.title, 'status', i.status, 'impact', i.impact,
                                               'components', to_jsonb(i.components)) order by i.started_at desc), '[]')
    from (select * from status_incidents where status <> 'resolved' order by started_at desc limit 5) i
$$;

-- ---------------------------------------------------------------------------------------------
-- Ownership and grants
-- ---------------------------------------------------------------------------------------------

do $$
declare f text;
begin
  foreach f in array array[
    'app.fb_price_notice_due(int)', 'app.fb_refund_json(wallet_refund_requests)', 'app.fb_refunds_console(uuid, text)',
    'app.fb_refund_decide(uuid, uuid, boolean, text)', 'app.fb_refund_line_manual(uuid, uuid, text)', 'app.fb_refund_work(int)',
    'app.sup_ticket_json(support_tickets)', 'app.sup_list(uuid, jsonb)', 'app.sup_get(uuid, uuid)',
    'app.sup_reply(uuid, uuid, text, boolean)', 'app.sup_set_status(uuid, uuid, text)', 'app.sup_assign(uuid, uuid, uuid)',
    'app.sup_staff_options(uuid)', 'app.sup_attachment(uuid, uuid)',
    'app.si_json(status_incidents)', 'app.si_create(uuid, jsonb)', 'app.si_update(uuid, uuid, jsonb)', 'app.si_console(uuid)',
    'app.status_public()', 'app.status_open_incidents()']
  loop
    execute format('alter function %s owner to app_staff', f);
    execute format('revoke all on function %s from public', f);
  end loop;
end $$;
grant execute on function
  app.fb_price_notice_due(int), app.fb_refunds_console(uuid, text), app.fb_refund_decide(uuid, uuid, boolean, text),
  app.fb_refund_line_manual(uuid, uuid, text), app.fb_refund_work(int),
  app.sup_list(uuid, jsonb), app.sup_get(uuid, uuid), app.sup_reply(uuid, uuid, text, boolean),
  app.sup_set_status(uuid, uuid, text), app.sup_assign(uuid, uuid, uuid), app.sup_staff_options(uuid),
  app.sup_attachment(uuid, uuid), app.si_create(uuid, jsonb), app.si_update(uuid, uuid, jsonb), app.si_console(uuid),
  app.status_public(), app.status_open_incidents()
to app_user;
grant execute on function
  app.fb_refund_json(wallet_refund_requests), app.sup_ticket_json(support_tickets), app.si_json(status_incidents)
to app_staff;

commit;
