-- rls_isolation_test.sql — cross-tenant isolation + append-only proofs.
-- Run as a superuser AFTER all migrations + seed:  psql -v ON_ERROR_STOP=1 -f rls_isolation_test.sql
-- Every check raises an exception on failure, so a clean run == all PASS.
\set ON_ERROR_STOP 1
\pset pager off
\set QUIET 1

-- Workspace A = aaaaaaaa-..., Workspace B = bbbbbbbb-...
-- ---------------------------------------------------------------------------
-- Fixtures (superuser bypasses RLS)
-- ---------------------------------------------------------------------------
begin;
insert into users (id, email, name) values
  ('00000000-0000-0000-0000-0000000000a1', 'owner-a@example.test', 'Owner A'),
  ('00000000-0000-0000-0000-0000000000b1', 'owner-b@example.test', 'Owner B'),
  ('00000000-0000-0000-0000-0000000000c1', 'staff@example.test',   'Staff');
insert into workspaces (id, name, slug, created_by) values
  ('aaaaaaaa-0000-0000-0000-000000000000', 'Brand A', 'brand-a', '00000000-0000-0000-0000-0000000000a1'),
  ('bbbbbbbb-0000-0000-0000-000000000000', 'Brand B', 'brand-b', '00000000-0000-0000-0000-0000000000b1');
insert into workspace_members (workspace_id, user_id, role) values
  ('aaaaaaaa-0000-0000-0000-000000000000', '00000000-0000-0000-0000-0000000000a1', 'owner'),
  ('bbbbbbbb-0000-0000-0000-000000000000', '00000000-0000-0000-0000-0000000000b1', 'owner');
insert into admin_users (user_id, level) values ('00000000-0000-0000-0000-0000000000c1', 'support');

insert into stores (id, workspace_id, platform, external_shop_id, shop_domain, status) values
  ('aaaaaaaa-0000-0000-0000-0000000000f1', 'aaaaaaaa-0000-0000-0000-000000000000', 'shopify', 'gid://shopify/Shop/1', 'brand-a.myshopify.com', 'active'),
  ('bbbbbbbb-0000-0000-0000-0000000000f1', 'bbbbbbbb-0000-0000-0000-000000000000', 'shopify', 'gid://shopify/Shop/2', 'brand-b.myshopify.com', 'active');

insert into contacts (id, workspace_id, first_name, phone_e164) values
  ('aaaaaaaa-0000-0000-0000-0000000000c1', 'aaaaaaaa-0000-0000-0000-000000000000', 'Asha',  '+919800000001'),
  ('bbbbbbbb-0000-0000-0000-0000000000c1', 'bbbbbbbb-0000-0000-0000-000000000000', 'Bharat','+919800000002');

insert into channel_accounts (id, workspace_id, channel, provider, display_name, status, whatsapp_billing_mode, phone_number_id) values
  ('aaaaaaaa-0000-0000-0000-0000000000ca', 'aaaaaaaa-0000-0000-0000-000000000000', 'whatsapp', 'meta_cloud', 'A WA', 'active', 'merchant_direct_meta', '1111'),
  ('bbbbbbbb-0000-0000-0000-0000000000ca', 'bbbbbbbb-0000-0000-0000-000000000000', 'whatsapp', 'meta_cloud', 'B WA', 'active', 'merchant_direct_meta', '2222');

insert into segments (id, workspace_id, name, kind) values
  ('aaaaaaaa-0000-0000-0000-0000000000e1', 'aaaaaaaa-0000-0000-0000-000000000000', 'VIP', 'static'),
  ('bbbbbbbb-0000-0000-0000-0000000000e1', 'bbbbbbbb-0000-0000-0000-000000000000', 'VIP', 'static');

insert into messages (id, workspace_id, created_at, channel, channel_account_id, contact_id, purpose, idempotency_key, status) values
  ('aaaaaaaa-0000-0000-0000-0000000000d1', 'aaaaaaaa-0000-0000-0000-000000000000', '2026-12-20 10:00+05:30', 'whatsapp',
   'aaaaaaaa-0000-0000-0000-0000000000ca', 'aaaaaaaa-0000-0000-0000-0000000000c1', 'transactional', 'test:a1', 'sent'),
  ('bbbbbbbb-0000-0000-0000-0000000000d1', 'bbbbbbbb-0000-0000-0000-000000000000', '2026-12-20 10:00+05:30', 'whatsapp',
   'bbbbbbbb-0000-0000-0000-0000000000ca', 'bbbbbbbb-0000-0000-0000-0000000000c1', 'transactional', 'test:b1', 'sent');

-- API keys: hash = hmac('pk_live_aaaaaaaa.secretA', 'pepper')
insert into api_keys (workspace_id, name, key_prefix, key_hash, scopes) values
  ('aaaaaaaa-0000-0000-0000-000000000000', 'A key', 'pk_live_aaaaaaaa', hmac('pk_live_aaaaaaaa.secretA', 'pepper', 'sha256'), array['contacts:read']),
  ('bbbbbbbb-0000-0000-0000-000000000000', 'B key', 'pk_live_bbbbbbbb', hmac('pk_live_bbbbbbbb.secretB', 'pepper', 'sha256'), array['contacts:read','messages:send']);

insert into audit_logs (workspace_id, actor_type, action) values
  ('aaaaaaaa-0000-0000-0000-000000000000', 'system', 'fixture.a'),
  ('bbbbbbbb-0000-0000-0000-000000000000', 'system', 'fixture.b');

insert into wallets (id, workspace_id) values
  ('aaaaaaaa-0000-0000-0000-0000000000aa', 'aaaaaaaa-0000-0000-0000-000000000000'),
  ('bbbbbbbb-0000-0000-0000-0000000000aa', 'bbbbbbbb-0000-0000-0000-000000000000');
commit;

\echo '== Fixtures loaded'

-- ---------------------------------------------------------------------------
-- T01 composite FKs block cross-tenant references (even for a superuser)
-- ---------------------------------------------------------------------------
do $$
begin
  begin
    insert into segment_members (workspace_id, segment_id, contact_id)
    values ('aaaaaaaa-0000-0000-0000-000000000000', 'aaaaaaaa-0000-0000-0000-0000000000e1',
            'bbbbbbbb-0000-0000-0000-0000000000c1');
    raise exception 'FAIL T01a: segment_member referencing B contact from A was accepted';
  exception when foreign_key_violation then
    raise notice 'PASS T01a: composite FK rejects A segment -> B contact';
  end;
  begin
    insert into messages (workspace_id, channel, channel_account_id, contact_id, purpose, idempotency_key)
    values ('aaaaaaaa-0000-0000-0000-000000000000', 'whatsapp', 'aaaaaaaa-0000-0000-0000-0000000000ca',
            'bbbbbbbb-0000-0000-0000-0000000000c1', 'marketing', 'test:x');
    raise exception 'FAIL T01b: message in A to B contact was accepted';
  exception when foreign_key_violation then
    raise notice 'PASS T01b: composite FK rejects messages.contact_id across tenants (old-schema gap fixed)';
  end;
end $$;

-- ---------------------------------------------------------------------------
-- Switch to app_user in workspace A
-- ---------------------------------------------------------------------------
begin;
set local role app_user;
select set_config('app.workspace_id', 'aaaaaaaa-0000-0000-0000-000000000000', true),
       set_config('app.user_id', '00000000-0000-0000-0000-0000000000a1', true) \gset

do $$
declare n int;
begin
  -- T02 read isolation across several tables
  select count(*) into n from contacts;
  if n <> 1 then raise exception 'FAIL T02a: A sees % contacts', n; end if;
  select count(*) into n from contacts where workspace_id = 'bbbbbbbb-0000-0000-0000-000000000000';
  if n <> 0 then raise exception 'FAIL T02b: A sees B contacts'; end if;
  select count(*) into n from messages;
  if n <> 1 then raise exception 'FAIL T02c: A sees % messages (partitioned)', n; end if;
  select count(*) into n from api_keys;
  if n <> 1 then raise exception 'FAIL T02d: A sees % api_keys', n; end if;
  select count(*) into n from audit_logs where action = 'fixture.b';
  if n <> 0 then raise exception 'FAIL T02e: A sees B audit rows'; end if;
  select count(*) into n from workspaces;
  if n <> 1 then raise exception 'FAIL T02f: A sees % workspaces', n; end if;
  select count(*) into n from stores;
  if n <> 1 then raise exception 'FAIL T02g: A sees % stores', n; end if;
  raise notice 'PASS T02: workspace A reads only its own rows (contacts, messages, api_keys, audit_logs, workspaces, stores)';

  -- T03 insert into B is rejected by WITH CHECK
  begin
    insert into contacts (workspace_id, first_name) values ('bbbbbbbb-0000-0000-0000-000000000000', 'Intruder');
    raise exception 'FAIL T03: A inserted a contact into B';
  exception when insufficient_privilege then
    raise notice 'PASS T03: A cannot INSERT a row into workspace B (RLS WITH CHECK)';
  end;

  -- T04 update / delete of B rows affect 0 rows
  update contacts set first_name = 'pwned' where id = 'bbbbbbbb-0000-0000-0000-0000000000c1';
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'FAIL T04a: A updated B contact'; end if;
  delete from contacts where id = 'bbbbbbbb-0000-0000-0000-0000000000c1';
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'FAIL T04b: A deleted B contact'; end if;
  raise notice 'PASS T04: UPDATE/DELETE on B rows touch 0 rows';

  -- T05 cannot move an own row into B
  begin
    update contacts set workspace_id = 'bbbbbbbb-0000-0000-0000-000000000000'
     where id = 'aaaaaaaa-0000-0000-0000-0000000000c1';
    raise exception 'FAIL T05: A moved its contact into B';
  exception when insufficient_privilege or check_violation then
    raise notice 'PASS T05: workspace_id cannot be changed to another tenant';
  end;

  -- T06 normal own-tenant write works
  insert into contacts (workspace_id, first_name, phone_e164)
  values ('aaaaaaaa-0000-0000-0000-000000000000', 'Anil', '+919800000003');
  raise notice 'PASS T06: A can insert into its own workspace';
end $$;

-- T07 direct partition access is denied (partitions have no grants)
do $$
begin
  begin
    perform 1 from messages_p202612 limit 1;
    raise exception 'FAIL T07: app_user read a partition directly';
  exception when insufficient_privilege then
    raise notice 'PASS T07: direct partition access denied (messages_p202612)';
  end;
end $$;

-- T08 append-only tables: UPDATE/DELETE denied for app_user
do $$
begin
  begin
    update audit_logs set action = 'tampered';
    raise exception 'FAIL T08a: app_user updated audit_logs';
  exception when insufficient_privilege then
    raise notice 'PASS T08a: app_user UPDATE audit_logs denied';
  end;
  begin
    delete from audit_logs;
    raise exception 'FAIL T08b: app_user deleted audit_logs';
  exception when insufficient_privilege then
    raise notice 'PASS T08b: app_user DELETE audit_logs denied';
  end;
  begin
    update wallet_ledger set amount = 1;
    raise exception 'FAIL T08c';
  exception when insufficient_privilege then
    raise notice 'PASS T08c: app_user UPDATE wallet_ledger denied';
  end;
  begin
    delete from consent_events;
    raise exception 'FAIL T08d';
  exception when insufficient_privilege then
    raise notice 'PASS T08d: app_user DELETE consent_events denied';
  end;
  begin
    insert into consents (workspace_id, contact_id, channel, purpose, status, notice_version, source,
                          actor_type, captured_at, last_event_id)
    values ('aaaaaaaa-0000-0000-0000-000000000000', 'aaaaaaaa-0000-0000-0000-0000000000c1', 'whatsapp',
            'marketing', 'granted', 'v1', 'api', 'user', now(), gen_random_uuid());
    raise exception 'FAIL T08e: app_user wrote consents directly';
  exception when insufficient_privilege then
    raise notice 'PASS T08e: consents is read-only for app_user (projection only)';
  end;
end $$;

-- T09 consent ledger projection works under RLS
do $$
declare s consent_status;
begin
  insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source, actor_type, evidence, occurred_at)
  values ('aaaaaaaa-0000-0000-0000-000000000000', 'aaaaaaaa-0000-0000-0000-0000000000c1', 'whatsapp', 'marketing',
          'grant', 'notice-2026-12', 'checkout_checkbox', 'contact', '{"checkout":"x"}', now() - interval '1 hour');
  select status into s from consents where contact_id = 'aaaaaaaa-0000-0000-0000-0000000000c1' and purpose = 'marketing';
  if s is distinct from 'granted' then raise exception 'FAIL T09a: consent not granted (%)', s; end if;
  insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source, actor_type, evidence)
  values ('aaaaaaaa-0000-0000-0000-000000000000', 'aaaaaaaa-0000-0000-0000-0000000000c1', 'whatsapp', 'marketing',
          'withdraw', 'notice-2026-12', 'keyword_reply', 'contact', '{"keyword":"STOP"}');
  select status into s from consents where contact_id = 'aaaaaaaa-0000-0000-0000-0000000000c1' and purpose = 'marketing';
  if s is distinct from 'withdrawn' then raise exception 'FAIL T09b: consent not withdrawn (%)', s; end if;
  begin
    insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source, actor_type)
    values ('bbbbbbbb-0000-0000-0000-000000000000', 'bbbbbbbb-0000-0000-0000-0000000000c1', 'whatsapp', 'marketing',
            'grant', 'v1', 'api', 'user');
    raise exception 'FAIL T09c: A wrote a consent event into B';
  exception when insufficient_privilege then null;
  end;
  raise notice 'PASS T09: consent_events -> consents projection (grant, STOP withdraw) and cross-tenant write blocked';
end $$;

-- T10 wallet balance is derivable from the append-only ledger
do $$
declare b numeric;
begin
  insert into wallet_ledger (workspace_id, wallet_id, entry_type, amount, idempotency_key)
  values ('aaaaaaaa-0000-0000-0000-000000000000', 'aaaaaaaa-0000-0000-0000-0000000000aa', 'topup', 1000, 'topup-1'),
         ('aaaaaaaa-0000-0000-0000-000000000000', 'aaaaaaaa-0000-0000-0000-0000000000aa', 'message_debit', -0.8631, 'debit-1');
  select balance into b from wallet_balances;
  if b <> 999.1369 then raise exception 'FAIL T10: balance %', b; end if;
  raise notice 'PASS T10: wallet_balances derived from wallet_ledger = %', b;
end $$;

-- T11 API key auth function: right hash -> A, wrong hash -> nothing; B key never visible to A
do $$
declare ws uuid; n int;
begin
  select workspace_id into ws from app.authenticate_api_key('pk_live_aaaaaaaa', hmac('pk_live_aaaaaaaa.secretA', 'pepper', 'sha256'));
  if ws is distinct from 'aaaaaaaa-0000-0000-0000-000000000000' then raise exception 'FAIL T11a'; end if;
  select count(*) into n from app.authenticate_api_key('pk_live_aaaaaaaa', hmac('wrong', 'pepper', 'sha256'));
  if n <> 0 then raise exception 'FAIL T11b: wrong hash accepted'; end if;
  select count(*) into n from api_keys where key_prefix = 'pk_live_bbbbbbbb';
  if n <> 0 then raise exception 'FAIL T11c'; end if;
  raise notice 'PASS T11: authenticate_api_key verifies hash; A cannot read B keys';
end $$;
commit;

-- T12 no workspace GUC -> no rows at all
begin;
set local role app_user;
do $$
declare n int;
begin
  select count(*) into n from contacts;
  if n <> 0 then raise exception 'FAIL T12: % rows visible without workspace context', n; end if;
  raise notice 'PASS T12: without app.workspace_id the app role sees 0 contacts';
end $$;
commit;

-- T13 the same isolation from B's side
begin;
set local role app_user;
select set_config('app.workspace_id', 'bbbbbbbb-0000-0000-0000-000000000000', true) \gset
do $$
declare n int;
begin
  select count(*) into n from contacts where first_name in ('Asha', 'Anil');
  if n <> 0 then raise exception 'FAIL T13a'; end if;
  select count(*) into n from consents;
  if n <> 0 then raise exception 'FAIL T13b: B sees A consents'; end if;
  select count(*) into n from wallet_ledger;
  if n <> 0 then raise exception 'FAIL T13c: B sees A ledger'; end if;
  raise notice 'PASS T13: workspace B cannot read A contacts, consents, ledger';
end $$;
commit;

-- ---------------------------------------------------------------------------
-- T14 app_ingress: insert-only via routing function; cannot read
-- ---------------------------------------------------------------------------
begin;
set local role app_ingress;
do $$
declare r record; n int;
begin
  select * into r from app.ingest_inbound_event('shopify', 'brand-a.myshopify.com', 'orders/create', 'wh-001', true,
                                                '{"x-shopify-topic":"orders/create"}', '{"id": 1}');
  if r.outcome <> 'accepted' or r.out_workspace_id <> 'aaaaaaaa-0000-0000-0000-000000000000' then
    raise exception 'FAIL T14a: %', r; end if;
  select * into r from app.ingest_inbound_event('shopify', 'brand-a.myshopify.com', 'orders/create', 'wh-001', true, '{}', '{"id": 1}');
  if r.outcome <> 'duplicate' then raise exception 'FAIL T14b: %', r; end if;
  select * into r from app.ingest_inbound_event('meta_whatsapp', '2222', 'messages', 'wamid.1', true, '{}', '{"m": 1}');
  if r.outcome <> 'accepted' or r.out_workspace_id <> 'bbbbbbbb-0000-0000-0000-000000000000' then
    raise exception 'FAIL T14c: %', r; end if;
  select * into r from app.ingest_inbound_event('meta_whatsapp', '9999', 'messages', 'wamid.2', true, '{}', '{}');
  if r.outcome <> 'unrouted' then raise exception 'FAIL T14d: %', r; end if;
  begin
    select count(*) into n from inbound_events;
    raise exception 'FAIL T14e: ingress could read inbound_events';
  exception when insufficient_privilege then null;
  end;
  begin
    select count(*) into n from contacts;
    raise exception 'FAIL T14f: ingress could read contacts';
  exception when insufficient_privilege then null;
  end;
  raise notice 'PASS T14: ingress routes by shop/phone id, dedupes, parks unknown accounts, and cannot SELECT';
end $$;
-- direct insert must match the workspace GUC
select set_config('app.workspace_id', 'aaaaaaaa-0000-0000-0000-000000000000', true) \gset
do $$
begin
  insert into inbound_events (workspace_id, provider, external_account_id, topic, dedupe_key, signature_valid, payload)
  values ('aaaaaaaa-0000-0000-0000-000000000000', 'shopify', 'brand-a.myshopify.com', 'orders/updated', 'wh-002', true, '{}');
  begin
    insert into inbound_events (workspace_id, provider, external_account_id, topic, dedupe_key, signature_valid, payload)
    values ('bbbbbbbb-0000-0000-0000-000000000000', 'shopify', 'x', 'orders/updated', 'wh-003', true, '{}');
    raise exception 'FAIL T15: ingress inserted into B under A context';
  exception when insufficient_privilege then null;
  end;
  raise notice 'PASS T15: direct ingress INSERT allowed only for the workspace in context';
end $$;
commit;

-- ---------------------------------------------------------------------------
-- T16 app_admin: nothing without a reason; read-only with one; never credentials
-- ---------------------------------------------------------------------------
begin;
set local role app_admin;
do $$
declare n int;
begin
  select count(*) into n from contacts;
  if n <> 0 then raise exception 'FAIL T16a: admin read without reason'; end if;
  perform set_config('app.admin_reason', 'TICKET-1234 investigate delivery', true);
  select count(*) into n from contacts;
  if n < 3 then raise exception 'FAIL T16b: admin with reason saw % contacts', n; end if;
  begin
    perform 1 from provider_credentials;
    raise exception 'FAIL T16c: admin read provider_credentials';
  exception when insufficient_privilege then null;
  end;
  begin
    update contacts set first_name = 'x';
    raise exception 'FAIL T16d: admin updated contacts';
  exception when insufficient_privilege then null;
  end;
  raise notice 'PASS T16: app_admin reads across tenants only with a reason GUC, read-only, no credentials';
end $$;
commit;

-- ---------------------------------------------------------------------------
-- T17 append-only holds even for the table owner / superuser (trigger)
-- ---------------------------------------------------------------------------
do $$
begin
  begin
    update audit_logs set action = 'tampered' where action = 'fixture.a';
    raise exception 'FAIL T17a: owner updated audit_logs';
  exception when insufficient_privilege then
    raise notice 'PASS T17a: UPDATE audit_logs blocked by trigger even for superuser';
  end;
  begin
    delete from audit_logs where action = 'fixture.a';
    raise exception 'FAIL T17b: owner deleted audit_logs';
  exception when insufficient_privilege then
    raise notice 'PASS T17b: DELETE audit_logs blocked by trigger even for superuser';
  end;
  begin
    truncate audit_logs;
    raise exception 'FAIL T17c: owner truncated audit_logs';
  exception when insufficient_privilege then
    raise notice 'PASS T17c: TRUNCATE audit_logs blocked by trigger';
  end;
  begin
    delete from wallet_ledger;
    raise exception 'FAIL T17d';
  exception when insufficient_privilege then
    raise notice 'PASS T17d: DELETE wallet_ledger blocked by trigger even for superuser';
  end;
end $$;

-- T18 audit trigger captured security-relevant changes (api_keys insert from fixtures)
do $$
declare n int;
begin
  select count(*) into n from audit_logs where action = 'api_keys.insert' and after ? 'key_hash';
  if n <> 0 then raise exception 'FAIL T18a: key_hash leaked into audit_logs'; end if;
  select count(*) into n from audit_logs where action = 'api_keys.insert';
  if n <> 2 then raise exception 'FAIL T18b: expected 2 api_keys.insert audit rows, got %', n; end if;
  raise notice 'PASS T18: audit trigger logged api_keys inserts with key_hash redacted';
end $$;

-- T19 schema-level hygiene report must be empty
do $$
declare n int; r record;
begin
  for r in select * from app.tenant_hygiene_report() loop
    raise notice 'HYGIENE: % -> %', r.table_name, r.problem;
  end loop;
  select count(*) into n from app.tenant_hygiene_report();
  if n <> 0 then raise exception 'FAIL T19: % hygiene problems', n; end if;
  raise notice 'PASS T19: tenant_hygiene_report() = 0 problems (RLS forced, NOT NULL workspace_id, (workspace_id,id) unique, composite FKs)';
end $$;

\echo '== ALL RLS / GUARD TESTS PASSED (T01-T19)'

-- T20 the hygiene report really detects violations (negative control, rolled back)
begin;
create table bad_tenant_table (id uuid primary key, workspace_id uuid, contact_id uuid references contacts(id));
do $$
declare n int;
begin
  select count(*) into n from app.tenant_hygiene_report() where table_name = 'bad_tenant_table';
  if n < 2 then raise exception 'FAIL T20: hygiene report missed a bad table (% problems)', n; end if;
  raise notice 'PASS T20: negative control — hygiene report flags a non-compliant table (% problems)', n;
end $$;
rollback;

\echo '== NEGATIVE CONTROL PASSED'

-- ===========================================================================
-- Tests for 011_cross_team_additions.sql (Messaging / Product / Security requests)
-- ===========================================================================
begin;
insert into users (id, email, name) values ('00000000-0000-0000-0000-0000000000a2', 'marketer-a@example.test', 'Marketer A');
insert into workspace_members (workspace_id, user_id, role) values
  ('aaaaaaaa-0000-0000-0000-000000000000', '00000000-0000-0000-0000-0000000000a2', 'marketer');
insert into orders (id, workspace_id, store_id, external_id, total, payment_method, placed_at) values
  ('aaaaaaaa-0000-0000-0000-0000000000b0', 'aaaaaaaa-0000-0000-0000-000000000000', 'aaaaaaaa-0000-0000-0000-0000000000f1', '1001', 999, 'cod', now()),
  ('bbbbbbbb-0000-0000-0000-0000000000b0', 'bbbbbbbb-0000-0000-0000-000000000000', 'bbbbbbbb-0000-0000-0000-0000000000f1', '2001', 499, 'cod', now());
insert into notifications (workspace_id, user_id, type) values
  ('aaaaaaaa-0000-0000-0000-000000000000', '00000000-0000-0000-0000-0000000000a1', 'wallet_low'),
  ('aaaaaaaa-0000-0000-0000-000000000000', '00000000-0000-0000-0000-0000000000a2', 'template_rejected'),
  ('bbbbbbbb-0000-0000-0000-000000000000', '00000000-0000-0000-0000-0000000000b1', 'wallet_low');
commit;

-- T21 workspace_keys: no direct SELECT for app_user; definer functions are bound to the GUC workspace
begin;
set local role app_user;
select set_config('app.workspace_id', 'aaaaaaaa-0000-0000-0000-000000000000', true) \gset
do $$
declare v int; k bytea;
begin
  v := app.put_workspace_data_key('provider_credentials', '\x0a0a'::bytea, 'arn:aws:kms:ap-south-1:000:key/a');
  begin
    perform 1 from workspace_keys;
    raise exception 'FAIL T21a: app_user selected workspace_keys directly';
  exception when insufficient_privilege then null;
  end;
  select wrapped_data_key into k from app.get_workspace_data_key('provider_credentials');
  if k is distinct from '\x0a0a'::bytea then raise exception 'FAIL T21b: got %', k; end if;
  raise notice 'PASS T21a: app_user cannot SELECT workspace_keys; A stores+reads its key only via definer functions (v%)', v;
end $$;
commit;
begin;
set local role app_user;
select set_config('app.workspace_id', 'bbbbbbbb-0000-0000-0000-000000000000', true) \gset
do $$
declare n int; k bytea;
begin
  select count(*) into n from app.get_workspace_data_key('provider_credentials');
  if n <> 0 then raise exception 'FAIL T21c: B received A''s wrapped key'; end if;
  perform app.put_workspace_data_key('provider_credentials', '\x0b0b'::bytea, 'arn:aws:kms:ap-south-1:000:key/b');
  perform app.put_workspace_data_key('provider_credentials', '\x0b0c'::bytea, 'arn:aws:kms:ap-south-1:000:key/b');
  select wrapped_data_key into k from app.get_workspace_data_key('provider_credentials');
  if k is distinct from '\x0b0c'::bytea then raise exception 'FAIL T21d: rotation returned %', k; end if;
  raise notice 'PASS T21b: B cannot obtain A''s key via the function; rotation keeps exactly one active key';
end $$;
commit;
begin;
set local role app_user;
do $$
begin
  begin
    perform app.put_workspace_data_key('provider_credentials', '\x00'::bytea, 'x');
    raise exception 'FAIL T21e: key stored without workspace context';
  exception when insufficient_privilege then null;
  end;
  raise notice 'PASS T21c: no workspace GUC -> key functions refuse';
end $$;
commit;
do $$
declare n int;
begin
  select count(*) into n from workspace_keys where retired_at is null;
  if n <> 2 then raise exception 'FAIL T21f: % active keys (expected 2)', n; end if;
  raise notice 'PASS T21d: one active key per workspace (A v1, B v2), old B key retired';
end $$;

-- T22 resolve_workspace_for_ingress: app_ingress only; ingress stays insert-only
begin;
set local role app_ingress;
do $$
declare ws uuid; n int;
begin
  ws := app.resolve_workspace_for_ingress('shopify', 'brand-a.myshopify.com');
  if ws is distinct from 'aaaaaaaa-0000-0000-0000-000000000000' then raise exception 'FAIL T22a: %', ws; end if;
  ws := app.resolve_workspace_for_ingress('meta_whatsapp', '2222');
  if ws is distinct from 'bbbbbbbb-0000-0000-0000-000000000000' then raise exception 'FAIL T22b: %', ws; end if;
  if app.resolve_workspace_for_ingress('meta_whatsapp', 'nope') is not null then raise exception 'FAIL T22c'; end if;
  -- unresolved payload goes to the global unrouted table (insert-only)
  insert into inbound_events_unrouted (provider, external_account_id, topic, signature_valid, reason, payload)
  values ('meta_whatsapp', 'nope', 'messages', true, 'unknown_account', '{"x":1}');
  begin
    select count(*) into n from inbound_events_unrouted;
    raise exception 'FAIL T22d: ingress read inbound_events_unrouted';
  exception when insufficient_privilege then null;
  end;
  begin
    perform 1 from workspace_keys;
    raise exception 'FAIL T22e';
  exception when insufficient_privilege then null;
  end;
  raise notice 'PASS T22a: app_ingress resolves shop/phone -> workspace, writes unrouted rows, cannot read either table';
end $$;
commit;
begin;
set local role app_user;
do $$
begin
  begin
    perform app.resolve_workspace_for_ingress('shopify', 'brand-a.myshopify.com');
    raise exception 'FAIL T22f: app_user executed the ingress resolver';
  exception when insufficient_privilege then null;
  end;
  begin
    insert into inbound_events_unrouted (provider, signature_valid, reason, payload) values ('shopify', true, 'x', '{}');
    raise exception 'FAIL T22g';
  exception when insufficient_privilege then null;
  end;
  raise notice 'PASS T22b: EXECUTE on resolve_workspace_for_ingress is app_ingress-only; app_user cannot write unrouted';
end $$;
commit;

-- T23 notifications: tenant isolation + member sees only own rows
begin;
set local role app_user;
select set_config('app.workspace_id', 'aaaaaaaa-0000-0000-0000-000000000000', true),
       set_config('app.user_id', '00000000-0000-0000-0000-0000000000a2', true) \gset
do $$
declare n int;
begin
  select count(*) into n from notifications;
  if n <> 1 then raise exception 'FAIL T23a: marketer sees % notifications', n; end if;
  update notifications set read_at = now() where user_id = '00000000-0000-0000-0000-0000000000a1';
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'FAIL T23b: marketer updated owner''s notification'; end if;
  raise notice 'PASS T23: notifications visible only to their user within the workspace';
end $$;
commit;

-- T24 new COD tables: composite FKs + RLS
do $$
begin
  begin
    insert into cod_confirmations (workspace_id, order_id, contact_id)
    values ('aaaaaaaa-0000-0000-0000-000000000000', 'aaaaaaaa-0000-0000-0000-0000000000b0', 'bbbbbbbb-0000-0000-0000-0000000000c1');
    raise exception 'FAIL T24a';
  exception when foreign_key_violation then null;
  end;
  begin
    insert into payment_links (workspace_id, order_id, provider, provider_link_id, amount)
    values ('aaaaaaaa-0000-0000-0000-000000000000', 'bbbbbbbb-0000-0000-0000-0000000000b0', 'razorpay', 'plink_x', 499);
    raise exception 'FAIL T24b';
  exception when foreign_key_violation then null;
  end;
  insert into cod_confirmations (workspace_id, order_id, contact_id, state)
  values ('bbbbbbbb-0000-0000-0000-000000000000', 'bbbbbbbb-0000-0000-0000-0000000000b0', 'bbbbbbbb-0000-0000-0000-0000000000c1', 'sent');
  raise notice 'PASS T24a: cod_confirmations / payment_links reject cross-tenant order/contact refs';
end $$;
begin;
set local role app_user;
select set_config('app.workspace_id', 'aaaaaaaa-0000-0000-0000-000000000000', true) \gset
do $$
declare n int;
begin
  select count(*) into n from cod_confirmations;
  if n <> 0 then raise exception 'FAIL T24c: A sees B cod_confirmations'; end if;
  insert into cod_confirmations (workspace_id, order_id, state)
  values ('aaaaaaaa-0000-0000-0000-000000000000', 'aaaaaaaa-0000-0000-0000-0000000000b0', 'pending');
  insert into workspace_settings (workspace_id) values ('aaaaaaaa-0000-0000-0000-000000000000');
  insert into messaging_policies (workspace_id) values ('aaaaaaaa-0000-0000-0000-000000000000');
  insert into attribution_settings (workspace_id) values ('aaaaaaaa-0000-0000-0000-000000000000');
  begin
    insert into workspace_settings (workspace_id) values ('bbbbbbbb-0000-0000-0000-000000000000');
    raise exception 'FAIL T24d';
  exception when insufficient_privilege then null;
  end;
  select count(*) into n from attribution_settings where click_window_seconds = 86400 and model = 'last_click';
  if n <> 1 then raise exception 'FAIL T24e: attribution default'; end if;
  raise notice 'PASS T24b: A cannot see B COD rows; settings tables tenant-bound; attribution default = last click 1 day';
end $$;
commit;

-- T25 message skip reasons + commerce_action node type
do $$
begin
  insert into message_events (workspace_id, occurred_at, message_id, message_created_at, event_type, skip_reason)
  values ('aaaaaaaa-0000-0000-0000-000000000000', now(), 'aaaaaaaa-0000-0000-0000-0000000000d1',
          '2026-12-20 10:00+05:30', 'skipped', 'quiet_hours');
  begin
    insert into message_events (workspace_id, occurred_at, message_id, message_created_at, event_type)
    values ('aaaaaaaa-0000-0000-0000-000000000000', now(), 'aaaaaaaa-0000-0000-0000-0000000000d1',
            '2026-12-20 10:00+05:30', 'skipped');
    raise exception 'FAIL T25a: skipped without reason accepted';
  exception when check_violation then null;
  end;
  begin
    insert into message_events (workspace_id, occurred_at, message_id, message_created_at, event_type, skip_reason)
    values ('aaaaaaaa-0000-0000-0000-000000000000', now(), 'aaaaaaaa-0000-0000-0000-0000000000d1',
            '2026-12-20 10:00+05:30', 'skipped', 'because');
    raise exception 'FAIL T25b: unknown skip reason accepted';
  exception when check_violation then null;
  end;
  if not ('commerce_action' = any (app.journey_node_types())) then raise exception 'FAIL T25c'; end if;
  if not exists (select 1 from playbooks p, jsonb_array_elements(p.default_definition -> 'nodes') n
                  where p.key = 'cod_confirmation' and n ->> 'type' = 'commerce_action') then
    raise exception 'FAIL T25d: seed playbook lacks commerce_action';
  end if;
  raise notice 'PASS T25: skipped events need a known skip_reason; commerce_action allowed and used by cod_confirmation playbook';
end $$;

-- T26 hygiene report still empty after 011
do $$
declare n int; r record;
begin
  for r in select * from app.tenant_hygiene_report() loop
    raise notice 'HYGIENE: % -> %', r.table_name, r.problem;
  end loop;
  select count(*) into n from app.tenant_hygiene_report();
  if n <> 0 then raise exception 'FAIL T26: % hygiene problems after 011', n; end if;
  raise notice 'PASS T26: tenant_hygiene_report() = 0 problems including 011 tables';
end $$;

\echo '== 011 ADDITIONS TESTS PASSED (T21-T26)'
