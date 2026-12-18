-- 028_welcome_code.sql — the merchant's own welcome discount code (doc 03 F-11D "optional
-- welcome code (merchant-provided)"). Created in Shopify by the merchant; Nudgely only quotes it.
begin;

alter table workspace_settings add column if not exists welcome_code text;
do $$ begin
  alter table workspace_settings add constraint workspace_settings_welcome_code_check
    check (welcome_code is null or welcome_code ~ '^[A-Za-z0-9_-]{3,30}$');
exception when duplicate_object then null; end $$;

commit;
