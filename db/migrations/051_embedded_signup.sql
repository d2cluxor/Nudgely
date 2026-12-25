-- 051: WhatsApp numbers connected through Meta's Embedded Signup, including "coexistence":
-- the brand's number keeps working in the WhatsApp Business app while Nudgely uses the Cloud
-- API (BUILD-PLAN A9, doc 07 §3.3). Coexistence numbers send at most 20 messages a second, and
-- their app contacts and chat history must be requested within 24 hours of onboarding.

begin;

alter table channel_accounts add column if not exists onboarding_method text
  check (onboarding_method in ('manual', 'embedded_signup', 'coexistence', 'sandbox'));
alter table channel_accounts add column if not exists coexistence boolean not null default false;
-- The two-step PIN set when registering a new number (encrypted in provider_credentials).
alter table channel_accounts add column if not exists pin_credential_id uuid;
alter table channel_accounts add column if not exists app_sync_due_at timestamptz;
alter table channel_accounts add column if not exists contacts_sync_status text
  check (contacts_sync_status in ('pending', 'requested', 'done', 'failed', 'expired'));
alter table channel_accounts add column if not exists history_sync_status text
  check (history_sync_status in ('pending', 'requested', 'importing', 'done', 'declined', 'failed', 'expired'));
alter table channel_accounts add column if not exists history_progress int check (history_progress between 0 and 100);
alter table channel_accounts add column if not exists app_messages_imported int not null default 0;
alter table channel_accounts add column if not exists app_contacts_imported int not null default 0;
alter table channel_accounts add column if not exists app_sync_error text;

do $$ begin
  alter table channel_accounts add constraint channel_accounts_pin_fk
    foreign key (workspace_id, pin_credential_id) references provider_credentials (workspace_id, id)
    on delete set null (pin_credential_id);
exception when duplicate_object then null; end $$;

update channel_accounts set onboarding_method = case when provider = 'sandbox' then 'sandbox' else 'manual' end
 where onboarding_method is null;

-- Worker: coexistence numbers whose app sync still has to be requested.
create or replace function app.coexistence_syncs_due(p_limit int)
returns table (workspace_id uuid, account_id uuid)
language sql stable security definer set search_path = public, app
as $$
  select a.workspace_id, a.id from channel_accounts a
   where a.coexistence and a.status <> 'disconnected'
     and (a.contacts_sync_status = 'pending' or a.history_sync_status = 'pending')
   order by a.connected_at
   limit least(greatest(p_limit, 1), 500)
$$;
alter function app.coexistence_syncs_due(int) owner to app_definer;
revoke all on function app.coexistence_syncs_due(int) from public;
grant execute on function app.coexistence_syncs_due(int) to app_user;

commit;
