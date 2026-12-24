-- 047: guided setup (onboarding wizard).
--
-- journeys.auto_activate: a journey set up from the wizard switches itself on as soon as Meta
-- approves its templates (checked whenever a template status changes), instead of waiting for
-- someone to come back and press "Turn on". It only ever goes from draft to active once, and only
-- when every check that "Turn on" makes passes.

begin;

alter table journeys add column if not exists auto_activate boolean not null default false;

commit;
