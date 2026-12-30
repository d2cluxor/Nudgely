-- 094: Holdout groups and the lift report (G1), send-time optimisation (G5) and block risk (G6).
--
-- G1 holdouts
-- * holdouts: one optional account-wide holdout per brand and one optional holdout per journey.
--   percent 0–20 (default off). salt makes each holdout's groups independent of the others.
-- * holdout_assignments: a contact's group, written the first time the contact is considered for
--   a marketing send (campaign snapshot, or a marketing step of the journey) and never changed:
--   changing the percentage only affects contacts not assigned yet (locked groups). The bucket is
--   app.holdout_bucket(contact_id, salt) = first 32 bits of md5(salt || ':' || contact_id) mod
--   10 000, the same rule as holdoutBucket() in @nudgely/core, so anyone can re-check a group.
-- * Held-out contacts are still in the audience: campaigns record a skipped message with
--   skip_reason 'held_out' (and its skipped event); journeys record the step as
--   skipped_held_out. Order updates (transactional / service) are never held out.
-- * The lift report is computed from holdout_assignments and orders (all orders in the window,
--   not only attributed ones) by the app; nothing is stored.
--
-- G5 send time
-- * contacts.best_send_hour (IST 0..23), how many events it rests on and whether it is the
--   contact's own or the brand's; engagement_profiles keeps the brand curve (24 shares).
--   Recomputed nightly from read receipts, email opens, clicks and inbound replies.
-- * campaigns.send_time_mode 'best_time' spreads a one-time WhatsApp campaign over the next 24 h:
--   each message gets messages.scheduled_at (existing column) and is only claimed after it.
--
-- G6 block risk
-- * contacts.block_risk (0..1), block_risk_level and the factors behind it (for the contact card),
--   recomputed nightly with the send times.
-- * campaigns.skip_block_risk / journeys.skip_block_risk: leave out high-risk contacts from
--   marketing (skip_reason 'block_risk'). New campaigns default it on only when a connected
--   WhatsApp number's quality is yellow or red (set by the app at creation).

begin;

-- G1 ---------------------------------------------------------------------------------------------
create table if not exists holdouts (
  id            uuid primary key default app.uuid_v7(),
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  scope         text not null check (scope in ('account', 'journey')),
  journey_id    uuid,
  enabled       boolean not null default false,
  percent       numeric(3,1) not null default 0 check (percent >= 0 and percent <= 20 and percent * 2 = trunc(percent * 2)),
  salt          text not null default md5(app.uuid_v7()::text || clock_timestamp()::text) check (length(salt) between 8 and 64),
  -- First assignment: from here on the groups are locked.
  started_at    timestamptz,
  created_by    uuid references users(id),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (workspace_id, id),
  check ((scope = 'journey') = (journey_id is not null)),
  foreign key (workspace_id, journey_id) references journeys (workspace_id, id) on delete cascade
);
create unique index if not exists holdouts_account_uq on holdouts (workspace_id) where scope = 'account';
create unique index if not exists holdouts_journey_uq on holdouts (workspace_id, journey_id) where scope = 'journey';
select app.apply_tenant_rls('holdouts', 'select, insert, update');
drop trigger if exists audit_changes on holdouts;
create trigger audit_changes after insert or update or delete on holdouts
  for each row execute function app.audit_row_change();

create table if not exists holdout_assignments (
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  holdout_id    uuid not null,
  contact_id    uuid not null,
  held_out      boolean not null,
  bucket        int not null check (bucket between 0 and 9999),
  -- The percentage in force at assignment (expected share for the sample-ratio check).
  percent       numeric(3,1) not null check (percent between 0 and 20),
  assigned_at   timestamptz not null default now(),
  primary key (workspace_id, holdout_id, contact_id),
  foreign key (workspace_id, holdout_id) references holdouts (workspace_id, id) on delete cascade,
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade
);
create index if not exists holdout_assignments_report_idx on holdout_assignments (workspace_id, holdout_id, assigned_at);
create index if not exists holdout_assignments_contact_idx on holdout_assignments (workspace_id, contact_id) where held_out;
select app.apply_tenant_rls('holdout_assignments', 'select, insert');

create or replace function app.holdout_bucket(p_contact uuid, p_salt text)
returns int language sql immutable parallel safe as $$
  select ((('x' || substr(md5(p_salt || ':' || lower(p_contact::text)), 1, 8))::bit(32)::bigint) % 10000)::int
$$;
grant execute on function app.holdout_bucket(uuid, text) to app_user, app_admin;

-- Skip reasons: add held_out and block_risk to whatever the list is now (additive, so another
-- migration's additions are kept).
do $do$
declare cur text[] := app.skip_reasons();
        add text[] := array['held_out', 'block_risk'];
        r text;
begin
  foreach r in array add loop
    if not (r = any (cur)) then cur := cur || r; end if;
  end loop;
  execute format($f$create or replace function app.skip_reasons() returns text[] language sql immutable as $b$ select %L::text[] $b$$f$, cur);
end $do$;

-- G5 + G6 on contacts ----------------------------------------------------------------------------
alter table contacts add column if not exists best_send_hour smallint check (best_send_hour is null or best_send_hour between 0 and 23);
alter table contacts add column if not exists send_time_events int check (send_time_events is null or send_time_events >= 0);
alter table contacts add column if not exists send_time_source text check (send_time_source is null or send_time_source in ('contact', 'brand'));
alter table contacts add column if not exists block_risk numeric(5,4) check (block_risk is null or block_risk between 0 and 1);
alter table contacts add column if not exists block_risk_level text check (block_risk_level is null or block_risk_level in ('low', 'medium', 'high'));
-- [{key, label, weight}], biggest first (plain words for the contact card).
alter table contacts add column if not exists block_risk_factors jsonb check (block_risk_factors is null or jsonb_typeof(block_risk_factors) = 'array');
alter table contacts add column if not exists engagement_scored_at timestamptz;
create index if not exists contacts_ws_block_risk_idx on contacts (workspace_id, block_risk_level) where block_risk_level is not null;

create table if not exists engagement_profiles (
  id                 uuid primary key default app.uuid_v7(),
  workspace_id       uuid not null references workspaces(id) on delete cascade,
  -- 24 shares (IST hours 0..23), summing to 1.
  hour_curve         jsonb not null check (jsonb_typeof(hour_curve) = 'array' and jsonb_array_length(hour_curve) = 24),
  best_hour          smallint not null check (best_hour between 0 and 23),
  contacts_with_data int not null default 0 check (contacts_with_data >= 0),
  contacts_scored    int not null default 0 check (contacts_scored >= 0),
  -- {"low": n, "medium": n, "high": n}
  block_risk_counts  jsonb not null default '{}' check (jsonb_typeof(block_risk_counts) = 'object'),
  duration_ms        int,
  computed_at        timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id)
);
select app.apply_tenant_rls('engagement_profiles', 'select, insert, update');

-- Campaign and journey options -------------------------------------------------------------------
alter table campaigns add column if not exists send_time_mode text not null default 'fixed' check (send_time_mode in ('fixed', 'best_time'));
alter table campaigns add column if not exists skip_block_risk boolean not null default false;
alter table journeys add column if not exists skip_block_risk boolean not null default false;

-- Brands to score nightly: open, with any message in the last 90 days (worker, cross-tenant list only).
create or replace function app.workspaces_with_engagement(p_after uuid default null, p_limit int default 200)
returns table (out_workspace_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select w.id from workspaces w
   where w.closed_at is null
     and (p_after is null or w.id > p_after)
     and exists (select 1 from messages m where m.workspace_id = w.id and m.created_at > now() - interval '90 days')
   order by w.id
   limit least(greatest(p_limit, 1), 2000)
$$;
alter function app.workspaces_with_engagement(uuid, int) owner to app_definer;
revoke all on function app.workspaces_with_engagement(uuid, int) from public;
grant execute on function app.workspaces_with_engagement(uuid, int) to app_user;

-- Best-time messages wait in the queue until messages.scheduled_at.
create index if not exists messages_run_due_idx on messages (workspace_id, campaign_run_id, scheduled_at)
  where status = 'queued' and campaign_run_id is not null;

commit;
