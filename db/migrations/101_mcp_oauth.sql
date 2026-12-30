-- 101: OAuth 2.1 sign-in for the MCP server (A3 follow-up), so claude.ai and ChatGPT connectors can
-- connect to /mcp by signing in instead of pasting an API key.
--
-- 1. oauth_clients (global): apps that may ask for access. Two kinds: 'cimd' (the client_id is an
--    https URL to the app's own metadata document, fetched and cached here) and 'dcr' (registered
--    through /oauth/register, RFC 7591). Only a hash of a DCR client secret is kept.
-- 2. oauth_grants (per brand): one person's consent for one app in one brand, with the scopes they
--    approved. One live grant per (app, person, brand); revoked grants stay for the record.
-- 3. oauth_codes: authorization codes (60 s, single use, PKCE S256 challenge kept).
-- 4. oauth_tokens: access tokens (1 h) and refresh tokens (30 days, rotated on every use; a used
--    refresh token coming back revokes the whole grant). Only sha-256 hashes are stored.
--
-- Tokens, codes and the client lookup are used before the brand is known, so they go through
-- narrow SECURITY DEFINER functions owned by app_definer (like API keys and phone sessions). The
-- consent page, Connected apps and revocation by a member run as the member under RLS.
begin;

-- ---------------------------------------------------------------------------
-- 1. Clients
-- ---------------------------------------------------------------------------
create table if not exists oauth_clients (
  id                          uuid primary key default app.uuid_v7(),
  client_id                   text not null unique check (length(client_id) between 1 and 512),
  kind                        text not null check (kind in ('cimd', 'dcr')),
  client_name                 text not null check (length(client_name) between 1 and 200),
  logo_uri                    text check (logo_uri is null or length(logo_uri) <= 2000),
  client_uri                  text check (client_uri is null or length(client_uri) <= 2000),
  redirect_uris               text[] not null check (cardinality(redirect_uris) between 1 and 10),
  grant_types                 text[] not null default array['authorization_code']::text[]
                                check (grant_types <@ array['authorization_code', 'refresh_token']::text[]),
  token_endpoint_auth_method  text not null default 'none'
                                check (token_endpoint_auth_method in ('none', 'client_secret_basic', 'client_secret_post')),
  secret_hash                 bytea check (secret_hash is null or length(secret_hash) = 32),
  software_id                 text check (software_id is null or length(software_id) <= 100),
  software_version            text check (software_version is null or length(software_version) <= 40),
  -- CIMD: the document as fetched (size-capped) and how long it may be used.
  metadata                    jsonb check (metadata is null or octet_length(metadata::text) <= 20000),
  fetched_at                  timestamptz,
  expires_at                  timestamptz,
  created_at                  timestamptz not null default now(),
  updated_at                  timestamptz not null default now(),
  check ((token_endpoint_auth_method = 'none') = (secret_hash is null)),
  check (kind = 'dcr' or token_endpoint_auth_method = 'none')
);
create index if not exists oauth_clients_dcr_created_idx on oauth_clients (created_at) where kind = 'dcr';

alter table oauth_clients enable row level security;
alter table oauth_clients force row level security;
-- Anyone signed in may read an app's public details (consent page); never the secret hash.
drop policy if exists read_all on oauth_clients;
create policy read_all on oauth_clients for select to app_user using (true);
revoke all on oauth_clients from public, app_user;
grant select (id, client_id, kind, client_name, logo_uri, client_uri, redirect_uris, grant_types,
              token_endpoint_auth_method, fetched_at, expires_at, created_at, updated_at)
  on oauth_clients to app_user;
drop policy if exists definer_all on oauth_clients;
create policy definer_all on oauth_clients for all to app_definer using (true) with check (true);
grant select, insert, update, delete on oauth_clients to app_definer;

-- ---------------------------------------------------------------------------
-- 2. Grants (consent)
-- ---------------------------------------------------------------------------
-- client_ref has no foreign key: oauth_clients is global and the tenant FK rule (D8.3) only lets
-- tenant tables point at a short list of global tables. Clients with grants are never deleted.
create table if not exists oauth_grants (
  id              uuid primary key default app.uuid_v7(),
  workspace_id    uuid not null references workspaces(id) on delete cascade,
  client_ref      uuid not null,
  client_name     text not null check (length(client_name) between 1 and 200),
  user_id         uuid not null references users(id) on delete cascade,
  scopes          text[] not null check (cardinality(scopes) > 0 and scopes <@ (app.api_scopes() || array['offline_access']::text[])),
  resource        text not null check (length(resource) <= 500),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  last_used_at    timestamptz,
  revoked_at      timestamptz,
  revoked_by      uuid references users(id) on delete set null,
  revoked_reason  text check (revoked_reason is null or revoked_reason in ('member', 'client', 'refresh_reuse', 'code_reuse')),
  unique (workspace_id, id)
);
create unique index if not exists oauth_grants_live_uq on oauth_grants (workspace_id, client_ref, user_id) where revoked_at is null;
create index if not exists oauth_grants_user_idx on oauth_grants (user_id) where revoked_at is null;
create index if not exists oauth_grants_client_idx on oauth_grants (client_ref);
select app.apply_tenant_rls('oauth_grants', 'select, insert, update');
drop policy if exists definer_all on oauth_grants;
create policy definer_all on oauth_grants for all to app_definer using (true) with check (true);
grant select, update on oauth_grants to app_definer;

-- ---------------------------------------------------------------------------
-- 3. Authorization codes
-- ---------------------------------------------------------------------------
create table if not exists oauth_codes (
  id              uuid primary key default app.uuid_v7(),
  workspace_id    uuid not null references workspaces(id) on delete cascade,
  grant_id        uuid not null,
  code_hash       bytea not null unique check (length(code_hash) = 32),
  client_ref      uuid not null,
  redirect_uri    text not null check (length(redirect_uri) <= 2000),
  code_challenge  text not null check (code_challenge ~ '^[A-Za-z0-9_-]{43}$'),
  scopes          text[] not null check (cardinality(scopes) > 0),
  resource        text not null check (length(resource) <= 500),
  expires_at      timestamptz not null,
  used_at         timestamptz,
  created_at      timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, grant_id) references oauth_grants (workspace_id, id) on delete cascade
);
create index if not exists oauth_codes_expiry_idx on oauth_codes (expires_at);
create index if not exists oauth_codes_grant_idx on oauth_codes (workspace_id, grant_id);
select app.apply_tenant_rls('oauth_codes', 'select, insert');
drop policy if exists definer_all on oauth_codes;
create policy definer_all on oauth_codes for all to app_definer using (true) with check (true);
grant select, update, delete on oauth_codes to app_definer;

-- ---------------------------------------------------------------------------
-- 4. Tokens
-- ---------------------------------------------------------------------------
create table if not exists oauth_tokens (
  id              uuid primary key default app.uuid_v7(),
  workspace_id    uuid not null references workspaces(id) on delete cascade,
  grant_id        uuid not null,
  kind            text not null check (kind in ('access', 'refresh')),
  token_hash      bytea not null unique check (length(token_hash) = 32),
  scopes          text[] not null check (cardinality(scopes) > 0),
  resource        text not null check (length(resource) <= 500),
  expires_at      timestamptz not null,
  used_at         timestamptz,       -- refresh: when it was traded for a new pair
  revoked_at      timestamptz,
  created_at      timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, grant_id) references oauth_grants (workspace_id, id) on delete cascade
);
create index if not exists oauth_tokens_grant_idx on oauth_tokens (workspace_id, grant_id);
create index if not exists oauth_tokens_expiry_idx on oauth_tokens (expires_at);
select app.apply_tenant_rls('oauth_tokens', 'select, update');
drop policy if exists definer_all on oauth_tokens;
create policy definer_all on oauth_tokens for all to app_definer using (true) with check (true);
grant select, insert, update, delete on oauth_tokens to app_definer;

-- Token checks need the member's current role and whether the brand is still open.
drop policy if exists definer_read on workspace_members;
create policy definer_read on workspace_members for select to app_definer using (true);
grant select (workspace_id, user_id, role, status) on workspace_members to app_definer;
grant select (id, closed_at) on workspaces to app_definer;

-- ---------------------------------------------------------------------------
-- 5. Definer functions
-- ---------------------------------------------------------------------------

-- DCR: a new client. Old registrations that never got a grant are cleared out (30 days).
create or replace function app.oauth_register_client(
  p_client_id text, p_name text, p_logo_uri text, p_client_uri text, p_redirect_uris text[], p_grant_types text[],
  p_auth_method text, p_secret_hash bytea, p_software_id text, p_software_version text
)
returns uuid
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare v_id uuid;
begin
  if p_client_id !~ '^nmcl_[A-Za-z0-9_-]{22}$' then raise exception 'bad client id' using errcode = '22023'; end if;
  insert into oauth_clients (client_id, kind, client_name, logo_uri, client_uri, redirect_uris, grant_types,
                             token_endpoint_auth_method, secret_hash, software_id, software_version)
  values (p_client_id, 'dcr', p_name, p_logo_uri, p_client_uri, p_redirect_uris, p_grant_types,
          p_auth_method, p_secret_hash, p_software_id, p_software_version)
  returning id into v_id;
  delete from oauth_clients c
   where c.id in (select c2.id from oauth_clients c2
                   where c2.kind = 'dcr' and c2.created_at < now() - interval '30 days'
                     and not exists (select 1 from oauth_grants g where g.client_ref = c2.id)
                   limit 100);
  return v_id;
end
$$;

-- CIMD: store (or refresh) a fetched and validated metadata document.
create or replace function app.oauth_upsert_cimd_client(
  p_client_id text, p_name text, p_logo_uri text, p_client_uri text, p_redirect_uris text[], p_grant_types text[],
  p_metadata jsonb, p_expires_at timestamptz
)
returns uuid
language sql volatile security definer set search_path = public, app, pg_temp
as $$
  insert into oauth_clients (client_id, kind, client_name, logo_uri, client_uri, redirect_uris, grant_types,
                             token_endpoint_auth_method, metadata, fetched_at, expires_at)
  values (p_client_id, 'cimd', p_name, p_logo_uri, p_client_uri, p_redirect_uris, p_grant_types, 'none',
          p_metadata, now(), p_expires_at)
  on conflict (client_id) do update
     set client_name = excluded.client_name, logo_uri = excluded.logo_uri, client_uri = excluded.client_uri,
         redirect_uris = excluded.redirect_uris, grant_types = excluded.grant_types, metadata = excluded.metadata,
         fetched_at = now(), expires_at = excluded.expires_at, updated_at = now()
   where oauth_clients.kind = 'cimd'
  returning id
$$;

-- Client authentication at the token and revocation endpoints. secret_ok compares hashes.
create or replace function app.oauth_client_auth(p_client_id text, p_secret_hash bytea)
returns table (client_ref uuid, auth_method text, secret_ok boolean)
language sql stable security definer set search_path = public, app, pg_temp
as $$
  select c.id, c.token_endpoint_auth_method,
         (c.secret_hash is not null and p_secret_hash is not null and c.secret_hash = p_secret_hash)
    from oauth_clients c where c.client_id = p_client_id
$$;

-- Is the grant still good: not revoked, the person still an active member, the brand open.
create or replace function app.oauth_grant_live(p_grant_id uuid)
returns table (workspace_id uuid, user_id uuid, role workspace_role)
language sql stable security definer set search_path = public, app, pg_temp
as $$
  select g.workspace_id, g.user_id, m.role
    from oauth_grants g
    join workspace_members m on m.workspace_id = g.workspace_id and m.user_id = g.user_id and m.status = 'active'
    join workspaces w on w.id = g.workspace_id and w.closed_at is null
   where g.id = p_grant_id and g.revoked_at is null
$$;

-- Code → tokens. The code is spent on the first try, right or wrong (a stolen code without its
-- PKCE verifier is burnt). A spent code coming back revokes the grant (OAuth 2.1 §4.1.3).
create or replace function app.oauth_exchange_code(
  p_code_hash bytea, p_client_ref uuid, p_challenge text, p_redirect_uri text, p_resource text,
  p_access_hash bytea, p_access_expires timestamptz, p_refresh_hash bytea, p_refresh_expires timestamptz
)
returns table (status text, grant_id uuid, workspace_id uuid, scopes text[], resource text)
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare c oauth_codes;
begin
  update oauth_codes k set used_at = now()
   where k.code_hash = p_code_hash and k.used_at is null
  returning k.* into c;
  if c.id is null then
    select k.* into c from oauth_codes k where k.code_hash = p_code_hash;
    if c.id is not null and c.client_ref = p_client_ref then
      update oauth_grants g set revoked_at = now(), revoked_reason = 'code_reuse', updated_at = now()
       where g.id = c.grant_id and g.revoked_at is null;
      update oauth_tokens t set revoked_at = now() where t.grant_id = c.grant_id and t.revoked_at is null;
      return query select 'code_reused'::text, c.grant_id, c.workspace_id, null::text[], null::text;
      return;
    end if;
    return query select 'invalid_grant'::text, null::uuid, null::uuid, null::text[], null::text;
    return;
  end if;
  if c.expires_at <= now() or c.client_ref <> p_client_ref or c.code_challenge <> p_challenge
     or (p_redirect_uri is not null and c.redirect_uri <> p_redirect_uri)
     or (p_resource is not null and c.resource <> p_resource)
     or not exists (select 1 from app.oauth_grant_live(c.grant_id)) then
    return query select 'invalid_grant'::text, null::uuid, null::uuid, null::text[], null::text;
    return;
  end if;
  insert into oauth_tokens (workspace_id, grant_id, kind, token_hash, scopes, resource, expires_at)
  values (c.workspace_id, c.grant_id, 'access', p_access_hash, c.scopes, c.resource, p_access_expires);
  if p_refresh_hash is not null then
    insert into oauth_tokens (workspace_id, grant_id, kind, token_hash, scopes, resource, expires_at)
    values (c.workspace_id, c.grant_id, 'refresh', p_refresh_hash, c.scopes, c.resource, p_refresh_expires);
  end if;
  -- Housekeeping: spent and expired codes, long-dead tokens.
  delete from oauth_codes k where k.expires_at < now() - interval '1 day';
  delete from oauth_tokens t where t.id in (select t2.id from oauth_tokens t2 where t2.expires_at < now() - interval '7 days' limit 200);
  return query select 'ok'::text, c.grant_id, c.workspace_id, c.scopes, c.resource;
end
$$;

-- Refresh: trade a refresh token for a new pair (rotation). A used refresh token coming back
-- means it was copied: the whole grant is revoked.
create or replace function app.oauth_refresh(
  p_refresh_hash bytea, p_client_ref uuid, p_scopes text[], p_resource text,
  p_access_hash bytea, p_access_expires timestamptz, p_new_refresh_hash bytea, p_refresh_expires timestamptz
)
returns table (status text, grant_id uuid, workspace_id uuid, scopes text[], resource text)
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare
  t oauth_tokens;
  v_client uuid;
  v_scopes text[];
begin
  select x.* into t from oauth_tokens x where x.token_hash = p_refresh_hash and x.kind = 'refresh' for update;
  if t.id is null then
    return query select 'invalid_grant'::text, null::uuid, null::uuid, null::text[], null::text;
    return;
  end if;
  select g.client_ref into v_client from oauth_grants g where g.id = t.grant_id;
  if v_client is distinct from p_client_ref then
    return query select 'invalid_grant'::text, null::uuid, null::uuid, null::text[], null::text;
    return;
  end if;
  if t.used_at is not null then
    update oauth_grants g set revoked_at = now(), revoked_reason = 'refresh_reuse', updated_at = now()
     where g.id = t.grant_id and g.revoked_at is null;
    update oauth_tokens x set revoked_at = now() where x.grant_id = t.grant_id and x.revoked_at is null;
    return query select 'refresh_reused'::text, t.grant_id, t.workspace_id, null::text[], null::text;
    return;
  end if;
  if t.revoked_at is not null or t.expires_at <= now() or not exists (select 1 from app.oauth_grant_live(t.grant_id))
     or (p_resource is not null and t.resource <> p_resource) then
    return query select 'invalid_grant'::text, null::uuid, null::uuid, null::text[], null::text;
    return;
  end if;
  v_scopes := coalesce(p_scopes, t.scopes);
  if not (v_scopes <@ t.scopes) or cardinality(v_scopes) = 0 then
    return query select 'invalid_scope'::text, null::uuid, null::uuid, null::text[], null::text;
    return;
  end if;
  update oauth_tokens x set used_at = now() where x.id = t.id;
  insert into oauth_tokens (workspace_id, grant_id, kind, token_hash, scopes, resource, expires_at)
  values (t.workspace_id, t.grant_id, 'access', p_access_hash, v_scopes, t.resource, p_access_expires),
         -- The refresh token keeps the full scope set, so a later refresh may ask for it again.
         (t.workspace_id, t.grant_id, 'refresh', p_new_refresh_hash, t.scopes, t.resource, p_refresh_expires);
  return query select 'ok'::text, t.grant_id, t.workspace_id, v_scopes, t.resource;
end
$$;

-- Access token → who is calling. Stamps last_used_at on the grant at most once a minute.
create or replace function app.oauth_authenticate(p_access_hash bytea)
returns table (grant_id uuid, workspace_id uuid, user_id uuid, role workspace_role, client_id text,
               client_name text, scopes text[], resource text)
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare t oauth_tokens;
begin
  select x.* into t from oauth_tokens x
   where x.token_hash = p_access_hash and x.kind = 'access' and x.revoked_at is null and x.expires_at > now();
  if t.id is null then return; end if;
  update oauth_grants g set last_used_at = now()
   where g.id = t.grant_id and (g.last_used_at is null or g.last_used_at < now() - interval '1 minute');
  return query
  select t.grant_id, l.workspace_id, l.user_id, l.role, c.client_id, g.client_name, t.scopes, t.resource
    from app.oauth_grant_live(t.grant_id) l
    join oauth_grants g on g.id = t.grant_id
    left join oauth_clients c on c.id = g.client_ref;
end
$$;

-- RFC 7009 revocation by the client. A refresh token ends the whole grant (the app disconnects);
-- an access token ends only itself. Tokens of another client are left alone.
create or replace function app.oauth_revoke_token(p_hash bytea, p_client_ref uuid)
returns table (grant_id uuid, workspace_id uuid, kind text)
language plpgsql volatile security definer set search_path = public, app, pg_temp
as $$
declare t oauth_tokens;
begin
  select x.* into t from oauth_tokens x join oauth_grants g on g.id = x.grant_id
   where x.token_hash = p_hash and g.client_ref = p_client_ref;
  if t.id is null then return; end if;
  if t.kind = 'refresh' then
    update oauth_grants g set revoked_at = now(), revoked_reason = 'client', updated_at = now()
     where g.id = t.grant_id and g.revoked_at is null;
    update oauth_tokens x set revoked_at = now() where x.grant_id = t.grant_id and x.revoked_at is null;
  else
    update oauth_tokens x set revoked_at = now() where x.id = t.id and x.revoked_at is null;
  end if;
  return query select t.grant_id, t.workspace_id, t.kind;
end
$$;

do $$
declare f text;
begin
  foreach f in array array[
    'app.oauth_register_client(text, text, text, text, text[], text[], text, bytea, text, text)',
    'app.oauth_upsert_cimd_client(text, text, text, text, text[], text[], jsonb, timestamptz)',
    'app.oauth_client_auth(text, bytea)',
    'app.oauth_grant_live(uuid)',
    'app.oauth_exchange_code(bytea, uuid, text, text, text, bytea, timestamptz, bytea, timestamptz)',
    'app.oauth_refresh(bytea, uuid, text[], text, bytea, timestamptz, bytea, timestamptz)',
    'app.oauth_authenticate(bytea)',
    'app.oauth_revoke_token(bytea, uuid)'
  ] loop
    execute format('alter function %s owner to app_definer', f);
    execute format('revoke all on function %s from public', f);
    execute format('grant execute on function %s to app_user', f);
  end loop;
end
$$;

-- Console: how many brands and apps use sign-in connections (counts only, no secrets).
drop policy if exists staff_read on oauth_grants;
create policy staff_read on oauth_grants for select to app_staff using (true);
grant select on oauth_grants to app_staff;

create or replace function app.staff_oauth_counts(p_user uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, app
as $$
declare
  s admin_users := app.staff_require(p_user, array['owner', 'developer', 'sales', 'support']);
begin
  return (
    select jsonb_build_object(
      'connections', count(*),
      'brands', count(distinct g.workspace_id),
      'used_7d', count(*) filter (where g.last_used_at > now() - interval '7 days'))
      from oauth_grants g join workspaces w on w.id = g.workspace_id
     where g.revoked_at is null and w.closed_at is null
       and (s.level <> 'sales' or exists (select 1 from staff_brand_assignments a where a.admin_user_id = s.id and a.workspace_id = w.id)));
end $$;
alter function app.staff_oauth_counts(uuid) owner to app_staff;
revoke all on function app.staff_oauth_counts(uuid) from public;
grant execute on function app.staff_oauth_counts(uuid) to app_user;

commit;
