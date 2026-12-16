-- 014_audit_actor_label.sql — keep who did it readable after they leave.
-- audit_logs.actor_label existed but was never filled, so the UI had to join users, which RLS
-- (coworker_read) hides once a member is removed. The trigger now stamps the actor's email at
-- write time. The actor is always the current user, so the read passes users.self_rw.
-- Migration 010 is not edited (doc 12 §6 rule 16); this replaces the function.

begin;
set local lock_timeout = '3s';
set local statement_timeout = '15min';

create or replace function app.audit_row_change()
returns trigger
language plpgsql
as $$
declare
  v_old jsonb := case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) end;
  v_new jsonb := case when tg_op in ('INSERT', 'UPDATE') then to_jsonb(new) end;
  v_redact text[] := array['key_hash', 'ciphertext', 'wrapped_data_key', 'nonce', 'auth_tag', 'token_hash'];
  v_actor_type actor_type := coalesce(nullif(current_setting('app.actor_type', true), ''), 'system')::actor_type;
  v_user uuid := nullif(current_setting('app.user_id', true), '')::uuid;
  v_actor uuid := coalesce(nullif(current_setting('app.api_key_id', true), '')::uuid, v_user);
  v_label text;
begin
  v_old := v_old - v_redact;
  v_new := v_new - v_redact;
  if v_user is not null and v_actor = v_user then
    select u.email::text into v_label from users u where u.id = v_user;
  end if;
  insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id,
                          request_id, before, after)
  values (coalesce((v_new ->> 'workspace_id')::uuid, (v_old ->> 'workspace_id')::uuid),
          v_actor_type, v_actor, v_label,
          tg_table_name || '.' || lower(tg_op),
          tg_table_name,
          coalesce((v_new ->> 'id')::uuid, (v_old ->> 'id')::uuid),
          nullif(current_setting('app.request_id', true), ''),
          v_old, v_new);
  return coalesce(new, old);
end
$$;

commit;
