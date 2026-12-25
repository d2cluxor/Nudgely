-- B8.4 Live WhatsApp forms: a data endpoint per number.
--
-- * wa_flow_keys: one RSA key pair per WhatsApp number. Meta gets the public key; the private
--   key is stored sealed (AES-256-GCM under the server's FLOW_KEYS_SECRET, bound to the number).
-- * wa_form_tokens: the flow token of each form sent from the inbox, so a live form can greet a
--   known customer by name. Template sends use a shared token and get no prefill.
-- * Ingress reads both through two SECURITY DEFINER functions only.

create table if not exists wa_flow_keys (
  workspace_id        uuid not null references workspaces (id) on delete cascade,
  channel_account_id  uuid not null,
  public_key          text not null check (public_key like '-----BEGIN PUBLIC KEY-----%' and length(public_key) <= 4000),
  private_key_sealed  bytea not null check (length(private_key_sealed) between 30 and 8000),
  uploaded_at         timestamptz,
  last_request_at     timestamptz,
  created_at          timestamptz not null default now(),
  primary key (workspace_id, channel_account_id),
  unique (channel_account_id),
  foreign key (workspace_id, channel_account_id) references channel_accounts (workspace_id, id) on delete cascade
);
select app.apply_tenant_rls('wa_flow_keys', 'select, insert, update, delete');

create table if not exists wa_form_tokens (
  workspace_id        uuid not null references workspaces (id) on delete cascade,
  token               text not null check (token ~ '^nf1\.[0-9a-f-]{36}\.[A-Za-z0-9]{1,16}$'),
  form_id             uuid not null,
  contact_id          uuid,
  channel_account_id  uuid not null,
  created_at          timestamptz not null default now(),
  primary key (workspace_id, token),
  foreign key (workspace_id, form_id) references wa_forms (workspace_id, id) on delete cascade,
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id),
  foreign key (workspace_id, channel_account_id) references channel_accounts (workspace_id, id) on delete cascade
);
create index if not exists wa_form_tokens_token_idx on wa_form_tokens (token);
select app.apply_tenant_rls('wa_form_tokens', 'select, insert, delete');

-- What the definer may see.
drop policy if exists definer_read on wa_flow_keys;
create policy definer_read on wa_flow_keys for select to app_definer using (true);
drop policy if exists definer_touch on wa_flow_keys;
create policy definer_touch on wa_flow_keys for update to app_definer using (true) with check (true);
grant select (workspace_id, channel_account_id, private_key_sealed, uploaded_at, last_request_at) on wa_flow_keys to app_definer;
grant update (last_request_at) on wa_flow_keys to app_definer;

drop policy if exists definer_read on wa_form_tokens;
create policy definer_read on wa_form_tokens for select to app_definer using (true);
grant select (workspace_id, token, form_id, contact_id, channel_account_id) on wa_form_tokens to app_definer;

drop policy if exists definer_read on wa_forms;
create policy definer_read on wa_forms for select to app_definer using (archived_at is null);
grant select (id, workspace_id, definition, published_definition, archived_at) on wa_forms to app_definer;

drop policy if exists definer_read on contacts;
create policy definer_read on contacts for select to app_definer using (true);
grant select (id, workspace_id, first_name, last_name) on contacts to app_definer;

drop policy if exists definer_read on catalog_products;
create policy definer_read on catalog_products for select to app_definer using (true);
grant select (workspace_id, channel_account_id, retailer_id, name, price_text, availability) on catalog_products to app_definer;

-- The sealed private key for one number (and the time of this request).
create or replace function app.flow_endpoint_key(p_account uuid)
returns table (workspace_id uuid, sealed bytea)
language plpgsql volatile security definer set search_path = public, app
as $$
begin
  update wa_flow_keys k set last_request_at = now()
   where k.channel_account_id = p_account and k.uploaded_at is not null
     and (k.last_request_at is null or k.last_request_at < now() - interval '1 minute');
  return query
    select k.workspace_id, k.private_key_sealed from wa_flow_keys k
     where k.channel_account_id = p_account and k.uploaded_at is not null;
end
$$;

-- What a live form needs when it opens: its definition, the customer's name when the token came
-- from an inbox send, and in-stock catalog products of the number. Null for an unknown token.
create or replace function app.flow_endpoint_init(p_account uuid, p_token text)
returns jsonb
language plpgsql stable security definer set search_path = public, app
as $$
declare
  v_ws uuid;
  v_form uuid;
  v_def jsonb;
  v_first text;
  v_last text;
  v_products jsonb;
begin
  if p_token !~ '^nf1\.[0-9a-f-]{36}\.[A-Za-z0-9]{1,16}$' then
    return null;
  end if;
  select k.workspace_id into v_ws from wa_flow_keys k where k.channel_account_id = p_account;
  if v_ws is null then
    return null;
  end if;
  v_form := split_part(p_token, '.', 2)::uuid;
  select coalesce(f.published_definition, f.definition) into v_def
    from wa_forms f where f.workspace_id = v_ws and f.id = v_form and f.archived_at is null;
  if v_def is null then
    return null;
  end if;
  select c.first_name, c.last_name into v_first, v_last
    from wa_form_tokens t join contacts c on c.workspace_id = t.workspace_id and c.id = t.contact_id
   where t.workspace_id = v_ws and t.token = p_token and t.channel_account_id = p_account;
  select coalesce(jsonb_agg(jsonb_build_object('id', p.retailer_id, 'name', p.name, 'price', p.price_text)
                            order by lower(p.name)), '[]'::jsonb)
    into v_products
    from (select p.retailer_id, p.name, p.price_text from catalog_products p
           where p.workspace_id = v_ws and p.channel_account_id = p_account
             and coalesce(lower(p.availability), 'in stock') not in ('out of stock', 'discontinued')
           order by lower(p.name) limit 200) p;
  return jsonb_build_object('definition', v_def, 'firstName', v_first, 'lastName', v_last, 'products', v_products);
end
$$;

alter function app.flow_endpoint_key(uuid) owner to app_definer;
alter function app.flow_endpoint_init(uuid, text) owner to app_definer;
revoke all on function app.flow_endpoint_key(uuid) from public;
revoke all on function app.flow_endpoint_init(uuid, text) from public;
grant execute on function app.flow_endpoint_key(uuid) to app_ingress;
grant execute on function app.flow_endpoint_init(uuid, text) to app_ingress;
