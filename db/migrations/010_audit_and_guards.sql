-- 010_audit_and_guards.sql — append-only guards, workspace_id immutability, audit triggers,
-- and a tenant-hygiene report that CI runs after every migration.

begin;

-- ---------------------------------------------------------------------------
-- 1. Append-only guard (audit_logs, consent_events, wallet_ledger, platform_audit_logs)
--    Belt and braces: privileges are revoked in 009 AND this trigger blocks the owner too.
-- ---------------------------------------------------------------------------
create or replace function app.forbid_mutation()
returns trigger
language plpgsql
as $$
begin
  raise exception 'table % is append-only: % is not allowed', tg_table_name, tg_op
    using errcode = 'insufficient_privilege';
end
$$;

do $$
declare
  t text;
begin
  foreach t in array array['audit_logs', 'consent_events', 'wallet_ledger', 'platform_audit_logs'] loop
    execute format('drop trigger if exists %I on %I', t || '_no_update_delete', t);
    execute format('create trigger %I before update or delete on %I for each row execute function app.forbid_mutation()',
                   t || '_no_update_delete', t);
    execute format('drop trigger if exists %I on %I', t || '_no_truncate', t);
    execute format('create trigger %I before truncate on %I for each statement execute function app.forbid_mutation()',
                   t || '_no_truncate', t);
    execute format('revoke update, delete, truncate on %I from public, app_user, app_admin, app_ingress, app_definer', t);
  end loop;
end
$$;

-- ---------------------------------------------------------------------------
-- 2. workspace_id is immutable on every tenant table (non-partition parents)
-- ---------------------------------------------------------------------------
create or replace function app.forbid_workspace_change()
returns trigger
language plpgsql
as $$
begin
  if new.workspace_id is distinct from old.workspace_id then
    raise exception 'workspace_id is immutable on %', tg_table_name using errcode = 'check_violation';
  end if;
  return new;
end
$$;

do $$
declare
  t record;
begin
  for t in
    select c.relname
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relispartition
       and c.relname not in ('audit_logs', 'consent_events', 'wallet_ledger')
       and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'workspace_id'
                     and a.attnotnull and not a.attisdropped)
  loop
    execute format('drop trigger if exists workspace_id_immutable on %I', t.relname);
    execute format('create trigger workspace_id_immutable before update of workspace_id on %I
                    for each row execute function app.forbid_workspace_change()', t.relname);
  end loop;
end
$$;

-- ---------------------------------------------------------------------------
-- 3. Generic audit trigger for security-relevant tables.
--    Actor comes from GUCs set per request: app.actor_type, app.user_id, app.api_key_id, app.request_id.
--    Secret-bearing columns are redacted.
-- ---------------------------------------------------------------------------
create or replace function app.audit_row_change()
returns trigger
language plpgsql
as $$
declare
  v_old jsonb := case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) end;
  v_new jsonb := case when tg_op in ('INSERT', 'UPDATE') then to_jsonb(new) end;
  v_redact text[] := array['key_hash', 'ciphertext', 'wrapped_data_key', 'nonce', 'auth_tag', 'token_hash'];
  v_actor_type actor_type := coalesce(nullif(current_setting('app.actor_type', true), ''), 'system')::actor_type;
  v_actor uuid := coalesce(nullif(current_setting('app.api_key_id', true), ''),
                           nullif(current_setting('app.user_id', true), ''))::uuid;
begin
  v_old := v_old - v_redact;
  v_new := v_new - v_redact;
  insert into audit_logs (workspace_id, actor_type, actor_id, action, target_type, target_id,
                          request_id, before, after)
  values (coalesce((v_new ->> 'workspace_id')::uuid, (v_old ->> 'workspace_id')::uuid),
          v_actor_type, v_actor,
          tg_table_name || '.' || lower(tg_op),
          tg_table_name,
          coalesce((v_new ->> 'id')::uuid, (v_old ->> 'id')::uuid),
          nullif(current_setting('app.request_id', true), ''),
          v_old, v_new);
  return coalesce(new, old);
end
$$;

do $$
declare
  t text;
begin
  foreach t in array array['api_keys', 'webhook_endpoints', 'workspace_members', 'invitations',
                           'channel_accounts', 'provider_credentials', 'stores', 'subscriptions',
                           'wallets', 'erasure_requests', 'journeys', 'campaigns'] loop
    execute format('drop trigger if exists audit_changes on %I', t);
    execute format('create trigger audit_changes after insert or update or delete on %I
                    for each row execute function app.audit_row_change()', t);
  end loop;
end
$$;

grant execute on function app.forbid_mutation(), app.forbid_workspace_change(), app.audit_row_change()
  to app_user, app_admin, app_definer;

-- ---------------------------------------------------------------------------
-- 4. Tenant hygiene report: must return zero rows (CI gate, see doc 05 §8)
-- ---------------------------------------------------------------------------
create or replace function app.tenant_hygiene_report()
returns table (table_name text, problem text)
language sql
stable
as $$
  with t as (
    select c.oid, c.relname, c.relkind, c.relispartition, c.relrowsecurity, c.relforcerowsecurity,
           exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'workspace_id'
                     and not a.attisdropped) as has_ws,
           exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'workspace_id'
                     and a.attnotnull and not a.attisdropped) as ws_not_null,
           exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'id'
                     and not a.attisdropped) as has_id
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind in ('r', 'p')
  )
  select relname::text, 'workspace_id is nullable' from t
   where has_ws and not ws_not_null and relname <> 'platform_audit_logs'
  union all
  select relname::text, 'RLS not enabled' from t where not relrowsecurity
  union all
  select relname::text, 'RLS not forced' from t
   where ws_not_null and not relforcerowsecurity
  union all
  select relname::text, 'no tenant_isolation policy' from t
   where ws_not_null and not relispartition
     and not exists (select 1 from pg_policy p where p.polrelid = t.oid and p.polname = 'tenant_isolation')
  union all
  select relname::text, 'missing unique index leading (workspace_id, id)' from t
   where ws_not_null and has_id and not relispartition
     and not exists (
       select 1 from pg_index i
        where i.indrelid = t.oid and i.indisunique
          and (select array_agg(a.attname::text order by k.ord)
                 from unnest(i.indkey) with ordinality k(attnum, ord)
                 join pg_attribute a on a.attrelid = t.oid and a.attnum = k.attnum
                where k.ord <= 2) = array['workspace_id', 'id'])
  union all
  -- every FK from a tenant table must include workspace_id (composite FK rule D8.3),
  -- except FKs pointing at global tables (workspaces, users, plans, admin_users)
  select (select relname from pg_class where oid = f.conrelid)::text,
         'FK ' || f.conname || ' does not include workspace_id'
    from pg_constraint f
    join t on t.oid = f.conrelid and t.ws_not_null and not t.relispartition
   where f.contype = 'f'
     and f.confrelid not in ('workspaces'::regclass, 'users'::regclass, 'plans'::regclass, 'admin_users'::regclass)
     and not exists (select 1 from unnest(f.conkey) k(attnum)
                       join pg_attribute a on a.attrelid = f.conrelid and a.attnum = k.attnum
                      where a.attname = 'workspace_id')
$$;

commit;
